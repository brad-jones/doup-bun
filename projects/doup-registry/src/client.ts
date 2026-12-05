import { createHash } from "node:crypto";
import { type CredentialsProvider, dockerConfigCredentials } from "./credentials.ts";
import { RegistryError } from "./errors.ts";
import { apiHost, isLoopback, parseRepository, type Repository } from "./repository.ts";

/** Every kind of manifest an image tag may point at, single or multi-platform, OCI or docker. */
const MANIFEST_TYPES = [
  "application/vnd.oci.image.index.v1+json",
  "application/vnd.docker.distribution.manifest.list.v2+json",
  "application/vnd.oci.image.manifest.v1+json",
  "application/vnd.docker.distribution.manifest.v2+json",
].join(", ");

/** Tags asked for per page, registries may return fewer. */
const PAGE_SIZE = 1000;

export interface RegistryClientOptions {
  /** Finds the credentials for a registry, defaults to the docker config's, see `dockerConfigCredentials`. */
  credentials?: CredentialsProvider;
  /** Whether to talk plain HTTP to `registry`, defaults to only those on the loopback interface, like docker. */
  plainHttp?: (registry: string) => boolean;
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch;
}

/** A `WWW-Authenticate` challenge, eg: `Bearer realm="https://ghcr.io/token",service="ghcr.io"`. */
interface Challenge {
  scheme: string;
  params: Record<string, string>;
}

function parseChallenge(header: string | null): Challenge | null {
  if (header === null) return null;
  const match = /^\s*(\S+)\s*(.*)$/.exec(header);
  if (!match) return null;
  const params: Record<string, string> = {};
  for (const [, key, quoted, bare] of match[2]!.matchAll(/([a-zA-Z_]+)=(?:"((?:[^"\\]|\\.)*)"|([^,\s]*))/g)) {
    params[key!.toLowerCase()] = quoted?.replace(/\\(.)/g, "$1") ?? bare ?? "";
  }
  return { scheme: match[1]!.toLowerCase(), params };
}

const basic = (username: string, password: string) =>
  `Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`;

/**
 * A minimal client for the OCI distribution API (`/v2/`), enough to lock images: list a repository's tags & resolve a
 * tag to its digest. It authenticates like docker: anonymously unless the registry asks, then with the credentials
 * found for it, exchanging them for a bearer token when the registry wants one.
 *
 * Repositories are image references without a tag or digest, eg: `ghcr.io/brad-jones/doup-bun/ecosystem-bun` or `alpine`
 * (ie: `docker.io/library/alpine`).
 */
export class RegistryClient {
  readonly #credentials: CredentialsProvider;
  readonly #plainHttp: (registry: string) => boolean;
  readonly #fetch: typeof fetch;
  /** Bearer tokens, by registry & scope. */
  readonly #tokens = new Map<string, Promise<string>>();

  constructor(options: RegistryClientOptions = {}) {
    this.#credentials = options.credentials ?? dockerConfigCredentials();
    this.#plainHttp = options.plainHttp ?? isLoopback;
    this.#fetch = options.fetch ?? fetch;
  }

  /** Every tag of `repository`, in the order the registry lists them. */
  async listTags(repository: string): Promise<string[]> {
    const repo = parseRepository(repository);
    const tags: string[] = [];
    let path: string | null = `/v2/${repo.name}/tags/list?n=${PAGE_SIZE}`;
    while (path !== null) {
      const res = await this.#request(repo, "GET", path, {}, repository, null);
      const url = res.url;
      let body: { tags?: unknown };
      try {
        body = await res.json() as { tags?: unknown };
      } catch (cause) {
        throw new RegistryError({ kind: "invalidResponse", url, reason: "the body isn't JSON" }, { cause });
      }
      if (body.tags !== null && body.tags !== undefined) {
        if (!Array.isArray(body.tags) || !body.tags.every((tag) => typeof tag === "string")) {
          throw new RegistryError({ kind: "invalidResponse", url, reason: "tags isn't a list of strings" });
        }
        tags.push(...body.tags);
      }
      path = nextPage(res.headers.get("link"), url);
    }
    return tags;
  }

  /**
   * The digest of the manifest `reference` (a tag or digest) points at, eg: `sha256:<hex>`. For a multi-platform image
   * that's its index, so it is the same digest docker pins `image@digest` to. Fails with `notFound` when there is none.
   */
  async resolveDigest(repository: string, reference: string): Promise<string> {
    const repo = parseRepository(repository);
    const path = `/v2/${repo.name}/manifests/${reference}`;
    const headers = { Accept: MANIFEST_TYPES };
    const head = await this.#request(repo, "HEAD", path, headers, repository, reference);
    const digest = head.headers.get("docker-content-digest");
    if (digest) return digest;
    // Not every registry says on a HEAD, so hash the manifest itself.
    const res = await this.#request(repo, "GET", path, headers, repository, reference);
    const body = new Uint8Array(await res.arrayBuffer());
    return res.headers.get("docker-content-digest") ?? `sha256:${createHash("sha256").update(body).digest("hex")}`;
  }

