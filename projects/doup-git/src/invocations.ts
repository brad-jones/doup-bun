import type { Auth } from "./auth.ts";
import { basicAuthHeader } from "./auth.ts";
import { GitError } from "./errors.ts";
import type { Identity } from "./identity.ts";
import { extraHeaderKey, parseRemoteUrl, redactUrl } from "./remote-url.ts";
import { type Classify, type Invocation, run } from "./run.ts";
import { SshAgent } from "./ssh-agent/agent.ts";

/** A remote that git reaches, from a clone at `path` (when there is one yet) as `origin`. */
export interface Remote {
  readonly url: string;
  readonly auth?: Auth | undefined;
}

/** A clone, with `origin` as its remote. */
export interface Clone extends Remote {
  readonly path: string;
  readonly identity: Identity;
}

/** A linked worktree of a clone, with `branch` checked out. */
export interface LinkedWorktree {
  readonly repo: Clone;
  readonly path: string;
  readonly branch: string;
  /** A hooks path that never holds any hooks, so none of the user's run. */
  readonly hooksPath: string;
}

/** Runs `invocation` with what it needs to reach `remote` added to its environment. */
export async function runRemote(remote: Remote, invocation: Invocation, classify?: Classify): Promise<Uint8Array> {
  // Must outlive the child process, which signs through the agent.
  await using agent = await SshAgent.forAuth(remote.auth);
  const env = { ...invocation.env, ...await authEnvs(remote.url, remote.auth, agent) };
  return await run({ ...invocation, env }, classify);
}

/** Secrets only ever go in the environment, never in args that `ps` can show. */
export async function authEnvs(
  url: string,
  auth: Auth | undefined,
  agent: SshAgent | undefined,
): Promise<Record<string, string>> {
  const env: Record<string, string> = { GIT_TERMINAL_PROMPT: "0" };
  if (auth?.kind === "https") {
    const key = extraHeaderKey(parseRemoteUrl(url));
    if (key === undefined) throw new GitError({ kind: "invalidUrl", url: redactUrl(url) });
    env.GIT_CONFIG_COUNT = "1";
    env.GIT_CONFIG_KEY_0 = key;
    env.GIT_CONFIG_VALUE_0 = basicAuthHeader(auth.user, auth.pass);
  }
  if (agent !== undefined) {
    env.GIT_SSH_COMMAND = await agent.sshCommand();
    // The leading `SSH_AUTH_SOCK=` would otherwise make git probe with `ssh -G`.
    env.GIT_SSH_VARIANT = "ssh";
  }
  return env;
}

export function cloneInvocation(options: {
  url: string;
  destination: string;
  branch?: string;
  depth?: number;
}): Invocation {
  const args = ["clone", "--quiet"];
  if (options.branch !== undefined) args.push(`--branch=${options.branch}`);
  if (options.depth !== undefined) args.push(`--depth=${options.depth}`);
  args.push("--", options.url, options.destination);
  return { args };
}

/** Runs git `args` in the clone itself. */
export function inClone(repo: Clone, args: string[]): Invocation {
  return { args, cwd: repo.path };
}

export function lsRemoteInvocation(repo: Clone): Invocation {
  return inClone(repo, ["ls-remote", "--heads", "origin"]);
}

export function lsRemoteTipsInvocation(repo: Clone, branch?: string): Invocation {
  const args = ["ls-remote", "--symref", "origin", "HEAD"];
  if (branch !== undefined) args.push(`refs/heads/${branch}`);
  return inClone(repo, args);
}

export function lsRemoteHeadsInvocation(repo: Clone): Invocation {
  return inClone(repo, ["ls-remote", "--symref", "origin", "HEAD", "refs/heads/*"]);
}

export function fetchBranchInvocation(repo: Clone, branch: string, exclude: string): Invocation {
  return inClone(repo, [
    "fetch",
    "--quiet",
    "--no-tags",
    "--filter=blob:none",
    `--shallow-exclude=refs/heads/${exclude}`,
    "origin",
    `+refs/heads/${branch}:refs/remotes/origin/${branch}`,
  ]);
}

/**
 * Deletes `branch` on `origin` with a lease. `--no-verify` as the user's `pre-push` hook (e.g.
 * from a global `core.hooksPath`) must never run.
 */
export function deleteInvocation(repo: Clone, branch: string, lease: string): Invocation {
  const dst = `refs/heads/${branch}`;
  return inClone(repo, ["push", "--quiet", "--no-verify", `--force-with-lease=${dst}:${lease}`, "origin", `:${dst}`]);
}

/** Runs git `args` in `worktree` as the clone's identity, with an empty hooks path so none of the user's hooks run. */
export function inWorktree(worktree: LinkedWorktree, args: string[]): Invocation {
  return {
    args: ["-c", `core.hooksPath=${worktree.hooksPath}`, ...args],
    env: worktree.repo.identity.envs(),
    cwd: worktree.path,
  };
}

export function worktreeAddInvocation(worktree: LinkedWorktree): Invocation {
  const args = ["worktree", "add", "--quiet", "--no-track", "-B", worktree.branch, worktree.path, "HEAD"];
  return { ...inWorktree(worktree, args), cwd: worktree.repo.path };
}

export function worktreeRemoveInvocation(worktree: LinkedWorktree): Invocation {
  return { ...inWorktree(worktree, ["worktree", "remove", "--force", worktree.path]), cwd: worktree.repo.path };
}

export function commitInvocation(worktree: LinkedWorktree, message: string): Invocation {
  return inWorktree(worktree, [
    "-c",
    "commit.gpgsign=false",
    "commit",
    "--quiet",
    "--no-verify",
    `--message=${message}`,
  ]);
}

/** How a push may update `origin`'s branch. */
export type PushMode =
  | { kind: "fastForward" }
  /** Overwrite the branch as long as `origin` still has it at `lease`, or not at all for `null`. */
  | { kind: "forceWithLease"; lease: string | null };

export function pushInvocation(worktree: LinkedWorktree, id: string, mode: PushMode): Invocation {
  const dst = `refs/heads/${worktree.branch}`;
  const lease = mode.kind === "forceWithLease" ? [`--force-with-lease=${dst}:${mode.lease ?? ""}`] : [];
  return inWorktree(worktree, ["push", "--quiet", "--no-verify", ...lease, "origin", `${id}:${dst}`]);
}
