import { Database } from "bun:sqlite";
import CachePolicy from "http-cache-semantics";
import { randomUUID } from "node:crypto";
import {
  createReadStream,
  createWriteStream,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  type WriteStream,
} from "node:fs";
import type { Readable } from "node:stream";
import type { CacheOptions, CacheStats } from "../index.ts";

export type Headers = Record<string, string | string[] | undefined>;

/**
 * A request as the cache sees it. Its headers must be the ones the plugin sent,
 * ie: with placeholders rather than secrets, as they may be stored on disk.
 */
export interface CacheRequest {
  url: string;
  method: string;
  headers: Headers;
}

export interface CacheResponse {
  status: number;
  headers: Headers;
}

export type Lookup =
  | { kind: "fresh"; status: number; headers: Headers; body: () => Readable }
  | { kind: "stale"; conditionalHeaders: Headers; entry: Entry };

interface Entry {
  key: string;
  policy: CachePolicy;
  file: string;
  status: number;
}

interface Row {
  key: string;
  policy: string;
  file: string;
  size: number;
}

const CONDITIONAL = ["if-none-match", "if-modified-since"];
const SWEEP_AGE = 60 * 60 * 1000;

/**
 * A shared HTTP cache (RFC 9111) of GET responses, kept in `dir`, eg: a docker
 * volume. The least recently used responses are evicted once it holds more
 * than `maxSize` bytes.
 */
export class ResponseCache {
  readonly #db: Database;
  readonly #bodies: string;
  #clock = 0;

  private constructor(readonly dir: string, readonly options: CacheOptions) {
    this.#bodies = `${dir}/bodies`;
    mkdirSync(this.#bodies, { recursive: true });
    this.#db = new Database(`${dir}/index.sqlite`, { create: true });
    this.#db.run("PRAGMA journal_mode = WAL");
    // Several proxies may share the volume.
    this.#db.run("PRAGMA busy_timeout = 5000");
    this.#db.run(`CREATE TABLE IF NOT EXISTS entries (
      key TEXT PRIMARY KEY, policy TEXT NOT NULL, file TEXT NOT NULL, size INTEGER NOT NULL, used INTEGER NOT NULL
    )`);
  }

  static open(dir: string, options: CacheOptions): ResponseCache {
    const cache = new ResponseCache(dir, options);
    cache.#clock = cache.#db.query<{ used: number | null }, []>("SELECT MAX(used) AS used FROM entries").get()!.used ??
      0;
    cache.#sweep();
    cache.#evict();
    return cache;
  }

  /**
   * Removes the bodies of responses that were being stored when a proxy
   * stopped. Only old ones, as another proxy sharing the volume may be storing
   * a response right now.
   */
  #sweep() {
    const known = new Set(this.#db.query<{ file: string }, []>("SELECT file FROM entries").all().map((r) => r.file));
    const before = Date.now() - SWEEP_AGE;
    for (const name of readdirSync(this.#bodies)) {
      const path = `${this.#bodies}/${name}`;
      try {
        if (!known.has(name) && statSync(path).mtimeMs < before) rmSync(path, { force: true });
      } catch {
        // Removed by another proxy in the meantime.
      }
    }
  }

