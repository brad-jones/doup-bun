import { expect, test } from "bun:test";
import { parseLsRemote, parseRemoteHeads } from "./remote-heads.ts";

test("parses branch names from ls-remote", () => {
  expect(parseLsRemote("1111\trefs/heads/main\n2222\trefs/heads/feature/x\r\n3333\trefs/tags/v1\n\n")).toEqual([
    "main",
    "feature/x",
  ]);
});

test("parses remote tips", () => {
  const stdout = "ref: refs/heads/main\tHEAD\n1111\tHEAD\n2222\trefs/heads/x/HEAD\n3333\trefs/heads/x\r\n";
  expect(parseRemoteHeads(stdout)?.tips("x")).toEqual({ defaultBranch: "main", defaultTip: "1111", branchTip: "3333" });
  expect(parseRemoteHeads(stdout)?.tips("y").branchTip).toBeNull();
  expect(parseRemoteHeads("1111\tHEAD\n"), "detached HEAD").toBeUndefined();
  expect(parseRemoteHeads("ref: refs/heads/main\tHEAD\n"), "unborn HEAD").toBeUndefined();
});

test("parses remote heads", () => {
  const stdout = "ref: refs/heads/main\tHEAD\n1111\tHEAD\n1111\trefs/heads/main\n3333\trefs/heads/doup/x\r\n";
  const heads = parseRemoteHeads(stdout)!;
  expect([heads.defaultBranch, heads.defaultTip]).toEqual(["main", "1111"]);
  expect(heads.branches()).toEqual(["doup/x", "main"]);
  expect(heads.branchTips.get("doup/x")).toBe("3333");
  expect(parseRemoteHeads("1111\trefs/heads/main\n"), "no HEAD").toBeUndefined();
});
