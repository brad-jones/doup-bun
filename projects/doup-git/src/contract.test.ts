import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmod, mkdir, readdir, readFile, realpath, rm, unlink, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { ClonedRepo } from "./cloned-repo.ts";
import { LocalRepo } from "./local-repo.ts";
import type { GitCommit } from "./commit.ts";
import { GitError, type GitErrorDetail } from "./errors.ts";
import { type CloneOptions, Git } from "./git.ts";
import { Identity } from "./identity.ts";
import { checkedOut, commitCount, exec, fileUrl, Fixture, headBranch, tryExec, worktreeCount } from "./test-support.ts";
import type { Worktree } from "./worktree.ts";

// Every test drives real git against a local `file://` remote, which takes a while.
setDefaultTimeout(60_000);

const git = new Git();
const BRANCH = "doup/cargo/serde";

function clone(options: CloneOptions): Promise<ClonedRepo> {
  return git.cloneRepo(options);
}

function shallowClone(fixture: Fixture): Promise<ClonedRepo> {
  return clone({ url: fixture.url, destination: fixture.path("clone"), depth: 1 });
}

/** Awaits `promise`, which must fail with a `GitError` matching `detail`. */
async function rejects(promise: Promise<unknown>, detail: Partial<GitErrorDetail>): Promise<GitError> {
  const error = await promise.then(() => undefined, (error: unknown) => error);
  expect(error).toBeInstanceOf(GitError);
  expect((error as GitError).detail).toMatchObject(detail);
  return error as GitError;
}

function messages(commits: GitCommit[]): string[] {
  return commits.map((commit) => commit.message);
}

/** A checked out file's text, as committed: Git for Windows (& so GitHub's runners) defaults to `core.autocrlf`. */
async function readText(path: string): Promise<string> {
  return (await readFile(path, "utf8")).replaceAll("\r\n", "\n");
}

async function write(worktree: Worktree, name: string, contents: string): Promise<void> {
  await writeFile(join(worktree.path, name), contents);
}

async function trackingTip(repo: ClonedRepo, branch: string): Promise<string | null> {
  const { code, stdout } = await tryExec(["git", "rev-parse", "-q", "--verify", `refs/remotes/origin/${branch}`], {
    cwd: repo.path,
  });
  return code === 0 ? stdout.trim() : null;
}

