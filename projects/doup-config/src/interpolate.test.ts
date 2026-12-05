import { describe, expect, test } from "bun:test";
import type { Json } from "./env.ts";
import { ConfigError } from "./errors.ts";
import { check, checkSecretRefs, replaceSecretRefs, resolve, vars } from "./interpolate.ts";

const VALUES: Record<string, string> = {
  TOKEN: "abc",
  EMPTY: "",
  SELF_REF: "${env:TOKEN}",
  SECRET_REF: "${secret:token} $${secret:x}",
};
const testVars = vars((name) => VALUES[name]);

const resolved = (value: Json) => resolve(value, testVars);

function caught(f: () => unknown): ConfigError {
  try {
    f();
  } catch (e) {
    if (e instanceof ConfigError) return e;
    throw e;
  }
  throw new Error("did not throw");
}

describe("resolve", () => {
  test("resolves references anywhere in any string value, but never keys", () => {
    const value = {
      a: "${env:TOKEN}",
      b: ["x-${env:TOKEN}-y", { c: "${env:TOKEN}${env:TOKEN}" }],
      "${env:TOKEN}": 1,
      d: true,
    };
    expect(resolved(value)).toEqual({ a: "abc", b: ["x-abc-y", { c: "abcabc" }], "${env:TOKEN}": 1, d: true });
  });

  test("defaults apply when unset or empty", () => {
    for (
      const [text, expected] of [
        ["${env:NOPE:-fallback}", "fallback"],
        ["${env:EMPTY:-fallback}", "fallback"],
        ["${env:TOKEN:-fallback}", "abc"],
        ["${env:NOPE:-}", ""],
        ["${env:NOPE:-a:-b}", "a:-b"],
        ["${env:EMPTY}", ""],
      ]
    ) {
      expect(resolved(text!)).toBe(expected!);
    }
  });

  test("other dollar syntax is left alone", () => {
    for (const text of ["${{ secrets.X }}", "${FOO}", "$env:FOO", "a$b", "$", "$$", "${ env:TOKEN}", "${ENV:TOKEN}"]) {
      expect(resolved(text)).toBe(text);
    }
  });

  test("escaped references are literal", () => {
    expect(resolved("$${env:TOKEN} ${env:TOKEN}")).toBe("${env:TOKEN} abc");
  });

  test("values are not rescanned", () => {
    expect(resolved("${env:SELF_REF}")).toBe("${env:TOKEN}");
  });

  test("unset vars are an error naming where, but not the value", () => {
    const error = caught(() => resolved({ repos: [{ "a/b~c": "${env:NOPE}" }] }));
    expect(error.detail).toEqual({ kind: "unsetEnvVar", name: "NOPE", pointer: "/repos/0/a~1b~0c" });
  });

  test("malformed references are an error", () => {
    for (const text of ["${env:TOKEN", "${env:}", "${env:1X}", "${env:A-B}", "${env::-x}", "${env:A B}"]) {
      const error = caught(() => resolved({ a: text }));
      expect(error.is("invalidInterpolation") && error.detail.pointer).toBe("/a");
    }
  });

  test("vars that are not allowed are never read", () => {
    const lookups: string[] = [];
    const only = vars((name) => (lookups.push(name), VALUES[name]), (name) => name === "EMPTY");
    expect(resolve("${env:EMPTY}", only)).toBe("");
    expect(resolve("${env:TOKEN:-fallback}", only)).toBe("fallback");
    const error = caught(() => resolve({ a: "${env:TOKEN}" }, only));
    expect(error.detail).toEqual({ kind: "envVarNotAllowed", name: "TOKEN", pointer: "/a" });
    expect(lookups).toEqual(["EMPTY"]);
  });

  test("can escape secret references in the values of vars, so they stay literal", () => {
    const value = resolve("${env:SECRET_REF} ${secret:own}", testVars, { escapeSecretRefs: true });
    expect(value).toBe("$${secret:token} $$${secret:x} ${secret:own}");
    expect(replaceSecretRefs(value, (name) => `<${name}>`)).toBe("${secret:token} $${secret:x} <own>");
  });
});

describe("check", () => {
  test("validates syntax without resolving", () => {
    const value = { a: "${env:NOPE}", b: "$${env:X}" };
    check(value);
    expect(value).toEqual({ a: "${env:NOPE}", b: "$${env:X}" });
    expect(caught(() => check({ a: "${env:" })).kind).toBe("invalidInterpolation");
  });
});

describe("replaceSecretRefs", () => {
  test("replaces references anywhere in a string, telling where each is", () => {
    const seen: string[] = [];
    const value = replaceSecretRefs(
      { a: "Bearer ${secret:token}", b: ["${secret:token}:${secret:otherToken}"], c: 1 },
      (name, pointer) => (seen.push(`${pointer} ${name}`), name.toUpperCase()),
      "/with",
    );
    expect(value).toEqual({ a: "Bearer TOKEN", b: ["TOKEN:OTHERTOKEN"], c: 1 });
    expect(seen).toEqual(["/with/a token", "/with/b/0 token", "/with/b/0 otherToken"]);
  });

  test("escaped & other syntax is left alone", () => {
    for (
      const [text, expected] of [
        ["$${secret:x}", "${secret:x}"],
        ["${env:X}", "${env:X}"],
        ["${SECRET:x}", "${SECRET:x}"],
      ]
    ) {
      expect(replaceSecretRefs(text!, () => "replaced")).toBe(expected!);
    }
  });

  test("malformed references are an error", () => {
    for (const text of ["${secret:x", "${secret:}", "${secret:X}", "${secret:1x}", "${secret:a-b}"]) {
      const error = caught(() => checkSecretRefs({ a: text }, "/with"));
      expect(error.is("invalidInterpolation") && error.detail.pointer).toBe("/with/a");
    }
  });

  test("checking leaves the value alone", () => {
    const value = { a: "${secret:x}" };
    checkSecretRefs(value);
    expect(value).toEqual({ a: "${secret:x}" });
  });
});
