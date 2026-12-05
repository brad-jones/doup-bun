import { ErrorCode, guestError } from "@doup/plugin-platform";
import { RequestError } from "octokit";
import type { z } from "zod";

type Code = (typeof ErrorCode)[keyof typeof ErrorCode];

/** A failure the host is told about, `causes` outermost first. The GitHub token is never included. */
export function fail(code: Code, ...causes: string[]): never {
  throw guestError(code, causes);
}

/** Parses `value` with `schema`, failing with `invalidResponse` when GitHub's response isn't what was expected. */
export function parseResponse<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  return fail(
    ErrorCode.InvalidResponse,
    `invalid GitHub ${what} response`,
    ...parsed.error.issues.map((i) => `${i.path.join(".") || "<response>"}: ${i.message}`),
  );
}

/** One of the `errors` of a GraphQL response. */
export interface GraphqlError {
  message: string;
  /** GitHub's category of the error, eg: `NOT_FOUND`. */
  type?: string;
  /** Where in the response the error happened, eg: `["repository", "defaultBranchRef", "b0"]`. */
  path?: (string | number)[];
}

/** octokit's `GraphqlResponseError`, which it doesn't export. */
interface GraphqlResponseError extends Error {
  errors: GraphqlError[];
  data: unknown;
}

function isGraphqlResponseError(error: unknown): error is GraphqlResponseError {
  return error instanceof Error && error.name === "GraphqlResponseError" && "errors" in error;
}

interface RestErrorDetail {
  message?: unknown;
  resource?: unknown;
  field?: unknown;
  code?: unknown;
}

const str = (value: unknown) => typeof value === "string" && value !== "" ? value : undefined;

function describeDetail(detail: RestErrorDetail | string): string | undefined {
  if (typeof detail === "string") return str(detail);
  const message = str(detail.message);
  if (message) return message;
  const subject = [str(detail.resource), str(detail.field)].filter(Boolean).join(".");
  const code = str(detail.code);
  if (code) return subject ? `${subject} ${code}` : code;
  return subject ? `${subject} invalid` : undefined;
}

/**
 * A human readable description of a REST error response's body.
 *
 * eg: `Validation Failed: A pull request already exists for acme:doup/cargo/serde.`
 */
export function restErrorMessage(body: unknown): string {
  if (typeof body === "object" && body !== null && typeof (body as { message?: unknown }).message === "string") {
    const { message, errors } = body as { message: string; errors?: unknown };
    const details = Array.isArray(errors) ? errors.map(describeDetail).filter((d) => d !== undefined) : [];
    return details.length === 0 ? message : `${message}: ${details.join("; ")}`;
  }
  const text = (typeof body === "string" ? body : "").trim();
  if (text === "") return "no error message";
  const chars = Array.from(text);
  return chars.length > 200 ? `${chars.slice(0, 200).join("")}...` : text;
}

/** Turns whatever octokit threw into the error reported to the host, leaving errors already meant for it alone. */
export function toGuestError(error: unknown): Error {
  if (error instanceof RequestError) {
    const { method, url } = error.request;
    if (!error.response) {
      return guestError(ErrorCode.Http, [`${method} ${url} failed`, error.message]);
    }
    const code = error.status === 404 ? ErrorCode.NotFound : ErrorCode.Http;
    return guestError(code, [`${method} ${url} returned ${error.status}`, restErrorMessage(error.response.data)]);
  }
  if (isGraphqlResponseError(error)) return graphqlFailure(error.errors);
  return error instanceof Error ? error : new Error(String(error));
}

function graphqlFailure(errors: GraphqlError[]): Error {
  const allNotFound = errors.length > 0 && errors.every((e) => e.type === "NOT_FOUND");
  return guestError(allNotFound ? ErrorCode.NotFound : ErrorCode.Http, errors.map((e) => e.message));
}

/** What `octokit.graphql` is called with, so tests (& anything else) can stand in for octokit. */
export type GraphqlFn = <T = unknown>(query: string, variables: Record<string, unknown>) => Promise<T>;

/**
 * Sends a GraphQL query & returns its `data`. The `errors` that `tolerate` accepts (eg: one aliased field not being
 * found) are returned alongside the `data`, rather than failing the request. Any other error fails it.
 */
export async function graphql(
  call: GraphqlFn,
  query: string,
  variables: Record<string, unknown>,
  tolerate: (error: GraphqlError) => boolean = () => false,
): Promise<{ data: unknown; tolerated: GraphqlError[] }> {
  try {
    return { data: await call(query, variables), tolerated: [] };
  } catch (e) {
    if (!isGraphqlResponseError(e)) throw toGuestError(e);
    const tolerated = e.errors.filter(tolerate);
    const fatal = e.errors.filter((err) => !tolerate(err));
    if (fatal.length > 0) throw graphqlFailure(fatal);
    if (e.data === null || e.data === undefined) fail(ErrorCode.InvalidResponse, "GraphQL response has no data");
    return { data: e.data, tolerated };
  }
}
