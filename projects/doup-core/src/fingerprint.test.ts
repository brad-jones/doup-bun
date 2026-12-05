import { describe, expect, test } from "bun:test";
import { configHash, Fingerprint, HOST_REVISION, PluginFingerprint, shortDigest } from "./fingerprint.ts";

const DIGEST = "sha256:2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824";

const plugin = (digest: string, config: Record<string, unknown>) => new PluginFingerprint(digest, config as never);
const fingerprint = () => new Fingerprint(plugin(DIGEST, { a: 1 }), plugin("sha256:abcdef0123456789", {}));

describe("Fingerprint", () => {
  test("renders every part without whitespace", () => {
    const rendered = fingerprint().toString();
    expect(rendered).toBe(
      `host=${HOST_REVISION},platform=2cf24dba,platform-with=${configHash({ a: 1 })},ecosystem=abcdef01,` +
        `ecosystem-with=${configHash(null)}`,
    );
    expect(rendered).not.toMatch(/\s/);
  });

  test("nothing changed since itself", () => {
    expect(fingerprint().changesSince(fingerprint().toString())).toEqual([]);
  });

  test("every part is compared", () => {
    const recorded = fingerprint().toString();
    const { platform, ecosystem } = fingerprint();
    const changed = (f: Fingerprint) => f.changesSince(recorded);
    expect(changed(new Fingerprint(platform, ecosystem, HOST_REVISION + 1))).toEqual(["host"]);
    expect(changed(new Fingerprint(plugin("sha256:ffffffff", { a: 1 }), ecosystem))).toEqual(["platformPlugin"]);
    expect(changed(new Fingerprint(plugin(DIGEST, { a: 2 }), ecosystem))).toEqual(["platformConfig"]);
    expect(changed(new Fingerprint(platform, plugin("sha256:ffffffff", {})))).toEqual(["ecosystemPlugin"]);
    expect(changed(new Fingerprint(platform, plugin("sha256:abcdef0123456789", { b: 1 })))).toEqual([
      "ecosystemConfig",
    ]);
    expect(changed(new Fingerprint(plugin("sha256:ffffffff", {}), plugin("sha256:ffffffff", {})))).toEqual([
      "platformPlugin",
      "platformConfig",
      "ecosystemPlugin",
    ]);
  });

  test("an unknown fingerprint is unrecorded", () => {
    for (const recorded of ["", "garbage", "foo=bar,baz"]) {
      expect(fingerprint().changesSince(recorded)).toEqual(["unrecorded"]);
    }
  });

  test("unknown parts are ignored and missing ones changed", () => {
    expect(fingerprint().changesSince(`${fingerprint()},future=1`)).toEqual([]);
    expect(fingerprint().changesSince(`host=${HOST_REVISION}`)).toHaveLength(4);
  });

  test("config key order does not matter", () => {
    const a = { a: 1, b: { x: [1, { p: 1, q: 2 }], y: null } };
    const b = { b: { y: null, x: [1, { q: 2, p: 1 }] }, a: 1 };
    expect(configHash(a)).toBe(configHash(b));
    expect(configHash(a)).not.toBe(configHash(null));
    expect(configHash({})).toBe(configHash(null));
  });

  test("odd digests are hashed", () => {
    for (const digest of ["", "sha256:abc", "sha256:not-hex-at-all", "whatever"]) {
      expect(shortDigest(digest)).toMatch(/^[0-9a-f]{8}$/);
    }
  });
});
