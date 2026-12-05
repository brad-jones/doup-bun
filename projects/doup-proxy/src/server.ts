import { randomUUID } from "node:crypto";
import http from "node:http";
import https from "node:https";
import { isIP, type Socket } from "node:net";
import tls from "node:tls";
import type { LogEntry } from "../index.ts";
import type { CertAuthority } from "./ca.ts";
import type { CacheRequest, Headers, ResponseCache } from "./cache.ts";
import { type Resolver, systemResolver } from "./policy.ts";
import { type HeaderList, injectSecrets, scrubHeaders } from "./secrets.ts";
import type { Session, SessionRegistry } from "./sessions.ts";

export interface ProxyServerOptions {
  sessions: SessionRegistry;
  ca: CertAuthority;
  cache: ResponseCache | null;
  log: (entry: LogEntry) => void;
  resolver?: Resolver;
  /** More CAs to trust when connecting upstream, on top of the bundled ones. */
  upstreamCa?: string;
}

interface Target {
  scheme: "http" | "https";
  host: string;
  port: number;
}

const HOP_BY_HOP = new Set([
  "connection",
  "proxy-connection",
  "keep-alive",
  "proxy-authorization",
  "proxy-authenticate",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "expect",
]);

/** Pairs up raw headers, dropping hop-by-hop ones, which are only meant for the connection they arrived on. */
function endToEnd(raw: string[]): HeaderList {
  const pairs: HeaderList = [];
  for (let i = 0; i < raw.length; i += 2) pairs.push([raw[i]!, raw[i + 1]!]);
  const listed = new Set(
    pairs.filter(([n]) => n.toLowerCase() === "connection").flatMap(([, v]) =>
      v.split(",").map((s) => s.trim().toLowerCase())
    ),
  );
  return pairs.filter(([name]) => !HOP_BY_HOP.has(name.toLowerCase()) && !listed.has(name.toLowerCase()));
}

function toObject(pairs: HeaderList): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [name, value] of pairs) {
    const key = name.toLowerCase();
    const existing = out[key];
    out[key] = existing === undefined ? value : [...(Array.isArray(existing) ? existing : [existing]), value];
  }
  return out;
}

function authority({ scheme, host, port }: Target): string {
  const name = isIP(host) === 6 ? `[${host}]` : host;
  return port === (scheme === "https" ? 443 : 80) ? name : `${name}:${port}`;
}

/** Parses the `host:port` of a CONNECT. */
function parseConnect(authority: string | undefined): { host: string; port: number } | null {
  const match = /^(?:\[([0-9a-fA-F:.]+)\]|([A-Za-z0-9._-]+)):(\d{1,5})$/.exec(authority ?? "");
  const port = Number(match?.[3]);
  if (!match || port < 1 || port > 65535) return null;
  return { host: (match[1] ?? match[2]!).toLowerCase(), port };
}

function hostOf(hostHeader: string): string {
  return hostHeader.toLowerCase().replace(/^\[([^\]]+)\](:\d+)?$/, "$1").replace(/:\d+$/, "").replace(/\.$/, "");
}

/**
 * The proxy every plugin's requests go through. Connections are tied to a
 * session by the address they were accepted on. HTTPS is intercepted, every
 * CONNECT is answered with a certificate minted by the proxy's CA, so that
 * the requests within can be checked & have secrets injected like plain HTTP.
 */
