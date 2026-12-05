import { describe, expect, test } from "bun:test";
import { OidcCredential } from "@doup/proxy";
import { join } from "node:path";
import { DEFAULT_CONCURRENCY, DoupBotConfigFile, gitAuth, loadOrDefaultWithEnv, sharedAuthFor } from "./bot.ts";
import { type Json, varsToValue } from "./env.ts";
import { loadWithEnv } from "./file.ts";
import { caught, fileCause, json, noVars, tempDir, varsOf } from "./test-support.ts";

const KEY = `-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAABAAAAMwAAAAtzc2gtZW
QyNTUxOQAAACDKd+K7eJM8z8sJsrpdUXVA8hBGUJp64dup4cIBPuct5gAAAIifO9uBnzvb
gQAAAAtzc2gtZWQyNTUxOQAAACDKd+K7eJM8z8sJsrpdUXVA8hBGUJp64dup4cIBPuct5g
AAAEA6+0Orvqxdr2p9QlEVw8/9gv6ZvCln+LCN5AniT8H4L8p34rt4kzzPywmyul1RdUDy
EEZQmnrh26nhwgE+5y3mAAAAAAECAwQF
-----END OPENSSH PRIVATE KEY-----
`;

const ENCRYPTED_KEY = `-----BEGIN OPENSSH PRIVATE KEY-----
b3BlbnNzaC1rZXktdjEAAAAACmFlczI1Ni1jdHIAAAAGYmNyeXB0AAAAGAAAABBDpXpMKy
CdjRXpTI1eQiu3AAAAGAAAAAEAAAAzAAAAC3NzaC1lZDI1NTE5AAAAIHoVXI0VfEIfNnNd
ldB06YkKBCP507gNV+SOAG1N7sDBAAAAkPmfdNXYgE3sy3LHiexh3dWD6z+46Ha+56zQsP
MTgSCv2R3P2TKcAWM6xBz2F+DPl2LmJjPnQpjnWmsSdQide8PEFAWBzMwD+5eqbaAYc9CV
e2ib0aFVKiVUzE6DRDzus8KkMcXKYrMd1Rqveqfv0ViLubdeLr4ELJewvgpCOVvbKVNoCH
y5yYJ2PSeOZakF6g==
-----END OPENSSH PRIVATE KEY-----
`;

const HTTPS_REPO = { origin: "https://github.com/a/b.git" };

const configJson = (repo: unknown, extra: Record<string, unknown> = {}) => json({ ...extra, repos: [repo] });
const fromJson = (repo: unknown, extra: Record<string, unknown> = {}) =>
  DoupBotConfigFile.fromJson(configJson(repo, extra));
const env = (vars: Record<string, string>) => varsToValue(Object.entries(vars), DoupBotConfigFile.envPrefix);
const valid = (value: unknown) => {
  try {
    DoupBotConfigFile.validate(value as Json);
    return true;
  } catch {
    return false;
  }
};

async function roundTrips(config: DoupBotConfigFile) {
  expect(await DoupBotConfigFile.fromJson(config.toJson())).toEqual(config);
  expect(await DoupBotConfigFile.fromYaml(config.toYaml())).toEqual(config);
}

/** Writes a config file with one https repo, then loads it with the given env vars applied. */
async function loadWith(vars: Record<string, string>) {
  const dir = await tempDir();
  await dir.write("doupbot.json", configJson(HTTPS_REPO));
  return { dir, loaded: loadWithEnv(DoupBotConfigFile, dir.path, env(vars), noVars) };
}

