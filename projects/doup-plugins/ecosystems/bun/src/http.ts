import { ErrorCode } from "@doup/plugin-ecosystem";
import pkg from "../package.json" with { type: "json" };
import { fail } from "./errors.ts";

/** What requests are sent with, so tests can stand in for the network. */
export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const USER_AGENT = `doup-ecosystem-bun/${pkg.version}`;

export interface HttpResponse {
  status: number;
  body: string;
}

/**
 * Sends a GET request. An unsuccessful status is not an error, only a failure to get a response is. Requests reach the
 * network through doup's proxy without knowing it, as Bun's `fetch` honours `HTTPS_PROXY` & `NODE_EXTRA_CA_CERTS`.
 */
export async function get(fetch: Fetch, url: string, headers: Record<string, string> = {}): Promise<HttpResponse> {
  try {
    const response = await fetch(url, { headers: { "User-Agent": USER_AGENT, ...headers } });
    return { status: response.status, body: await response.text() };
  } catch (e) {
    return fail(ErrorCode.Http, `GET ${url} failed`, e instanceof Error ? e.message : String(e));
  }
}

/** The body of a successful response, a 404 is `notFound` & any other unsuccessful status `http`. */
export function success(response: HttpResponse, url: string): string {
  if (response.status >= 200 && response.status < 300) return response.body;
  return fail(response.status === 404 ? ErrorCode.NotFound : ErrorCode.Http, `GET ${url} returned ${response.status}`);
}

/** Parses a JSON body, failing with `invalidResponse`. */
export function json(body: string, what: string): unknown {
  try {
    return JSON.parse(body);
  } catch (e) {
    return fail(ErrorCode.InvalidResponse, `invalid ${what} response`, e instanceof Error ? e.message : String(e));
  }
}
