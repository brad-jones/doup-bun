import { describe, expect, test } from "bun:test";
import { highestMatchingTag, normalizeRange, parseImageRef, pluginName } from "./image-ref.ts";
import { caught } from "./test-support.ts";

const DIGEST = `sha256:${"a".repeat(64)}`;

describe("parseImageRef", () => {
  test("expands short names by role", () => {
    expect(parseImageRef("bun", "ecosystem")).toEqual({
      use: "bun",
      repository: "ghcr.io/brad-jones/doup-bun/ecosystem-bun",
      official: true,
      kind: "tag",
      tag: "latest",
    });
    expect(parseImageRef("github@^0.1", "platform")).toMatchObject({
      repository: "ghcr.io/brad-jones/doup-bun/platform-github",
      kind: "range",
      range: "^0.1",
    });
  });

  test("an exact version is a tag, whether after `:` or `@`, only an npm range is a range", () => {
    for (
      const [use, expected] of [
        ["bun:0.1.0", { kind: "tag", tag: "0.1.0" }],
        ["bun@0.1.0", { kind: "tag", tag: "0.1.0" }],
        ["bun:latest", { kind: "tag", tag: "latest" }],
        ["bun@edge", { kind: "tag", tag: "edge" }],
        ["bun:1.2", { kind: "tag", tag: "1.2" }],
        ["bun@1.2", { kind: "range", range: "1.2" }],
        ["bun@^0.1", { kind: "range", range: "^0.1" }],
        ["bun@~1.2.3", { kind: "range", range: "~1.2.3" }],
        ["bun@>=1 <2", { kind: "range", range: ">=1 <2" }],
        ["bun@1.x", { kind: "range", range: "1.x" }],
        ["bun@*", { kind: "range", range: "*" }],
        [`bun@${DIGEST}`, { kind: "digest", tag: null, digest: DIGEST }],
        [`bun:1.2.3@${DIGEST}`, { kind: "digest", tag: "1.2.3", digest: DIGEST }],
      ] as const
    ) {
      expect(parseImageRef(use, "ecosystem")).toMatchObject(expected);
    }
  });

  test("full image references are used as is", () => {
    expect(parseImageRef("ghcr.io/acme/doup-npm:1.2.3", "ecosystem")).toMatchObject({
      repository: "ghcr.io/acme/doup-npm",
      official: false,
      kind: "tag",
      tag: "1.2.3",
    });
    expect(parseImageRef(`localhost:5000/a/b@${DIGEST}`, "ecosystem")).toMatchObject({
      repository: "localhost:5000/a/b",
      kind: "digest",
      tag: null,
    });
    expect(parseImageRef("ghcr.io/brad-jones/doup-bun/ecosystem-bun@^1", "ecosystem").official).toBe(true);
  });

  test("rejects invalid references", async () => {
    for (const use of ["Bun", "bun@^1@^2", "bun:1@^2", "bun:", "bun@", "./a.wasm", "bun@not a range!", "a//b"]) {
      const error = await caught(() => parseImageRef(use, "ecosystem"));
      expect(error.is("invalidPluginRef") && error.detail.plugin).toBe(use);
    }
  });
});

describe("pluginName", () => {
  test("is the short name of official plugins, or the repository without its registry", () => {
    for (
      const [use, name] of [
        ["bun", "bun"],
        ["bun@^1", "bun"],
        ["ghcr.io/brad-jones/doup-bun/ecosystem-bun:1.2.3", "bun"],
        ["ghcr.io/brad-jones/doup-bun/platform-github", "github"],
        ["ghcr.io/acme/doup-npm", "acme-doup-npm"],
        ["localhost:5000/doup-cargo", "doup-cargo"],
        ["localhost/doup-cargo", "doup-cargo"],
        ["acme/doup-npm", "acme-doup-npm"],
      ]
    ) {
      expect(pluginName(parseImageRef(use!, "ecosystem"))).toBe(name!);
    }
  });
});

describe("ranges", () => {
  test("equivalent ranges normalise the same", () => {
    expect(normalizeRange("^0.1")).toBe(normalizeRange("^0.1.0")!);
    expect(normalizeRange("^0.1")).not.toBe(normalizeRange("^0.2")!);
  });

  test("the highest matching tag ignores tags that aren't exact versions", () => {
    const tags = ["latest", "0.1.0", "0.1.3", "v0.1.9", "0.2.0", "0.1.4-rc.1"];
    expect(highestMatchingTag("^0.1", tags)).toBe("0.1.3");
    expect(highestMatchingTag("^1", tags)).toBeNull();
  });
});