describe("auth", () => {
  test("none round trips", async () => {
    const config = await fromJson(HTTPS_REPO);
    expect(config.repos[0]!.auth).toBeNull();
    await roundTrips(config);
  });

  test("https round trips", async () => {
    const config = await fromJson({ ...HTTPS_REPO, auth: { user: "u", pass: "p" } });
    expect(config.repos[0]!.auth).toEqual({ kind: "https", user: "u", pass: "p" });
    expect(gitAuth(config.repos[0]!.auth!)).toEqual({ kind: "https", user: "u", pass: "p" });
    await roundTrips(config);
  });

  test("an inline ssh key round trips", async () => {
    const config = await fromJson({ origin: "git@github.com:a/b.git", auth: { key: KEY } });
    expect(config.repos[0]!.auth).toEqual({ kind: "ssh", key: KEY, keyPath: null });
    expect(gitAuth(config.repos[0]!.auth!)).toEqual({ kind: "ssh", key: KEY });
    await roundTrips(config);
  });

  test("an ssh key path is read & round trips as a path", async () => {
    await using dir = await tempDir();
    const path = await dir.write("id_ed25519", KEY);
    const config = await fromJson({ origin: "git@github.com:a/b.git", auth: { keyPath: path } });
    expect(config.repos[0]!.auth).toEqual({ kind: "ssh", key: KEY, keyPath: path });
    expect(JSON.parse(config.toJson()).repos[0].auth).toEqual({ keyPath: path });
  });

  test("an ssh key file with invalid contents is rejected", async () => {
    await using dir = await tempDir();
    const path = await dir.write("id_ed25519", "not a key");
    const error = await caught(() => fromJson({ origin: "git@github.com:a/b.git", auth: { keyPath: path } }));
    expect(error.is("invalidSshKey") && error.detail.path).toBe(path);
  });

  test("a missing ssh key file is rejected", async () => {
    const error = await caught(() =>
      fromJson({ origin: "git@github.com:a/b.git", auth: { keyPath: "/does/not/exist" } })
    );
    expect(error.detail).toEqual({ kind: "sshKeyNotFound", path: "/does/not/exist", searched: ["/does/not/exist"] });
  });

  // Tests run in the package's dir, so a relative `package.json` exists in the current dir but is not a key.
  const writeKeyPathConfig = (dir: { write(name: string, text: string): Promise<string> }, keyPath: string) =>
    dir.write("doupbot.json", configJson({ origin: "git@github.com:a/b.git", auth: { keyPath: keyPath } }));

  test("a relative key path resolves against the config file's dir first", async () => {
    await using dir = await tempDir();
    await dir.write("package.json", KEY);
    await writeKeyPathConfig(dir, "package.json");

    const loaded = await loadWithEnv(DoupBotConfigFile, dir.path, {}, noVars);
    const expected = { kind: "ssh", key: KEY, keyPath: "package.json" } as const;
    expect(loaded.merged.repos[0]!.auth).toEqual(expected);
    expect(loaded.file!.repos[0]!.auth).toEqual(expected);
  });

  test("a relative key path falls back to the current dir", async () => {
    await using dir = await tempDir();
    const file = await writeKeyPathConfig(dir, "package.json");
    const cause = fileCause(await caught(() => DoupBotConfigFile.fromFile(file)));
    expect(cause.is("invalidSshKey") && cause.detail.path).toBe("package.json");
  });

  test("a relative key path found in neither dir lists both", async () => {
    await using dir = await tempDir();
    const file = await writeKeyPathConfig(dir, "missing_key");
    const cause = fileCause(await caught(() => DoupBotConfigFile.fromFile(file)));
    expect(cause.is("sshKeyNotFound") && cause.detail.searched).toEqual([join(dir.path, "missing_key"), "missing_key"]);
  });

  test("an encrypted ssh key is rejected", async () => {
    const error = await caught(() => fromJson({ origin: "git@github.com:a/b.git", auth: { key: ENCRYPTED_KEY } }));
    expect(error.detail).toEqual({ kind: "encryptedSshKey", path: null });
  });

  test("ssh keys referencing env vars are only checked once resolved", async () => {
    await using dir = await tempDir();
    const file = await dir.write(
      "doupbot.json",
      configJson({ origin: "git@github.com:a/b.git", auth: { key: "${env:SSH_KEY}" } }),
    );
    expect((await DoupBotConfigFile.fromFile(file)).repos[0]!.auth).toEqual({
      kind: "ssh",
      key: "${env:SSH_KEY}",
      keyPath: null,
    });

    const loaded = await loadWithEnv(DoupBotConfigFile, dir.path, {}, varsOf({ SSH_KEY: KEY }));
    expect(loaded.merged.repos[0]!.auth).toEqual({ kind: "ssh", key: KEY, keyPath: null });

    const error = await caught(() => loadWithEnv(DoupBotConfigFile, dir.path, {}, varsOf({ SSH_KEY: ENCRYPTED_KEY })));
    expect(error.detail).toEqual({ kind: "encryptedSshKey", path: null });
  });

  test("schema errors never include a resolved secret", async () => {
    await using dir = await tempDir();
    await dir.write("doupbot.json", configJson({ origin: "git@github.com:a/b.git", auth: { key: "${env:SSH_KEY}" } }));
    const vars = varsOf({ SSH_KEY: "-----BEGIN RSA PRIVATE KEY-----\nsecret" });
    const error = await caught(() => loadWithEnv(DoupBotConfigFile, dir.path, {}, vars));
    expect(error.is("schema") && error.detail.violation.pointer).toStartWith("/repos/0/auth");
    expect(`${error.message} ${JSON.stringify(error.detail)}`).not.toContain("secret");
  });

  test("the schema rejects mismatched auth", () => {
    for (
      const repo of [
        { origin: "git@github.com:a/b.git", auth: { user: "u", pass: "p" } },
        { origin: "https://github.com/a/b.git", auth: { key: KEY } },
        { origin: "https://github.com/a/b.git", auth: { keyPath: "/k" } },
        { origin: "https://github.com/a/b.git", auth: { user: "u" } },
        { origin: "git@github.com:a/b.git", auth: { key: KEY, keyPath: "/k" } },
        { origin: "git@github.com:a/b.git", auth: {} },
        { origin: "git@github.com:a/b.git", auth: { key: "/k" } },
        { origin: "git@github.com:a/b.git", auth: { keyPath: "" } },
      ]
    ) {
      expect(valid({ repos: [repo] })).toBe(false);
    }
  });

  test("the schema only accepts OpenSSH key text or an env var reference as a key", () => {
    const keyValid = (key: string) => valid({ repos: [{ origin: "git@github.com:a/b.git", auth: { key } }] });
    expect(keyValid(KEY)).toBe(true);
    expect(keyValid("${env:SSH_KEY}")).toBe(true);
    expect(keyValid("/home/me/.ssh/id_ed25519")).toBe(false);
    expect(keyValid("not a key")).toBe(false);
    expect(keyValid("-----BEGIN RSA PRIVATE KEY-----\nabc\n-----END RSA PRIVATE KEY-----")).toBe(false);
  });
});

