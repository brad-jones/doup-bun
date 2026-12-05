import { type Fetch, get, json, success } from "./http.ts";
import { type Packument, parsePackument } from "./lookup.ts";
import type { Registry } from "./registry.ts";

/** Asks for the abbreviated packument, which is all lookups need & far smaller, falling back to the full one. */
const ABBREVIATED = "application/vnd.npm.install-v1+json; q=1.0, application/json; q=0.8, */*";

/** The URL of a package on `registry`, a scoped name's `/` is escaped, eg: `@types%2fnode`. */
export function packageUrl(registry: Registry, name: string): string {
  return `${registry.url}${name.replace("/", "%2f")}`;
}

function headers(registry: Registry, accept: string): Record<string, string> {
  return { Accept: accept, ...(registry.authorization ? { Authorization: registry.authorization } : {}) };
}

/** Every version of the package `name` on `registry`. */
export async function fetchPackument(fetch: Fetch, registry: Registry, name: string): Promise<Packument> {
  const url = packageUrl(registry, name);
  const body = success(await get(fetch, url, headers(registry, ABBREVIATED)), url);
  return parsePackument(json(body, `registry ${name}`), name);
}

/** The full `package.json` that `name@version` was published with. */
export async function fetchVersion(fetch: Fetch, registry: Registry, name: string, version: string): Promise<unknown> {
  const url = `${packageUrl(registry, name)}/${version}`;
  const body = success(await get(fetch, url, headers(registry, "application/json")), url);
  return json(body, `registry ${name}@${version}`);
}
