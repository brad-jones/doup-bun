import { describe, expect, test } from "bun:test";
import { layeredVarsToValue, MAX_ARRAY_INDEX, merge, varsToValue } from "./env.ts";
import { ConfigError } from "./errors.ts";

const run = (vars: Record<string, string>, prefix: string) => varsToValue(Object.entries(vars), prefix);
const layered = (vars: Record<string, string>, prefix: string, scope?: string) =>
  layeredVarsToValue(Object.entries(vars), prefix, scope);

describe("varsToValue", () => {
  test("nests objects", () => {
    expect(run({ APP_FOO__BAR: "baz" }, "APP")).toEqual({ foo: { bar: "baz" } });
  });

  test("single underscores separate the words of a camelCase key, at any depth", () => {
    expect(run({ APP_GIT_BACKEND: "grit", APP_REPOS__0__AUTH__KEY_PATH: "/k" }, "APP")).toEqual({
      gitBackend: "grit",
      repos: [{ auth: { keyPath: "/k" } }],
    });
  });

  test("builds arrays & deep nesting", () => {
    const value = run({
      APP_LIST__0: "a",
      APP_LIST__1: "b",
      APP_A__B__C__D__E: "deep",
      APP_USERS__0__NAME: "x",
      APP_USERS__0__TAGS__0: "t",
    }, "APP");
    expect(value).toEqual({
      list: ["a", "b"],
      a: { b: { c: { d: { e: "deep" } } } },
      users: [{ name: "x", tags: ["t"] }],
    });
  });

  test("only reads vars with the prefix & a separating underscore", () => {
    expect(run({ APP_X: "1", OTHER_Y: "2", APPLE_Z: "3" }, "APP")).toEqual({ x: "1" });
    expect(run({ DOUPBOT_X: "1", DOUP_Y: "2" }, "DOUP")).toEqual({ y: "2" });
  });

  test("rejects invalid segments, naming the var", () => {
    for (const name of ["APP__GIT_BACKEND", "APP_X___Y", "APP_X____Y", "APP_X__", "APP_X_", "APP_"]) {
      let error: unknown;
      try {
        run({ [name]: "secret" }, "APP");
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(ConfigError);
      expect((error as ConfigError).detail).toEqual({ kind: "invalidEnvVar", name });
      expect((error as ConfigError).message).not.toContain("secret");
    }
  });

  test("a top level array", () => {
    expect(run({ FOO_0: "bar" }, "FOO")).toEqual(["bar"]);
  });

  test("indexes above the max are keys", () => {
    const value = run({ APP_HUGE__65536: "x", APP_MAX__65535: "y" }, "APP") as Record<string, unknown>;
    expect(value.huge).toEqual({ "65536": "x" });
    expect((value.max as unknown[]).length).toBe(MAX_ARRAY_INDEX + 1);
  });

  test("signed numbers are keys", () => {
    expect(run({ "APP_LIST__+1": "x" }, "APP")).toEqual({ list: { "+1": "x" } });
  });

  test("conflicting paths resolve the same whatever the env order", () => {
    const vars: [string, string][] = [["APP_A", "x"], ["APP_A__B", "y"], ["APP_L__0", "z"], ["APP_L__K", "w"]];
    const expected = { a: { b: "y" }, l: { k: "w" } };
    expect(varsToValue(vars, "APP")).toEqual(expected);
    expect(varsToValue(vars.toReversed(), "APP")).toEqual(expected);
  });

  test("no matches gives an empty object", () => {
    expect(run({ A: "1" }, "NOPE")).toEqual({});
  });
});

describe("layeredVarsToValue", () => {
  test("without a scope skips scoped vars", () => {
    expect(layered({ APP_X: "1", APP_0_X: "2", APP_0__Y: "3", APP_0: "4" }, "APP")).toEqual({ x: "1" });
  });

  test("with only another scope's vars is an object", () => {
    expect(layered({ APP_0_X: "1" }, "APP", "APP_1")).toEqual({});
  });

  test("the scope wins over the prefix", () => {
    expect(layered({ APP_X: "1", APP_Y: "y", APP_0_X: "2" }, "APP", "APP_0")).toEqual({ x: "2", y: "y" });
  });

  test("ignores other scopes", () => {
    expect(layered({ APP_X: "1", APP_10_X: "2" }, "APP", "APP_1")).toEqual({ x: "1" });
  });

  test("supports nesting under a scope", () => {
    expect(layered({ APP_0_LIST__0__SOME_KEY: "v" }, "APP", "APP_0")).toEqual({ list: [{ someKey: "v" }] });
  });

  test("rejects the old double underscore form of a scope", () => {
    expect(() => layered({ APP_0__LIST__0__USE: "v" }, "APP", "APP_0")).toThrow(ConfigError);
  });
});

describe("merge", () => {
  test("overlays object keys", () => {
    expect(merge({ a: "1", b: { c: "2", d: "3" } }, { b: { c: "9" }, e: "4" })).toEqual({
      a: "1",
      b: { c: "9", d: "3" },
      e: "4",
    });
  });

  test("overlays arrays by index & appends", () => {
    expect(merge({ l: [{ x: "1" }, { x: "2" }] }, { l: [null, { x: "9" }, { x: "3" }] })).toEqual({
      l: [{ x: "1" }, { x: "9" }, { x: "3" }],
    });
  });

  test("null does not override", () => {
    expect(merge({ a: "1" }, { a: null })).toEqual({ a: "1" });
  });

  test("replaces on a shape mismatch", () => {
    expect(merge({ a: { b: "1" } }, { a: "x" })).toEqual({ a: "x" });
  });
});
