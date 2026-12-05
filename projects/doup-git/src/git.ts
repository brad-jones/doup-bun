import { readdir, stat } from "node:fs/promises";
import { resolve } from "node:path";
import type { Auth } from "./auth.ts";
import { classifyCloneFailure } from "./classify.ts";
import { ClonedRepo } from "./cloned-repo.ts";
import { GitError, io } from "./errors.ts";
import { Identity } from "./identity.ts";
import { cloneInvocation, runRemote } from "./invocations.ts";
import { LocalRepo } from "./local-repo.ts";
import { parseRemoteUrl, redactUrl } from "./remote-url.ts";
import { exitedWith, type Invocation, runText } from "./run.ts";

/** What to clone, where to put it, and how to authenticate. */
export interface CloneOptions {
  /** The remote to clone, which becomes the clone's `origin`. */
  url: string;
  /** Where to clone to, which must not exist or be an empty directory. */
  destination: string;
  /** Check out this branch instead of the remote's default branch. */
  branch?: string;
  /** Make a shallow clone holding only this many commits of history, a positive 32 bit integer. */
  depth?: number;
  /** Authenticate against the remote; without this the user's existing Git setup is used. */
  auth?: Auth;
  /** Attribute commits made in the clone's worktrees to this instead of `Identity.default`, doup[bot]. */
  identity?: Identity;
}

/**
 * The entrypoint for Git operations, by running the `git` executable found on `PATH`.
 *
 * ```ts
 * const repo = await new Git().cloneRepo({ url: "https://github.com/a/b.git", destination: "b" });
 * const branches = await repo.listRemoteBranches();
 * ```
 */
export class Git {
  /**
   * Clones a repository as described by `options`, returning a handle to the new clone.
   *
   * Throws a `GitError` when `options` are invalid or the clone fails, e.g. of kind `authMismatch`, `emptyBranch`,
   * `destinationNotEmpty`, `branchNotFound`, `repositoryNotFound` or `authenticationFailed`.
   */
  async cloneRepo(options: CloneOptions): Promise<ClonedRepo> {
    const destination = resolve(options.destination);
    await validate({ ...options, destination });
    await runRemote(
      options,
      cloneInvocation({ ...options, destination }),
      (stderr) => classifyCloneFailure({ ...options, destination }, stderr),
    );
    return new ClonedRepo({
      path: destination,
      url: options.url,
      auth: options.auth,
      identity: options.identity ?? Identity.default,
    });
  }

  /**
   * Finds the git repository checked out at, or above, `dir` & reads its `origin` remote, without changing it.
   *
   * A relative `dir` is taken from the current dir. Works from a subdir of the working tree, & in a linked worktree.
   *
   * Throws a `GitError` of kind:
   * - `notARepo` when `dir` is not inside a working tree (a bare repository's dir included).
   * - `noOrigin` when the repository has no `origin` remote.
   * - Another kind when `dir` does not exist or the repository cannot be read.
   */
  async discoverLocal(dir: string): Promise<LocalRepo> {
    const path = resolve(dir);
    if (!(await io(stat(path))).isDirectory()) throw new GitError({ kind: "notARepo", path });

    const at = (cwd: string, args: string[]): Invocation => ({ args, cwd });
    const notARepo = (stderr: string) => {
      const lower = stderr.toLowerCase();
      const messages = ["not a git repository", "must be run in a work tree", "cannot use bare repository"];
      return messages.some((message) => lower.includes(message)) ? new GitError({ kind: "notARepo", path }) : undefined;
    };
    // Empty, rather than an error, inside a bare repository's dir on some versions of git.
    const root = await runText(at(path, ["rev-parse", "--show-toplevel"]), notARepo);
    if (root === "") throw new GitError({ kind: "notARepo", path });

    const origin = await runText(at(root, ["config", "--get", "remote.origin.url"])).catch((error) => {
      // `--get` exits 1, saying nothing, when the key is not set.
      if (exitedWith(error, 1)) return "";
      throw error;
    });
    if (origin === "") throw new GitError({ kind: "noOrigin", path: root });
    return new LocalRepo(root, origin);
  }
}

/** Checks done up front, so bad input is refused before git runs. */
async function validate(options: CloneOptions): Promise<void> {
  const remote = parseRemoteUrl(options.url);
  const auth = options.auth;
  if (auth !== undefined && !(auth.kind === "https" ? remote.kind === "http" : remote.kind === "ssh")) {
    throw new GitError({ kind: "authMismatch", url: redactUrl(options.url), auth: auth.kind });
  }
  if (options.branch !== undefined && options.branch.trim() === "") throw new GitError({ kind: "emptyBranch" });
  const depth = options.depth;
  if (depth !== undefined && !(Number.isInteger(depth) && depth >= 1 && depth <= 0xffff_ffff)) {
    throw new GitError({ kind: "invalidDepth", depth });
  }
  await ensureEmptyDestination(options.destination);
}

async function ensureEmptyDestination(path: string): Promise<void> {
  let entries: string[];
  try {
    entries = await readdir(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return;
    if (code === "ENOTDIR") throw new GitError({ kind: "destinationNotEmpty", path });
    throw GitError.from(error);
  }
  if (entries.length > 0) throw new GitError({ kind: "destinationNotEmpty", path });
}