describe("cloneRepo", () => {
  test("validates before running git", async () => {
    const https = { kind: "https", user: "u", pass: "p" } as const;
    const ssh = { kind: "ssh", key: "k" } as const;
    for (
      const [url, auth] of [
        ["git@github.com:a/b.git", https],
        ["file:///srv/repo.git", https],
        ["https://github.com/a/b.git", ssh],
        ["/srv/repo.git", ssh],
      ] as const
    ) {
      await rejects(clone({ url, destination: "/tmp/never", auth }), { kind: "authMismatch" });
    }
    await rejects(clone({ url: "", destination: "/tmp/never" }), { kind: "invalidUrl" });
    await rejects(clone({ url: "git@github.com:a/b.git", destination: "/tmp/never", branch: " " }), {
      kind: "emptyBranch",
    });
    for (const depth of [0, -1, 1.5, 2 ** 32]) {
      await rejects(clone({ url: "git@github.com:a/b.git", destination: "/tmp/never", depth }), {
        kind: "invalidDepth",
      });
    }
  });

  test("rejects a non-empty destination or a file", async () => {
    await using fixture = await Fixture.create();
    await rejects(clone({ url: fixture.url, destination: fixture.path("src") }), { kind: "destinationNotEmpty" });
    await rejects(clone({ url: fixture.url, destination: fixture.path("gitconfig") }), {
      kind: "destinationNotEmpty",
    });
  });

  test("clones the default branch with full history", async () => {
    await using fixture = await Fixture.create();
    const dest = fixture.path("clone");
    const repo = await clone({ url: fixture.url, destination: dest });
    expect(repo.path).toBe(dest);
    expect(await readText(join(dest, "README"))).toBe("two\n");
    expect(await headBranch(dest)).toBe("main");
    expect(existsSync(join(dest, "feature.txt"))).toBe(false);
    expect(await commitCount(dest)).toBe(2);
  });

  test("clones a named branch", async () => {
    await using fixture = await Fixture.create();
    const dest = fixture.path("clone");
    await clone({ url: fixture.url, destination: dest, branch: "feature" });
    expect(await headBranch(dest)).toBe("feature");
    expect(existsSync(join(dest, "feature.txt"))).toBe(true);
  });

  test("makes a shallow clone", async () => {
    await using fixture = await Fixture.create();
    const dest = fixture.path("clone");
    await clone({ url: fixture.url, destination: dest, depth: 1 });
    expect(existsSync(join(dest, ".git", "shallow"))).toBe(true);
    expect(await commitCount(dest)).toBe(1);
  });

  test("clones into an existing empty directory", async () => {
    await using fixture = await Fixture.create();
    const dest = fixture.path("clone");
    await mkdir(dest);
    await clone({ url: fixture.url, destination: dest });
    expect(await headBranch(dest)).toBe("main");
  });

  test("reports a missing repository", async () => {
    await using fixture = await Fixture.create();
    const dest = fixture.path("clone");
    await rejects(clone({ url: fileUrl(fixture.path("missing.git")), destination: dest }), {
      kind: "repositoryNotFound",
    });
    expect(existsSync(dest)).toBe(false);
  });

  test("reports an unknown branch and cleans up", async () => {
    await using fixture = await Fixture.create();
    const dest = fixture.path("clone");
    await rejects(clone({ url: fixture.url, destination: dest, branch: "nope" }), {
      kind: "branchNotFound",
      branch: "nope",
    });
    expect(existsSync(dest)).toBe(false);
  });

  test("keeps an existing destination empty after a failure", async () => {
    await using fixture = await Fixture.create();
    const dest = fixture.path("clone");
    await mkdir(dest);
    await rejects(clone({ url: fixture.url, destination: dest, branch: "nope" }), { kind: "branchNotFound" });
    expect(await readdir(dest)).toEqual([]);
  });

  test("never shows credentials", () => {
    const auth = { kind: "https", user: "u", pass: "hunter2" } as const;
    const url = "https://u:secret@github.com/a/b.git";
    const repo = new ClonedRepo({ url, auth, path: "/tmp/b", identity: Identity.default });
    for (const shown of [Bun.inspect(repo), JSON.stringify(repo), Bun.inspect(new LocalRepo("/tmp/b", url))]) {
      expect(shown).not.toContain("secret");
      expect(shown).not.toContain("hunter2");
    }
    expect(repo.auth).toBe(auth);
  });
});

describe("remote branches", () => {
  test("lists remote branches sorted", async () => {
    await using fixture = await Fixture.create();
    const repo = await clone({ url: fixture.url, destination: fixture.path("clone") });
    expect(await repo.listRemoteBranches()).toEqual(["feature", "main"]);
  });

  test("lists branches a shallow single branch clone did not fetch", async () => {
    await using fixture = await Fixture.create();
    const repo = await shallowClone(fixture);
    expect(await repo.listRemoteBranches()).toEqual(["feature", "main"]);
  });

  test("lists branches created on the remote after cloning", async () => {
    await using fixture = await Fixture.create();
    const repo = await clone({ url: fixture.url, destination: fixture.path("clone") });
    await fixture.addBranch("later");
    expect(await repo.listRemoteBranches()).toEqual(["feature", "later", "main"]);
  });

  test("reports a remote that has gone away", async () => {
    await using fixture = await Fixture.create();
    const repo = await clone({ url: fixture.url, destination: fixture.path("clone") });
    await rm(fixture.path("origin.git"), { recursive: true });
    await rejects(repo.listRemoteBranches(), { kind: "repositoryNotFound" });
  });

  test("reads the default branch", async () => {
    await using fixture = await Fixture.create();
    const repo = await shallowClone(fixture);
    expect(await repo.defaultBranch()).toBe("main");
  });

  test("lists every remote head at once", async () => {
    await using fixture = await Fixture.create();
    await fixture.addBranch("doup/same");
    const repo = await shallowClone(fixture);
    const heads = await repo.remoteHeads();
    expect([heads.defaultBranch, heads.defaultTip]).toEqual(["main", (await fixture.tip("main"))!]);
    expect(heads.branches()).toEqual(["doup/same", "feature", "main"]);
    expect(heads.branchTips.get("feature")).toBe((await fixture.tip("feature"))!);
    expect(heads.branchTips.get("doup/same")).toBe(heads.defaultTip);
  });
});

