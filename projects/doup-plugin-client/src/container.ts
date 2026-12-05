import type { RunOutput, RunRequest } from "@doup/plugin-ecosystem";
import {
  type OidcCredential,
  OidcCredential as OidcCredentialSchema,
  parseRules,
  type SessionSecret,
  SessionSecret as SessionSecretSchema,
} from "@doup/proxy";
import Docker from "dockerode";
import { randomBytes } from "node:crypto";
import { isAbsolute, posix } from "node:path";
import * as rpc from "vscode-jsonrpc/node";
import { ensureImage, LABELS, type Mount, MountPermission, runAttached, tar } from "./docker.ts";
import { ErrorCode, issues, PluginError } from "./errors.ts";
import { pluginStderr } from "./plugin-stderr.ts";
import { CA_CERT_PATH, DoupProxy, PROXY_ENV } from "./proxy.ts";
import { CACHE_DIR, ContainerRunner } from "./runner.ts";

/** Where a plugin is spoken to, either in a container that is spawned or over streams that are given. */
export type PluginTransport = {
  reader: rpc.MessageReader;
  writer: rpc.MessageWriter;
  /** Called once the connection is closed, to stop whatever is on the other end. */
  dispose?: () => Promise<void>;
  /** Runs a container for the plugin, ie: serves `host.run`, which fails without it. */
  run?: (request: RunRequest) => Promise<RunOutput>;
};

export { type Mount, MountPermission } from "./docker.ts";

/**
 * Network access for a plugin, which it only ever gets through the proxy.
 *
 * `allow` & `deny` hold hosts (`example.com`, `*.example.com` for its
 * subdomains), IP addresses & CIDR ranges, each optionally limited to a port
 * (`example.com:8443`, `[::1]:8080`). Addresses that are not public (loopback,
 * private, link-local, ...) are only reachable when allowed by IP/CIDR or by a
 * host without a wildcard.
 */
export interface NetworkOptions {
  /** A proxy to share with other plugins, defaults to starting one just for this plugin. */
  proxy?: DoupProxy;
  /** Defaults to every public address. */
  allow?: string[];
  /** Always wins over `allow`. */
  deny?: string[];
  /** Whether the plugin's requests may be answered from & stored in the proxy's cache, defaults to true. */
  cache?: boolean;
}

/**
 * A secret the plugin may use but never sees. Its environment variable holds a
 * placeholder, which the proxy replaces in the headers of requests to the
 * secret's hosts, also where they are base64 encoded, eg: `Basic` auth. A
 * request carrying the placeholder anywhere else is blocked.
 *
 * A string is sent only to the hosts in `NetworkOptions.allow`. An OIDC secret
 * is minted by the proxy on first use & renewed before it expires.
 */
export type Secret =
  | string
  | { value: string; hosts: string[] }
  | { oidc: OidcCredential; hosts: string[] };

export interface PluginContainerOptions {
  /** The OCI reference of the plugin's image, eg: `ghcr.io/brad-jones/doup-bun/ecosystem-bun:0.1.0`. */
  image: string;
  /** What to make available in the container, eg: the workspace at `/workspace`. */
  mounts?: Mount[];
  /** The working directory of the plugin, defaults to the image's. */
  workingDir?: string;
  /** Environment variables to set in the container, on top of the image's own. */
  env?: Record<string, string>;
  /** The user (uid[:gid]) to run the plugin as, defaults to the image's. */
  user?: string;
  /** Defaults to the daemon found through `DOCKER_HOST` or the standard socket. */
  docker?: Docker;
  /** Omitted, the plugin has no network access whatsoever. */
  network?: NetworkOptions;
  /** By the name of the environment variable that holds its placeholder, requires `network`. */
  secrets?: Record<string, Secret>;
  /**
   * Secrets whose placeholders were minted by the caller, eg: by `@doup/config`'s `resolvePlugin`, which has already
   * put them wherever the plugin reads them from (eg: `env`). They are given to the proxy's session as they are &,
   * unlike `secrets`, are not added to the container's env. Requires `network`.
   */
  sessionSecrets?: SessionSecret[];
  /**
   * An existing docker volume to mount at `/container-cache` in the containers the plugin runs with `host.run`, eg: to
   * share a cache between several containers of the same plugin. It is left alone when the plugin is disposed.
   * Defaults to a fresh volume, removed with the plugin.
   */
  cacheVolume?: string;
}