export function createProxyServer(options: ProxyServerOptions): http.Server {
  const { sessions, ca, cache, log } = options;
  const resolver = options.resolver ?? systemResolver;
  const upstreamCa = options.upstreamCa ? [...tls.rootCertificates, options.upstreamCa] : undefined;
  const tunnels = new WeakMap<Socket, { sessionId: string; target: Target }>();

  const reject = (res: http.ServerResponse, status: number, message: string) => {
    res.writeHead(status, { "content-type": "text/plain; charset=utf-8" }).end(`doup proxy: ${message}\n`);
  };

  async function forward(req: http.IncomingMessage, res: http.ServerResponse, session: Session, target: Target) {
    const started = performance.now();
    const path = req.url!;
    const entry: LogEntry = {
      sessionId: session.id,
      requestId: randomUUID(),
      time: new Date().toISOString(),
      method: req.method!,
      url: `${target.scheme}://${authority(target)}${path}`,
      status: null,
      decision: "allowed",
      reason: null,
      cache: "bypass",
      durationMs: 0,
      secretsUsed: [],
    };
    res.on("close", () => {
      entry.status = res.headersSent ? res.statusCode : null;
      entry.durationMs = Math.round((performance.now() - started) * 1000) / 1000;
      log(entry);
    });
    const deny = (status: number, reason: string) => {
      entry.decision = "denied";
      entry.reason = reason;
      req.resume();
      reject(res, status, reason);
    };
    const fail = (reason: string) => {
      entry.decision = "error";
      entry.reason = reason;
      if (res.headersSent) res.destroy();
      else reject(res, 502, reason);
    };

    try {
      if (sessions.get(session.id) !== session) return deny(403, "the session is closed");
      if (req.headers.upgrade) return deny(501, "upgrading connections is not supported");
      // Only one Host may reach the upstream & it must be the one the request was checked against.
      const hosts = req.rawHeaders.filter((name, i) => i % 2 === 0 && name.toLowerCase() === "host");
      if (hosts.length > 1) return deny(400, "more than one Host header");

      const resolved = await session.policy.resolve(target.host, target.port, resolver);
      if ("reason" in resolved) return deny(403, resolved.reason);
      const dest = { host: target.host, port: target.port, ip: resolved.ip };

      const headers: HeaderList = [
        ["Host", authority(target)],
        ...endToEnd(req.rawHeaders).filter(([name]) => name.toLowerCase() !== "host"),
      ];
      let injected;
      try {
        injected = await injectSecrets(headers, session.secrets, dest);
      } catch (e) {
        return fail(`could not resolve a secret: ${(e as Error).message}`);
      }
      if (!injected.ok) return deny(403, injected.reason);
      entry.secretsUsed = injected.used.map((s) => s.name);

      // The cache only ever sees the placeholders. Secrets may be in any header,
      // so a request carrying one is treated as authorized by the shared cache rules.
      let cacheReq: CacheRequest | null = null;
      let stale: Extract<ReturnType<ResponseCache["lookup"]>, { kind: "stale" }> | null = null;
      if (cache && session.cache && req.method === "GET") {
        const cacheHeaders: Headers = toObject(headers);
        if (injected.used.length > 0) cacheHeaders["authorization"] ??= "doup-secret";
        cacheReq = { url: entry.url, method: "GET", headers: cacheHeaders };
        const found = cache.lookup(cacheReq);
        if (found?.kind === "fresh") {
          entry.cache = "hit";
          req.resume();
          res.writeHead(found.status, found.headers);
          found.body().on("error", () => res.destroy()).pipe(res);
          return;
        }
        if (found?.kind === "stale") stale = found;
        entry.cache = "miss";
      }

      const upstreamHeaders = toObject(injected.headers);
      if (stale) {
        delete upstreamHeaders["if-none-match"];
        delete upstreamHeaders["if-modified-since"];
        Object.assign(upstreamHeaders, stale.conditionalHeaders);
      }

      const upstream = (target.scheme === "https" ? https : http).request({
        host: target.host,
        port: target.port,
        method: req.method,
        path,
        headers: upstreamHeaders,
        agent: session.agents[target.scheme],
        // Connect to exactly the address the policy allowed, not whatever a second lookup returns.
        lookup: ((_host: string, opts: { all?: boolean }, cb: (...args: unknown[]) => void) => {
          const family = isIP(resolved.ip);
          if (opts?.all) cb(null, [{ address: resolved.ip, family }]);
          else cb(null, resolved.ip, family);
        }) as never,
        ...(target.scheme === "https"
          ? { servername: isIP(target.host) === 0 ? target.host : undefined, ca: upstreamCa }
          : {}),
      });
      upstream.on("error", (e) => fail(e.message));
      res.on("close", () => {
        if (!res.writableFinished) upstream.destroy();
      });

      upstream.on("response", (up) => {
        const responseHeaders = toObject(scrubHeaders(endToEnd(up.rawHeaders), session.reals));
        const status = up.statusCode!;

        if (stale && cacheReq && status === 304) {
          const revalidated = cache!.revalidated(stale.entry, cacheReq, { status, headers: responseHeaders });
          if (revalidated) {
            entry.cache = "revalidated";
            up.resume();
            res.writeHead(revalidated.status, revalidated.headers);
            revalidated.body().on("error", () => res.destroy()).pipe(res);
            return;
          }
        }

        const writer = cacheReq ? cache!.store(cacheReq, { status, headers: responseHeaders }) : null;
        res.writeHead(status, responseHeaders);
        up.on("data", (chunk: Buffer) => writer?.write(chunk));
        up.on("end", () => writer?.end());
        up.on("error", () => writer?.abort());
        res.on("close", () => writer?.abort());
        up.pipe(res);
      });

      req.pipe(upstream);
    } catch (e) {
      fail((e as Error).message);
    }
  }

  const inner = http.createServer((req, res) => {
    const tunnel = tunnels.get(req.socket);
    const session = tunnel && sessions.get(tunnel.sessionId);
    if (!tunnel || !session) return void reject(res, 403, "the session is closed");
    if (req.headers.host !== undefined && hostOf(req.headers.host) !== tunnel.target.host) {
      return void reject(res, 421, `${req.headers.host} is not ${tunnel.target.host}`);
    }
    if (!req.url?.startsWith("/")) return void reject(res, 400, "expected a request in origin-form");
    void forward(req, res, session, tunnel.target);
  });
  inner.on("clientError", (_e, socket) => socket.destroy());

  const outer = http.createServer((req, res) => {
    const session = sessions.byLocalAddress(req.socket.localAddress);
    if (!session) return void reject(res, 403, "no session");
    session.track(req.socket);
    let url: URL;
    try {
      url = new URL(req.url!);
    } catch {
      return void reject(res, 400, "expected a request in absolute-form, ie: through HTTP_PROXY");
    }
    if (url.protocol !== "http:") return void reject(res, 400, `${url.protocol} is not supported`);
    const target: Target = { scheme: "http", host: url.hostname.replace(/^\[|\]$/g, ""), port: Number(url.port || 80) };
    // Routed by the URL, forward() sets the Host header to agree with it.
    req.url = url.pathname + url.search;
    void forward(req, res, session, target);
  });
  outer.on("clientError", (_e, socket) => socket.destroy());

  outer.on("connect", async (req: http.IncomingMessage, socket: Socket, head: Buffer) => {
    socket.on("error", () => socket.destroy());
    const session = sessions.byLocalAddress(socket.localAddress);
    if (!session) return void socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n");
    session.track(socket);
    const parsed = parseConnect(req.url);
    if (!parsed) return void socket.end("HTTP/1.1 400 Bad Request\r\nContent-Length: 0\r\n\r\n");

    const reason = session.policy.precheck(parsed.host, parsed.port);
    if (reason) {
      log({
        sessionId: session.id,
        requestId: randomUUID(),
        time: new Date().toISOString(),
        method: "CONNECT",
        url: `https://${authority({ scheme: "https", ...parsed })}`,
        status: 403,
        decision: "denied",
        reason,
        cache: "bypass",
        durationMs: 0,
        secretsUsed: [],
      });
      return void socket.end(`HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nX-Doup-Reason: ${reason}\r\n\r\n`);
    }

    let leaf;
    try {
      leaf = await ca.leafFor(parsed.host);
    } catch {
      return void socket.end("HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\n\r\n");
    }
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    if (head.length > 0) socket.unshift(head);
    const tlsSocket = new tls.TLSSocket(socket, { isServer: true, ...leaf, ALPNProtocols: ["http/1.1"] });
    tlsSocket.on("error", () => tlsSocket.destroy());
    tunnels.set(tlsSocket, { sessionId: session.id, target: { scheme: "https", ...parsed } });
    inner.emit("connection", tlsSocket);
  });

  outer.on("close", () => inner.close());
  return outer;
}
