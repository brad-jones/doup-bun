import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { RegistryError } from "./errors.ts";
import { DOCKER_HUB } from "./repository.ts";

/** How to authenticate to a registry. */
export type Credentials =
  /** A username & password (or token), sent as basic auth, or exchanged for a bearer token. */
  | { username: string; password: string }
  /** An OAuth2 refresh token, exchanged for a bearer token, eg: what `docker login` stores for Azure. */
  | { identityToken: string };

/** Finds the credentials for a registry, eg: `ghcr.io` or `docker.io`, `null` to pull anonymously. */
export type CredentialsProvider = (registry: string) => Promise<Credentials | null>;

export interface DockerConfigOptions {
  /** The dir of `config.json`, defaults to `$DOCKER_CONFIG`, then `~/.docker`. */
  dir?: string;
  /** The env, for `DOCKER_CONFIG` & `PATH` (to find credential helpers), defaults to the process's. */
  env?: Record<string, string | undefined>;
}

interface DockerConfig {
  auths?: Record<string, { auth?: string; username?: string; password?: string; identitytoken?: string }>;
  credsStore?: string;
  credHelpers?: Record<string, string>;
}

/** The keys docker's config may name a registry by, eg: Docker Hub's legacy `https://index.docker.io/v1/`. */
function keys(registry: string): string[] {
  if (registry === DOCKER_HUB) {
    return ["https://index.docker.io/v1/", "index.docker.io", "docker.io", "registry-1.docker.io"];
  }
  return [registry, `https://${registry}`, `http://${registry}`, `https://${registry}/v1/`];
}

/**
 * Credentials as `docker login` stores them, in the docker config's `credHelpers`, `credsStore` or `auths`, in that
 * order, like docker itself. A registry it has none for is pulled from anonymously.
 */
export function dockerConfigCredentials(options: DockerConfigOptions = {}): CredentialsProvider {
  const env = options.env ?? process.env;
  const dir = options.dir ?? env.DOCKER_CONFIG ?? join(homedir(), ".docker");
  let config: Promise<DockerConfig> | null = null;
  const load = () =>
    config ??= readFile(join(dir, "config.json"), "utf8").then(
      (text) => JSON.parse(text) as DockerConfig,
      (e: NodeJS.ErrnoException) => {
        if (e.code === "ENOENT") return {};
        throw e;
      },
    );

  return async (registry) => {
    let docker: DockerConfig;
    try {
      docker = await load();
    } catch (cause) {
      throw new RegistryError(
        { kind: "credentials", registry, reason: `can't read the docker config in ${dir}` },
        { cause },
      );
    }
    const helper = keys(registry).map((key) => docker.credHelpers?.[key]).find((h) => h !== undefined) ??
      docker.credsStore;
    if (helper !== undefined && helper !== "") {
      const fromHelper = await credentialHelper(helper, registry, env);
      if (fromHelper !== null) return fromHelper;
    }
    const auth = keys(registry).map((key) => docker.auths?.[key]).find((a) => a !== undefined);
    if (auth === undefined) return null;
    if (auth.identitytoken) return { identityToken: auth.identitytoken };
    if (auth.username !== undefined && auth.password !== undefined) {
      return { username: auth.username, password: auth.password };
    }
    if (auth.auth) {
      const decoded = Buffer.from(auth.auth, "base64").toString("utf8");
      const colon = decoded.indexOf(":");
      if (colon !== -1) return { username: decoded.slice(0, colon), password: decoded.slice(colon + 1) };
    }
    return null;
  };
}

/** Asks `docker-credential-<helper>` for the credentials of `registry`, `null` when it has none. */
async function credentialHelper(
  helper: string,
  registry: string,
  env: Record<string, string | undefined>,
): Promise<Credentials | null> {
  const fail = (reason: string, cause?: unknown) =>
    new RegistryError({ kind: "credentials", registry, reason: `docker-credential-${helper}: ${reason}` }, { cause });
  // Docker Hub is stored under its legacy URL, everything else under its host.
  const server = registry === DOCKER_HUB ? "https://index.docker.io/v1/" : registry;
  let child;
  try {
    child = Bun.spawn([`docker-credential-${helper}`, "get"], {
      env,
      stdin: new Blob([server]),
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (cause) {
    throw fail("is not installed", cause);
  }
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) {
    if (/credentials not found/i.test(stdout + stderr)) return null;
    throw fail(`exited with code ${code}`);
  }
  let parsed: { Username?: unknown; Secret?: unknown };
  try {
    parsed = JSON.parse(stdout);
  } catch (cause) {
    throw fail("printed invalid JSON", cause);
  }
  const { Username, Secret } = parsed;
  if (typeof Username !== "string" || typeof Secret !== "string") throw fail("printed no Username & Secret");
  return Username === "<token>" ? { identityToken: Secret } : { username: Username, password: Secret };
}
