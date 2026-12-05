import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { classifyPushFailure } from "./classify.ts";
import type { ClonedRepo } from "./cloned-repo.ts";
import { GitError, io } from "./errors.ts";
import {
  commitInvocation,
  inWorktree,
  type LinkedWorktree,
  pushInvocation,
  type PushMode,
  runRemote,
  worktreeAddInvocation,
  worktreeRemoveInvocation,
} from "./invocations.ts";
import { exitedWith, run, runText } from "./run.ts";

/**
 * A linked worktree of a `ClonedRepo` with one branch checked out, made by `ClonedRepo.worktreeAdd`, in which to
 * commit changes and push them to `origin`.
 *
 * Call `remove` when done. Disposing of it instead (`await using`) removes it from disk and unregisters it from the
 * clone on a best-effort basis.
 */
export class Worktree implements LinkedWorktree, AsyncDisposable {
  /** The clone this is a worktree of. */
  readonly repo: ClonedRepo;
  /** The branch checked out in the worktree, and pushed to on `origin`. */
  readonly branch: string;
  /** The worktree's working tree, at `<dir>/worktree`. */
  readonly path: string;
  /** A hooks path that never holds any hooks, at `<dir>/hooks`, so the user's own never run here. */
  readonly hooksPath: string;
  /**
   * What `origin`'s branch was last seen to point at: when the worktree was added, then after each push. `null`
   * when the branch did not exist.
   */
  #lease: string | null;
  /** Holds the worktree & hooks path, `undefined` once removed. */
  #dir: string | undefined;

  private constructor(repo: ClonedRepo, branch: string, lease: string | null, dir: string) {
    this.repo = repo;
    this.branch = branch;
    this.path = join(dir, "worktree");
    this.hooksPath = join(dir, "hooks");
    this.#lease = lease;
    this.#dir = dir;
  }

  /**
   * Creates a linked worktree of `repo` in a new temp dir with `branch` created or reset at the clone's `HEAD`, like
   * `git worktree add --no-track -B <branch> <path> HEAD`. Use `ClonedRepo.worktreeAdd` instead.
   *
   * @internal
   */
  static async add(repo: ClonedRepo, branch: string, lease: string | null): Promise<Worktree> {
    const dir = await io(mkdtemp(join(tmpdir(), "doup-worktree-")));
    const worktree = new Worktree(repo, branch, lease, dir);
    try {
      await run(worktreeAddInvocation(worktree));
    } catch (error) {
      await worktree.#cleanUp();
      throw error;
    }
    return worktree;
  }

  /**
   * Stages every change in the worktree (new, modified and deleted files) and commits it to the branch as the
   * clone's `Identity`, like `git add --all && git commit --no-verify`. Returns the new commit's full hex id.
   *
   * Throws a `GitError` of kind:
   * - `emptyCommitMessage` when `message` is blank.
   * - `nothingToCommit` when the worktree has no changes.
   * - Another kind when the commit cannot be made.
   */
  async commit(message: string): Promise<string> {
    if (message.trim() === "") throw new GitError({ kind: "emptyCommitMessage" });
    await run(inWorktree(this, ["add", "--all"]));
    // Exits 1 when something is staged.
    const staged = await run(inWorktree(this, ["diff", "--cached", "--quiet"])).then(() => false, (error) => {
      if (exitedWith(error, 1)) return true;
      throw error;
    });
    if (!staged) throw new GitError({ kind: "nothingToCommit" });
    await run(commitInvocation(this, message));
    return await this.#tip();
  }

  /**
   * Pushes the branch to the same name on `origin`, creating it there if needed, like `git push origin <branch>`.
   * Only a fast-forward is allowed; use `pushForce` to overwrite.
   *
   * Throws a `GitError` of kind `pushRejected` when `origin` refuses the update, e.g. it is not a fast-forward, or
   * another kind when the remote cannot be reached.
   */
  async push(): Promise<void> {
    await this.#push({ kind: "fastForward" });
  }

  /**
   * Overwrites the branch on `origin` with the worktree's, like `git push
   * --force-with-lease=refs/heads/<branch>:<lease> origin <branch>`.
   *
   * The lease is the tip `origin` had when the worktree was added (or the one given to `ClonedRepo.worktreeAddAt`),
   * then whatever this worktree last pushed. So a branch someone else has pushed to since is never overwritten, and
   * neither is one created by someone else when the lease is that it did not exist.
   *
   * Throws a `GitError` of kind `staleLease` when `origin`'s branch no longer matches the lease, otherwise as for
   * `push`.
   */
  async pushForce(): Promise<void> {
    await this.#push({ kind: "forceWithLease", lease: this.#lease });
  }

  /**
   * Removes the worktree from disk and unregisters it from the clone, like `git worktree remove --force`,
   * discarding anything not pushed. The branch itself is left in the clone.
   *
   * Throws a `GitError` when git cannot remove the worktree. It is still removed on a best-effort basis, as when it
   * is disposed of.
   */
  async remove(): Promise<void> {
    if (this.#dir === undefined) return;
    try {
      await run(worktreeRemoveInvocation(this));
    } finally {
      await this.#cleanUp();
    }
  }

  /** Does on disk what `git worktree remove --force` does, unless the worktree was already removed. */
  async [Symbol.asyncDispose](): Promise<void> {
    await this.#cleanUp();
  }

  async #push(mode: PushMode): Promise<void> {
    // Pushing this exact id means the lease is what was pushed.
    const id = await this.#tip();
    await runRemote(
      this.repo,
      pushInvocation(this, id, mode),
      (stderr) => classifyPushFailure(this.repo.url, this.branch, stderr),
    );
    this.#lease = id;
  }

  async #tip(): Promise<string> {
    return await runText(inWorktree(this, ["rev-parse", "--verify", "--end-of-options", `refs/heads/${this.branch}`]));
  }

  /** Deletes the worktree's admin dir in the clone (`.git/worktrees/<id>`), which its `.git` file points at, then the worktree. */
  async #cleanUp(): Promise<void> {
    const dir = this.#dir;
    if (dir === undefined) return;
    this.#dir = undefined;
    const admin = await adminDir(this.path);
    if (admin !== undefined) await rm(admin, { recursive: true, force: true }).catch(() => {});
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }

  [Symbol.for("nodejs.util.inspect.custom")]() {
    return { repo: this.repo, branch: this.branch, path: this.path, lease: this.#lease };
  }
}

/**
 * The admin dir that the linked worktree at `path` is registered under, from its `.git` file.
 *
 * Only a dir directly under a `worktrees` dir is returned, so a damaged `.git` file can never point the caller at
 * anything else to delete.
 */
export async function adminDir(path: string): Promise<string | undefined> {
  const contents = await readFile(join(path, ".git"), "utf8").catch(() => undefined);
  const gitdir = contents?.trim();
  if (gitdir === undefined || !gitdir.startsWith("gitdir:")) return undefined;
  const admin = resolve(path, gitdir.slice("gitdir:".length).trim());
  return basename(dirname(admin)) === "worktrees" && dirname(admin) !== admin ? admin : undefined;
}
