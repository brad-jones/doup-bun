import { describe, expect, test } from "bun:test";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { type Json, layeredVarsToValue, varsToValue } from "./env.ts";
import type { ConfigErrorKind } from "./errors.ts";
import { loadWithEnv } from "./file.ts";
import { DoupRepoConfigFile, DoupRepoPlugin } from "./repo.ts";
import { caught, fileCause, json, noVars, tempDir, varsOf } from "./test-support.ts";

const YAML = `
$schema: ./path/to/repo.schema.json
platform:
  use: github@^1
  with:
    optional: values
ecosystems:
  - use: bun@^0.1.0
  - use: ghcr.io/acme/doup-npm:1.2.3
    with:
      optional: values
    network:
      allow: [registry.npmjs.org]
      cache: false
  - use: localhost/doup-cargo
    network: false
`;

const MINIMAL = { platform: { use: "github@^1" }, ecosystems: [{ use: "bun@^0.1.0" }] };

const valid = (value: unknown) => {
  try {
    DoupRepoConfigFile.validate(value as Json);
    return true;
  } catch {
    return false;
  }
};

/** Writes a minimal config file, then loads it with the given env vars applied under an optional scope. */
async function loadWith(vars: Record<string, string>, scope?: string) {
  const dir = await tempDir();
  await dir.write("doup.json", json(MINIMAL));
  const env = layeredVarsToValue(Object.entries(vars), DoupRepoConfigFile.envPrefix, scope);
  return { dir, loaded: await loadWithEnv(DoupRepoConfigFile, dir.path, env, noVars) };
}

describe("plugins", () => {
  test("parse use, with & network", async () => {
    const config = await DoupRepoConfigFile.fromYaml(YAML);
    expect(config.platform).toEqual(new DoupRepoPlugin("platform", "github@^1", { optional: "values" }));
    expect(config.ecosystems).toEqual([
      new DoupRepoPlugin("ecosystem", "bun@^0.1.0"),
      new DoupRepoPlugin(
        "ecosystem",
        "ghcr.io/acme/doup-npm:1.2.3",
        { optional: "values" },
        { allow: ["registry.npmjs.org"], cache: false },
      ),
      new DoupRepoPlugin("ecosystem", "localhost/doup-cargo", null, false),
    ]);
    expect(config.plugins().map((plugin) => plugin.name())).toEqual(["github", "bun", "acme-doup-npm", "doup-cargo"]);
    expect(config.platform.reference().repository).toBe("ghcr.io/brad-jones/doup-bun/platform-github");
  });

  test("round trip", async () => {
    const config = await DoupRepoConfigFile.fromYaml(YAML);
    expect(await DoupRepoConfigFile.fromYaml(config.toYaml())).toEqual(config);
    expect(await DoupRepoConfigFile.fromJson(config.toJson())).toEqual(config);
  });

  test("a use the schema can't fully check is rejected", async () => {
    const error = await caught(() =>
      DoupRepoConfigFile.fromJson(json({ ...MINIMAL, platform: { use: "github@1.2.3 || x!" } }))
    );
    expect(error.is("invalidPluginRef") && error.detail.plugin).toBe("github@1.2.3 || x!");
  });

  test("network rules must be valid", async () => {
    const config = {
      ...MINIMAL,
      ecosystems: [MINIMAL.ecosystems[0], { use: "bun", network: { deny: ["a.com", "a b"] } }],
    };
    const error = await caught(() => DoupRepoConfigFile.fromJson(json(config)));
    expect(error.is("invalidNetworkRule") && error.detail.pointer).toBe("/ecosystems/1/network/deny/1");
  });

  test("secret references must be well formed", async () => {
    for (
      const [config, pointer] of [
        [{ ...MINIMAL, with: { a: "${secret:Token}" } }, "/with/a"],
        [{ ...MINIMAL, platform: { use: "github", with: { a: ["${secret:x"] } } }, "/platform/with/a/0"],
      ] as const
    ) {
      const error = await caught(() => DoupRepoConfigFile.fromJson(json(config)));
      expect(error.is("invalidInterpolation") && error.detail.pointer).toBe(pointer);
    }
  });

  test("the schema rejects invalid plugins", () => {
    for (
      const platform of [
        "github",
        { github: { a: "b" } },
        { with: { a: "b" } },
        { use: "github", uses: "typo" },
        { use: "not a ref" },
        { use: "./plugin.wasm" },
        { use: "github", registry: "ghcr.io" },
        { use: "github@${env:VERSION}" },
        { use: "github", with: "nope" },
        { use: "github", network: true },
        { use: "github", network: { allow: "a.com" } },
        { use: "github", network: { proxy: "x" } },
      ]
    ) {
      expect(valid({ platform, ecosystems: [{ use: "bun" }] })).toBe(false);
    }
  });

  test("the schema requires at least one ecosystem", () => {
    expect(valid({ platform: { use: "github" }, ecosystems: [] })).toBe(false);
  });

  test("the schema rejects unknown keys outside with", () => {
    const plugin = { use: "github", with: { anything: "goes" } };
    expect(valid({ $schema: "./s.json", platform: plugin, ecosystems: [plugin] })).toBe(true);
    expect(valid({ log: "x", platform: plugin, ecosystems: [plugin] })).toBe(false);
  });

  test("the schema only accepts an object as the shared with", () => {
    expect(valid({ ...MINIMAL, with: { a: "b" } })).toBe(true);
    expect(valid({ ...MINIMAL, with: "nope" })).toBe(false);
  });
});

