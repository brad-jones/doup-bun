import { ErrorCode, guestError } from "@doup/plugin-ecosystem";
import type { z } from "zod";

export type Code = (typeof ErrorCode)[keyof typeof ErrorCode];

/** A failure the host is told about, `causes` outermost first. Tokens are never included. */
export function fail(code: Code, ...causes: string[]): never {
  throw guestError(code, causes);
}

/** The code of an error thrown by `fail` (or the SDK), null for any other error. */
function codeOf(error: unknown): Code | null {
  const code = (error as { code?: unknown } | null)?.code;
  return Object.values(ErrorCode).includes(code as Code) ? code as Code : null;
}

/** The causes of an error thrown by `fail`, or the message of any other error. */
function causesOf(error: unknown): string[] {
  const causes = (error as { data?: { causes?: unknown } } | null)?.data?.causes;
  if (codeOf(error) !== null && Array.isArray(causes)) return causes.map(String);
  return [error instanceof Error ? error.message : String(error)];
}

/**
 * Runs `fn`, prefixing `context` to the causes of whatever it fails with, eg: `failed to update bun.lock`. The code of
 * an error thrown by `fail` is kept, anything else is `other`.
 */
export async function withContext<T>(context: string, fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    return fail(codeOf(e) ?? ErrorCode.Other, context, ...causesOf(e));
  }
}

/** Parses `value` with `schema`, failing with `invalidResponse` when a response isn't what was expected. */
export function parseResponse<S extends z.ZodType>(schema: S, value: unknown, what: string): z.output<S> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  return fail(
    ErrorCode.InvalidResponse,
    `invalid ${what} response`,
    ...parsed.error.issues.map((i) => `${i.path.join(".") || "<response>"}: ${i.message}`),
  );
}
