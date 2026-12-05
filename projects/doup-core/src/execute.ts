/**
 * Carries out the `Action`s planned for a repo.
 *
 * Pull requests are created & updated first, concurrently, then pull requests are closed, then branches deleted. That
 * way a pull request is never closed before the one replacing it is open, and a branch is only deleted once its pull
 * request is closed.
 */
import type { DoupRepoPlugin } from "@doup/config";
import type { ReleaseNote } from "@doup/plugin-client";
import type { Logger } from "@logtape/logtape";
import { type Action, describeAction, type PlannedUpdate, updateBranchOf } from "./action.ts";
import { closeComment, commitMessage, prContent } from "./content.ts";
import { ActionError, type ActionErrorDetail } from "./errors.ts";
import type { Ecosystem, Platform } from "./plugins.ts";
import type { CloseReason, UpdateReason } from "./reason.ts";
import type { ActionOutcome, ActionReport } from "./report.ts";
import type { SharedRepo } from "./shared-repo.ts";
import type { Semaphore } from "./sync.ts";

/** Bounds how much of each kind of work runs at once. */
export interface Permits {
  /** This repo's concurrent plugin calls. */
  plugins: Semaphore;
  /** The concurrent `applyUpdates` calls of every repo. */
  apply: Semaphore;
  /** This repo's concurrent git operations that reach `origin`, ie: pushes & branch deletions. */
  git: Semaphore;
}

export interface ExecutorOptions {
  repo: SharedRepo;
  platform: Platform;
  /** Every ecosystem plugin, by the plugin config it was loaded from. */
  ecosystems: ReadonlyMap<DoupRepoPlugin, Ecosystem>;
  baseBranch: string;
  /** The tip every doup branch was inspected at, the lease for rebuilding or deleting it. */
  tips: ReadonlyMap<string, string>;
  permits: Permits;
  log: Logger;
}

/** Awaits `promise`, wrapping anything it rejects with in an `ActionError` of `detail`. */
async function failsWith<T>(detail: ActionErrorDetail, promise: Promise<T>): Promise<T> {
  try {
    return await promise;
  } catch (cause) {
    throw new ActionError(detail, { cause });
  }
}

export class Executor {
  readonly #options: ExecutorOptions;
  /** Release notes are fetched at most once per dependency, by whichever of its pull requests gets there first. */
  readonly #notes = new Map<string, Promise<ReleaseNote[] | null>>();

  constructor(options: ExecutorOptions) {
    this.#options = options;
  }

  /** Carries out `actions`, returning each with its outcome, in the order given. */
  async run(actions: readonly Action[]): Promise<ActionReport[]> {
    const outcomes: ActionOutcome[] = actions.map(() => ({ kind: "skipped" }));
    const phase = (run: (action: Action, log: Logger) => Promise<ActionOutcome> | null) =>
      Promise.all(actions.map(async (action, index) => {
        const outcome = run(action, this.#options.log.getChild("action").with({ action: describeAction(action) }));
        if (outcome !== null) outcomes[index] = await outcome;
      }));

    await phase((action, log) => {
      if (action.kind === "createPr") return this.#report(log, this.#pushPr(action.update, null, null, log));
      if (action.kind === "updatePr") {
        return this.#report(log, this.#pushPr(action.update, action.number, action.reason, log));
      }
      return null;
    });

    const failedCloses = new Set<number>();
    await phase((action, log) => {
      if (action.kind !== "closePr") return null;
      return this.#report(log, this.#closePr(action.number, action.reason)).then((outcome) => {
        if (outcome.kind === "failed") failedCloses.add(action.number);
        return outcome;
      });
    });

    // Concurrently, as nothing but the push of each deletion reaches the clone's remote.
    await phase((action, log) => {
      if (action.kind !== "deleteBranch") return null;
      // Deleting the branch would close the pull request without the comment explaining why.
      if (action.reason.kind === "prClosing" && failedCloses.has(action.reason.number)) {
        log.warn("not deleting the branch, as closing its pull request failed");
        return Promise.resolve({ kind: "notAttempted" });
      }
      return this.#report(log, this.#deleteBranch(action.branch));
    });

