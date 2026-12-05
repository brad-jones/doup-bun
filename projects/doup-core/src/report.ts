/** What happened during a run, returned by `Updater.run`. */
import type { Action } from "./action.ts";
import type { ActionError, DependencyError, RepoError } from "./errors.ts";

/** What came of an `Action`. */
export type ActionOutcome =
  /** A dry run: the action was planned but not carried out. */
  | { kind: "planned" }
  /** The action was a `skip`, so there was nothing to do. */
  | { kind: "skipped" }
  /** The action was carried out. `url` is that of the pull request it acted on, if any. */
  | { kind: "done"; url: string | null }
  | { kind: "failed"; error: ActionError }
  /**
   * The action was not attempted, as an action it depends on failed (eg: a branch is not deleted when closing its pull
   * request failed, as that would close the pull request without explaining why).
   */
  | { kind: "notAttempted" };

/** Whether the action failed or could not be attempted. */
export function isFailure(outcome: ActionOutcome): boolean {
  return outcome.kind === "failed" || outcome.kind === "notAttempted";
}

/** An action & what came of it. */
export interface ActionReport {
  readonly action: Action;
  readonly outcome: ActionOutcome;
}

/** The outcome of updating one repo. */
export class RepoReport {
  /** The error that stopped the repo being updated, if any. Any actions already planned were not carried out. */
  error: RepoError | null = null;
  /** The dependencies that could not be considered for updates. Their pull requests & branches were left alone. */
  readonly dependencyErrors: DependencyError[] = [];
  /** Every action planned for the repo, in the order planned, with its outcome. */
  actions: ActionReport[] = [];

  /** `origin` is the repo's origin URL, with any password removed. */
  constructor(readonly origin: string) {}

  /** Whether the repo was updated without any error. */
  isSuccess(): boolean {
    return this.error === null && this.dependencyErrors.length === 0 &&
      this.actions.every(({ outcome }) => !isFailure(outcome));
  }
}

/** The outcome of updating every repo, in the order they are configured. */
export class UpdateReport {
  constructor(readonly repos: readonly RepoReport[]) {}

  /** The repos that hit any error, see `RepoReport.isSuccess`. */
  failedRepos(): RepoReport[] {
    return this.repos.filter((repo) => !repo.isSuccess());
  }

  /** Whether every repo was updated without any error. */
  isSuccess(): boolean {
    return this.repos.every((repo) => repo.isSuccess());
  }
}
