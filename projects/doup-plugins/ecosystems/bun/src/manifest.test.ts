import { describe, expect, test } from "bun:test";
import { lockedEntry, parseLock } from "./lockfile.ts";
import { declarations, declaredValue, type Manifest, parseSpec, setValue } from "./manifest.ts";
import { bunLock } from "./test-support.ts";
import { isIgnored, parseGitignore } from "./walk.ts";

const manifest = (json: Record<string, unknown>): Manifest => ({ path: "package.json", text: "", json });

describe("parseSpec", () => {
  test("registry ranges & npm aliases are declarations", () => {
    expect(parseSpec("ms", "^2.1.0")).toEqual({ name: "ms", range: "^2.1.0", npmAlias: false });
    expect(parseSpec("ms2", "npm:ms@~2.0.0")).toEqual({ name: "ms", range: "~2.0.0", npmAlias: true });
    expect(parseSpec("t", "npm:@types/node@>=20")).toEqual({ name: "@types/node", range: ">=20", npmAlias: true });
  });

  test("anything else is not", () => {
    for (
      const spec of [
        "workspace:*",
        "catalog:",
        "file:../x",
        "link:x",
        "github:o/r",
        "o/r",
        "git+https://github.com/o/r.git",
        "https://example.com/x.tgz",
        "latest",
        "npm:ms",
        "<0.0.0-0",
      ]
    ) {
      expect(parseSpec("x", spec)).toBeNull();
    }
    expect(parseSpec("x", { version: "1" })).toBeNull();
  });
});

describe("declarations", () => {
  test("are read from every section & catalog", () => {
    const found = declarations(manifest({
      dependencies: { a: "^1", local: "workspace:*" },
      devDependencies: { b: "~2.0.0" },
      optionalDependencies: { c: "3" },
      peerDependencies: { d: "^4 || ^5" },
      overrides: { e: "5.0.0", nested: { f: "1" }, ref: "$a" },
      resolutions: { "**/g": "6.0.0", "parent/child": "1.0.0" },
      catalog: { h: "^7" },
      catalogs: { testing: { i: "^8" } },
      workspaces: { packages: ["pkgs/*"], catalog: { j: "^9" }, catalogs: { x: { k: "^10" } } },
    }));
    expect(found.map((d) => [d.kind, d.path.join("."), d.alias, d.name])).toEqual([
      ["dependencies", "dependencies.a", "a", "a"],
      ["devDependencies", "devDependencies.b", "b", "b"],
      ["optionalDependencies", "optionalDependencies.c", "c", "c"],
      ["peerDependencies", "peerDependencies.d", "d", "d"],
      ["overrides", "overrides.e", "e", "e"],
      ["resolutions", "resolutions.**/g", "g", "g"],
      ["catalog", "catalog.h", "h", "h"],
      ["catalog", "catalogs.testing.i", "i", "i"],
      ["catalog", "workspaces.catalog.j", "j", "j"],
      ["catalog", "workspaces.catalogs.x.k", "k", "k"],
    ]);
  });

  test("are rewritten in place, keeping the formatting & npm aliases", () => {
    const text = `{\n  // comment\n  "dependencies": {\n    "ms2": "npm:ms@^2.0.0",   \n    "a": "1"\n  }\n}\n`;
    const [ms2] = declarations({ path: "package.json", text, json: Bun.JSONC.parse(text) as Record<string, unknown> });
    expect(setValue(text, ms2!.path, declaredValue(ms2!, "^2.1.3"))).toBe(
      `{\n  // comment\n  "dependencies": {\n    "ms2": "npm:ms@^2.1.3",   \n    "a": "1"\n  }\n}\n`,
    );
  });
});

describe("bun.lock", () => {
  const text = bunLock(
    { "": { name: "root" }, "pkgs/a": { name: "a" } },
    { ms: "ms@2.1.3", ms2: "ms@2.0.0", "a/ms": "ms@2.1.1", other: "other@1.0.0" },
  );
  const lock = parseLock("bun.lock", text);

  test("a workspace's own copy wins over the hoisted one", () => {
    expect(lockedEntry(lock, "", "ms", "ms")).toEqual({ key: "ms", version: "2.1.3" });
    expect(lockedEntry(lock, "pkgs/a", "ms", "ms")).toEqual({ key: "a/ms", version: "2.1.1" });
    expect(lockedEntry(lock, "pkgs/b", "ms", "ms")).toEqual({ key: "ms", version: "2.1.3" });
    expect(lockedEntry(lock, "", "ms2", "ms")).toEqual({ key: "ms2", version: "2.0.0" });
    expect(lockedEntry(lock, "", "other", "ms")).toBeNull();
    expect(lockedEntry(lock, "", "missing", "missing")).toBeNull();
  });

  test("an invalid lockfile is an invalid workspace", () => {
    expect(() => parseLock("bun.lock", "{")).toThrow(expect.objectContaining({ code: -32003 }));
    expect(() => parseLock("bun.lock", `{"packages": []}`)).toThrow(expect.objectContaining({ code: -32003 }));
  });
});

describe(".gitignore", () => {
  const rules = [
    ...parseGitignore("", ".pixi/*\n!.pixi/config.toml\ndist/\n# comment\n*.log\n/fixtures\n"),
    ...parseGitignore("pkgs", "out\n!keep.log\n"),
  ];

  test("is honoured like git", () => {
    expect(isIgnored(rules, ".pixi/envs", true)).toBe(true);
    expect(isIgnored(rules, ".pixi/config.toml", false)).toBe(false);
    expect(isIgnored(rules, "a/dist", true)).toBe(true);
    expect(isIgnored(rules, "a/dist", false)).toBe(false);
    expect(isIgnored(rules, "a/b/x.log", false)).toBe(true);
    expect(isIgnored(rules, "fixtures", true)).toBe(true);
    expect(isIgnored(rules, "a/fixtures", true)).toBe(false);
    expect(isIgnored(rules, "pkgs/a/out", true)).toBe(true);
    expect(isIgnored(rules, "out", true)).toBe(false);
    expect(isIgnored(rules, "pkgs/keep.log", false)).toBe(false);
  });
});