  /** Whether `repository` has the manifest `digest`. */
  async hasManifest(repository: string, digest: string): Promise<boolean> {
    const repo = parseRepository(repository);
    try {
      const headers = { Accept: MANIFEST_TYPES };
      await this.#request(repo, "HEAD", `/v2/${repo.name}/manifests/${digest}`, headers, repository, digest);
      return true;
    } catch (e) {
      if (e instanceof RegistryError && e.is("notFound")) return false;
      throw e;
    }
  }

  /** Makes a request, authenticating as the registry asks, & fails unless it succeeds. */
  async #request(
    repo: Repository,
    method: string,
    path: string,
    headers: Record<string, string>,
    repository: string,
    reference: string | null,
  ): Promise<Response> {
    const scheme = this.#plainHttp(repo.registry) ? "http" : "https";
    const url = path.startsWith("http") ? path : `${scheme}://${apiHost(repo.registry)}${path}`;
    const scope = `repository:${repo.name}:pull`;
    const tokenKey = `${repo.registry} ${scope}`;

    const send = async (authorization: string | null) => {
      try {
        return await this.#fetch(url, {
          method,
          headers: authorization === null ? headers : { ...headers, Authorization: authorization },
          redirect: "follow",
        });
      } catch (cause) {
        throw new RegistryError({ kind: "network", url, reason: (cause as Error).message }, { cause });
      }
    };

    const cached = this.#tokens.get(tokenKey);
    let res = await send(cached ? `Bearer ${await cached.catch(() => "")}` : null);
    if (res.status === 401) {
      const challenge = parseChallenge(res.headers.get("www-authenticate"));
      const authorization = await this.#authorize(repo, scope, tokenKey, challenge, repository);
      if (authorization !== null) res = await send(authorization);
    }

    if (res.ok) return res;
    if (res.status === 401 || res.status === 403) {
      throw new RegistryError({ kind: "unauthorized", registry: repo.registry, repository });
    }
    if (res.status === 404) throw new RegistryError({ kind: "notFound", repository, reference });
    throw new RegistryError({ kind: "http", url, status: res.status });
  }

  /** The `Authorization` that answers `challenge`, `null` when there's no way to answer it. */
  async #authorize(
    repo: Repository,
    scope: string,
    tokenKey: string,
    challenge: Challenge | null,
    repository: string,
  ): Promise<string | null> {
    if (challenge === null) return null;
    const credentials = await this.#credentials(repo.registry);
    if (challenge.scheme === "basic") {
      return credentials !== null && "username" in credentials
        ? basic(credentials.username, credentials.password)
        : null;
    }
    if (challenge.scheme !== "bearer" || !challenge.params.realm) return null;

    const token = this.#token(challenge.params, scope, credentials, repo, repository);
    this.#tokens.set(tokenKey, token);
    try {
      return `Bearer ${await token}`;
    } catch (e) {
      this.#tokens.delete(tokenKey);
      throw e;
    }
  }

  /** Fetches a bearer token from the challenge's `realm`, see https://distribution.github.io/distribution/spec/auth/. */
  async #token(
    params: Record<string, string>,
    scope: string,
    credentials: Awaited<ReturnType<CredentialsProvider>>,
    repo: Repository,
    repository: string,
  ): Promise<string> {
    const realm = params.realm!;
    let res: Response;
    try {
      if (credentials !== null && "identityToken" in credentials) {
        const form = new URLSearchParams({
          grant_type: "refresh_token",
          refresh_token: credentials.identityToken,
          service: params.service ?? "",
          scope,
          client_id: "doup",
        });
        res = await this.#fetch(realm, { method: "POST", body: form });
      } else {
        const url = new URL(realm);
        if (params.service) url.searchParams.set("service", params.service);
        url.searchParams.set("scope", scope);
        const headers: Record<string, string> = credentials === null
          ? {}
          : { Authorization: basic(credentials.username, credentials.password) };
        res = await this.#fetch(url, { headers });
      }
    } catch (cause) {
      throw new RegistryError({ kind: "network", url: realm, reason: (cause as Error).message }, { cause });
    }
    if (res.status === 401 || res.status === 403) {
      throw new RegistryError({ kind: "unauthorized", registry: repo.registry, repository });
    }
    if (!res.ok) throw new RegistryError({ kind: "http", url: realm, status: res.status });
    let body: { token?: unknown; access_token?: unknown };
    try {
      body = await res.json() as typeof body;
    } catch (cause) {
      throw new RegistryError({ kind: "invalidResponse", url: realm, reason: "the body isn't JSON" }, { cause });
    }
    const token = body.token ?? body.access_token;
    if (typeof token !== "string" || token === "") {
      throw new RegistryError({ kind: "invalidResponse", url: realm, reason: "it has no token" });
    }
    return token;
  }
}

/** The URL of the next page of a paginated list, from its `Link` header, eg: `</v2/x/tags/list?last=b>; rel="next"`. */
function nextPage(link: string | null, base: string): string | null {
  if (link === null) return null;
  for (const part of link.split(",")) {
    const match = /<([^>]+)>\s*;(.*)$/.exec(part.trim());
    if (match && /rel="?next"?/.test(match[2]!)) return new URL(match[1]!, base).href;
  }
  return null;
}