    return actions.map((action, index) => ({ action, outcome: outcomes[index]! }));
  }

  /** Turns the result of an action into its outcome, logging it. */
  async #report(log: Logger, action: Promise<string | null>): Promise<ActionOutcome> {
    try {
      const url = await action;
      log.info("done {url}", { url: url ?? "" });
      return { kind: "done", url };
    } catch (e) {
      const error = e instanceof ActionError ? e : new ActionError({ kind: "unexpected" }, { cause: e });
      log.error("failed: {error}", { error });
      return { kind: "failed", error };
    }
  }

  /** Builds `update` on its branch, then opens a pull request for it, or updates `existing`. */
  async #pushPr(
    update: PlannedUpdate,
    existing: number | null,
    reason: UpdateReason | null,
    log: Logger,
  ): Promise<string> {
    const { platform, baseBranch, permits } = this.#options;
    const ecosystem = this.#options.ecosystems.get(update.ecosystem);
    if (ecosystem === undefined) throw new ActionError({ kind: "unknownEcosystem", plugin: update.ecosystem.use });
    const branch = updateBranchOf(update);
    const [notes] = await Promise.all([
      this.#releaseNotes(ecosystem, update, log),
      this.#pushBranch(ecosystem, update, branch, log),
    ]);

    const content = prContent(baseBranch, update, notes, reason);
    const pr = existing === null
      ? await failsWith({ kind: "createPr" }, permits.plugins.run(() => platform.createPr(branch, content)))
      : await failsWith(
        { kind: "updatePr", number: existing },
        permits.plugins.run(() => platform.updatePr(existing, content)),
      );
    return pr.url;
  }

  /**
   * Applies `update` to a fresh checkout of the default branch, commits it to `branch` & pushes it to `origin`.
   *
   * Only the local steps (adding the worktree, committing & removing it) take the clone's lock, see `SharedRepo`. The
   * push, the only step to reach `origin`, takes a git permit instead.
   */
  async #pushBranch(ecosystem: Ecosystem, update: PlannedUpdate, branch: string, log: Logger): Promise<void> {
    const { repo, tips, permits } = this.#options;
    // The branch is always rebuilt from the default branch, so it is force pushed, even for a new pull request: the
    // branch may already exist on `origin` (eg: that of a closed pull request, or a previous run pushed it but failed
    // to open the pull request), and a fast-forward only push would be rejected. The lease, the tip the branch was
    // inspected at (or that it didn't exist), stops us clobbering anything pushed since it was vetted.
    const lease = tips.get(branch) ?? null;
    const worktree = await failsWith(
      { kind: "checkout", branch },
      repo.locked(() => repo.repo.worktreeAddAt(branch, lease)),
    );
    try {
      await permits.apply.run(async () => {
        log.debug("applying the update in {path}", { path: worktree.path });
        const { dependency, target } = update;
        await failsWith({ kind: "applyUpdate" }, ecosystem.applyUpdates(worktree.path, dependency, target.version));
      });
      await failsWith({ kind: "commit" }, repo.locked(() => worktree.commit(commitMessage(update))));
      await failsWith({ kind: "push", branch }, permits.git.run(() => worktree.pushForce()));
      log.debug("pushed the update");
    } finally {
      await repo.locked(() => worktree.remove()).catch((error) => {
        log.warn("failed to remove the worktree: {error}", { error });
      });
    }
  }

  /** The release notes of `update`'s dependency, `null` when they could not be fetched. */
  #releaseNotes(ecosystem: Ecosystem, update: PlannedUpdate, log: Logger): Promise<ReleaseNote[] | null> {
    // Both of a dependency's updates share notes fetched up to the newest of them, each then shows only its own.
    const { companion, dependency, target } = update;
    const to = companion?.kind === "latest" ? companion.version : target.version;
    const key = JSON.stringify([update.ecosystem.use, dependency.name, dependency.registry, to]);
    let notes = this.#notes.get(key);
    if (notes === undefined) {
      notes = this.#options.permits.plugins.run(async () => {
        try {
          const notes = await ecosystem.fetchReleaseNotes(dependency, to);
          log.debug("fetched {count} release notes", { count: notes.length });
          return notes;
        } catch (error) {
          log.warn("failed to fetch release notes, carrying on without them: {error}", { error });
          return null;
        }
      });
      this.#notes.set(key, notes);
    }
    return notes;
  }

  async #closePr(number: number, reason: CloseReason): Promise<string> {
    const { platform, permits } = this.#options;
    const comment = closeComment(reason);
    const pr = await failsWith(
      { kind: "closePr", number },
      permits.plugins.run(() => platform.closePr(number, comment)),
    );
    return pr.url;
  }

  /**
   * Deletes `branch` on `origin`, as long as it's still at the tip it was inspected at.
   *
   * Not under the clone's lock: inspecting never fetches into the clone, so it has no tracking ref for `branch` to
   * delete & the deletion never writes to it.
   */
  async #deleteBranch(branch: string): Promise<null> {
    const { repo, tips, permits } = this.#options;
    const lease = tips.get(branch);
    await failsWith(
      { kind: "deleteBranch", branch },
      permits.git.run(() =>
        lease !== undefined
          ? repo.repo.deleteRemoteBranchAt(branch, lease)
          // Only inspected branches are ever deleted, but should that change, look the lease up instead.
          : repo.locked(() => repo.repo.deleteRemoteBranch(branch))
      ),
    );
    return null;
  }
}
