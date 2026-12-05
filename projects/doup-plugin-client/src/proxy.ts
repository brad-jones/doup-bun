import {
  CACHE_DIR,
  CacheStats,
  IdTokenParams,
  InitializeResult,
  type LogEntry,
  Method,
  PROXY_ALIAS,
  PROXY_PORT,
  type SessionSpec,
  VERSION,
} from "@doup/proxy";
import Docker from "dockerode";
import { randomBytes, randomUUID } from "node:crypto";
import * as rpc from "vscode-jsonrpc/node";
import { z } from "zod";
import { type Attached, ensureImage, LABELS, runAttached } from "./docker.ts";
import { ErrorCode, PluginError } from "./errors.ts";

export type ProxyLogEntry = LogEntry;

export interface ProxyCacheOptions {
  /** The docker volume the cache is kept in, defaults to `doup-proxy-cache`. */
  volume?: string;
  /** The most the cache may hold in bytes, defaults to 1 GiB. */
  maxSize?: number;
  /** Responses larger than this many bytes are not cached, defaults to 100 MiB. */
  maxEntrySize?: number;
}

export interface DoupProxyOptions {
  /** Defaults to the image of the `@doup/proxy` version this package depends on. */
  image?: string;
  /** Defaults to the daemon found through `DOCKER_HOST` or the standard socket. */
  docker?: Docker;
  /** The response cache shared by every plugin, false turns it off. */
  cache?: false | ProxyCacheOptions;
  /**
   * Fetches an OIDC ID token for `audience`, which the proxy exchanges for the
   * short lived credentials of OIDC secrets. Defaults to GitHub Actions' ID
   * tokens, which need the `id-token: write` permission.
   */
  idToken?: (audience: string) => Promise<string>;
}

/** The part of the proxy one plugin uses, see `DoupProxy.attach`. */
export interface ProxyAttachment {
  /** The internal docker network the plugin must be attached to, its only route anywhere is the proxy. */
  network: string;
  /** The certificate of the proxy's CA, which the plugin must trust. */
  caCertPem: string;
  /** Closes the session & removes the network, the plugin's container must already be gone. */
  dispose: () => Promise<void>;
}

/** Where the proxy's CA certificate is put in the containers behind it. */
export const CA_CERT_PATH = "/etc/doup/ca.pem";

const PROXY_URL = `http://${PROXY_ALIAS}:${PROXY_PORT}`;

/**
 * Points a container behind the proxy at it & its CA. Only the generic
 * variables are set (curl & git being near universal), a plugin passes on
 * whatever else the tools it runs need, eg: `CARGO_HTTP_CAINFO`, to the
 * containers it runs them in.
 */
export const PROXY_ENV: Readonly<Record<string, string>> = {
  HTTP_PROXY: PROXY_URL,
  HTTPS_PROXY: PROXY_URL,
  http_proxy: PROXY_URL,
  https_proxy: PROXY_URL,
  NO_PROXY: "",
  no_proxy: "",
  SSL_CERT_FILE: CA_CERT_PATH,
  NODE_EXTRA_CA_CERTS: CA_CERT_PATH,
  CURL_CA_BUNDLE: CA_CERT_PATH,
  GIT_SSL_CAINFO: CA_CERT_PATH,
};

/** Isolated bridge gateways, which keep a plugin's network from reaching the host, came with Docker Engine 28. */
const MIN_DOCKER_MAJOR = 28;

export const DEFAULT_PROXY_IMAGE = `ghcr.io/brad-jones/doup-bun/proxy:${VERSION}`;

/** Fetches an ID token from GitHub Actions, see https://docs.github.com/en/actions/reference/security/oidc. */
export async function githubActionsIdToken(audience: string): Promise<string> {
  const url = process.env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const token = process.env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !token) {
    throw new Error("no OIDC ID token is available, run in GitHub Actions with `id-token: write` or pass `idToken`");
  }
  const request = new URL(url);
  if (audience) request.searchParams.set("audience", audience);
  const res = await fetch(request, {
    headers: { Authorization: `Bearer ${token}`, Accept: "application/json; api-version=2.0" },
  });
  if (!res.ok) throw new Error(`GitHub Actions returned status ${res.status} for an ID token`);
  const { value } = await res.json() as { value?: string };
  if (!value) throw new Error("GitHub Actions returned no ID token");
  return value;
}

/**
 * The proxy that plugins reach the network through, running in its own
 * container. One proxy may be shared by any number of plugins: each gets its
 * own internal network that only it & the proxy are on, so plugins can't reach
 * each other & the proxy knows which plugin a connection is from by the
 * network it arrived on.
 *
 * Secrets are sent to the proxy over its stdin, so they never show up in
 * `docker inspect` or on disk.
 */
export class DoupProxy implements AsyncDisposable {
  readonly #docker: Docker;
  readonly #attached: Attached;
  readonly #connection: rpc.MessageConnection;
  readonly #logs = new rpc.Emitter<ProxyLogEntry>();
  readonly #attachments = new Set<ProxyAttachment>();
  #caCertPem = "";
  #disposed: Promise<void> | undefined;

