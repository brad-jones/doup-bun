import { expect, test } from "bun:test";
import { isValidBranchName, sanitizeRefName } from "./ref-name.ts";

const samples = [
  "main",
  "doup/cargo/next/serde-4ef397e7",
  "feature/x",
  "ü/ñ",
  "@",
  "a@b",
  "a@{b",
  "-x",
  "HEAD",
  "x/HEAD",
  "",
  " ",
  "a b",
  "a..b",
  "a.",
  ".a",
  "a/.b",
  "a.lock",
  "a.lock/b",
  "a/",
  "/a",
  "a//b",
  "a~b",
  "a^b",
  "a:b",
  "a?b",
  "a*b",
  "a[b",
  "a\\b",
  "a\tb",
  "a\x7fb",
];

test("validates branch names like git check-ref-format --branch", async () => {
  for (const branch of samples) {
    const git = Bun.spawnSync(["git", "check-ref-format", "--branch", branch], { stdout: "ignore", stderr: "ignore" });
    expect(isValidBranchName(branch), JSON.stringify(branch)).toBe(git.exitCode === 0);
  }
});

test("sanitises into valid ref names", () => {
  expect(sanitizeRefName("ns:pkg")).toBe("ns-pkg");
  expect(sanitizeRefName("..")).toBe("-");
  expect(sanitizeRefName("")).toBe("-");
  expect(sanitizeRefName("@")).toBe("-");
  expect(sanitizeRefName("x.lock")).toBe("x");
  expect(sanitizeRefName("a..b")).toBe("a.b");
  expect(sanitizeRefName("@{u}")).toBe("@-u}");
  for (const value of [...samples, ".hidden", "trailing.", "x.lock.lock", "ü?"]) {
    expect(isValidBranchName(`x/${sanitizeRefName(value)}`), JSON.stringify(value)).toBe(true);
  }
});
