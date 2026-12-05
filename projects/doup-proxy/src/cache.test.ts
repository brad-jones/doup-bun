import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtempSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import type { Readable } from "node:stream";
import { type CacheRequest, ResponseCache } from "./cache.ts";

let dir: string;
beforeEach(() => void (dir = mkdtempSync(`${tmpdir()}/doup-cache-`)));
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const req = (url: string, headers: Record<string, string> = {}): CacheRequest => ({
  url,
  method: "GET",
  headers: { host: "registry.test", ...headers },
});

async function put(cache: ResponseCache, r: CacheRequest, headers: Record<string, string>, body: string) {
  const writer = cache.store(r, { status: 200, headers });
  if (!writer) return false;
  writer.write(Buffer.from(body));
  await new Promise<void>((resolve) => {
    writer.stream.on("close", resolve);
    writer.end();
  });
  return true;
}

const text = async (stream: Readable) => (await Array.fromAsync(stream)).map(String).join("");

test("serves fresh responses & revalidates stale ones", async () => {
  const cache = ResponseCache.open(dir, { maxSize: 1024, maxEntrySize: 1024 });
  expect(await put(cache, req("https://registry.test/a"), { "cache-control": "max-age=60" }, "fresh")).toBe(true);
  const hit = cache.lookup(req("https://registry.test/a"));
  if (hit?.kind !== "fresh") throw new Error("expected a hit");
  expect(await text(hit.body())).toBe("fresh");

  await put(cache, req("https://registry.test/b"), { "cache-control": "no-cache", etag: '"v1"' }, "stale");
  const stale = cache.lookup(req("https://registry.test/b"));
  if (stale?.kind !== "stale") throw new Error("expected a stale entry");
  expect(stale.conditionalHeaders).toEqual({ "if-none-match": '"v1"' });
  const revalidated = cache.revalidated(stale.entry, req("https://registry.test/b"), {
    status: 304,
    headers: { etag: '"v1"', "cache-control": "no-cache" },
  });
  expect(await text(revalidated!.body())).toBe("stale");
  expect(cache.stats()).toEqual({ enabled: true, entries: 2, size: 10 });
});

test("follows shared cache rules for authorized & private responses", async () => {
  const cache = ResponseCache.open(dir, { maxSize: 1024, maxEntrySize: 1024 });
  const authed = req("https://registry.test/private", { authorization: "Bearer doup_ph_x" });
  expect(await put(cache, authed, { "cache-control": "max-age=60" }, "x")).toBe(false);
  expect(await put(cache, authed, { "cache-control": "public, max-age=60" }, "x")).toBe(true);
  expect(await put(cache, req("https://registry.test/p"), { "cache-control": "private, max-age=60" }, "x")).toBe(false);
  expect(await put(cache, req("https://registry.test/c"), { etag: '"v1"', "set-cookie": "a=b" }, "x")).toBe(false);
});

test("stores responses that set a cookie only when they allow caching, without the cookie", async () => {
  const cache = ResponseCache.open(dir, { maxSize: 1024, maxEntrySize: 1024 });
  const url = req("https://registry.test/cf");
  expect(
    await put(cache, url, { "cache-control": "public, max-age=300", etag: '"v1"', "set-cookie": "__cf_bm=a" }, "x"),
  )
    .toBe(true);
  const found = cache.lookup(url);
  expect(found?.kind).toBe("fresh");
  expect(found?.kind === "fresh" && found.headers["set-cookie"]).toBeFalsy();
});

test("evicts the least recently used & drops oversized bodies", async () => {
  const cache = ResponseCache.open(dir, { maxSize: 10, maxEntrySize: 6 });
  const cc = { "cache-control": "max-age=60" };
  await put(cache, req("https://registry.test/1"), cc, "aaaaa");
  await put(cache, req("https://registry.test/2"), cc, "bbbbb");
  cache.lookup(req("https://registry.test/1"));
  await put(cache, req("https://registry.test/3"), cc, "ccccc");
  expect(cache.lookup(req("https://registry.test/2"))).toBeNull();
  expect(cache.lookup(req("https://registry.test/1"))?.kind).toBe("fresh");

  const writer = cache.store(req("https://registry.test/big"), { status: 200, headers: cc })!;
  writer.write(Buffer.from("0123456789"));
  writer.end();
  expect(cache.lookup(req("https://registry.test/big"))).toBeNull();
  expect(readdirSync(`${dir}/bodies`)).toHaveLength(2);
});

test("only sweeps abandoned bodies once they are old, as another proxy may be writing them", () => {
  ResponseCache.open(dir, { maxSize: 1024, maxEntrySize: 1024 }).close();
  writeFileSync(`${dir}/bodies/in-flight`, "x");
  writeFileSync(`${dir}/bodies/abandoned`, "x");
  const old = new Date(Date.now() - 2 * 60 * 60 * 1000);
  utimesSync(`${dir}/bodies/abandoned`, old, old);
  ResponseCache.open(dir, { maxSize: 1024, maxEntrySize: 1024 }).close();
  expect(readdirSync(`${dir}/bodies`)).toEqual(["in-flight"]);
});

test("forgets an entry whose body has gone", async () => {
  const cache = ResponseCache.open(dir, { maxSize: 1024, maxEntrySize: 1024 });
  await put(cache, req("https://registry.test/gone"), { "cache-control": "max-age=60" }, "body");
  for (const name of readdirSync(`${dir}/bodies`)) rmSync(`${dir}/bodies/${name}`);
  const hit = cache.lookup(req("https://registry.test/gone"));
  if (hit?.kind !== "fresh") throw new Error("expected a hit");
  await expect(text(hit.body())).rejects.toThrow();
  expect(cache.lookup(req("https://registry.test/gone"))).toBeNull();
});
