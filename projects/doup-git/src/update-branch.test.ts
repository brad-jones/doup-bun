import { expect, test } from "bun:test";
import { isValidBranchName } from "./ref-name.ts";
import { updateBranch } from "./update-branch.ts";

function branch(plugin: string, dependency: string, registry: string | null, latest: boolean): string {
  const name = updateBranch(plugin, { name: dependency, registry }, latest);
  expect(isValidBranchName(name), `'${name}' is not a valid branch name`).toBe(true);
  return name;
}

test("names the branch after the plugin and dependency", () => {
  expect(branch("cargo", "anyhow", null, false)).toBe("doup/cargo/next/anyhow-dd405dc2");
  expect(branch("cargo", "anyhow", "https://my.registry/index", true)).toBe("doup/cargo/latest/anyhow-47f1ac8f");
  expect(branch("cargo", "serde", null, true)).toBe("doup/cargo/latest/serde-4ef397e7");
});

test("next and latest differ only by kind", () => {
  expect(branch("cargo", "serde", null, false).replace("/next/", "/latest/")).toBe(
    branch("cargo", "serde", null, true),
  );
});

test("every part of the identity changes the hash", () => {
  const names = [
    branch("cargo", "serde", null, false),
    branch("npm", "serde", null, false),
    branch("cargo", "serde_json", null, false),
    branch("cargo", "serde", "", false),
    branch("cargo", "serde", "https://my.registry/index", false),
  ];
  expect(new Set(names.map((name) => name.split("-").at(-1))).size).toBe(names.length);
});

test("distinguishes names that look alike", () => {
  expect(branch("npm", "a/b", null, false)).not.toBe(branch("npm", "a-b", null, false));
  expect(branch("npm", "a b", null, false)).not.toBe(branch("npm", "a~b", null, false));
  expect(branch("ns:pkg", "a", null, false)).not.toBe(branch("ns-pkg", "a", null, false));
  expect(branch("cargo", "foo_latest", null, false)).not.toBe(branch("cargo", "foo", null, true));
});

test("never nests branches", () => {
  for (
    const name of [branch("go", "github.com/foo/bar", null, false), branch("go", "github.com/foo/bar/v2", null, true)]
  ) {
    expect(name.split("/").length - 1, name).toBe(3);
  }
});

test("sanitises every segment", () => {
  for (
    const value of ["ns:pkg", "..", ".hidden", "trailing.", "x.lock", "a..b", "@", "@{u}", "*", "", "/", "a\\b", "ü?"]
  ) {
    branch(value, value, value, true);
  }
});

test("truncates long segments by their utf-8 length", () => {
  const long = "ü".repeat(200);
  const segments = branch(long, long, null, false).split("/");
  expect(Buffer.byteLength(segments[1]!)).toBeLessThanOrEqual(100);
  expect(Buffer.byteLength(segments[3]!)).toBeLessThanOrEqual(100 + 1 + 8);

  // Truncating right after a `.` must not leave an invalid segment behind.
  const dotted = `${"a".repeat(99)}.${"b".repeat(10)}`;
  branch(dotted, dotted, null, false);
});
