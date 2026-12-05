import { ErrorCode } from "@doup/plugin-ecosystem";
import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { fail } from "./errors.ts";

/** npm's public registry, a dependency from it has a `registry` of null. */
export const DEFAULT_REGISTRY = "https://registry.npmjs.org/";

/** Env vars that Bun reads registry config from, on top of `.npmrc` & `bunfig.toml`. */
const ENV_REGISTRY = ["BUN_CONFIG_REGISTRY", "NPM_CONFIG_REGISTRY"];
const ENV_TOKEN = ["BUN_CONFIG_TOKEN", "NPM_CONFIG_TOKEN"];

export interface Registry {
  /** Always ends with a `/`. */
  url: string;
  /** The `Authorization` header sent to it, if any. Holds a placeholder rather than a secret behind doup's proxy. */
  authorization: string | null;
}

type Env = Record<string, string | undefined>;

/** Adds the trailing slash that registry URLs are joined with. */
export function normalizeUrl(url: string): string {
  return url.endsWith("/") ? url : `${url}/`;
}

/** The `registry` of a dependency from `url`, null for npm's public registry. */
export function registryKey(url: string): string | null {
  const normalized = normalizeUrl(url);
  return normalized === DEFAULT_REGISTRY ? null : normalized;
}

/** The scope of a package name, eg: `@acme` for `@acme/widgets`, null when unscoped. */
export function scopeOf(name: string): string | null {
  return name.startsWith("@") && name.includes("/") ? name.slice(0, name.indexOf("/")) : null;
}

/**
 * The registries of a Bun project, read the way Bun does from the `.npmrc` & then `bunfig.toml` beside its root
 * `package.json`, then `BUN_CONFIG_REGISTRY`/`NPM_CONFIG_REGISTRY` & `BUN_CONFIG_TOKEN`/`NPM_CONFIG_TOKEN`. The user
 * level config is never read, it belongs to the plugin's container rather than the workspace.
 */
export class Registries {
  #default: Registry = { url: DEFAULT_REGISTRY, authorization: null };
  readonly #scopes = new Map<string, Registry>();
  /** Authorization by npm's "nerf dart" of a registry URL, eg: `//registry.example.com/npm/`. */
  readonly #credentials = new Map<string, { token?: string; auth?: string; username?: string; password?: string }>();
  /** The env vars that the config refers to, which the containers that run bun need too. */
  readonly envNames = new Set<string>();

  /** The registry that the package `name` is installed from. */
  registryFor(name: string): Registry {
    const scope = scopeOf(name);
    const registry = (scope && this.#scopes.get(scope)) || this.#default;
    return { url: registry.url, authorization: registry.authorization ?? this.authorizationFor(registry.url) };
  }

  /** The `.npmrc` credentials of `url`, matched like npm: by host & path, dropping a path segment at a time. */
  authorizationFor(url: string): string | null {
    let nerf = nerfDart(url);
    while (nerf !== null) {
      const credentials = this.#credentials.get(nerf);
      if (credentials) {
        if (credentials.token) return `Bearer ${credentials.token}`;
        if (credentials.auth) return `Basic ${credentials.auth}`;
        if (credentials.username && credentials.password !== undefined) {
          return basic(credentials.username, Buffer.from(credentials.password, "base64").toString("utf8"));
        }
      }
      nerf = parentNerf(nerf);
    }
    return null;
  }

  /** The env vars the containers that run bun need, so that bun sees the same config. */
  forwardedEnv(env: Env): [string, string][] {
    const names = [...this.envNames, ...ENV_REGISTRY, ...ENV_TOKEN];
    return [...new Set(names)].flatMap((name) =>
      env[name] === undefined ? [] : [[name, env[name]!] as [string, string]]
    );
  }

  /** Reads the config of the project at `dir`, relative to the workspace at `root`. */
  static async load(root: string, dir: string, env: Env): Promise<Registries> {
    const registries = new Registries();
    const npmrc = await readOptional(root, posix.join(dir, ".npmrc"));
    if (npmrc !== null) registries.#applyNpmrc(npmrc, env);
    const bunfigPath = posix.join(dir, "bunfig.toml");
    const bunfig = await readOptional(root, bunfigPath);
    if (bunfig !== null) registries.#applyBunfig(bunfigPath, bunfig, env);
    registries.#applyEnv(env);
    return registries;
  }

  #applyNpmrc(text: string, env: Env) {
    for (const [key, raw] of npmrcEntries(text)) {
      const value = this.#interpolate(raw, env, /\$\{([^}?]+)(\?)?\}/g);
      if (key === "registry") this.#default = registry(value);
      else if (/^@[^:]+:registry$/.test(key)) this.#scopes.set(key.slice(0, key.indexOf(":")), registry(value));
      else if (key.startsWith("//")) {
        const at = key.lastIndexOf(":");
        const nerf = normalizeUrl(key.slice(0, at));
        const credentials = this.#credentials.get(nerf) ?? {};
        const option = key.slice(at + 1);
        if (option === "_authToken") credentials.token = value;
        else if (option === "_auth") credentials.auth = value;
        else if (option === "username") credentials.username = value;
        else if (option === "_password") credentials.password = value;
        else continue;
        this.#credentials.set(nerf, credentials);
      }
    }
  }