  #evict() {
    let { total } = this.#db.query<{ total: number | null }, []>("SELECT SUM(size) AS total FROM entries").get()!;
    if ((total ?? 0) <= this.options.maxSize) return;
    for (const row of this.#db.query<Row, []>("SELECT key, file, size FROM entries ORDER BY used").all()) {
      this.#remove(row.key, row.file);
      total = (total ?? 0) - row.size;
      if (total <= this.options.maxSize) break;
    }
  }

  #remove(key: string, file: string) {
    this.#db.query("DELETE FROM entries WHERE key = ?").run(key);
    rmSync(`${this.#bodies}/${file}`, { force: true });
  }

  lookup(req: CacheRequest): Lookup | null {
    if (req.method !== "GET") return null;
    const row = this.#db.query<Row, [string]>("SELECT key, policy, file, size FROM entries WHERE key = ?").get(req.url);
    if (!row) return null;
    const policy = CachePolicy.fromObject(JSON.parse(row.policy));
    const entry: Entry = { key: row.key, policy, file: row.file, status: JSON.parse(row.policy).st };
    if (policy.satisfiesWithoutRevalidation(req)) {
      this.#touch(row.key);
      return { kind: "fresh", status: entry.status, headers: policy.responseHeaders(), body: () => this.#read(entry) };
    }
    const revalidation = policy.revalidationHeaders(req);
    const conditionalHeaders = Object.fromEntries(
      CONDITIONAL.flatMap((h) => h in revalidation ? [[h, revalidation[h]]] : []),
    );
    if (Object.keys(conditionalHeaders).length === 0) return null;
    return { kind: "stale", conditionalHeaders, entry };
  }

  /**
   * Updates a stale entry with the response to its revalidation, returning
   * what to send to the plugin when the stored response is still valid (304).
   */
  revalidated(
    entry: Entry,
    req: CacheRequest,
    res: CacheResponse,
  ): { status: number; headers: Headers; body: () => Readable } | null {
    const { "set-cookie": _cookie, ...headers } = res.headers;
    const { policy, modified } = entry.policy.revalidatedPolicy(req, { status: res.status, headers });
    if (modified) return null;
    this.#db.query("UPDATE entries SET policy = ?, used = ? WHERE key = ?").run(
      JSON.stringify(policy.toObject()),
      this.#now(),
      entry.key,
    );
    return { status: entry.status, headers: policy.responseHeaders(), body: () => this.#read(entry) };
  }

  /** Starts storing the response to `req`, null when it may not be stored. */
  store(req: CacheRequest, res: CacheResponse): CacheWriter | null {
    if (req.method !== "GET" || res.status !== 200) return null;
    // Cookies are never replayed to another client. A response that sets one is only stored when it
    // explicitly allows caching, as it may be personalised otherwise. Some CDNs, eg: Cloudflare, add
    // a cookie to every response.
    const { "set-cookie": cookie, ...headers } = res.headers;
    if (cookie !== undefined && !/\b(public|s-maxage|max-age)\b/i.test(String(headers["cache-control"] ?? ""))) {
      return null;
    }
    res = { status: res.status, headers };
    const policy = new CachePolicy(req, res, { shared: true });
    if (!policy.storable() || policy.timeToLive() <= 0 && !res.headers["etag"] && !res.headers["last-modified"]) {
      return null;
    }
    const length = Number(res.headers["content-length"] ?? NaN);
    if (length > this.options.maxEntrySize) return null;
    const file = randomUUID();
    return new CacheWriter(createWriteStream(`${this.#bodies}/${file}`), this.options.maxEntrySize, (size) => {
      const old = this.#db.query<{ file: string }, [string]>("SELECT file FROM entries WHERE key = ?").get(req.url);
      this.#db.query("INSERT OR REPLACE INTO entries (key, policy, file, size, used) VALUES (?, ?, ?, ?, ?)").run(
        req.url,
        JSON.stringify(policy.toObject()),
        file,
        size,
        this.#now(),
      );
      if (old) rmSync(`${this.#bodies}/${old.file}`, { force: true });
      this.#evict();
    }, () => rmSync(`${this.#bodies}/${file}`, { force: true }));
  }

  // Strictly increasing, so the order things were used in is kept even within the same millisecond.
  #now(): number {
    return this.#clock = Math.max(Date.now(), this.#clock + 1);
  }

  #touch(key: string) {
    this.#db.query("UPDATE entries SET used = ? WHERE key = ?").run(this.#now(), key);
  }

  #read(entry: Entry): Readable {
    const stream = createReadStream(`${this.#bodies}/${entry.file}`);
    // Forget an entry whose body has gone, rather than fail every request for it from then on.
    stream.on("error", () => {
      try {
        this.#db.query("DELETE FROM entries WHERE key = ? AND file = ?").run(entry.key, entry.file);
      } catch {
        // The next request will try again.
      }
    });
    return stream;
  }

  stats(): CacheStats {
    const { entries, size } = this.#db.query<{ entries: number; size: number | null }, []>(
      "SELECT COUNT(*) AS entries, SUM(size) AS size FROM entries",
    ).get()!;
    return { enabled: true, entries, size: size ?? 0 };
  }

  clear() {
    for (const row of this.#db.query<Row, []>("SELECT key, file FROM entries").all()) this.#remove(row.key, row.file);
  }

  close() {
    this.#db.close();
  }
}

/** Writes a response body to the cache as it is streamed to the plugin, abandoning it if it gets too large. */
export class CacheWriter {
  #size = 0;
  #done = false;

  constructor(
    readonly stream: WriteStream,
    readonly maxSize: number,
    readonly onCommit: (size: number) => void,
    readonly onAbort: () => void,
  ) {
    stream.on("error", () => this.abort());
  }

  write(chunk: Buffer) {
    if (this.#done) return;
    this.#size += chunk.length;
    if (this.#size > this.maxSize) return this.abort();
    this.stream.write(chunk);
  }

  end() {
    if (this.#done) return;
    this.#done = true;
    this.stream.end(() => {
      try {
        this.onCommit(this.#size);
      } catch {
        this.onAbort();
      }
    });
  }

  abort() {
    if (this.#done) return;
    this.#done = true;
    this.stream.destroy();
    this.onAbort();
  }
}