describe("shared auth", () => {
  test("is used by repos without their own once resolved", async () => {
    await using dir = await tempDir();
    const keyFile = await dir.write("id_ed25519", KEY);
    const config = {
      auth: { https: { user: "x-access-token", pass: "${env:TOKEN}" }, ssh: { keyPath: keyFile } },
      repos: [
        HTTPS_REPO,
        { origin: "https://github.com/c/d.git", auth: { user: "own", pass: "p" } },
        { origin: "git@github.com:e/f.git" },
      ],
    };
    const file = await dir.write("doupbot.json", json(config));
    const loaded = await loadWithEnv(DoupBotConfigFile, dir.path, {}, varsOf({ TOKEN: "abc" }));

    const repos = loaded.merged.repos;
    expect(repos[0]!.auth).toEqual({ kind: "https", user: "x-access-token", pass: "abc" });
    expect(repos[1]!.auth).toEqual({ kind: "https", user: "own", pass: "p" });
    expect(repos[2]!.auth).toEqual({ kind: "ssh", key: KEY, keyPath: keyFile });

    // The literal view is left exactly as written, so it can be saved.
    expect(loaded.file!.repos[0]!.auth).toBeNull();
    expect(loaded.file!.auth!.https!.pass).toBe("${env:TOKEN}");
    await loaded.file!.save();
    expect(await Bun.file(file).json()).toEqual(config);
  });

  test("of the wrong kind is not used", () => {
    const auth = { https: { kind: "https", user: "u", pass: "p" } as const, ssh: null };
    expect(sharedAuthFor(auth, "http://example.com/a.git")).toEqual(auth.https);
    expect(sharedAuthFor(auth, "ssh://git@example.com/a.git")).toBeNull();
    expect(sharedAuthFor(auth, "git@example.com:a.git")).toBeNull();
  });

  test("can come from the env", async () => {
    await using dir = await tempDir();
    await dir.write("doupbot.json", configJson(HTTPS_REPO));
    const overrides = env({ DOUP_BOT_AUTH__HTTPS__USER: "x-access-token", DOUP_BOT_AUTH__HTTPS__PASS: "${env:TOKEN}" });
    const loaded = await loadWithEnv(DoupBotConfigFile, dir.path, overrides, varsOf({ TOKEN: "abc" }));
    expect(loaded.merged.repos[0]!.auth).toEqual({ kind: "https", user: "x-access-token", pass: "abc" });
  });

  test("the schema checks the kind of each", () => {
    const authValid = (auth: Json) => valid({ auth, repos: [HTTPS_REPO] });
    expect(authValid({})).toBe(true);
    expect(authValid({ https: { user: "u", pass: "p" }, ssh: { keyPath: "/k" } })).toBe(true);
    expect(authValid({ ssh: { key: "${env:SSH_KEY}" } })).toBe(true);
    expect(authValid({ https: { keyPath: "/k" } })).toBe(false);
    expect(authValid({ ssh: { user: "u", pass: "p" } })).toBe(false);
    expect(authValid({ user: "u", pass: "p" })).toBe(false);
  });
});

