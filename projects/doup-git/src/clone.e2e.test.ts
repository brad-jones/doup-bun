import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Git } from "./git.ts";
import { tempDir } from "./test-support.ts";

// Clones from real remotes, so these need network access.
const enabled = process.env.DOUP_E2E === "1";

// The private repo & its read-only deploy key, which only CI & opted-in devs have, eg: in `.env`.
const sshUrl = process.env.DOUP_TEST_SSH_URL;
const sshKey = process.env.DOUP_TEST_SSH_KEY;
const sshEnabled = enabled && sshUrl !== undefined && sshKey !== undefined;

setDefaultTimeout(120_000);

describe.skipIf(!enabled)("clone (e2e)", () => {
  test("clones a public https repository", async () => {
    await using dir = await tempDir();
    const destination = join(dir.path, "clone");
    const repo = await new Git().cloneRepo({
      url: "https://github.com/octocat/Hello-World.git",
      destination,
      depth: 1,
    });
    expect(existsSync(join(destination, ".git"))).toBe(true);
    expect(existsSync(join(destination, "README"))).toBe(true);
    expect(await repo.listRemoteBranches()).toContain("master");
    expect(await repo.defaultBranch()).toBe("master");
    expect(await repo.branchCommits("master")).toEqual([]);
    // `test` has commits of its own, which only a shallow-exclude fetch over HTTPS can find here.
    expect(await repo.branchAuthors("test")).not.toEqual([]);
  });

  test("ssh tests are not skipped in CI", () => {
    if (process.env.CI !== undefined) {
      expect(sshEnabled, "set DOUP_TEST_SSH_URL and DOUP_TEST_SSH_KEY to run").toBe(true);
    }
  });

  test.skipIf(!sshEnabled)("clones over ssh with an in-memory key", async () => {
    await using dir = await tempDir();
    const destination = join(dir.path, "clone");
    const auth = { kind: "ssh", key: sshKey! } as const;
    const repo = await new Git().cloneRepo({ url: sshUrl!, destination, depth: 1, auth });
    expect(existsSync(join(destination, ".git"))).toBe(true);
    expect(existsSync(join(destination, "README.md"))).toBe(true);
    // The key is only held in memory, so this proves the clone's auth is reused.
    expect(await repo.listRemoteBranches()).not.toEqual([]);
    expect(await repo.defaultBranch()).not.toBe("");
  });
});
