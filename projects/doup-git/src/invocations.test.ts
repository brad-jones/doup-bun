import { describe, expect, test } from "bun:test";
import { basicAuthHeader } from "./auth.ts";
import { classifyCloneFailure, classifyFetchBranchFailure, classifyPushFailure } from "./classify.ts";
import { GitError, type GitErrorDetail } from "./errors.ts";
import { Identity } from "./identity.ts";
import {
  authEnvs,
  cloneInvocation,
  commitInvocation,
  deleteInvocation,
  fetchBranchInvocation,
  type LinkedWorktree,
  lsRemoteHeadsInvocation,
  lsRemoteInvocation,
  lsRemoteTipsInvocation,
  pushInvocation,
  worktreeAddInvocation,
} from "./invocations.ts";
import { generateSshKey } from "./test-support.ts";
import { SshAgent } from "./ssh-agent/agent.ts";

const https = { kind: "https", user: "user", pass: "hunter2" } as const;
const repo = { path: "/tmp/b", url: "https://github.com/a/b.git", auth: https, identity: Identity.default };
const worktree: LinkedWorktree = { repo, path: "/tmp/w/worktree", branch: "doup/x", hooksPath: "/tmp/w/hooks" };

describe("invocations", () => {
  test("builds a plain clone", () => {
    expect(cloneInvocation({ url: "https://github.com/a/b.git", destination: "/tmp/b" }).args).toEqual([
      "clone",
      "--quiet",
      "--",
      "https://github.com/a/b.git",
      "/tmp/b",
    ]);
  });

  test("passes branch and depth as single args", () => {
    const invocation = cloneInvocation({
      url: "https://github.com/a/b.git",
      destination: "/tmp/b",
      branch: "-x",
      depth: 3,
    });
    expect(invocation.args).toEqual([
      "clone",
      "--quiet",
      "--branch=-x",
      "--depth=3",
      "--",
      "https://github.com/a/b.git",
      "/tmp/b",
    ]);
  });

  test("builds ls-remote against origin in the clone", () => {
    expect(lsRemoteInvocation(repo)).toEqual({ args: ["ls-remote", "--heads", "origin"], cwd: "/tmp/b" });
    expect(lsRemoteTipsInvocation(repo, "doup/x").args).toEqual([
      "ls-remote",
      "--symref",
      "origin",
      "HEAD",
      "refs/heads/doup/x",
    ]);
    expect(lsRemoteTipsInvocation(repo).args).toEqual(["ls-remote", "--symref", "origin", "HEAD"]);
    expect(lsRemoteHeadsInvocation(repo).args).toEqual(["ls-remote", "--symref", "origin", "HEAD", "refs/heads/*"]);
  });

  test("builds a blobless branch fetch that excludes the default branch", () => {
    expect(fetchBranchInvocation(repo, "-x", "main")).toEqual({
      args: [
        "fetch",
        "--quiet",
        "--no-tags",
        "--filter=blob:none",
        "--shallow-exclude=refs/heads/main",
        "origin",
        "+refs/heads/-x:refs/remotes/origin/-x",
      ],
      cwd: "/tmp/b",
    });
  });

  test("worktree commands disable hooks and commit as the identity", () => {
    const hooks = "core.hooksPath=/tmp/w/hooks";
    const commit = commitInvocation(worktree, "-m msg");
    expect(commit.args).toEqual([
      "-c",
      hooks,
      "-c",
      "commit.gpgsign=false",
      "commit",
      "--quiet",
      "--no-verify",
      "--message=-m msg",
    ]);
    expect(commit.cwd).toBe("/tmp/w/worktree");
    expect(commit.env?.GIT_AUTHOR_EMAIL).toBe("doup[bot]@users.noreply.github.com");
    expect(commit.env?.GIT_COMMITTER_NAME).toBe("doup[bot]");

    const add = worktreeAddInvocation(worktree);
    expect(add.args).toEqual([
      "-c",
      hooks,
      "worktree",
      "add",
      "--quiet",
      "--no-track",
      "-B",
      "doup/x",
      "/tmp/w/worktree",
      "HEAD",
    ]);
    expect(add.cwd).toBe("/tmp/b");
  });

  test("builds pushes of an exact id with an optional lease", () => {
    const push = (mode: Parameters<typeof pushInvocation>[2]) => pushInvocation(worktree, "1111", mode).args.slice(2);
    expect(push({ kind: "fastForward" })).toEqual([
      "push",
      "--quiet",
      "--no-verify",
      "origin",
      "1111:refs/heads/doup/x",
    ]);
    expect(push({ kind: "forceWithLease", lease: "2222" })).toEqual([
      "push",
      "--quiet",
      "--no-verify",
      "--force-with-lease=refs/heads/doup/x:2222",
      "origin",
      "1111:refs/heads/doup/x",
    ]);
    expect(push({ kind: "forceWithLease", lease: null })[3]).toBe("--force-with-lease=refs/heads/doup/x:");
  });

  test("builds a leased branch delete in the clone", () => {
    expect(deleteInvocation(repo, "doup/x", "2222")).toEqual({
      args: [
        "push",
        "--quiet",
        "--no-verify",
        "--force-with-lease=refs/heads/doup/x:2222",
        "origin",
        ":refs/heads/doup/x",
      ],
      cwd: "/tmp/b",
    });
  });
});