describe("concurrency", () => {
  test("defaults & round trips", async () => {
    const defaults = await fromJson(HTTPS_REPO);
    expect(defaults.concurrency).toEqual(DEFAULT_CONCURRENCY);
    expect(defaults.toJson()).not.toContain("concurrency");

    const config = await fromJson(HTTPS_REPO, { concurrency: { repos: 1, applyUpdates: 3, gitOperations: 2 } });
    expect(config.concurrency).toEqual({ ...DEFAULT_CONCURRENCY, repos: 1, applyUpdates: 3, gitOperations: 2 });
    await roundTrips(config);
  });

  test("can be set from the env", async () => {
    const { dir, loaded } = await loadWith({ DOUP_BOT_CONCURRENCY__PLUGIN_CALLS: "16" });
    await using _ = dir;
    const { concurrency } = (await loaded).merged;
    expect(concurrency).toEqual({ ...DEFAULT_CONCURRENCY, pluginCalls: 16 });
  });

  test("the schema rejects invalid limits", () => {
    for (const value of [0, -1, 1.5, "0", "x", " 1"]) {
      expect(valid({ concurrency: { repos: value }, repos: [HTTPS_REPO] })).toBe(false);
    }
    expect(valid({ concurrency: { threads: 2 }, repos: [HTTPS_REPO] })).toBe(false);
  });
});

describe("repoEnv", () => {
  test("allows no vars by default & round trips", async () => {
    const parse = async (repoEnv?: Json) => {
      const config = await fromJson(HTTPS_REPO, repoEnv === undefined ? {} : { repoEnv: repoEnv });
      await roundTrips(config);
      return config;
    };

    const none = await parse();
    expect(none.repoEnv).toEqual([]);
    expect(none.allowsRepoEnv("GITHUB_TOKEN")).toBe(false);
    const some = await parse(["GITHUB_TOKEN"]);
    expect(some.allowsRepoEnv("GITHUB_TOKEN")).toBe(true);
    expect(some.allowsRepoEnv("OTHER")).toBe(false);
    const any = await parse("allowAny");
    expect(any.repoEnv).toBe("allowAny");
    expect(any.allowsRepoEnv("OTHER")).toBe(true);
  });

  test("can be set from the env", async () => {
    {
      const { dir, loaded } = await loadWith({ DOUP_BOT_REPO_ENV: "allowAny" });
      await using _ = dir;
      expect((await loaded).merged.repoEnv).toBe("allowAny");
    }
    const { dir, loaded } = await loadWith({ DOUP_BOT_REPO_ENV__0: "GITHUB_TOKEN" });
    await using _ = dir;
    expect((await loaded).merged.allowsRepoEnv("GITHUB_TOKEN")).toBe(true);
  });

  test("the schema rejects invalid values", () => {
    for (const repoEnv of ["allowAll", ["NOT-A-NAME"], ["${env:X}"], ["A", "A"], true]) {
      expect(valid({ repoEnv: repoEnv, repos: [HTTPS_REPO] })).toBe(false);
    }
  });
});