describe("the shared with", () => {
  const SHARED_WITH_YAML = `
with:
  apiUrl: \${env:API_URL}
  token: \${secret:githubToken}
  nested: { a: shared }
platform:
  use: github@^1
  with:
    nested: { b: own }
ecosystems:
  - use: bun@^1
  - use: cargo@^1
    with:
      token: own
`;

  test("is merged shallowly into every plugin once resolved", async () => {
    await using dir = await tempDir();
    await dir.write("doup.yaml", SHARED_WITH_YAML);
    const loaded = await loadWithEnv(DoupRepoConfigFile, dir.path, null, varsOf({ API_URL: "https://api" }));

    const shared = { apiUrl: "https://api", token: "${secret:githubToken}" };
    const { merged } = loaded;
    expect(merged.platform.with).toEqual({ ...shared, nested: { b: "own" } });
    expect(merged.ecosystems[0]!.with).toEqual({ ...shared, nested: { a: "shared" } });
    expect(merged.ecosystems[1]!.with).toEqual({ ...shared, token: "own", nested: { a: "shared" } });

    // The literal view is left exactly as written, so it can be saved.
    const file = loaded.file!;
    expect(file.with!.apiUrl).toBe("${env:API_URL}");
    expect(file.ecosystems[0]!.with).toBeNull();
    expect((await DoupRepoConfigFile.fromYaml(file.toYaml())).with).toEqual(file.with);
  });

  test("can come from the env", async () => {
    const { dir, loaded } = await loadWith({ DOUP_REPO_WITH__GITHUB_TOKEN: "${secret:githubToken}" });
    await using _ = dir;
    expect(loaded.merged.platform.with).toEqual({ githubToken: "${secret:githubToken}" });
    expect(loaded.merged.ecosystems[0]!.with).toEqual({ githubToken: "${secret:githubToken}" });
  });

  test("env var values are never read as secret references", async () => {
    await using dir = await tempDir();
    await dir.write("doup.json", json({ ...MINIMAL, with: { a: "${env:SNEAKY}" } }));
    const loaded = await loadWithEnv(DoupRepoConfigFile, dir.path, null, varsOf({ SNEAKY: "${secret:githubToken}" }));
    expect(loaded.merged.platform.with).toEqual({ a: "$${secret:githubToken}" });
  });

  test("may only reference the env vars that are allowed", async () => {
    await using dir = await tempDir();
    await dir.write("doup.yaml", SHARED_WITH_YAML);
    const vars = { lookup: () => "https://api", allow: (name: string) => name !== "API_URL" };
    const error = await caught(() => loadWithEnv(DoupRepoConfigFile, dir.path, null, vars));
    expect(error.detail).toEqual({ kind: "envVarNotAllowed", name: "API_URL", pointer: "/with/apiUrl" });
  });
});

