import type { Server } from "node:http";
import * as rpc from "vscode-jsonrpc/node";
import { z } from "zod";
import {
  CACHE_DIR,
  CloseSessionParams,
  ErrorCode,
  InitializeParams,
  type InitializeResult,
  Method,
  OpenSessionParams,
  PROXY_PORT,
  proxyError,
} from "../index.ts";
import pkg from "../package.json" with { type: "json" };
import { ResponseCache } from "./cache.ts";
import { CertAuthority } from "./ca.ts";
import type { Resolver } from "./policy.ts";
import { createProxyServer } from "./server.ts";
import { SessionRegistry } from "./sessions.ts";

export interface ServeOptions {
  reader: rpc.MessageReader;
  writer: rpc.MessageWriter;
  /** Defaults to `PROXY_PORT`, 0 picks a free port. */
  port?: number;
  /** Defaults to every interface. */
  hostname?: string;
  /** Defaults to `CACHE_DIR`. */
  cacheDir?: string;
  resolver?: Resolver;
  upstreamCa?: string;
}

export interface Served {
  connection: rpc.MessageConnection;
  /** The port the proxy listens on, once initialized. */
  port(): number | null;
  /** Resolves once the host has gone & everything is shut down. */
  closed: Promise<void>;
}

function parse<S extends z.ZodType>(schema: S, params: unknown): z.output<S> {
  const parsed = schema.safeParse(params);
  if (!parsed.success) {
    throw proxyError(
      ErrorCode.InvalidInput,
      parsed.error.issues.map((i) => `${i.path.join(".") || "<params>"}: ${i.message}`),
    );
  }
  return parsed.data;
}

/**
 * Serves the proxy's control interface (see `../openrpc.json`) on `reader` &
 * `writer`. The proxy itself only starts listening once it is initialized &
 * it stops when the connection closes, ie: when the host goes away.
 */
export function serve(options: ServeOptions): Served {
  const connection = rpc.createMessageConnection(options.reader, options.writer);
  const sessions = new SessionRegistry();
  let state: { ca: CertAuthority; cache: ResponseCache | null; server: Server } | null = null;

  const ready = () => {
    if (!state) throw proxyError(ErrorCode.NotInitialized, ["call initialize first"]);
    return state;
  };

  connection.onRequest(Method.initialize, async (params: unknown): Promise<InitializeResult> => {
    const { cache: cacheOptions } = parse(InitializeParams, params);
    if (state) throw proxyError(ErrorCode.Conflict, ["the proxy is already initialized"]);
    const ca = await CertAuthority.create();
    const cache = cacheOptions ? ResponseCache.open(options.cacheDir ?? CACHE_DIR, cacheOptions) : null;
    const server = createProxyServer({
      sessions,
      ca,
      cache,
      log: (entry) => void connection.sendNotification(Method.log, { entry }),
      resolver: options.resolver,
      upstreamCa: options.upstreamCa,
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(options.port ?? PROXY_PORT, options.hostname ?? "0.0.0.0", resolve);
    });
    state = { ca, cache, server };
    return { version: pkg.version, caCertPem: ca.certPem };
  });

  connection.onRequest(Method.openSession, (params: unknown) => {
    ready();
    const { session } = parse(OpenSessionParams, params);
    try {
      sessions.open(session, async (sessionId, audience) => {
        const token = await connection.sendRequest(Method.idToken, { sessionId, audience });
        return z.string().min(1).parse(token);
      });
    } catch (e) {
      throw proxyError(ErrorCode.Conflict, [(e as Error).message]);
    }
    return null;
  });

  connection.onRequest(Method.closeSession, (params: unknown) => {
    sessions.close(parse(CloseSessionParams, params).id);
    return null;
  });

  connection.onRequest(Method.cacheStats, () => ready().cache?.stats() ?? { enabled: false, entries: 0, size: 0 });

  connection.onRequest(Method.cacheClear, () => {
    ready().cache?.clear();
    return null;
  });

  const closed = new Promise<void>((resolve) => {
    connection.onClose(() => {
      sessions.closeAll();
      if (!state) return resolve();
      state.cache?.close();
      state.server.closeAllConnections();
      state.server.close(() => resolve());
    });
  });

  connection.listen();
  return {
    connection,
    port: () => {
      const address = state?.server.address();
      return address && typeof address === "object" ? address.port : null;
    },
    closed,
  };
}
