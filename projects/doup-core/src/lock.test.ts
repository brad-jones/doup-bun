import { DoupLockFile, OFFICIAL_REPOSITORY } from "@doup/config";
import { RegistryError } from "@doup/registry";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ImageRegistry, lock, LockError, type LockReport } from "./lock.ts";

/** A registry held in memory: each repository's tags, with their digests. */
class FakeRegistry implements ImageRegistry {
  readonly images = new Map<string, Map<string, string>>();
  #next = 0;

  publish(repository: string, tag: string): string {
    const digest = `sha256:${(++this.#next).toString(16).padStart(64, "0")}`;
    if (!this.images.has(repository)) this.images.set(repository, new Map());
    this.images.get(repository)!.set(tag, digest);
    return digest;
  }

  async listTags(repository: string) {
    return [...this.images.get(repository)?.keys() ?? []];
  }

  async resolveDigest(repository: string, reference: string) {
    const digest = this.images.get(repository)?.get(reference);
    if (digest === undefined) throw new RegistryError({ kind: "notFound", repository, reference });
    return digest;
  }

  async hasManifest(repository: string, digest: string) {
    return [...this.images.get(repository)?.values() ?? []].includes(digest);
  }
}

const github = `${OFFICIAL_REPOSITORY}/platform-github`;
const cargo = `${OFFICIAL_REPOSITORY}/ecosystem-cargo`;
const npm = `${OFFICIAL_REPOSITORY}/ecosystem-npm`;
const PINNED = `ghcr.io/acme/eco@sha256:${"f".repeat(64)}`;

describe("lock", () => {
  let repo: string;
  let registry: FakeRegistry;

  beforeEach(() => {
    repo = mkdtempSync(join(tmpdir(), "doup-core-lock-"));
    // Stops the config search from leaving the repo.
    mkdirSync(join(repo, ".git"));
    registry = new FakeRegistry();
  });
  afterEach(() => rmSync(repo, { recursive: true, force: true }));

  const config = (platform: string, ecosystems: string[]) =>
    writeFileSync(
      join(repo, "doup.yaml"),
      `platform:\n  use: ${platform}\necosystems:\n${ecosystems.map((e) => `  - use: ${e}\n`).join("")}`,
    );
  const run = () => lock({ startDir: repo, registry });
  const summary = (report: LockReport) => report.plugins.map((p) => `${p.plugin} ${p.tag} ${p.status}`);

  test("locks new plugins, keeps locked ones & removes unused ones", async () => {
    registry.publish(github, "0.1.0");
    registry.publish(github, "latest");
    registry.publish(cargo, "1.0.0");
    registry.publish(npm, "latest");
    config("github@^0.1", ["cargo@1", PINNED]);

    let report = await run();
    expect(summary(report)).toEqual(["github@^0.1 0.1.0 added", "cargo@1 1.0.0 added"]);
    expect(report.written).toBe(true);
    expect(report.lockFile).toBe(join(repo, "doup.lock"));

    // A newer matching release isn't picked up by an existing entry, & a newer digest of a tag isn't either.
    registry.publish(cargo, "1.1.0");
    report = await run();
    expect(summary(report)).toEqual(["github@^0.1 0.1.0 kept", "cargo@1 1.0.0 kept"]);
    expect(report.written).toBe(false);

    config("github@^0.1", ["npm"]);
    report = await run();
    expect(summary(report)).toEqual(["github@^0.1 0.1.0 kept", "npm latest added"]);
    expect(report.removed).toEqual([`${cargo}:1.0.0`]);
    expect(report.written).toBe(true);

    const locked = await DoupLockFile.load(report.lockFile);
    expect(locked!.images.map((image) => image.name)).toEqual([npm, github]);
  });

  test("re-resolves an entry whose digest the registry no longer has", async () => {
    registry.publish(npm, "latest");
    config("ghcr.io/acme/platform:1.0.0@sha256:" + "e".repeat(64), ["npm"]);
    await run();
    // Re-published, so the digest it was locked to is gone.
    const digest = registry.publish(npm, "latest");
    const report = await run();
    expect(report.plugins).toMatchObject([{ plugin: "npm", digest, status: "added" }]);
    expect(report.removed).toEqual([`${npm}:latest`]);
  });

  test("does not write a lock without plugins to lock", async () => {
    config(PINNED, [PINNED]);
    const report = await run();
    expect(report.plugins).toEqual([]);
    expect(report.written).toBe(false);
    expect(existsSync(report.lockFile)).toBe(false);
  });

  test("fails without a config or a matching tag", async () => {
    expect(await run().catch((e) => e)).toMatchObject({ kind: "noConfig" });

    registry.publish(github, "0.1.0");
    config("github@1", [PINNED]);
    const error = await run().catch((e) => e);
    expect(error).toBeInstanceOf(LockError);
    expect(error.detail).toEqual({ kind: "noMatchingTag", plugin: "github@1", range: "1" });

    config("github:2.0.0", [PINNED]);
    const missing = await run().catch((e) => e);
    expect(missing.detail).toEqual({ kind: "plugin", plugin: "github:2.0.0" });
    expect(missing.cause).toBeInstanceOf(RegistryError);
  });
});
