import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { type Auth, redactAuth } from "./auth.ts";
import { classifyFailure, classifyFetchBranchFailure, classifyPushFailure } from "./classify.ts";
import { type GitCommit, parseCatFileBatch } from "./commit.ts";
import { GitError, io } from "./errors.ts";
import type { Identity } from "./identity.ts";
import {
  type Clone,
  deleteInvocation,
  fetchBranchInvocation,
  inClone,
  lsRemoteHeadsInvocation,
  lsRemoteInvocation,
  lsRemoteTipsInvocation,
  runRemote,
} from "./invocations.ts";
import { validateBranch } from "./ref-name.ts";
import { compare, parseLsRemote, parseRemoteHeads, type RemoteHeads, type RemoteTips } from "./remote-heads.ts";
import { isRelativeLocalPath, redactUrl } from "./remote-url.ts";
import { exitedWith, run, runText } from "./run.ts";
import { Worktree } from "./worktree.ts";

/** Who has committed to one of `origin`'s branches & how it relates to the default branch, see `ClonedRepo.branchStatus`. */
export interface BranchStatus {
  /** As for `ClonedRepo.branchAuthors`: sorted and free of duplicates, empty when the branch has no commits of its own. */
  readonly authors: readonly string[];
  /** As for `ClonedRepo.branchIsBehind`. */
  readonly isBehind: boolean;
}

/**
 * A repository that `Git.cloneRepo` just cloned, with operations that act on it.
 *
 * The clone's `Auth` is kept in memory, as it is never written into the clone itself, so that later operations can
 * reach the remote with the same credentials. Likewise its `Identity` is only ever handed to the commands that
 * commit, never written to config.
 */
export class ClonedRepo implements Clone {
  /** The clone's working tree, absolute. */
  readonly path: string;
  /** The URL the repository was cloned from, which is its `origin` remote. */
  readonly url: string;
  /** Who commits made in this clone's worktrees are attributed to. */
  readonly identity: Identity;
  readonly #auth: Auth | undefined;

  /**
   * A handle to the clone at `path`; use `Git.cloneRepo` to make one.
   *
   * @internal
   */
  constructor(init: { path: string; url: string; auth?: Auth | undefined; identity: Identity }) {
    this.path = init.path;
    this.url = init.url;
    this.identity = init.identity;
    this.#auth = init.auth;
  }

  /** The credentials the repository was cloned with, reused to reach `origin`. */
  get auth(): Auth | undefined {
    return this.#auth;
  }