describe("secrets", () => {
  const SECRETS = {
    githubToken: { value: "${env:GITHUB_TOKEN}", hosts: ["api.github.com", "*.githubusercontent.com"] },
    azure: { oidc: { provider: "azure", tenantId: "t", clientId: "c" }, hosts: ["pkgs.dev.azure.com"] },
    aws: {
      oidc: {
        provider: "aws",
        region: "us-east-1",
        accountId: "${env:AWS_ACCOUNT}",
        roleName: "r",
        domain: "d",
        domainOwner: "123456789012",
      },
      hosts: ["*.amazonaws.com"],
    },
  };

  test("round trip, keeping env var references in the literal view", async () => {
    const config = await fromJson(HTTPS_REPO, { secrets: SECRETS });
    expect(config.secrets.githubToken).toEqual({ value: "${env:GITHUB_TOKEN}", hosts: SECRETS.githubToken.hosts });
    expect(config.secrets.azure).toEqual({
      oidc: { provider: "azure", tenantId: "t", clientId: "c" },
      hosts: ["pkgs.dev.azure.com"],
    });
    expect(JSON.parse(config.toJson()).secrets).toEqual(SECRETS);
    await roundTrips(config);
  });

  test("are resolved in the merged view, with OIDC credentials as the proxy takes them", async () => {
    await using dir = await tempDir();
    await dir.write("doupbot.yaml", Bun.YAML.stringify({ secrets: SECRETS, repos: [HTTPS_REPO] }));
    const loaded = await loadWithEnv(
      DoupBotConfigFile,
      dir.path,
      {},
      varsOf({ GITHUB_TOKEN: "ghp_x", AWS_ACCOUNT: "210987654321" }),
    );
    const { secrets } = loaded.merged;
    expect(secrets.githubToken).toEqual({ value: "ghp_x", hosts: SECRETS.githubToken.hosts });
    for (const secret of [secrets.azure!, secrets.aws!]) {
      expect("oidc" in secret && OidcCredential.safeParse(secret.oidc).success).toBe(true);
    }
  });

  test("can be set from the env", async () => {
    const { dir, loaded } = await loadWith({
      DOUP_BOT_SECRETS__GITHUB_TOKEN__VALUE: "ghp_x",
      DOUP_BOT_SECRETS__GITHUB_TOKEN__HOSTS__0: "api.github.com",
    });
    await using _ = dir;
    expect((await loaded).merged.secrets).toEqual({ githubToken: { value: "ghp_x", hosts: ["api.github.com"] } });
  });

  test("hosts must be valid network rules", async () => {
    const error = await caught(() =>
      fromJson(HTTPS_REPO, { secrets: { x: { value: "v", hosts: ["a.com", "a.com:99999"] } } })
    );
    expect(error.is("invalidNetworkRule") && error.detail.pointer).toBe("/secrets/x/hosts/1");
  });

  test("the schema rejects invalid secrets", () => {
    for (
      const secrets of [
        { GitHub: { value: "v", hosts: ["a.com"] } },
        { x: { value: "v" } },
        { x: { value: "v", hosts: [] } },
        { x: { value: "", hosts: ["a.com"] } },
        { x: { value: "v", oidc: { provider: "azure", tenantId: "t", clientId: "c" }, hosts: ["a.com"] } },
        { x: { oidc: { provider: "azure", tenantId: "t" }, hosts: ["a.com"] } },
        {
          x: {
            oidc: { provider: "aws", region: "r", accountId: "1", roleName: "r", domain: "d", domainOwner: "1" },
            hosts: ["a.com"],
          },
        },
        { x: { oidc: { provider: "jfrog", url: "http://acme.jfrog.io", providerName: "p" }, hosts: ["a.com"] } },
        { x: { oidc: { provider: "nope" }, hosts: ["a.com"] } },
      ]
    ) {
      expect(valid({ secrets, repos: [HTTPS_REPO] })).toBe(false);
    }
  });
});