describe("files", () => {
  test("the lock file is next to the config file", async () => {
    await using dir = await tempDir();
    const file = await dir.write("doup.yaml", "platform: { use: github }\necosystems: [{ use: bun }]\n");
    expect((await DoupRepoConfigFile.fromFile(file)).lockPath()).toBe(join(dir.path, "doup.lock"));
    expect((await DoupRepoConfigFile.fromYaml(YAML)).lockPath()).toBeNull();
  });

  test("locateFile stops at the git root", async () => {
    await using dir = await tempDir();
    await dir.write("doup.json", "");
    await mkdir(join(dir.path, "repo/.git/x"), { recursive: true });
    await mkdir(join(dir.path, "repo/sub"), { recursive: true });
    expect(await DoupRepoConfigFile.locateFile(join(dir.path, "repo/sub"))).toBeNull();

    const file = await dir.write("repo/doup.yaml", "");
    expect(await DoupRepoConfigFile.locateFile(join(dir.path, "repo/sub"))).toBe(file);
  });

  test("invalid files are named", async () => {
    await using dir = await tempDir();
    for (const [name, text, kind] of [
      ["doup.yaml", "platform: [unclosed", "parseYaml"],
      ["doup.json", `{ "platform": {} }`, "schema"],
    ]) {
      const file = await dir.write(name!, text!);
      const error = await caught(() => DoupRepoConfigFile.fromFile(file));
      expect(error.detail).toEqual({ kind: "file", path: file });
      expect(fileCause(error).kind).toBe(kind as ConfigErrorKind);
    }
  });
});

describe("env overrides", () => {
  test("the repo's scope wins over every repo's", async () => {
    const scope = DoupRepoConfigFile.repoEnvPrefix(0);
    expect(scope).toBe("DOUP_REPO_0");
    const { dir, loaded } = await loadWith({
      DOUP_REPO_PLATFORM__USE: "gitlab@^2",
      DOUP_REPO_0_PLATFORM__USE: "bitbucket@^3",
      DOUP_REPO_0_ECOSYSTEMS__0__WITH__SOME_KEY: "baz",
    }, scope);
    await using _ = dir;
    expect(loaded.merged.platform.use).toBe("bitbucket@^3");
    expect(loaded.merged.ecosystems[0]!.with).toEqual({ someKey: "baz" });
  });

  test("other repos' scopes don't apply", async () => {
    const { dir, loaded } = await loadWith(
      { DOUP_REPO_PLATFORM__USE: "gitlab@^2", DOUP_REPO_0_PLATFORM__USE: "bitbucket@^3" },
      DoupRepoConfigFile.repoEnvPrefix(1),
    );
    await using _ = dir;
    expect(loaded.merged.platform.use).toBe("gitlab@^2");
    expect(loaded.file!.platform.use).toBe("github@^1");
  });

  test("other repos' scopes alone leave the file intact", async () => {
    const { dir, loaded } = await loadWith(
      { DOUP_REPO_0_PLATFORM__USE: "bitbucket@^3" },
      DoupRepoConfigFile.repoEnvPrefix(1),
    );
    await using _ = dir;
    expect(loaded.merged.plugins()).toEqual(loaded.file!.plugins());
  });

  test("can set a plugin's with & network", async () => {
    const { dir, loaded } = await loadWith({
      DOUP_REPO_PLATFORM__WITH__FOO: "bar",
      DOUP_REPO_ECOSYSTEMS__0__NETWORK__ALLOW__0: "registry.npmjs.org",
      DOUP_REPO_ECOSYSTEMS__0__NETWORK__CACHE: "false",
      DOUP_REPO_ECOSYSTEMS__1__USE: "cargo",
      DOUP_REPO_ECOSYSTEMS__1__NETWORK: "false",
    });
    await using _ = dir;
    const { merged } = loaded;
    expect(merged.platform.with).toEqual({ foo: "bar" });
    expect(merged.ecosystems[0]!.network).toEqual({ allow: ["registry.npmjs.org"], cache: false });
    expect(merged.ecosystems[1]!.network).toBe(false);
    expect(loaded.file!.platform.with).toBeNull();
  });

  test("load from the (scoped) env alone when no file exists", async () => {
    await using dir = await tempDir();
    for (const prefix of ["DOUP_REPO", "DOUP_REPO_0"]) {
      const env = layeredVarsToValue(
        [[`${prefix}_PLATFORM__USE`, "github@^1"], [`${prefix}_ECOSYSTEMS__0__USE`, "bun@1.2.3"]],
        DoupRepoConfigFile.envPrefix,
        DoupRepoConfigFile.repoEnvPrefix(0),
      );
      const loaded = await loadWithEnv(DoupRepoConfigFile, dir.path, env, noVars);
      expect(loaded.file).toBeNull();
      expect(loaded.merged.ecosystems[0]!.use).toBe("bun@1.2.3");
    }
  });

  test("no file & an incomplete env is rejected", async () => {
    await using dir = await tempDir();
    const env = varsToValue([], DoupRepoConfigFile.envPrefix);
    expect((await caught(() => loadWithEnv(DoupRepoConfigFile, dir.path, env, noVars))).kind).toBe("schema");
  });
});
