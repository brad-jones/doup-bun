import { describe, expect, test } from "bun:test";
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { type JsonObject } from "./env.ts";
import { ConfigFile, loadWithEnv } from "./file.ts";
import { caught, fileCause, noVars, tempDir, varsOf } from "./test-support.ts";

/** A minimal config, with names unlikely to exist above the temp dir. */
class TestConfig extends ConfigFile {
  static readonly defaultNames = ["doup-config-test.json", "doup-config-test.yaml", "doup-config-test.yml"];
  static readonly envPrefix = "DOUP_CONFIG_TEST";
  static readonly stopAtGitRoot = false;
  static readonly secretRefs = false;
  static readonly validate = () => {};

  constructor(public name: string) {
    super();
  }

  static fromValue(value: JsonObject): TestConfig {
    return new TestConfig(value.name as string);
  }

  toValue(): JsonObject {
    return { name: this.name };
  }
}

describe("locateFile", () => {
  test("finds a file in a parent dir", async () => {
    await using dir = await tempDir();
    const file = await dir.write("doup-config-test.json", "");
    const start = join(dir.path, "a/b");
    await mkdir(start, { recursive: true });
    expect(await TestConfig.locateFile(start)).toBe(file);
  });

  test("prefers the nearest dir", async () => {
    await using dir = await tempDir();
    await dir.write("doup-config-test.json", "");
    const nearer = await dir.write("a/doup-config-test.yml", "");
    const start = join(dir.path, "a/b");
    await mkdir(start, { recursive: true });
    expect(await TestConfig.locateFile(start)).toBe(nearer);
  });

  test("prefers earlier names within a dir", async () => {
    await using dir = await tempDir();
    for (const name of TestConfig.defaultNames) await dir.write(name, "");
    expect(await TestConfig.locateFile(dir.path)).toBe(join(dir.path, "doup-config-test.json"));
    await rm(join(dir.path, "doup-config-test.json"));
    expect(await TestConfig.locateFile(dir.path)).toBe(join(dir.path, "doup-config-test.yaml"));
  });

  test("skips dirs with a config name", async () => {
    await using dir = await tempDir();
    const file = await dir.write("doup-config-test.json", "");
    await mkdir(join(dir.path, "a/doup-config-test.json"), { recursive: true });
    expect(await TestConfig.locateFile(join(dir.path, "a"))).toBe(file);
  });

  test("searches past git roots by default", async () => {
    await using dir = await tempDir();
    const file = await dir.write("doup-config-test.json", "");
    await mkdir(join(dir.path, "repo/.git"), { recursive: true });
    expect(await TestConfig.locateFile(join(dir.path, "repo"))).toBe(file);
  });
});

describe("files", () => {
  test("save writes yaml back to a yaml file", async () => {
    await using dir = await tempDir();
    const file = await dir.write("doup-config-test.yaml", "name: a\n");
    const config = await TestConfig.fromFile(file);
    expect(config.source).toBe(file);
    config.name = "b";
    await config.save();

    const saved = await Bun.file(file).text();
    expect(() => JSON.parse(saved)).toThrow();
    expect((await TestConfig.fromFile(file)).name).toBe("b");
  });

  test("toFile rejects an unsupported extension", async () => {
    await using dir = await tempDir();
    const file = join(dir.path, "doup-config-test.toml");
    const error = await caught(() => new TestConfig("a").toFile(file));
    expect(error.detail).toEqual({ kind: "unsupportedExtension", path: file });
    expect(await Bun.file(file).exists()).toBe(false);
  });

  test("fromFile rejects an unsupported extension", async () => {
    await using dir = await tempDir();
    const file = await dir.write("doup-config-test.toml", "");
    expect((await caught(() => TestConfig.fromFile(file))).detail).toEqual({
      kind: "unsupportedExtension",
      path: file,
    });
  });

  test("parse failures name the file", async () => {
    await using dir = await tempDir();
    const file = await dir.write("doup-config-test.yaml", "name: [unclosed");
    const error = await caught(() => TestConfig.fromFile(file));
    expect(error.detail).toEqual({ kind: "file", path: file });
    expect(fileCause(error).kind).toBe("parseYaml");
  });

  test("a config built in memory has no source to save to", async () => {
    expect((await caught(() => new TestConfig("a").save())).kind).toBe("noSource");
    expect((await caught(async () => (await TestConfig.fromJson(`{"name":"a"}`)).save())).kind).toBe("noSource");
  });
});

describe("load", () => {
  test("resolves references while the file keeps them for saving", async () => {
    await using dir = await tempDir();
    const file = await dir.write("doup-config-test.yaml", "name: ${env:NAME}\n");

    const loaded = await loadWithEnv(TestConfig, dir.path, null, varsOf({ NAME: "resolved" }));
    expect(loaded.merged.name).toBe("resolved");
    expect(loaded.merged.source).toBeNull();
    expect(loaded.file!.name).toBe("${env:NAME}");
    await loaded.file!.save();
    expect((await TestConfig.fromFile(file)).name).toBe("${env:NAME}");
  });

  test("env overrides may hold references", async () => {
    await using dir = await tempDir();
    const loaded = await loadWithEnv(TestConfig, dir.path, { name: "x-${env:NAME}" }, varsOf({ NAME: "resolved" }));
    expect(loaded.file).toBeNull();
    expect(loaded.merged.name).toBe("x-resolved");
  });

  test("unset references fail to load but not to read the file", async () => {
    await using dir = await tempDir();
    const file = await dir.write("doup-config-test.json", `{ "name": "\${env:UNSET}" }`);
    expect((await TestConfig.fromFile(file)).name).toBe("${env:UNSET}");

    const error = await caught(() => loadWithEnv(TestConfig, dir.path, null, noVars));
    expect(error.detail).toEqual({ kind: "unsetEnvVar", name: "UNSET", pointer: "/name" });
  });

  test("malformed references fail to read the file", async () => {
    await using dir = await tempDir();
    const file = await dir.write("doup-config-test.json", `{ "name": "\${env:NAME" }`);
    expect(fileCause(await caught(() => TestConfig.fromFile(file))).kind).toBe("invalidInterpolation");
  });

  test("reads env overrides from the process", async () => {
    await using dir = await tempDir();
    await dir.write("doup-config-test.json", `{ "name": "file" }`);
    process.env.DOUP_CONFIG_TEST_NAME = "${env:DOUP_CONFIG_TEST_REF}";
    process.env.DOUP_CONFIG_TEST_REF = "env";
    process.env.DOUP_CONFIG_TEST_0_NAME = "scoped";
    try {
      expect((await TestConfig.load({ startDir: dir.path })).merged.name).toBe("env");
      expect((await TestConfig.load({ startDir: dir.path, envScope: "DOUP_CONFIG_TEST_0" })).merged.name).toBe(
        "scoped",
      );
      const error = await caught(() => TestConfig.load({ startDir: dir.path, allowEnv: () => false }));
      expect(error.kind).toBe("envVarNotAllowed");
      expect((await TestConfig.fromEnv()).name).toBe("env");
    } finally {
      delete process.env.DOUP_CONFIG_TEST_NAME;
      delete process.env.DOUP_CONFIG_TEST_REF;
      delete process.env.DOUP_CONFIG_TEST_0_NAME;
    }
  });
});