const validName = (name: string) => name !== "" && !name.includes("=");

// A relative host path would otherwise be taken by docker to be the name of a volume.
function validateOptions(
  { mounts = [], env = {}, network, secrets = {}, sessionSecrets = [] }: PluginContainerOptions,
) {
  const causes: string[] = [];
  const targets = new Set<string>();
  for (const name of Object.keys(env)) {
    if (!validName(name)) causes.push(`env.${name}: must be a non-empty name without "="`);
    if (network && name in PROXY_ENV) causes.push(`env.${name}: is set by doup when network access is given`);
  }
  for (const [i, { hostPath, containerPath, permissions }] of mounts.entries()) {
    if (!isAbsolute(hostPath)) causes.push(`mounts.${i}.hostPath: must be an absolute path`);
    if (!posix.isAbsolute(containerPath)) causes.push(`mounts.${i}.containerPath: must be an absolute path`);
    if (!Object.values(MountPermission).includes(permissions)) {
      causes.push(`mounts.${i}.permissions: must be one of ${Object.values(MountPermission).join(", ")}`);
    }
    const target = posix.resolve(containerPath);
    if (target === CACHE_DIR) causes.push(`mounts.${i}.containerPath: ${CACHE_DIR} is reserved for host.run`);
    if (targets.has(target)) causes.push(`mounts.${i}.containerPath: ${containerPath} is mounted more than once`);
    targets.add(target);
  }
  for (const list of ["allow", "deny"] as const) {
    for (const error of parseRules(network?.[list] ?? []).errors) causes.push(`network.${list}: ${error}`);
  }
  for (const [name, secret] of Object.entries(secrets)) {
    const at = `secrets.${name}`;
    if (!network) causes.push(`${at}: secrets require network access, see network`);
    if (!validName(name)) causes.push(`${at}: must be a non-empty name without "="`);
    if (name in env) causes.push(`${at}: ${name} is also set in env`);
    if (name in PROXY_ENV) causes.push(`${at}: ${name} is set by doup when network access is given`);
    if (typeof secret === "string") {
      if (secret === "") causes.push(`${at}: must not be empty`);
      if (network && (network.allow ?? []).length === 0) {
        causes.push(`${at}: is only sent to the hosts in network.allow, which is empty, give it hosts of its own`);
      }
      continue;
    }
    if (secret.hosts.length === 0) causes.push(`${at}.hosts: must not be empty`);
    for (const error of parseRules(secret.hosts).errors) causes.push(`${at}.hosts: ${error}`);
    if ("value" in secret && secret.value === "") causes.push(`${at}.value: must not be empty`);
    if ("oidc" in secret) {
      const parsed = OidcCredentialSchema.safeParse(secret.oidc);
      if (!parsed.success) causes.push(...issues(parsed.error).map((issue) => `${at}.oidc.${issue}`));
    }
  }
  const placeholders = new Set<string>();
  for (const [i, secret] of sessionSecrets.entries()) {
    const at = `sessionSecrets.${i}`;
    if (!network) causes.push(`${at}: secrets require network access, see network`);
    if (secret.name in secrets) causes.push(`${at}.name: ${secret.name} is also in secrets`);
    if (placeholders.has(secret.placeholder)) causes.push(`${at}.placeholder: is used by more than one secret`);
    placeholders.add(secret.placeholder);
    const parsed = SessionSecretSchema.safeParse(secret);
    if (!parsed.success) causes.push(...issues(parsed.error).map((issue) => `${at}.${issue}`));
  }
  if (causes.length > 0) throw new PluginError(ErrorCode.InvalidInput, causes);
}

