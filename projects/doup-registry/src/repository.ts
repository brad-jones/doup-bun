import { RegistryError } from "./errors.ts";

/** Docker Hub, as image references & docker's config name it. */
export const DOCKER_HUB = "docker.io";

/** An image repository, split into the registry it's on & its name there. */
export interface Repository {
  /** As credentials are looked up by, eg: `ghcr.io`, `localhost:5000` or `docker.io`. */
  registry: string;
  /** The repository's path on the registry, eg: `brad-jones/doup-bun/ecosystem-bun` or `library/alpine`. */
  name: string;
}

const COMPONENT = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;

/**
 * Splits an image repository (no tag or digest) like docker does: the first component is the registry when it has a
 * `.` or `:`, or is `localhost`, otherwise the image is on Docker Hub, where single component names are in `library/`.
 */
export function parseRepository(repository: string): Repository {
  const parts = repository.split("/");
  const first = parts[0]!;
  const hasRegistry = parts.length > 1 && (first.includes(".") || first.includes(":") || first === "localhost");
  let registry = hasRegistry ? parts.shift()! : DOCKER_HUB;
  if (registry === "index.docker.io" || registry === "registry-1.docker.io") registry = DOCKER_HUB;
  if (registry === DOCKER_HUB && parts.length === 1) parts.unshift("library");
  if (parts.length === 0 || !parts.every((part) => COMPONENT.test(part))) {
    throw new RegistryError({ kind: "invalidRepository", repository });
  }
  return { registry, name: parts.join("/") };
}

/** The host the registry's API is served from, Docker Hub's isn't `docker.io`. */
export function apiHost(registry: string): string {
  return registry === DOCKER_HUB ? "registry-1.docker.io" : registry;
}

/** Registries docker talks plain HTTP to by default: those on the loopback interface. */
export function isLoopback(registry: string): boolean {
  const host = registry.replace(/:\d+$/, "").replace(/^\[(.*)\]$/, "$1");
  return host === "localhost" || host === "::1" || /^127\.\d+\.\d+\.\d+$/.test(host);
}
