import { expect, test } from "bun:test";
import { GitCommit, parseCatFileBatch } from "./commit.ts";
import { GitError } from "./errors.ts";

const parse = (raw: string) => GitCommit.parse("abc", new TextEncoder().encode(raw));

test("parses a commit", () => {
  const commit = parse(
    "tree t\nparent p\nauthor Jane Doe <jane@example.com> 1 +0000\ncommitter C <c@x> 1 +0000\n\nsubject\n\nbody\n",
  );
  expect(commit.id).toBe("abc");
  expect(commit.authorName).toBe("Jane Doe");
  expect(commit.authorEmail).toBe("jane@example.com");
  expect(commit.message).toBe("subject\n\nbody\n");
  expect(commit.parents).toEqual(["p"]);
  expect(commit.isMerge).toBe(false);
});

test("counts every parent and skips multi-line headers", () => {
  const commit = parse(
    "tree t\nparent a\nparent b\nauthor A <a@x> 1 +0000\ncommitter C <c@x> 1 +0000\ngpgsig -----BEGIN-----\n parent c\n author B <b@x>\n -----END-----\n\nmerge\n",
  );
  expect(commit.isMerge).toBe(true);
  expect(commit.parents).toEqual(["a", "b"]);
  expect(commit.authorEmail).toBe("a@x");
});

test("a root commit without a message is not a merge", () => {
  const commit = parse("tree t\nauthor <> 1 +0000\ncommitter C <c@x> 1 +0000");
  expect(commit.isMerge).toBe(false);
  expect(commit.parents).toEqual([]);
  expect([commit.authorName, commit.authorEmail, commit.message]).toEqual(["", "", ""]);
});

test("rejects a commit without a valid author", () => {
  for (const raw of ["tree t\ncommitter C <c@x> 1 +0000\n\nm\n", "tree t\nauthor nobody 1 +0000\n\nm\n"]) {
    expect(() => parse(raw)).toThrow(GitError);
  }
});

test("parses cat-file --batch output", () => {
  const one = "tree t\nauthor A <a@x> 1 +0000\n\none\n";
  const two = "tree t\nparent p\nparent q\nauthor B <b@x> 1 +0000\n\ntwo";
  const stdout = `aaaa commit ${one.length}\n${one}\nbbbb commit ${two.length}\n${two}\n`;
  const commits = parseCatFileBatch(new TextEncoder().encode(stdout));
  expect(commits.map((commit) => commit.id)).toEqual(["aaaa", "bbbb"]);
  expect(commits.map((commit) => commit.message)).toEqual(["one\n", "two"]);
  expect(commits[1]!.isMerge).toBe(true);

  for (const bad of ["aaaa missing\n", "aaaa blob 3\nabc\n", "aaaa commit 99\nshort\n"]) {
    try {
      parseCatFileBatch(new TextEncoder().encode(bad));
      throw new Error(`parsed ${bad}`);
    } catch (error) {
      expect((error as GitError).detail).toEqual({ kind: "invalidCommit", id: "aaaa" });
    }
  }
});