  private constructor(docker: Docker, attached: Attached, idToken: (audience: string) => Promise<string>) {
    this.#docker = docker;
    this.#attached = attached;
    this.#connection = rpc.createMessageConnection(
      new rpc.StreamMessageReader(attached.stdout),
      new rpc.StreamMessageWriter(attached.stdin),
    );
    this.#connection.onNotification(Method.log, (params: { entry: ProxyLogEntry }) => this.#logs.fire(params.entry));
    this.#connection.onRequest(Method.idToken, (params: unknown) => idToken(IdTokenParams.parse(params).audience));
    this.#connection.onClose(() => void this.dispose());
    this.#connection.onError(([error]) => {
      process.stderr.write(`doup: protocol error talking to the proxy: ${error.message}\n`);
    });
    this.#connection.listen();
  }

  /** Runs the proxy in a container on docker's default bridge network, its route to the internet. */
  static async start(options: DoupProxyOptions = {}): Promise<DoupProxy> {
    const docker = options.docker ?? new Docker();
    const image = options.image ?? DEFAULT_PROXY_IMAGE;
    const cache = options.cache === false ? null : {
      volume: options.cache?.volume ?? "doup-proxy-cache",
      maxSize: options.cache?.maxSize ?? 1024 ** 3,
      maxEntrySize: options.cache?.maxEntrySize ?? 100 * 1024 ** 2,
    };
    const { Version: version } = await docker.version();
    if (Number(version.split(".")[0]) < MIN_DOCKER_MAJOR) {
      throw new PluginError(ErrorCode.Other, [
        `Docker Engine ${MIN_DOCKER_MAJOR} or newer is needed to isolate plugins from the host, found ${version}`,
      ]);
    }
    await ensureImage(docker, image);
    const attached = await runAttached(docker, {
      Image: image,
      Labels: LABELS,
      HostConfig: {
        NetworkMode: "bridge",
        CapDrop: ["ALL"],
        SecurityOpt: ["no-new-privileges"],
        ReadonlyRootfs: true,
        Mounts: cache ? [{ Type: "volume", Source: cache.volume, Target: CACHE_DIR }] : [],
      },
    });
    const proxy = new DoupProxy(docker, attached, options.idToken ?? githubActionsIdToken);
    try {
      const init = await proxy.#call(
        Method.initialize,
        { cache: cache && { maxSize: cache.maxSize, maxEntrySize: cache.maxEntrySize } },
        InitializeResult,
      );
      proxy.#caCertPem = init.caCertPem;
      return proxy;
    } catch (e) {
      await proxy.dispose();
      throw e;
    }
  }

  async #call<S extends z.ZodType>(method: string, params: object | undefined, schema: S): Promise<z.output<S>> {
    let result: unknown;
    try {
      result = params === undefined
        ? await this.#connection.sendRequest(method)
        : await this.#connection.sendRequest(method, params);
    } catch (e) {
      throw PluginError.from(e);
    }
    const parsed = schema.safeParse(result);
    if (!parsed.success) {
      throw new PluginError(ErrorCode.InvalidResponse, [`the proxy's ${method} returned an invalid result`]);
    }
    return parsed.data;
  }

  /** The certificate of the proxy's throwaway CA, its private key never leaves the proxy. */
  get caCertPem(): string {
    return this.#caCertPem;
  }

  /** Called with every request a plugin makes, once it is done. */
  onLog(listener: (entry: ProxyLogEntry) => void): rpc.Disposable {
    return this.#logs.event(listener);
  }

  /**
   * Creates an internal network for one plugin, attaches the proxy to it &
   * admits the plugin. The plugin's container must be attached to the
   * network before it is started & removed before the attachment is disposed.
   */
  async attach(spec: Omit<SessionSpec, "id" | "localAddress">): Promise<ProxyAttachment> {
    if (this.#disposed) throw new PluginError(ErrorCode.Other, ["the proxy has been disposed"]);
    const name = `doup-${randomBytes(6).toString("hex")}`;
    const container = this.#attached.container;
    const network = await this.#docker.createNetwork({
      Name: name,
      Internal: true,
      Labels: LABELS,
      // Otherwise the host has an address on the network & the plugin could reach its services directly.
      Options: {
        "com.docker.network.bridge.gateway_mode_ipv4": "isolated",
        "com.docker.network.bridge.gateway_mode_ipv6": "isolated",
      },
    });
    const removeNetwork = async () => {
      await network.disconnect({ Container: container.id, Force: true }).catch(() => {});
      await network.remove().catch(() => {});
    };
    try {
      await network.connect({ Container: container.id, EndpointConfig: { Aliases: [PROXY_ALIAS] } });
      const endpoint = (await container.inspect()).NetworkSettings.Networks[name];
      const localAddress = endpoint?.IPAddress || endpoint?.GlobalIPv6Address;
      if (!localAddress) throw new PluginError(ErrorCode.Other, [`the proxy has no address on network ${name}`]);
      const id = randomUUID();
      await this.#call(Method.openSession, { session: { ...spec, id, localAddress } }, z.null());
      let disposed: Promise<void> | undefined;
      const attachment: ProxyAttachment = {
        network: name,
        caCertPem: this.#caCertPem,
        dispose: () =>
          disposed ??= (async () => {
            this.#attachments.delete(attachment);
            try {
              // Throws, rather than rejects, once the proxy is gone, which must never keep the network around.
              await this.#connection.sendRequest(Method.closeSession, { id });
            } catch {
              // The session is gone with the proxy.
            }
            await removeNetwork();
          })(),
      };
      this.#attachments.add(attachment);
      return attachment;
    } catch (e) {
      await removeNetwork();
      throw e;
    }
  }

  /** How many responses the cache holds & their total size in bytes. */
  cacheStats(): Promise<CacheStats> {
    return this.#call(Method.cacheStats, undefined, CacheStats);
  }

  /** Empties the response cache. */
  async clearCache(): Promise<void> {
    await this.#call(Method.cacheClear, undefined, z.null());
  }

  /** Detaches every plugin, then stops & removes the proxy. Safe to call more than once. */
  dispose(): Promise<void> {
    this.#disposed ??= (async () => {
      await Promise.all([...this.#attachments].map((a) => a.dispose()));
      this.#connection.dispose();
      this.#logs.dispose();
      await this.#attached.dispose();
    })();
    return this.#disposed;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.dispose();
  }
}