describe("authEnvs", () => {
  test("never prompts", async () => {
    expect(await authEnvs("https://github.com/a/b.git", undefined, undefined)).toEqual({ GIT_TERMINAL_PROMPT: "0" });
  });

  test("puts https auth in an extra header", async () => {
    expect(await authEnvs("https://github.com/a/b.git", https, undefined)).toEqual({
      GIT_TERMINAL_PROMPT: "0",
      GIT_CONFIG_COUNT: "1",
      GIT_CONFIG_KEY_0: "http.https://github.com/.extraheader",
      GIT_CONFIG_VALUE_0: basicAuthHeader("user", "hunter2"),
    });
  });

  test("sets the ssh command for ssh auth", async () => {
    const key = await generateSshKey("ed25519");
    await using agent = await SshAgent.start(key);
    const env = await authEnvs("git@github.com:a/b.git", { kind: "ssh", key }, agent);
    expect(env.GIT_SSH_COMMAND).toBe(await agent.sshCommand());
    expect(env.GIT_SSH_VARIANT).toBe("ssh");
    expect(env.GIT_CONFIG_COUNT).toBeUndefined();
  });
});

describe("classify", () => {
  const url = "https://u:secret@github.com/a/b.git";
  const check = (error: GitError | undefined, expected: Partial<GitErrorDetail>) => {
    expect(error?.detail).toMatchObject(expected);
    expect(error?.message).not.toContain("secret");
  };

  test("push failures", () => {
    const push = (stderr: string) => classifyPushFailure(url, "doup/x", stderr);
    check(push(" ! [rejected]        1111 -> doup/x (stale info)\nerror: failed to push some refs"), {
      kind: "staleLease",
      branch: "doup/x",
    });
    check(push(" ! [rejected]        1111 -> doup/x (fetch first)\nerror: failed to push some refs"), {
      kind: "pushRejected",
      reason: "fetch first",
    });
    check(push(" ! [remote rejected] 1111 -> doup/x (protected branch hook declined)\n"), {
      kind: "pushRejected",
      reason: "protected branch hook declined",
    });
    check(push("fatal: Authentication failed for 'https://github.com/a/b.git/'"), { kind: "authenticationFailed" });
    expect(push("fatal: something else")).toBeUndefined();
  });

  test("branch fetch failures", () => {
    const fetch = (stderr: string) => classifyFetchBranchFailure(url, "x", stderr);
    check(fetch("fatal: no commits selected for shallow requests\nfatal: the remote end hung up unexpectedly"), {
      kind: "noUniqueCommits",
      branch: "x",
    });
    check(fetch("fatal: error processing shallow info: 4"), { kind: "noUniqueCommits" });
    check(fetch("fatal: couldn't find remote ref refs/heads/x"), { kind: "branchNotFound", branch: "x" });
    check(fetch("fatal: Authentication failed for 'https://github.com/a/b.git/'"), { kind: "authenticationFailed" });
  });

  test("clone failures", () => {
    const plain = { url, destination: "/tmp/b" };
    const clone = (stderr: string, branch?: string) => classifyCloneFailure({ ...plain, branch }, stderr);
    check(clone("fatal: Authentication failed for 'https://github.com/a/b.git/'"), { kind: "authenticationFailed" });
    check(clone("fatal: could not read Username for 'https://github.com': terminal prompts disabled"), {
      kind: "authenticationFailed",
    });
    check(clone("git@github.com: Permission denied (publickey).\nfatal: Could not read from remote repository."), {
      kind: "authenticationFailed",
    });
    check(
      clone(
        "warning: Could not find remote branch nope to clone.\nfatal: Remote branch nope not found in upstream origin",
        "nope",
      ),
      { kind: "branchNotFound", branch: "nope" },
    );
    check(clone("fatal: destination path '/tmp/b' already exists and is not an empty directory."), {
      kind: "destinationNotEmpty",
    });
    check(clone("fatal: repository 'https://github.com/a/b.git/' not found"), { kind: "repositoryNotFound" });
    check(clone("fatal: '/srv/missing.git' does not appear to be a git repository"), { kind: "repositoryNotFound" });
    check(clone("fatal: unable to access 'https://nope.invalid/a.git/': Could not resolve host: nope.invalid"), {
      kind: "remoteUnreachable",
      reason: "unable to access 'https://nope.invalid/a.git/': Could not resolve host: nope.invalid",
    });
    expect(clone("fatal: something else")).toBeUndefined();
  });
});