describe("network & proxy", () => {
  test("round trip & default to nothing denied & the cache on", async () => {
    const defaults = await fromJson(HTTPS_REPO);
    expect(defaults.network).toEqual({ deny: [] });
    expect(defaults.proxy).toEqual({ cache: {} });
    expect(defaults.toJson()).not.toContain("network");
    expect(defaults.toJson()).not.toContain("proxy");

    const config = await fromJson(HTTPS_REPO, {
      network: { deny: ["169.254.169.254"] },
      proxy: { cache: { volume: "my-cache", maxSize: 1024, maxEntrySize: "512" } },
    });
    expect(config.network).toEqual({ deny: ["169.254.169.254"] });
    expect(config.proxy).toEqual({ cache: { volume: "my-cache", maxSize: 1024, maxEntrySize: 512 } });
    await roundTrips(config);

    const off = await fromJson(HTTPS_REPO, { proxy: { cache: false } });
    expect(off.proxy).toEqual({ cache: false });
    await roundTrips(off);
  });

  test("can be set from the env", async () => {
    const { dir, loaded } = await loadWith({ DOUP_BOT_PROXY__CACHE: "false", DOUP_BOT_NETWORK__DENY__0: "10.0.0.0/8" });
    await using _ = dir;
    const { merged } = await loaded;
    expect(merged.proxy).toEqual({ cache: false });
    expect(merged.network).toEqual({ deny: ["10.0.0.0/8"] });
  });

  test("deny rules must be valid", async () => {
    const error = await caught(() => fromJson(HTTPS_REPO, { network: { deny: ["not a host"] } }));
    expect(error.is("invalidNetworkRule") && error.detail.pointer).toBe("/network/deny/0");
  });

  test("the schema rejects invalid values", () => {
    for (
      const extra of [
        { network: { allow: ["a.com"] } },
        { proxy: { cache: { maxSize: 0 } } },
        { proxy: { cache: { volume: "/abs" } } },
        { proxy: { cache: "off" } },
        { proxy: { image: "x" } },
      ]
    ) {
      expect(valid({ ...extra, repos: [HTTPS_REPO] })).toBe(false);
    }
  });
});

describe("the schema", () => {
  test("requires at least one repo", () => {
    expect(valid({})).toBe(false);
    expect(valid({ repos: [] })).toBe(false);
  });

  test("rejects unknown keys, including the dropped gitBackend", () => {
    expect(valid({ $schema: "./s.json", repos: [HTTPS_REPO] })).toBe(true);
    expect(valid({ log: "x", repos: [HTTPS_REPO] })).toBe(false);
    expect(valid({ gitBackend: "git_cli", repos: [HTTPS_REPO] })).toBe(false);
    expect(valid({ repos: [{ ...HTTPS_REPO, x: "y" }] })).toBe(false);
  });

  test("parses the documented yaml", async () => {
    const yaml = `
$schema: ./path/to/bot.schema.json
repos:
  - origin: https://forge-provider.com/path/to/repo.git
  - origin: https://forge-provider.com/path/to/repo.git
    auth:
      user: foo
      pass: bar
  - origin: git@forge-provider.com:path/to/repo.git
    auth:
      key: |
${KEY.trimEnd().split("\n").map((line) => `        ${line}`).join("\n")}
`;
    const config = await DoupBotConfigFile.fromYaml(yaml);
    expect(config.repos).toHaveLength(3);
    expect(config.repos[0]!.auth).toBeNull();
    expect(config.repos[2]!.auth).toEqual({ kind: "ssh", key: KEY, keyPath: null });
    await roundTrips(config);
  });
});