describe("branch commits", () => {
  test("lists only a branch's own commits from a shallow clone", async () => {
    await using fixture = await Fixture.create();
    const repo = await shallowClone(fixture);
    const commits = await repo.branchCommits("feature");
    expect(messages(commits)).toEqual(["feature\n"]);
    const commit = commits[0]!;
    expect([commit.authorName, commit.authorEmail]).toEqual(["doup", "doup@example.com"]);
    expect(commit.id).toHaveLength(40);
    expect(commit.isMerge).toBe(false);
    expect(await repo.branchAuthors("feature")).toEqual(["doup@example.com"]);
  });

  test("lists only a branch's own commits from a full clone", async () => {
    await using fixture = await Fixture.create();
    const dest = fixture.path("clone");
    const repo = await clone({ url: fixture.url, destination: dest });
    expect(messages(await repo.branchCommits("feature"))).toEqual(["feature\n"]);
    // The default branch's own history must not be cut short.
    expect(await commitCount(dest)).toBe(2);
  });

  test("lists authors sorted and deduplicated", async () => {
    await using fixture = await Fixture.create();
    await fixture.commit("feature", "zed@example.com", "z1");
    await fixture.commit("feature", "amy@example.com", "a1");
    await fixture.commit("feature", "zed@example.com", "z2");
    const repo = await shallowClone(fixture);
    expect(messages(await repo.branchCommits("feature"))).toEqual(["z2\n", "a1\n", "z1\n", "feature\n"]);
    expect(await repo.branchAuthors("feature")).toEqual(["amy@example.com", "doup@example.com", "zed@example.com"]);
  });

  test("ignores commits added to the default branch later", async () => {
    await using fixture = await Fixture.create();
    await fixture.commit("main", "late@example.com", "late");
    const repo = await shallowClone(fixture);
    expect(await repo.branchAuthors("feature")).toEqual(["doup@example.com"]);
  });

  test("fetches branches created or moved after cloning", async () => {
    await using fixture = await Fixture.create();
    const repo = await shallowClone(fixture);
    expect(await repo.branchCommits("feature")).toHaveLength(1);
    await fixture.commit("feature", "amy@example.com", "moved");
    await fixture.commit("later", "bob@example.com", "created");
    expect(messages(await repo.branchCommits("feature"))).toEqual(["moved\n", "feature\n"]);
    expect(await repo.branchAuthors("later")).toEqual(["bob@example.com"]);
  });

  test("stops at a merge from the default branch", async () => {
    await using fixture = await Fixture.create();
    await fixture.commit("main", "late@example.com", "late");
    await fixture.mergeMainInto("feature", "merger@example.com");
    await fixture.commit("feature", "amy@example.com", "after");
    const repo = await shallowClone(fixture);
    const commits = await repo.branchCommits("feature");
    expect(commits).toHaveLength(2);
    expect(commits[0]!.message).toBe("after\n");
    expect(commits[0]!.isMerge).toBe(false);
    expect(commits[1]!.authorEmail).toBe("merger@example.com");
    expect(commits[1]!.isMerge).toBe(true);
  });

  test("a branch at the default branch's tip has no commits", async () => {
    await using fixture = await Fixture.create();
    await fixture.addBranch("same");
    const repo = await shallowClone(fixture);
    for (const branch of ["main", "same"]) {
      expect(await repo.branchCommits(branch), branch).toEqual([]);
      expect(await repo.branchAuthors(branch), branch).toEqual([]);
      await repo.branchFetch(branch);
    }
  });

  test("reports a branch behind the default branch", async () => {
    await using fixture = await Fixture.create();
    await fixture.addBranch("merged");
    await fixture.commit("main", "late@example.com", "late");
    const repo = await shallowClone(fixture);
    await rejects(repo.branchCommits("merged"), { kind: "noUniqueCommits", branch: "merged" });
  });

  test("reports unknown and blank branches", async () => {
    await using fixture = await Fixture.create();
    const repo = await shallowClone(fixture);
    await rejects(repo.branchCommits("nope"), { kind: "branchNotFound", branch: "nope" });
    await rejects(repo.branchFetch(" "), { kind: "emptyBranch" });
  });
});

