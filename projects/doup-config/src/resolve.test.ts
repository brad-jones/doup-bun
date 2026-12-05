import { SessionSecret } from "@doup/proxy";
import { describe, expect, test } from "bun:test";
import { DoupBotConfigFile } from "./bot.ts";
import { loadWithEnv } from "./file.ts";
import { parseImageRef } from "./image-ref.ts";
import { DoupLockFile } from "./lock.ts";
import { DoupRepoConfigFile, DoupRepoPlugin } from "./repo.ts";
import { resolvePlugin } from "./resolve.ts";
import { caught, json, tempDir, varsOf } from "./test-support.ts";

const DIGEST = `sha256:${"a".repeat(64)}`;
const PLACEHOLDER = /^doup_[0-9a-f]{40}$/;

async function bot() {
  return DoupBotConfigFile.fromJson(json({
    secrets: {
      githubToken: { value: "ghp_secret", hosts: ["api.github.com"] },
      azure: { oidc: { provider: "azure", tenantId: "t", clientId: "c" }, hosts: ["pkgs.dev.azure.com"] },
    },
    network: { deny: ["169.254.169.254"] },
    repos: [{ origin: "https://github.com/a/b.git" }],
  }));
}

function lock() {
  const lock = new DoupLockFile();
  lock.insert(parseImageRef("bun@^0.1", "ecosystem"), { tag: "0.1.3", digest: DIGEST });
  lock.insert(parseImageRef("github", "platform"), { tag: "latest", digest: DIGEST });
  return lock;
}

const plugin = (use: string, with_: DoupRepoPlugin["with"] = null, network: DoupRepoPlugin["network"] = null) =>
  new DoupRepoPlugin("ecosystem", use, with_, network);

describe("resolvePlugin", () => {
  test("pins the image to the digest in the lock, or the one it already has", async () => {
    const options = { bot: await bot(), lock: lock() };
    expect(resolvePlugin(plugin("bun@^0.1.0"), options).image).toBe(
      `ghcr.io/brad-jones/doup-bun/ecosystem-bun:0.1.3@${DIGEST}`,
    );
    expect(resolvePlugin(new DoupRepoPlugin("platform", "github"), options).image).toBe(
      `ghcr.io/brad-jones/doup-bun/platform-github:latest@${DIGEST}`,
    );
    expect(resolvePlugin(plugin(`acme/x:1@${DIGEST}`), options).image).toBe(`acme/x:1@${DIGEST}`);
    expect(resolvePlugin(plugin(`acme/x@${DIGEST}`), { ...options, lock: null }).image).toBe(`acme/x@${DIGEST}`);
  });

  test("fails for a plugin that isn't locked, unless it's an exact tag & that's allowed", async () => {
    const options = { bot: await bot(), lock: lock() };
    for (const use of ["bun@^0.2", "bun:0.1.3", "localhost/doup-bun:dev"]) {
      expect((await caught(() => resolvePlugin(plugin(use), options))).detail).toEqual({
        kind: "notLocked",
        plugin: use,
      });
    }
    const unlocked = { ...options, allowUnlockedTags: true };
    expect(resolvePlugin(plugin("localhost/doup-bun:dev"), unlocked).image).toBe("localhost/doup-bun:dev");
    expect((await caught(() => resolvePlugin(plugin("bun@^0.2"), unlocked))).kind).toBe("notLocked");
  });

  test("replaces secret references with fresh placeholders, for the proxy to swap back", async () => {
    const options = { bot: await bot(), lock: lock() };
    const with_ = {
      token: "${secret:githubToken}",
      auth: "Bearer ${secret:githubToken}",
      feed: { t: "${secret:azure}" },
    };
    const resolved = resolvePlugin(plugin("bun@^0.1", with_), options);

    const token = resolved.with.token as string;
    expect(token).toMatch(PLACEHOLDER);
    expect(resolved.with.auth).toBe(`Bearer ${token}`);
    const azure = (resolved.with.feed as { t: string }).t;
    expect(azure).toMatch(PLACEHOLDER);
    expect(azure).not.toBe(token);
    expect(JSON.stringify(resolved.with)).not.toContain("ghp_secret");

    expect(resolved.secrets).toEqual([
      { name: "githubToken", placeholder: token, hosts: ["api.github.com"], value: "ghp_secret" },
      {
        name: "azure",
        placeholder: azure,
        hosts: ["pkgs.dev.azure.com"],
        oidc: { provider: "azure", tenantId: "t", clientId: "c" },
      },
    ]);
    for (const secret of resolved.secrets) expect(SessionSecret.safeParse(secret).success).toBe(true);

    // Fresh for every plugin launch, & the config itself is left alone.
    expect(resolvePlugin(plugin("bun@^0.1", with_), options).with.token).not.toBe(token);
    expect(with_.token).toBe("${secret:githubToken}");
  });

  test("only passes on the secrets that are referenced", async () => {
    const resolved = resolvePlugin(plugin("bun@^0.1", { a: "$${secret:githubToken}" }), {
      bot: await bot(),
      lock: lock(),
    });
    expect(resolved.with).toEqual({ a: "${secret:githubToken}" });
    expect(resolved.secrets).toEqual([]);
  });

  test("fails for a secret the bot config doesn't have", async () => {
    const options = { bot: await bot(), lock: lock() };
    const error = await caught(() => resolvePlugin(plugin("bun@^0.1", { a: ["${secret:nope}"] }), options));
    expect(error.detail).toEqual({ kind: "unknownSecret", name: "nope", plugin: "bun@^0.1", pointer: "/with/a/0" });
  });

  test("fails for secrets without network access", async () => {
    const options = { bot: await bot(), lock: lock() };
    const error = await caught(() => resolvePlugin(plugin("bun@^0.1", { a: "${secret:githubToken}" }, false), options));
    expect(error.detail).toEqual({ kind: "secretsNeedNetwork", plugin: "bun@^0.1" });
  });

  test("defaults the network & always adds the bot's deny list", async () => {
    const options = { bot: await bot(), lock: lock() };
    expect(resolvePlugin(plugin("bun@^0.1"), options).network).toEqual({
      allow: [],
      deny: ["169.254.169.254"],
      cache: true,
    });
    expect(
      resolvePlugin(plugin("bun@^0.1", null, { allow: ["a.com"], deny: ["b.com"], cache: false }), options).network,
    ).toEqual({
      allow: ["a.com"],
      deny: ["b.com", "169.254.169.254"],
      cache: false,
    });
    expect(resolvePlugin(plugin("bun@^0.1", null, false), options).network).toBeNull();
  });

  test("works on a loaded repo config, with its shared with & env var references", async () => {
    await using dir = await tempDir();
    await dir.write(
      "doup.yaml",
      `
with:
  token: \${secret:githubToken}
  api: \${env:API}
platform: { use: github }
ecosystems: [{ use: bun@^0.1 }]
`,
    );
    const { merged } = await loadWithEnv(DoupRepoConfigFile, dir.path, null, varsOf({ API: "https://api" }));
    const options = { bot: await bot(), lock: lock() };
    const resolved = merged.plugins().map((p) => resolvePlugin(p, options));
    expect(resolved.map(({ role, name }) => [role, name])).toEqual([["platform", "github"], ["ecosystem", "bun"]]);
    for (const { with: with_, secrets } of resolved) {
      expect(with_.api).toBe("https://api");
      expect(secrets.map((s) => s.placeholder)).toEqual([with_.token as string]);
    }
  });
});
