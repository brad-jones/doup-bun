import type { LogRecord } from "@logtape/logtape";

/** What `BranchProgress` needs of an indicator, see `ProgressHandle` in `@crustjs/progress`. */
export interface Indicator {
  start(): void;
  advance(amount?: number, message?: string): void;
  stop(outcome?: "success" | "error", message?: string): void;
}

/** What `BranchProgress` needs of a group of indicators, see `progressGroup` in `@crustjs/progress`. */
export interface IndicatorGroup {
  add(options: { total: number; message: string }): Indicator;
}

const REPO_CATEGORY = "doup.core.repo";
const BRANCH_CATEGORY = "doup.core.repo.branch";
const INSPECTING = "inspecting {count} branches with git";
const INSPECTED = "inspected branch {progress}: {headStatus}";

/**
 * Turns the logs of `@doup/core` inspecting a repo's branches with git into a progress indicator per repo, which
 * advances as each branch is inspected, rather than a log line per branch.
 */
export class BranchProgress {
  readonly #repos = new Map<string, { indicator: Indicator; total: number; done: number }>();
  #group: IndicatorGroup | undefined;

  /** `group` is called once, when the first repo starts inspecting its branches. */
  constructor(private readonly group: () => IndicatorGroup) {}

  /** Updates the indicators with `record`, returning whether it was shown by them, so shouldn't be logged. */
  handle(record: LogRecord): boolean {
    const category = record.category.join(".");
    const origin = record.properties["origin"];
    if (typeof origin !== "string") return false;

    if (category === REPO_CATEGORY && record.rawMessage === INSPECTING) {
      const total = Number(record.properties["count"]);
      this.#repos.get(origin)?.indicator.stop();
      this.#group ??= this.group();
      const indicator = this.#group.add({ total, message: `inspecting branches of ${origin}` });
      indicator.start();
      this.#repos.set(origin, { indicator, total, done: 0 });
      return true;
    }

    const repo = this.#repos.get(origin);
    if (repo === undefined) return false;

    if (category === BRANCH_CATEGORY && record.rawMessage === INSPECTED) {
      repo.indicator.advance(1);
      if (++repo.done >= repo.total) {
        repo.indicator.stop("success", `inspected ${repo.total} branches of ${origin}`);
        this.#repos.delete(origin);
      }
      return true;
    }

    if (record.level === "error" || record.level === "fatal") {
      repo.indicator.stop("error");
      this.#repos.delete(origin);
    }
    return false;
  }

  /** Stops every indicator still running, eg: a branch was deleted while being inspected, so never was. */
  finish(): void {
    for (const { indicator } of this.#repos.values()) indicator.stop();
    this.#repos.clear();
  }
}