describe("branch status", () => {
  test("a branch on the default branch's tip is not behind", async () => {
    await using fixture = await Fixture.create();
    await fixture.addBranch("same");
    await fixture.commit("feature", "amy@example.com", "more");
    const repo = await shallowClone(fixture);
    for (const branch of ["main", "same", "feature"]) {
      expect(await repo.branchIsBehind(branch), branch).toBe(false);
    }
  });

  test("a branch is behind once the default branch moves on", async () => {
    await using fixture = await Fixture.create();
    await fixture.addBranch("merged");
    await fixture.commit("main", "late@example.com", "late");
    const repo = await shallowClone(fixture);
    expect(await repo.branchIsBehind("feature")).toBe(true);
    // Behind, with no commits of its own.
    expect(await repo.branchIsBehind("merged")).toBe(true);
  });

  test("a branch with the default branch merged in is not behind", async () => {
    await using fixture = await Fixture.create();
    await fixture.commit("main", "late@example.com", "late");
    await fixture.mergeMainInto("feature", "merger@example.com");
    await fixture.commit("feature", "amy@example.com", "after");
    const repo = await shallowClone(fixture);
    expect(await repo.branchIsBehind("feature")).toBe(false);
    await fixture.commit("main", "later@example.com", "later");
    expect(await repo.branchIsBehind("feature")).toBe(true);
  });

  test("reports a branch's status with one fetch", async () => {
    await using fixture = await Fixture.create();
    await fixture.addBranch("merged");
    await fixture.commit("feature", "amy@example.com", "more");
    await fixture.commit("main", "late@example.com", "late");
    const repo = await shallowClone(fixture);

    expect(await repo.branchStatus("feature")).toEqual({
      authors: ["amy@example.com", "doup@example.com"],
      isBehind: true,
    });
    // Unlike `branchAuthors`, a branch with no commits of its own is not an error.
    expect(await repo.branchStatus("merged")).toEqual({ authors: [], isBehind: true });
    expect(await repo.branchStatus("main")).toEqual({ authors: [], isBehind: false });
  });

  test("an unknown branch can not be behind", async () => {
    await using fixture = await Fixture.create();
    const repo = await shallowClone(fixture);
    await rejects(repo.branchIsBehind("nope"), { kind: "branchNotFound", branch: "nope" });
  });

  test("reports a branch's status from listed heads", async () => {
    await using fixture = await Fixture.create();
    await fixture.addBranch("merged");
    await fixture.addBranch("gone");
    await fixture.commit("feature", "amy@example.com", "more");
    await fixture.commit("main", "late@example.com", "late");
    const repo = await shallowClone(fixture);
    let heads = await repo.remoteHeads();

    for (const branch of ["feature", "merged", "main"]) {
      expect(await repo.branchStatusAt(branch, heads), branch).toEqual(await repo.branchStatus(branch));
    }
    await rejects(repo.branchStatusAt("nope", heads), { kind: "branchNotFound", branch: "nope" });
    await rejects(repo.branchStatusAt(" ", heads), { kind: "emptyBranch" });

    // Deleted since it was listed, so the fetch finds nothing.
    await fixture.commit("gone", "amy@example.com", "gone");
    heads = await repo.remoteHeads();
    await repo.deleteRemoteBranch("gone");
    await rejects(repo.branchStatusAt("gone", heads), { kind: "branchNotFound", branch: "gone" });
  });

  test("reports a branch's status without touching the clone", async () => {
    await using fixture = await Fixture.create();
    await fixture.addBranch("merged");
    await fixture.addBranch("same-as-main");
    await fixture.commit("feature", "amy@example.com", "more");
    await fixture.commit("main", "late@example.com", "late");
    await fixture.mergeMainInto("merging", "merger@example.com");
    const repo = await shallowClone(fixture);
    const heads = await repo.remoteHeads();
    const branches = ["feature", "merged", "main", "merging"];

    // All at once, as nothing is shared.
    const isolated = await Promise.all(branches.map((branch) => repo.branchStatusIsolated(branch, heads)));
    const fetched = await exec(["git", "for-each-ref", "refs/remotes/origin/"], { cwd: repo.path });
    expect(fetched).not.toContain("feature");

    for (const [i, branch] of branches.entries()) {
      expect(isolated[i], branch).toEqual(await repo.branchStatus(branch));
    }
    await rejects(repo.branchStatusIsolated("nope", heads), { kind: "branchNotFound", branch: "nope" });
    await rejects(repo.branchStatusIsolated(" ", heads), { kind: "emptyBranch" });
  });
});

