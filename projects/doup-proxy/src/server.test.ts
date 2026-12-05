import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import http from "node:http";
import https from "node:https";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { PassThrough } from "node:stream";
import tls from "node:tls";
import * as rpc from "vscode-jsonrpc/node";
import { InitializeResult, type LogEntry, Method } from "../index.ts";
import { CertAuthority } from "./ca.ts";
import { serve, type Served } from "./rpc.ts";

const placeholder = "doup_ph_0123456789abcdef0123456789abcdef";
const hits: Record<string, number> = {};
let upstreamTls: https.Server;
let upstreamPlain: http.Server;
let served: Served;
let toProxy: PassThrough;
let host: rpc.MessageConnection;
let caCertPem: string;
let cacheDir: string;
const logs: LogEntry[] = [];

function handler(req: http.IncomingMessage, res: http.ServerResponse) {
  hits[req.url!] = (hits[req.url!] ?? 0) + 1;
  if (req.url === "/cached") res.setHeader("cache-control", "public, max-age=60");
  res.setHeader("x-echo-authorization", req.headers.authorization ?? "");
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ url: req.url, host: req.headers.host, authorization: req.headers.authorization ?? null }));
}

const port = (server: http.Server) => (server.address() as AddressInfo).port;

beforeAll(async () => {
  const upstreamCa = await CertAuthority.create();
  // Only registry.test is ever let through to it.
  upstreamTls = https.createServer(await upstreamCa.leafFor("registry.test"), handler);
  upstreamPlain = http.createServer(handler);
  await Promise.all([upstreamTls, upstreamPlain].map((s) => new Promise<void>((r) => s.listen(0, "127.0.0.1", r))));

  cacheDir = mkdtempSync(`${tmpdir()}/doup-proxy-`);
  toProxy = new PassThrough();
  const fromProxy = new PassThrough();
  served = serve({
    reader: new rpc.StreamMessageReader(toProxy),
    writer: new rpc.StreamMessageWriter(fromProxy),
    port: 0,
    hostname: "127.0.0.1",
    cacheDir,
    resolver: async () => ["127.0.0.1"],
    upstreamCa: upstreamCa.certPem,
  });
  host = rpc.createMessageConnection(new rpc.StreamMessageReader(fromProxy), new rpc.StreamMessageWriter(toProxy));
  host.onNotification(Method.log, ({ entry }: { entry: LogEntry }) => void logs.push(entry));
  host.listen();

  const init = InitializeResult.parse(
    await host.sendRequest(Method.initialize, { cache: { maxSize: 1 << 20, maxEntrySize: 1 << 16 } }),
  );
  caCertPem = init.caCertPem;
  await host.sendRequest(Method.openSession, {
    session: {
      id: "s1",
      localAddress: "127.0.0.1",
      allow: ["registry.test", "other.test"],
      deny: [],
      cache: true,
      secrets: [{ name: "TOKEN", placeholder, hosts: ["registry.test"], value: "real-token-value" }],
    },
  });
});

afterAll(async () => {
  host.dispose();
  toProxy.end();
  await served.closed;
  upstreamTls.close();
  upstreamPlain.close();
  rmSync(cacheDir, { recursive: true, force: true });
});

const proxied = (url: string, headers: Record<string, string> = {}) =>
  fetch(url, { proxy: `http://127.0.0.1:${served.port()}`, tls: { ca: caCertPem }, headers });

const logsOf = async (url: string, count = 1) => {
  for (let i = 0; i < 100 && logs.filter((l) => l.url === url).length < count; i++) await Bun.sleep(10);
  return logs.filter((l) => l.url === url);
};
const lastLog = async (url: string) => (await logsOf(url)).at(-1)!;

test("intercepts HTTPS & injects secrets, scrubbing them from the response", async () => {
  const url = `https://registry.test:${port(upstreamTls)}/echo`;
  const res = await proxied(url, { authorization: `Bearer ${placeholder}` });
  expect(res.status).toBe(200);
  expect(await res.json()).toMatchObject({ authorization: "Bearer real-token-value" });
  expect(res.headers.get("x-echo-authorization")).toBe(`Bearer ${placeholder}`);
  expect(await lastLog(url)).toMatchObject({ decision: "allowed", status: 200, secretsUsed: ["TOKEN"] });
});

test("blocks a secret sent to a host it isn't for", async () => {
  const url = `https://other.test:${port(upstreamTls)}/steal`;
  const res = await proxied(url, { authorization: `Basic ${btoa(`x:${placeholder}`)}` });
  expect(res.status).toBe(403);
  expect(hits["/steal"]).toBeUndefined();
  expect(await lastLog(url)).toMatchObject({ decision: "denied", reason: expect.stringContaining("TOKEN") });
});

/** Sends `request` as is through a CONNECT tunnel, for what fetch won't send. */
async function raw(target: string, request: string): Promise<string> {
  const socket = net.connect(served.port()!, "127.0.0.1");
  socket.write(`CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\n\r\n`);
  await new Promise((resolve) => socket.once("data", resolve));
  const secure = tls.connect({ socket, ca: caCertPem, servername: target.split(":")[0] });
  secure.write(request);
  return (await Array.fromAsync(secure)).map(String).join("");
}

test("refuses a request with more than one Host header", async () => {
  const target = `registry.test:${port(upstreamTls)}`;
  const response = await raw(
    target,
    `GET /fronted HTTP/1.1\r\nHost: ${target}\r\nHost: evil.test\r\nAuthorization: Bearer ${placeholder}\r\nConnection: close\r\n\r\n`,
  );
  expect(response).toStartWith("HTTP/1.1 400");
  expect(hits["/fronted"]).toBeUndefined();
});

test("refuses to tunnel to a host that isn't allowed", async () => {
  const url = `https://evil.test:${port(upstreamTls)}`;
  await expect(proxied(`${url}/`)).rejects.toThrow();
  expect(await lastLog(url)).toMatchObject({ method: "CONNECT", decision: "denied" });
});

test("forwards plain HTTP in absolute-form", async () => {
  const url = `http://registry.test:${port(upstreamPlain)}/plain`;
  const res = await proxied(url);
  expect(await res.json()).toMatchObject({ url: "/plain", host: `registry.test:${port(upstreamPlain)}` });
});

test("answers from the cache", async () => {
  const url = `https://registry.test:${port(upstreamTls)}/cached`;
  expect((await proxied(url)).status).toBe(200);
  await logsOf(url, 1);
  const second = await proxied(url);
  expect(await second.json()).toMatchObject({ url: "/cached" });
  expect(hits["/cached"]).toBe(1);
  expect((await logsOf(url, 2)).map((l) => l.cache)).toEqual(["miss", "hit"]);
  expect(await host.sendRequest(Method.cacheStats)).toMatchObject({ enabled: true, entries: 1 });
});

test("refuses connections once the session is closed", async () => {
  await host.sendRequest(Method.closeSession, { id: "s1" });
  await expect(proxied(`https://registry.test:${port(upstreamTls)}/closed`)).rejects.toThrow();
  const res = await proxied(`http://registry.test:${port(upstreamPlain)}/closed`);
  expect(res.status).toBe(403);
  expect(hits["/closed"]).toBeUndefined();
});