  #applyBunfig(path: string, text: string, env: Env) {
    let parsed: unknown;
    try {
      parsed = Bun.TOML.parse(text);
    } catch (e) {
      fail(ErrorCode.InvalidWorkspace, `failed to parse ${path}`, e instanceof Error ? e.message : String(e));
    }
    const install = (parsed as { install?: unknown }).install;
    if (typeof install !== "object" || install === null) return;
    const { registry: main, scopes } = install as { registry?: unknown; scopes?: unknown };
    const pattern = /\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g;
    const parse = (value: unknown) => this.#bunfigRegistry(value, (v) => this.#interpolate(v, env, pattern));
    const parsedMain = parse(main);
    if (parsedMain) this.#default = parsedMain;
    if (typeof scopes === "object" && scopes !== null) {
      for (const [scope, value] of Object.entries(scopes)) {
        const parsedScope = parse(value);
        if (parsedScope) this.#scopes.set(scope.startsWith("@") ? scope : `@${scope}`, parsedScope);
      }
    }
  }

  /** A registry of `bunfig.toml`, either a URL or `{ url, token, username, password }`. */
  #bunfigRegistry(value: unknown, interpolate: (value: string) => string): Registry | null {
    if (typeof value === "string") return registry(interpolate(value));
    if (typeof value !== "object" || value === null) return null;
    const { url, token, username, password } = value as Record<string, unknown>;
    if (typeof url !== "string") return null;
    const parsed = registry(interpolate(url));
    if (typeof token === "string") return { ...parsed, authorization: `Bearer ${interpolate(token)}` };
    if (typeof username === "string" && typeof password === "string") {
      return { ...parsed, authorization: basic(interpolate(username), interpolate(password)) };
    }
    return parsed;
  }

  #applyEnv(env: Env) {
    const url = ENV_REGISTRY.map((name) => env[name]).find((value) => value);
    if (url) this.#default = registry(url);
    const token = ENV_TOKEN.map((name) => env[name]).find((value) => value);
    if (token) this.#default = { ...this.#default, authorization: `Bearer ${token}` };
  }

  /** Replaces env var references, an unset one is kept as written, unless it is optional (`${NAME?}`). */
  #interpolate(value: string, env: Env, pattern: RegExp): string {
    return value.replace(pattern, (whole, name: string, optional?: string) => {
      this.envNames.add(name);
      return env[name] ?? (optional ? "" : whole);
    });
  }
}

/** A registry URL, with any credentials it holds (eg: `https://user:pass@host/`) moved to its `authorization`. */
function registry(value: string): Registry {
  try {
    const url = new URL(value);
    if (url.username === "" && url.password === "") return { url: normalizeUrl(value), authorization: null };
    const authorization = basic(decodeURIComponent(url.username), decodeURIComponent(url.password));
    url.username = "";
    url.password = "";
    return { url: normalizeUrl(url.toString()), authorization };
  } catch {
    return { url: normalizeUrl(value), authorization: null };
  }
}

function basic(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;
}

/** npm's "nerf dart" of a URL: without its scheme, query or fragment, eg: `//registry.example.com/npm/`. */
function nerfDart(url: string): string | null {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname.endsWith("/") ? parsed.pathname : parsed.pathname.replace(/[^/]*$/, "");
    return `//${parsed.host}${path}`;
  } catch {
    return null;
  }
}

/** The nerf dart one path segment up, null once only the host is left. */
function parentNerf(nerf: string): string | null {
  const path = nerf.slice(2 + nerf.slice(2).indexOf("/"));
  if (path === "/") return null;
  return nerf.slice(0, nerf.length - path.length) + path.replace(/[^/]+\/$/, "");
}

/** The `key=value` lines of an `.npmrc`, an unquoted value ends at the first unescaped `;` or `#`. */
function* npmrcEntries(text: string): Generator<[string, string]> {
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#") || trimmed.startsWith(";")) continue;
    const eq = trimmed.indexOf("=");
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    let value = trimmed.slice(eq + 1).trim();
    const quoted = /^(["'])(.*)\1$/.exec(value);
    if (quoted) value = quoted[2]!;
    else {
      const end = value.search(/(?<!\\)[;#]/);
      if (end >= 0) value = value.slice(0, end).trim();
      value = value.replace(/\\([;#])/g, "$1");
    }
    yield [key, value];
  }
}

async function readOptional(root: string, path: string): Promise<string | null> {
  try {
    return await readFile(join(root, path), "utf8");
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return null;
    return fail(ErrorCode.Io, `failed to read ${path}`, e instanceof Error ? e.message : String(e));
  }
}