describe("worktrees", () => {
  test("adds a worktree on a new branch at the clone's HEAD", async () => {
    await using fixture = await Fixture.create();
    const repo = await clone({ url: fixture.url, destination: fixture.path("clone"), branch: "feature" });
    const worktree = await repo.worktreeAdd(BRANCH);
    expect(worktree.path).not.toBe(repo.path);
    expect(worktree.branch).toBe(BRANCH);
    expect(await checkedOut(worktree.path)).toBe(BRANCH);
    expect(existsSync(join(worktree.path, "feature.txt"))).toBe(true);
    expect(await headBranch(repo.path)).toBe("feature");
    expect(await worktreeCount(repo.path)).toBe(2);

    await worktree.remove();
    expect(existsSync(worktree.path)).toBe(false);
    expect(await worktreeCount(repo.path)).toBe(1);
    expect(await fixture.tip(BRANCH), "nothing is pushed until asked").toBeNull();
  });

  test("commits every change and pushes a new branch", async () => {
    await using fixture = await Fixture.create();
    const repo = await clone({ url: fixture.url, destination: fixture.path("clone"), branch: "feature", depth: 1 });
    await using worktree = await repo.worktreeAdd(BRANCH);
    await write(worktree, "README", "three\n");
    await write(worktree, "new.txt", "new\n");
    await unlink(join(worktree.path, "feature.txt"));

    const id = await worktree.commit("chore(doup): update serde");
    await worktree.push();
    expect(await fixture.tip(BRANCH)).toBe(id);
    expect(await fixture.files(id)).toEqual([["README", "three\n"], ["new.txt", "new\n"]]);
    const bot = "doup[bot] <doup[bot]@users.noreply.github.com>";
    expect(await fixture.show(id, "%an <%ae>%n%cn <%ce>%n%P%n%B")).toBe(
      `${bot}\n${bot}\n${await fixture.tip("feature")}\nchore(doup): update serde\n\n`,
    );
  });

  test("commits as the configured identity", async () => {
    await using fixture = await Fixture.create();
    const identity = new Identity("Jane Doe", "jane@example.com");
    const repo = await clone({ url: fixture.url, destination: fixture.path("clone"), identity });
    await using worktree = await repo.worktreeAdd(BRANCH);
    await write(worktree, "README", "three\n");
    const id = await worktree.commit("x");
    await worktree.push();
    expect(await fixture.show(id, "%an <%ae> %cn <%ce>")).toBe(
      "Jane Doe <jane@example.com> Jane Doe <jane@example.com>\n",
    );
  });

  test("refuses to commit nothing", async () => {
    await using fixture = await Fixture.create();
    const repo = await shallowClone(fixture);
    await using worktree = await repo.worktreeAdd(BRANCH);
    await rejects(worktree.commit("x"), { kind: "nothingToCommit" });
    await write(worktree, "README", "three\n");
    await rejects(worktree.commit(" \n"), { kind: "emptyCommitMessage" });
  });

  test("rejects invalid branch names", async () => {
    await using fixture = await Fixture.create();
    const repo = await shallowClone(fixture);
    await rejects(repo.worktreeAdd(" "), { kind: "emptyBranch" });
    for (const branch of ["a..b", "-x", "a b", "x.lock"]) {
      await rejects(repo.worktreeAdd(branch), { kind: "invalidBranch", branch });
    }
  });

  test("push does not overwrite but pushForce does", async () => {
    await using fixture = await Fixture.create();
    await fixture.commit(BRANCH, "someone@example.com", "theirs");
    const theirs = await fixture.tip(BRANCH);
    const repo = await shallowClone(fixture);
    await using worktree = await repo.worktreeAdd(BRANCH);
    await write(worktree, "README", "three\n");
    const id = await worktree.commit("ours");

    await rejects(worktree.push(), { kind: "pushRejected", branch: BRANCH });
    expect(await fixture.tip(BRANCH)).toBe(theirs);

    await worktree.pushForce();
    expect(await fixture.tip(BRANCH)).toBe(id);
  });

  test("pushForce refuses a branch moved since the worktree was added", async () => {
    await using fixture = await Fixture.create();
    await fixture.commit(BRANCH, "someone@example.com", "theirs");
    const repo = await shallowClone(fixture);
    await using worktree = await repo.worktreeAdd(BRANCH);
    await fixture.commit(BRANCH, "someone@example.com", "moved");
    const moved = await fixture.tip(BRANCH);
    await write(worktree, "README", "three\n");
    await worktree.commit("ours");
    await rejects(worktree.pushForce(), { kind: "staleLease", branch: BRANCH });
    expect(await fixture.tip(BRANCH)).toBe(moved);
  });

  test("pushForce refuses a branch created since the worktree was added", async () => {
    await using fixture = await Fixture.create();
    const repo = await shallowClone(fixture);
    await using worktree = await repo.worktreeAdd(BRANCH);
    await fixture.commit(BRANCH, "someone@example.com", "created");
    const created = await fixture.tip(BRANCH);
    await write(worktree, "README", "three\n");
    await worktree.commit("ours");
    await rejects(worktree.pushForce(), { kind: "staleLease" });
    expect(await fixture.tip(BRANCH)).toBe(created);
  });

  test("the lease follows each push", async () => {
    await using fixture = await Fixture.create();
    const repo = await shallowClone(fixture);
    const first = await repo.worktreeAdd(BRANCH);
    await write(first, "README", "three\n");
    await first.commit("first");
    await first.push();
    await write(first, "README", "four\n");
    const second = await first.commit("second");
    await first.pushForce();
    expect(await fixture.tip(BRANCH)).toBe(second);
    await first.remove();

    // A new worktree resets the branch to HEAD, so this is the doup update case.
    await using worktree = await repo.worktreeAdd(BRANCH);
    expect(await readText(join(worktree.path, "README"))).toBe("two\n");
    await write(worktree, "README", "five\n");
    const third = await worktree.commit("third");
    await worktree.pushForce();
    expect(await fixture.tip(BRANCH)).toBe(third);
    expect(await fixture.show(BRANCH, "%P")).toBe(`${await fixture.tip("main")}\n`);
    // Commits doup pushed are recognised as doup's own.
    expect(await repo.branchAuthors(BRANCH)).toEqual([repo.identity.email]);
  });

  test("never runs hooks", async () => {
    await using fixture = await Fixture.create();
    const repo = await shallowClone(fixture);
    const hooks = join(repo.path, ".git", "hooks");
    // Forward slashes, so the path survives the MSYS `sh` that Git for Windows runs hooks with.
    const ran = fixture.path("hook-ran").replaceAll("\\", "/");
    for (const hook of ["post-checkout", "pre-commit", "prepare-commit-msg", "commit-msg", "post-commit", "pre-push"]) {
      const path = join(hooks, hook);
      await writeFile(path, `#!/bin/sh\necho ${hook} >> '${ran}'\nexit 1\n`);
      await chmod(path, 0o755);
    }
    await using worktree = await repo.worktreeAdd(BRANCH);
    await write(worktree, "README", "three\n");
    await worktree.commit("x");
    await worktree.push();
    expect(existsSync(ran), existsSync(ran) ? await readFile(ran, "utf8") : "").toBe(false);

    // Whereas plain git does run them, so they would have been caught.
    const plain = [
      "git",
      "-c",
      `core.hooksPath=${hooks}`,
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--allow-empty",
      "-m",
      "x",
    ];
    expect((await tryExec(plain, { cwd: repo.path, env: repo.identity.envs() })).code).not.toBe(0);
    expect(await readFile(ran, "utf8")).toContain("pre-commit");
  });

  test("disposing of a worktree removes it", async () => {
    await using fixture = await Fixture.create();
    const repo = await shallowClone(fixture);
    let path: string;
    {
      await using worktree = await repo.worktreeAdd(BRANCH);
      await write(worktree, "untracked.txt", "x\n");
      path = worktree.path;
    }
    expect(existsSync(path)).toBe(false);
    expect(await worktreeCount(repo.path)).toBe(1);
    // The branch is no longer checked out anywhere, so can be again.
    await (await repo.worktreeAdd(BRANCH)).remove();
  });

  test("pushForce honours a given lease", async () => {
    await using fixture = await Fixture.create();
    await fixture.commit(BRANCH, "someone@example.com", "theirs");
    const vetted = (await fixture.tip(BRANCH))!;
    const repo = await shallowClone(fixture);

    const worktree = await repo.worktreeAddAt(BRANCH, vetted);
    await write(worktree, "README", "three\n");
    const ours = await worktree.commit("ours");
    await worktree.pushForce();
    expect(await fixture.tip(BRANCH)).toBe(ours);
    await worktree.remove();

    // The branch has moved on from what was vetted, or was vetted as not existing.
    for (const lease of [vetted, null]) {
      await using worktree = await repo.worktreeAddAt(BRANCH, lease);
      await write(worktree, "README", "four\n");
      await worktree.commit("again");
      await rejects(worktree.pushForce(), { kind: "staleLease", branch: BRANCH });
      expect(await fixture.tip(BRANCH), String(lease)).toBe(ours);
    }
  });
});