function sessionSecret(name: string, secret: Secret, allow: string[]): SessionSecret {
  const placeholder = `doup_${randomBytes(20).toString("hex")}`;
  if (typeof secret === "string") return { name, placeholder, hosts: allow, value: secret };
  if ("value" in secret) return { name, placeholder, hosts: secret.hosts, value: secret.value };
  return { name, placeholder, hosts: secret.hosts, oidc: secret.oidc };
}

/**
 * Runs a plugin's image in a container & attaches to its stdio, which is where
 * the plugin serves JSON-RPC. What the plugin writes to stderr is passed
 * through to this process's stderr, except for its protocol errors & its
 * notice that the connection closed, which are logged with LogTape under
 * `doup.plugin`, at `error` & `debug` respectively.
 *
 * The container has no network access, unless `network` is given, in which
 * case its only route anywhere is the proxy. The containers the plugin runs
 * with `host.run` are on the same network, behind the same proxy session.
 */
export async function spawnPluginContainer(options: PluginContainerOptions): Promise<PluginTransport> {
  validateOptions(options);

  const docker = options.docker ?? new Docker();
  await ensureImage(docker, options.image);

  // Undone in reverse, ie: the plugin first, then its network & then the proxy.
  const undo: (() => Promise<void>)[] = [];
  const unwind = async () => {
    while (undo.length > 0) await undo.pop()!().catch(() => {});
  };

  try {
    let networkMode = "none";
    let env = { ...options.env };
    let caCertPem: string | null = null;
    if (options.network) {
      let proxy = options.network.proxy;
      if (!proxy) {
        const owned = await DoupProxy.start({ docker });
        undo.push(() => owned.dispose());
        proxy = owned;
      }
      const allow = options.network.allow ?? [];
      const secrets = Object.entries(options.secrets ?? {}).map(([name, s]) => sessionSecret(name, s, allow));
      const attachment = await proxy.attach({
        allow,
        deny: options.network.deny ?? [],
        cache: options.network.cache ?? true,
        secrets: [...secrets, ...options.sessionSecrets ?? []],
      });
      undo.push(() => attachment.dispose());
      networkMode = attachment.network;
      caCertPem = attachment.caCertPem;
      env = { ...env, ...PROXY_ENV, ...Object.fromEntries(secrets.map((s) => [s.name, s.placeholder])) };
    }

    const attached = await runAttached(docker, {
      Image: options.image,
      Labels: LABELS,
      User: options.user,
      WorkingDir: options.workingDir,
      Env: Object.entries(env).map(([name, value]) => `${name}=${value}`),
      HostConfig: {
        NetworkMode: networkMode,
        Mounts: (options.mounts ?? []).map((m) => ({
          Type: "bind" as const,
          Source: m.hostPath,
          Target: m.containerPath,
          ReadOnly: m.permissions === MountPermission.ReadOnly,
        })),
      },
    }, async (container) => {
      if (caCertPem === null) return;
      await container.putArchive(tar([{ path: CA_CERT_PATH.slice(1), content: caCertPem }]), { path: "/" });
    }, pluginStderr(options.image, (line) => process.stderr.write(`${line}\n`)));
    undo.push(attached.dispose);

    const runner = new ContainerRunner({
      docker,
      mounts: options.mounts ?? [],
      user: options.user,
      network: networkMode,
      caCertPem,
      plugin: options.image,
      cacheVolume: options.cacheVolume,
    });
    // Before the plugin's network is removed, the containers it ran must be gone.
    undo.push(() => runner.dispose());

    return {
      reader: new rpc.StreamMessageReader(attached.stdout),
      writer: new rpc.StreamMessageWriter(attached.stdin),
      dispose: unwind,
      run: runner.run,
    };
  } catch (e) {
    await unwind();
    throw e;
  }
}

/** Options for connecting to a plugin: an image to run, or streams that are already connected to one. */
export type ConnectOptions = PluginContainerOptions | PluginTransport;

export function openTransport(options: ConnectOptions): Promise<PluginTransport> {
  return "reader" in options ? Promise.resolve(options) : spawnPluginContainer(options);
}