describe("env overrides", () => {
  test("override file values, but are never saved to it", async () => {
    const { dir, loaded } = await loadWith({ DOUP_BOT_REPOS__0__ORIGIN: "https://github.com/c/d.git" });
    await using _ = dir;
    const { merged, file } = await loaded;
    expect(merged.repos[0]!.origin).toBe("https://github.com/c/d.git");
    expect(file!.repos[0]!.origin).toBe("https://github.com/a/b.git");

    expect((await caught(() => merged.save())).kind).toBe("noSource");
    await file!.save();
    const saved = await Bun.file(join(dir.path, "doupbot.json")).text();
    expect(saved).toContain("https://github.com/a/b.git");
    expect(saved).not.toContain("c/d.git");
  });

  test("can add array items", async () => {
    const { dir, loaded } = await loadWith({ DOUP_BOT_REPOS__1__ORIGIN: "https://github.com/c/d.git" });
    await using _ = dir;
    const { merged, file } = await loaded;
    expect(merged.repos).toHaveLength(2);
    expect(file!.repos).toHaveLength(1);
  });

  test("can supply partial overrides", async () => {
    const { dir, loaded } = await loadWith({ DOUP_BOT_REPOS__0__AUTH__USER: "u", DOUP_BOT_REPOS__0__AUTH__PASS: "p" });
    await using _ = dir;
    const { merged, file } = await loaded;
    expect(merged.repos[0]!.auth).toEqual({ kind: "https", user: "u", pass: "p" });
    expect(file!.repos[0]!.auth).toBeNull();
  });

  test("can supply a nested key with underscores", async () => {
    await using dir = await tempDir();
    const keyFile = await dir.write("id_ed25519", KEY);
    await dir.write("doupbot.json", configJson({ origin: "git@github.com:a/b.git" }));
    const loaded = await loadWithEnv(
      DoupBotConfigFile,
      dir.path,
      env({ DOUP_BOT_REPOS__0__AUTH__KEY_PATH: keyFile }),
      noVars,
    );
    expect(loaded.merged.repos[0]!.auth).toEqual({ kind: "ssh", key: KEY, keyPath: keyFile });
    expect(loaded.file!.repos[0]!.auth).toBeNull();
  });

  test("invalid & unknown overrides are rejected", async () => {
    for (const name of [
      "DOUP_BOT_REPOS__0__AUTH__KEY",
      "DOUP_BOT_LOG",
      "DOUP_BOT_REPOS__0__ORIGN",
      "DOUP_BOT_REPOS_0_ORIGIN",
    ]) {
      const { dir, loaded } = await loadWith({ [name]: "/k" });
      await using _ = dir;
      expect((await caught(() => loaded)).kind).toBe("schema");
    }
  });

  test("an unknown key is named", async () => {
    const { dir, loaded } = await loadWith({ DOUP_BOT_LOG: "x" });
    await using _ = dir;
    expect((await caught(() => loaded)).message).toContain("'log'");
  });

  test("load from the env alone when no file exists", async () => {
    await using dir = await tempDir();
    const loaded = await loadWithEnv(
      DoupBotConfigFile,
      dir.path,
      env({ DOUP_BOT_REPOS__0__ORIGIN: "https://github.com/c/d.git" }),
      noVars,
    );
    expect(loaded.file).toBeNull();
    expect(loaded.merged.repos[0]!.origin).toBe("https://github.com/c/d.git");
  });
});

describe("loadOrDefault", () => {
  test("needs no file or repos", async () => {
    await using dir = await tempDir();
    const loaded = await loadOrDefaultWithEnv(dir.path, env({ DOUP_BOT_CONCURRENCY__REPOS: "1" }), noVars);
    expect(loaded.file).toBeNull();
    expect(loaded.merged.repos).toEqual([]);
    expect(loaded.merged.concurrency.repos).toBe(1);

    // The env is still validated.
    expect((await caught(() => loadOrDefaultWithEnv(dir.path, env({ DOUP_BOT_NOPE: "x" }), noVars))).kind).toBe(
      "schema",
    );
    const repos = env({ DOUP_BOT_REPOS__0__ORIGIN: "https://github.com/c/d.git" });
    expect((await loadOrDefaultWithEnv(dir.path, repos, noVars)).merged.repos).toHaveLength(1);

    // As is a file, when one is found.
    await dir.write("doupbot.yaml", "repos: []\n");
    expect((await caught(() => loadOrDefaultWithEnv(dir.path, env({}), noVars))).kind).toBe("file");
  });
});