describe("deleting branches", () => {
  test("deletes a fetched branch", async () => {
    await using fixture = await Fixture.create();
    await fixture.commit(BRANCH, "doup[bot]@users.noreply.github.com", "ours");
    const repo = await shallowClone(fixture);
    // Vetting fetches the branch, so it becomes the lease.
    await repo.branchAuthors(BRANCH);
    expect(await trackingTip(repo, BRANCH)).toBe(await fixture.tip(BRANCH));

    await repo.deleteRemoteBranch(BRANCH);
    expect(await fixture.tip(BRANCH)).toBeNull();
    expect(await trackingTip(repo, BRANCH)).toBeNull();
    expect(await repo.listRemoteBranches()).toEqual(["feature", "main"]);
  });

  test("deletes a branch that was never fetched", async () => {
    await using fixture = await Fixture.create();
    await fixture.addBranch(BRANCH);
    const repo = await clone({ url: fixture.url, destination: fixture.path("clone") });
    await repo.deleteRemoteBranch("feature");
    await repo.deleteRemoteBranch(BRANCH);
    expect([await fixture.tip("feature"), await fixture.tip(BRANCH)]).toEqual([null, null]);
    expect(await trackingTip(repo, "feature"), "a full clone's tracking ref is deleted too").toBeNull();
    expect(await repo.listRemoteBranches()).toEqual(["main"]);
  });

  test("refuses to delete a branch moved since it was fetched", async () => {
    await using fixture = await Fixture.create();
    await fixture.commit(BRANCH, "doup[bot]@users.noreply.github.com", "ours");
    const repo = await shallowClone(fixture);
    await repo.branchAuthors(BRANCH);
    await fixture.commit(BRANCH, "someone@example.com", "theirs");
    const moved = await fixture.tip(BRANCH);

    await rejects(repo.deleteRemoteBranch(BRANCH), { kind: "staleLease", branch: BRANCH });
    expect(await fixture.tip(BRANCH)).toBe(moved);
  });

  test("deleting a missing branch is not an error", async () => {
    await using fixture = await Fixture.create();
    await fixture.commit(BRANCH, "doup[bot]@users.noreply.github.com", "ours");
    const repo = await shallowClone(fixture);
    await repo.deleteRemoteBranch("doup/never/existed");

    // Fetched, then deleted by someone else.
    await repo.branchAuthors(BRANCH);
    const other = await clone({ url: fixture.url, destination: fixture.path("other") });
    await other.deleteRemoteBranch(BRANCH);
    await repo.deleteRemoteBranch(BRANCH);
    expect(await fixture.tip(BRANCH)).toBeNull();
  });

  test("refuses to delete the default branch", async () => {
    await using fixture = await Fixture.create();
    const main = await fixture.tip("main");
    const repo = await shallowClone(fixture);
    await rejects(repo.deleteRemoteBranch("main"), { kind: "deleteDefaultBranch", branch: "main" });
    expect(await fixture.tip("main")).toBe(main);
  });

  test("refuses to delete invalid branch names", async () => {
    await using fixture = await Fixture.create();
    const repo = await shallowClone(fixture);
    await rejects(repo.deleteRemoteBranch(" "), { kind: "emptyBranch" });
    await rejects(repo.deleteRemoteBranch("a..b"), { kind: "invalidBranch" });
  });

  test("deletes a branch at a given lease", async () => {
    await using fixture = await Fixture.create();
    await fixture.commit(BRANCH, "doup[bot]@users.noreply.github.com", "ours");
    const vetted = (await fixture.tip(BRANCH))!;
    const repo = await shallowClone(fixture);
    await fixture.commit(BRANCH, "someone@example.com", "theirs");
    const moved = (await fixture.tip(BRANCH))!;

    await rejects(repo.deleteRemoteBranchAt(BRANCH, vetted), { kind: "staleLease", branch: BRANCH });
    expect(await fixture.tip(BRANCH)).toBe(moved);

    await repo.deleteRemoteBranchAt(BRANCH, moved);
    expect(await fixture.tip(BRANCH)).toBeNull();
    // Already gone is what was wanted.
    await repo.deleteRemoteBranchAt(BRANCH, moved);
    await rejects(repo.deleteRemoteBranchAt("a..b", moved), { kind: "invalidBranch" });
  });

  test("pushes and deletes branches concurrently", async () => {
    await using fixture = await Fixture.create();
    const repo = await shallowClone(fixture);
    const branches = ["doup/c0", "doup/c1", "doup/c2", "doup/c3"];
    const worktrees: Worktree[] = [];
    for (const branch of branches) {
      const worktree = await repo.worktreeAddAt(branch, null);
      await write(worktree, "README", `${branch}\n`);
      await worktree.commit(branch);
      worktrees.push(worktree);
    }

    await Promise.all(worktrees.map((worktree) => worktree.pushForce()));
    for (const worktree of worktrees) await worktree.remove();

    const tips = await Promise.all(branches.map(async (branch) => (await fixture.tip(branch))!));
    await Promise.all(branches.map((branch, i) => repo.deleteRemoteBranchAt(branch, tips[i]!)));
    expect(await repo.listRemoteBranches()).toEqual(["feature", "main"]);
  });
});