  /**
   * Checks out `branch` in a new linked worktree in a temp dir, like `git worktree add --no-track -B <branch> <tmp>
   * HEAD`, leaving this clone's own working tree alone.
   *
   * The branch starts at the clone's `HEAD` (the default branch, unless the clone was made with a `branch`),
   * replacing any local branch of that name. `origin`'s tip of `branch` is recorded first, as the lease for
   * `Worktree.pushForce`.
   *
   * Hooks never run in the worktree and its commits are never signed, whatever the user's Git config says.
   *
   * Throws a `GitError` of kind:
   * - `emptyBranch` or `invalidBranch` when `branch` is not a valid name.
   * - Another kind when the remote cannot be reached or the worktree cannot be created, e.g. because `branch` is
   *   already checked out in this clone.
   */
  async worktreeAdd(branch: string): Promise<Worktree> {
    validateBranch(branch);
    const lease = (await this.#remoteTips(branch)).branchTip;
    return await this.worktreeAddAt(branch, lease);
  }

  /**
   * Like `worktreeAdd`, but with the lease given rather than looked up, so `origin` is not reached:
   * `Worktree.pushForce` only overwrites `origin`'s `branch` while it is still at `lease`, or while it still does
   * not exist when `lease` is `null`.
   *
   * Pass the tip the branch was vetted at (eg: by `branchStatusIsolated`), so a branch that someone pushed to since
   * is never overwritten.
   */
  async worktreeAddAt(branch: string, lease: string | null): Promise<Worktree> {
    validateBranch(branch);
    return await Worktree.add(this, branch, lease);
  }

  /**
   * Deletes `branch` on `origin`, like `git push --force-with-lease origin :<branch>`, unless someone has pushed to
   * it since doup last looked at it.
   *
   * The lease is the tip last fetched into `refs/remotes/origin/<branch>` (e.g. by `branchAuthors`), so a branch
   * vetted before deleting it is only deleted while it still holds what was vetted. A branch that was never fetched
   * is leased at the tip `origin` has just before deleting it. The local `refs/remotes/origin/<branch>` is deleted
   * too.
   *
   * A branch that does not exist on `origin`, or is deleted by someone else meanwhile, is not an error: there is
   * nothing left to delete.
   *
   * Throws a `GitError` of kind:
   * - `emptyBranch` or `invalidBranch` when `branch` is not a valid name.
   * - `deleteDefaultBranch` when `branch` is `origin`'s default branch.
   * - `staleLease` when `origin`'s branch has moved since it was last fetched.
   * - `pushRejected` when `origin` refuses the deletion, e.g. it is protected.
   * - Another kind when the remote cannot be reached.
   */
  async deleteRemoteBranch(branch: string): Promise<void> {
    validateBranch(branch);
    const tips = await this.#remoteTips(branch);
    if (tips.defaultBranch === branch) throw new GitError({ kind: "deleteDefaultBranch", branch });
    if (tips.branchTip === null) return;
    const lease = (await this.#trackingTip(branch)) ?? tips.branchTip;
    await this.deleteRemoteBranchAt(branch, lease);
  }

  /**
   * Like `deleteRemoteBranch`, but with the lease given rather than looked up: `origin`'s `branch` is only deleted
   * while it is still at `lease`. Pass the tip the branch was vetted at.
   *
   * `origin` is only reached to push the deletion (& to check the branch is gone, should the lease fail), so
   * `origin`'s default branch is not looked up & refused here, unlike `deleteRemoteBranch`. Most remotes refuse to
   * delete it themselves.
   *
   * The clone is only written to when it has a tracking ref for `branch` to delete, ie: when `branch` was fetched
   * into it (eg: by `branchStatus`, but not `branchStatusIsolated`).
   *
   * Throws as for `deleteRemoteBranch`, other than `deleteDefaultBranch`.
   */
  async deleteRemoteBranchAt(branch: string, lease: string): Promise<void> {
    validateBranch(branch);
    try {
      await this.#deleteRemoteBranch(branch, lease);
    } catch (error) {
      // A lease also fails when the branch is already gone, which is what was wanted.
      if (error instanceof GitError && error.is("staleLease") && (await this.#remoteTips(branch)).branchTip === null) {
        return;
      }
      throw error;
    }
  }

  /**
   * Lists every branch on the `origin` remote, like `git ls-remote --heads origin`.
   *
   * The remote itself is asked, not the clone's tracking refs, so branches a shallow or single-branch clone did not
   * fetch are included. Names are short (`main`, not `refs/heads/main`), sorted and free of duplicates.
   */
  async listRemoteBranches(): Promise<string[]> {
    const stdout = await runRemote(this, lsRemoteInvocation(this), (stderr) => classifyFailure(this.url, stderr));
    return sortedUnique(parseLsRemote(new TextDecoder().decode(stdout)));
  }

  /**
   * The short name of `origin`'s default branch, the branch its `HEAD` points at (e.g. `main`).
   *
   * Throws a `GitError` of kind `noDefaultBranch` when `origin`'s `HEAD` does not point at a branch, or another kind
   * when the remote cannot be reached or read.
   */
  async defaultBranch(): Promise<string> {
    return (await this.#remoteTips()).defaultBranch;
  }

  /**
   * `origin`'s default branch & the tip of every one of its branches, like `git ls-remote --symref origin HEAD
   * 'refs/heads/*'`, from a single request.
   *
   * Pass it to `branchStatusAt` to inspect many branches without asking `origin` for each one's tip.
   *
   * Throws as for `defaultBranch`.
   */
  async remoteHeads(): Promise<RemoteHeads> {
    const stdout = await runRemote(this, lsRemoteHeadsInvocation(this), (stderr) => classifyFailure(this.url, stderr));
    const heads = parseRemoteHeads(new TextDecoder().decode(stdout));
    if (heads === undefined) throw new GitError({ kind: "noDefaultBranch", url: redactUrl(this.url) });
    return heads;
  }

  /**
   * Fetches the commits `branch` on `origin` has on top of `origin`'s default branch into
   * `refs/remotes/origin/<branch>`, whatever state the clone is in.
   *
   * Only those commits are fetched, and without file contents: like `git fetch --filter=blob:none
   * --shallow-exclude=<default branch>`. The clone therefore becomes a partial clone (`remote.origin.promisor`), and
   * the fetched commits are shallow where `branch` leaves the default branch. That includes any merge commit that
   * merged the default branch into `branch`, so history behind such a merge is not fetched (see `branchCommits`).
   *
   * When `branch`'s tip is the default branch's tip (including when `branch` *is* the default branch) there is
   * nothing to fetch, so nothing is fetched.
   *
   * Throws a `GitError` of kind:
   * - `emptyBranch` when `branch` is blank.
   * - `branchNotFound` when `origin` has no such branch.
   * - `noUniqueCommits` when `branch` is behind the default branch, so has no commits of its own (e.g. it was merged).
   * - Another kind when the remote cannot be reached or read.
   */
  async branchFetch(branch: string): Promise<void> {
    await this.#fetchUnique(branch);
  }

  /**
   * Lists the commits on `origin`'s `branch` that are not on its default branch, newest first (like `git log
   * origin/HEAD..origin/<branch>`), after fetching them with `branchFetch`.
   *
   * Empty when `branch`'s tip is the default branch's tip, including for the default branch itself.
   *
   * The walk stops at a merge commit that merged the default branch into `branch`, so commits behind it are not
   * listed. Such a commit is still listed, with `isMerge` set, so callers can tell when the list may be incomplete.
   *
   * Throws as for `branchFetch`, or a `GitError` when the fetched commits cannot be read.
   */
  async branchCommits(branch: string): Promise<GitCommit[]> {
    if ((await this.#fetchUnique(branch)) === null) return [];
    return await this.#trackedCommits(branch);
  }

  /**
   * The email addresses of the authors of `branchCommits`, sorted and free of duplicates (like `git show -s
   * --format=%ae`, without applying a mailmap).
   *
   * Throws as for `branchCommits`.
   */
  async branchAuthors(branch: string): Promise<string[]> {
    return sortedUnique((await this.branchCommits(branch)).map((commit) => commit.authorEmail));
  }

  /**
   * Whether `origin`'s `branch` is behind its default branch, ie: does not contain the default branch's tip, so a
   * pull request from it is not tested against the latest default branch.
   *
   * A branch is *not* behind when its tip is the default branch's tip, or when one of its own commits (see
   * `branchCommits`) has the default branch's tip as a parent. That is either a branch built directly on top of the
   * default branch, or one the default branch was later merged into. Every other branch is behind, including one with
   * no commits of its own.
   *
   * Throws a `GitError` of kind `emptyBranch` when `branch` is blank, `branchNotFound` when `origin` has no such
   * branch, or another kind when the remote cannot be reached or the fetched commits cannot be read.
   */
  async branchIsBehind(branch: string): Promise<boolean> {
    return (await this.branchStatus(branch)).isBehind;
  }

  /**
   * Both `branchAuthors` and `branchIsBehind` for `branch`, fetching it only once.
   *
   * Unlike `branchAuthors`, a branch strictly behind the default branch (e.g. merged) is not an error: it has no
   * authors and is behind.
   *
   * Throws as for `branchIsBehind`.
   */
  async branchStatus(branch: string): Promise<BranchStatus> {
    return await this.#statusAt(branch, await this.#remoteTips(branch));
  }

  /**
   * Like `branchStatus`, but with the tips `heads` (from `remoteHeads`) has, instead of asking `origin` for them
   * again. Only the fetch reaches `origin`, and none at all when `branch` is at the default branch's tip.
   *
   * When `branch` has moved since `heads` was listed, its new commits are what's fetched, but whether it is behind
   * is still judged against the default branch's tip in `heads`.
   *
   * Throws as for `branchStatus`; `branchNotFound` when `heads` has no such branch, or it has been deleted since.
   */
  async branchStatusAt(branch: string, heads: RemoteHeads): Promise<BranchStatus> {
    if (branch.trim() === "") throw new GitError({ kind: "emptyBranch" });
    return await this.#statusAt(branch, heads.tips(branch));
  }

  /**
   * Like `branchStatusAt`, but `branch` is fetched into a throwaway repository rather than this clone, which is left
   * untouched. So, unlike every other operation, it may run alongside anything else, including other calls to it &
   * operations on this clone.
   *
   * The throwaway repository reaches `origin` with this clone's URL & credentials, & is deleted before returning.
   * Nothing is created, or fetched, when `branch` is at the default branch's tip.
   *
   * Throws as for `branchStatusAt`, or a `GitError` when the throwaway repository can not be created.
   */
  async branchStatusIsolated(branch: string, heads: RemoteHeads): Promise<BranchStatus> {
    if (branch.trim() === "") throw new GitError({ kind: "emptyBranch" });
    const tips = heads.tips(branch);
    if (tips.branchTip === null) throw new GitError({ kind: "branchNotFound", branch });
    if (tips.branchTip === tips.defaultTip) return { authors: [], isBehind: false };
    const dir = await io(mkdtemp(join(tmpdir(), "doup-inspect-")));
    try {
      const scratch = this.#scratch(dir);
      await this.#initScratch(scratch);
      return await scratch.#statusAt(branch, tips);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }

  /** A handle to an empty repository at `path`, to be created by `#initScratch`, that reaches `origin` like this clone does. */
  #scratch(path: string): ClonedRepo {
    // A clone records a relative local path as an absolute one, so it still works from elsewhere.
    const url = isRelativeLocalPath(this.url, isAbsolute) ? resolve(this.url) : this.url;
    return new ClonedRepo({ path, url, auth: this.#auth, identity: this.identity });
  }

  /**
   * Creates an empty repository at `scratch.path` (which must be empty) whose `origin` is `scratch.url` & whose
   * object format is this clone's, with nothing checked out.
   */
  async #initScratch(scratch: ClonedRepo): Promise<void> {
    const format = await runText(inClone(this, ["rev-parse", "--show-object-format"]));
    // No template, so none of the user's hooks are installed to run while fetching.
    await run(
      inClone(this, ["init", "--quiet", "--template=", `--object-format=${format.trim()}`, "--", scratch.path]),
    );
    await run(inClone(scratch, ["remote", "add", "--", "origin", scratch.url]));
  }

  async #statusAt(branch: string, tips: RemoteTips): Promise<BranchStatus> {
    let defaultTip: string | null;
    try {
      defaultTip = await this.#fetchUniqueAt(branch, tips);
    } catch (error) {
      if (error instanceof GitError && error.is("noUniqueCommits")) return { authors: [], isBehind: true };
      throw error;
    }
    if (defaultTip === null) return { authors: [], isBehind: false };
    const commits = await this.#trackedCommits(branch);
    // The fetch stops where `branch` leaves the default branch, but raw commits keep their parent ids, so a commit
    // built on (or merging in) the current default tip still names it.
    const isBehind = !commits.some((commit) => commit.parents.includes(defaultTip));
    return { authors: sortedUnique(commits.map((commit) => commit.authorEmail)), isBehind };
  }

  /**
   * Fetches `branch`'s own commits, returning the default branch's tip they were fetched against, or `null` when
   * there is nothing to fetch because `branch`'s tip is that tip.
   */
  async #fetchUnique(branch: string): Promise<string | null> {
    return await this.#fetchUniqueAt(branch, await this.#remoteTips(branch));
  }

  async #fetchUniqueAt(branch: string, tips: RemoteTips): Promise<string | null> {
    if (tips.branchTip === null) throw new GitError({ kind: "branchNotFound", branch });
    if (tips.branchTip === tips.defaultTip) return null;
    await runRemote(
      this,
      fetchBranchInvocation(this, branch, tips.defaultBranch),
      (stderr) => classifyFetchBranchFailure(this.url, branch, stderr),
    );
    return tips.defaultTip;
  }

  /**
   * Asks `origin` for its default branch and the tips of it and of `branch`, like `git ls-remote --symref origin
   * HEAD refs/heads/<branch>`.
   */
  async #remoteTips(branch?: string): Promise<RemoteTips> {
    if (branch !== undefined && branch.trim() === "") throw new GitError({ kind: "emptyBranch" });
    const stdout = await runRemote(
      this,
      lsRemoteTipsInvocation(this, branch),
      (stderr) => classifyFailure(this.url, stderr),
    );
    const heads = parseRemoteHeads(new TextDecoder().decode(stdout));
    if (heads === undefined) throw new GitError({ kind: "noDefaultBranch", url: redactUrl(this.url) });
    return heads.tips(branch);
  }

  /**
   * Lists the commits reachable from the local `refs/remotes/origin/<branch>`, newest first like `git rev-list`,
   * without touching the remote.
   */
  async #trackedCommits(branch: string): Promise<GitCommit[]> {
    const ids = await run(inClone(this, ["rev-list", `refs/remotes/origin/${branch}`, "--"]));
    if (ids.length === 0) return [];
    // Raw objects, as `git log` hides the parents of commits on a shallow boundary.
    return parseCatFileBatch(await run({ ...inClone(this, ["cat-file", "--batch"]), stdin: ids }));
  }

  /** The full hex id of the local `refs/remotes/origin/<branch>`, or `null` when the clone has no such ref. */
  async #trackingTip(branch: string): Promise<string | null> {
    const tracking = `refs/remotes/origin/${branch}^{commit}`;
    try {
      return (await runText(inClone(this, ["rev-parse", "--quiet", "--verify", "--end-of-options", tracking]))).trim();
    } catch (error) {
      // `--verify --quiet` exits 1, saying nothing, when the ref does not exist.
      if (exitedWith(error, 1)) return null;
      throw error;
    }
  }

  /**
   * Deletes `branch` on `origin` as long as it is still at `lease`, then deletes the local
   * `refs/remotes/origin/<branch>` if the clone has it.
   */
  async #deleteRemoteBranch(branch: string, lease: string): Promise<void> {
    await runRemote(
      this,
      deleteInvocation(this, branch, lease),
      (stderr) => classifyPushFailure(this.url, branch, stderr),
    );
    // Push only prunes the tracking ref when the fetch refspec covers it, which a single-branch clone's does not.
    // Only deleted when there is one, as deleting a ref locks `packed-refs`.
    if ((await this.#trackingTip(branch)) === null) return;
    await run(inClone(this, ["update-ref", "-d", `refs/remotes/origin/${branch}`]));
  }

  [Symbol.for("nodejs.util.inspect.custom")]() {
    return this.toJSON();
  }

  toJSON() {
    return { path: this.path, url: redactUrl(this.url), auth: redactAuth(this.#auth), identity: this.identity };
  }
}

function sortedUnique(values: string[]): string[] {
  return [...new Set(values)].sort(compare);
}