describe("discoverLocal", () => {
  test("discovers a local repo from a subdir", async () => {
    await using fixture = await Fixture.create();
    await clone({ url: fixture.url, destination: fixture.path("clone") });
    const sub = join(fixture.path("clone"), "a", "b");
    await mkdir(sub, { recursive: true });
    for (const dir of [fixture.path("clone"), sub]) {
      const local = await git.discoverLocal(dir);
      expect(await realpath(local.root), dir).toBe(await realpath(fixture.path("clone")));
      expect(local.origin, dir).toBe(fixture.url);
    }
  });

  test("discovers a linked worktree", async () => {
    await using fixture = await Fixture.create();
    await clone({ url: fixture.url, destination: fixture.path("clone") });
    await exec(["git", "worktree", "add", "-q", "--detach", "../linked"], { cwd: fixture.path("clone") });
    const local = await git.discoverLocal(fixture.path("linked"));
    expect(await realpath(local.root)).toBe(await realpath(fixture.path("linked")));
    expect(local.origin).toBe(fixture.url);
  });

  test("resolves a relative local origin", async () => {
    await using fixture = await Fixture.create();
    await exec(["git", "remote", "add", "origin", "../origin.git"], { cwd: fixture.path("src") });
    const local = await git.discoverLocal(fixture.path("src"));
    expect(await realpath(local.origin)).toBe(await realpath(fixture.path("origin.git")));
  });

  test("reports a local repo without an origin", async () => {
    await using fixture = await Fixture.create();
    const error = await rejects(git.discoverLocal(fixture.path("src")), { kind: "noOrigin" });
    expect(await realpath((error.detail as { path: string }).path)).toBe(await realpath(fixture.path("src")));
  });

  test("reports a dir outside any working tree", async () => {
    await using fixture = await Fixture.create();
    for (const dir of [fixture.path("origin.git"), fixture.path("gitconfig")]) {
      await rejects(git.discoverLocal(dir), { kind: "notARepo" });
    }
    await rejects(git.discoverLocal(fixture.path("missing")), { kind: "io" });
  });
});
