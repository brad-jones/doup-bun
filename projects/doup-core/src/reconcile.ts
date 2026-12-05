/**
 * Decides what doup should do to a repo, given what it found there.
 *
 * `reconcile` is pure: it takes a `RepoState` & returns a list of `Action`s, each with the reason it was chosen.
 * Carrying the actions out is someone else's job.
 */
import type { DoupRepoPlugin } from "@doup/config";
import { DOUP_BRANCH_PREFIX, updateBranch } from "@doup/git";
import type { Dependency, Versions } from "@doup/plugin-client";
import {
  type Action,
  type PlannedUpdate,
  pushedUpdate,
  type Target,
  type TargetKind,
  updateBranchOf,
} from "./action.ts";
import type { Fingerprint } from "./fingerprint.ts";
import type { CloseReason, CreateReason, DeleteReason } from "./reason.ts";

/** A dependency discovered in the repo, with the versions it may be updated to. */
export interface Candidate {
  /** The ecosystem plugin that discovered the dependency. */
  ecosystem: DoupRepoPlugin;
  dependency: Dependency;
  /**
   * `null` when the dependency is already up to date. Still worth passing to `reconcile`, as it explains why any open
   * pull request for the dependency is closed.
   */
  versions: Versions | null;
  /** What would build the dependency's pull requests now. */
  fingerprint: Fingerprint;
}

/** The state of a pull request. Merged pull requests are of no interest, so must never be given as closed. */
export type PrState = "open" | "closed";

/**
 * The state of a pull request's head branch, which decides whether doup may rebuild it.
 *
 * - `upToDate`: only doup has committed to it & it contains the tip of the default branch, or its status is unknown.
 * - `behind`: only doup has committed to it & it is behind the default branch, so it should be rebuilt on top of it.
 * - `foreignCommits`: someone other than doup has committed to it, so it is never rebuilt (whether behind the default
 *   branch or not), as that would throw their work away.
 */
export type HeadStatus = "upToDate" | "behind" | "foreignCommits";

/** A pull request doup opened, as it is now. */
export interface ExistingPr {
  number: number;
  /** The version the pull request proposes, eg: "1.2.3". */
  version: string;
  /** The head branch of the pull request, see `updateBranch`. */
  headBranch: string;
  /** What built the pull request, as recorded on it. Only consulted for open pull requests. */
  fingerprint: string;
  state: PrState;
  /** Only consulted for open pull requests, use `upToDate` for closed ones. */
  headStatus: HeadStatus;
}

/** Everything doup found out about a repo, the input to `reconcile`. */
export interface RepoState {
  /** Every dependency discovered on the default branch, whose versions could be looked up. */
  candidates: Candidate[];
  /**
   * Every open pull request whose head branch starts with `DOUP_BRANCH_PREFIX`, plus every closed pull request whose
   * head branch is that of one of the `candidates`' updates.
   */
  prs: ExistingPr[];
  /**
   * The branches on `origin` that doup may delete: those starting with `DOUP_BRANCH_PREFIX` that only doup has
   * committed to. **Any of these may be deleted**, pass an empty list to never delete a branch.
   */
  branches: string[];
  /**
   * Branches doup must leave alone: their pull requests are never closed & they are never deleted. eg: the branches of
   * a dependency whose versions could not be looked up, as there is no telling whether its pull requests are still
   * wanted.
   */
  protectedBranches: Set<string>;
  /**
   * The branches on `origin` starting with `DOUP_BRANCH_PREFIX` that someone other than doup has committed to, or whose
   * authors couldn't be told. An update is never pushed to one, even without an open pull request, as that would
   * overwrite their work.
   */
  foreignBranches: Set<string>;
}

/**
 * Decides what doup should do about `state`. This function is pure & must stay pure.
 *
 * - Every candidate update gets exactly one of `createPr`, `updatePr` or `skip`.
 * - Every open doup pull request that no candidate claims is closed, see `closePr`.
 * - Every branch in `state.branches` that no remaining pull request or update uses is deleted, see `deleteBranch`.
 *
 * Actions are returned in that order.
 */
export function reconcile(state: RepoState): Action[] {
  const actions: Action[] = [];
  const claimed = new Set<number>();
  // Every branch a candidate could use, so a pull request on it can be closed with a precise reason.
  const known = new Map<string, [TargetKind, Candidate]>();

  for (const candidate of state.candidates) {
    for (const kind of ["next", "latest"] as const) {
      known.set(updateBranch(candidate.ecosystem.name(), candidate.dependency, kind === "latest"), [kind, candidate]);
    }
    for (const update of plannedUpdates(candidate)) {
      const [action, claim] = reconcileUpdate(update, state.prs, state.foreignBranches);
      if (claim !== null) claimed.add(claim);
      actions.push(action);
    }
  }

  const isProtected = (branch: string) => state.protectedBranches.has(branch);

  const closing = new Map<string, number>();
  for (const pr of state.prs) {
    const unclaimed = pr.state === "open" && !claimed.has(pr.number);
    if (unclaimed && pr.headBranch.startsWith(DOUP_BRANCH_PREFIX) && !isProtected(pr.headBranch)) {
      const reason = closeReason(known.get(pr.headBranch));
      actions.push({ kind: "closePr", number: pr.number, headBranch: pr.headBranch, reason });
      closing.set(pr.headBranch, pr.number);
    }
  }

  const inUse = new Set([
    ...state.prs.filter((pr) => pr.state === "open" && claimed.has(pr.number)).map((pr) => pr.headBranch),
    ...actions.flatMap((action) => {
      const update = pushedUpdate(action);
      return update === null ? [] : [updateBranchOf(update)];
    }),
  ]);

  for (const branch of state.branches) {
    if (!branch.startsWith(DOUP_BRANCH_PREFIX) || inUse.has(branch) || isProtected(branch)) continue;
    const closingPr = closing.get(branch);
    const closedPrs = state.prs.filter((pr) => pr.state === "closed" && pr.headBranch === branch);
    let reason: DeleteReason;
    if (closingPr !== undefined) reason = { kind: "prClosing", number: closingPr };
    else if (closedPrs.length > 0) reason = { kind: "prClosed", number: Math.max(...closedPrs.map((pr) => pr.number)) };
    else reason = { kind: "orphaned" };
    actions.push({ kind: "deleteBranch", branch, reason });
  }

  return actions;
}

/** The updates worth proposing for `candidate`: none when it's up to date, else its `next` and/or `latest` version. */
function plannedUpdates(candidate: Candidate): PlannedUpdate[] {
  const { versions, dependency } = candidate;
  if (versions === null) return [];
  const current = dependency.currentVersion;

  // When only a breaking release is newer, `next` is just the version already installed.
  const next: Target | null = versions.next !== current ? { version: versions.next, kind: "next" } : null;
  // A `latest` that is no newer than `next` would just propose the same update twice.
  const latest: Target | null = versions.latest !== null && versions.latest !== current &&
      versions.latest !== versions.next
    ? { version: versions.latest, kind: "latest" }
    : null;

  const update = (target: Target, companion: Target | null): PlannedUpdate => ({
    ecosystem: candidate.ecosystem,
    dependency: candidate.dependency,
    target,
    companion,
    fingerprint: candidate.fingerprint,
  });
  return [...next ? [update(next, latest)] : [], ...latest ? [update(latest, next)] : []];
}

/** Decides what to do about one update, returning the open pull request it claims (so it's not closed), if any. */
function reconcileUpdate(
  update: PlannedUpdate,
  allPrs: readonly ExistingPr[],
  foreignBranches: ReadonlySet<string>,
): [Action, number | null] {
  const branch = updateBranchOf(update);
  const prs = allPrs.filter((pr) => pr.headBranch === branch);

  const open = prs.find((pr) => pr.state === "open");
  if (open !== undefined) {
    const { number } = open;
    const changes = update.fingerprint.changesSince(open.fingerprint);
    let action: Action;
    if (open.headStatus === "foreignCommits") {
      action = { kind: "skip", update, reason: { kind: "foreignCommits", number } };
    } else if (open.version !== update.target.version) {
      action = { kind: "updatePr", number, update, reason: { kind: "newerVersion", previous: open.version } };
    } else if (changes.length > 0) {
      action = { kind: "updatePr", number, update, reason: { kind: "doupChanged", changes } };
    } else if (open.headStatus === "behind") {
      action = { kind: "updatePr", number, update, reason: { kind: "behindDefaultBranch" } };
    } else {
      action = { kind: "skip", update, reason: { kind: "alreadyProposed", number } };
    }
    return [action, number];
  }

  // Any closed pull request at this version means it was deliberately ignored, not just the most recent one.
  const ignored = prs.find((pr) => pr.version === update.target.version);
  if (ignored !== undefined) {
    return [{ kind: "skip", update, reason: { kind: "previouslyClosed", number: ignored.number } }, null];
  }

  // Creating the pull request would first force push the update over whatever is on the branch.
  if (foreignBranches.has(branch)) return [{ kind: "skip", update, reason: { kind: "foreignBranch" } }, null];

  const latest = prs.reduce<ExistingPr | null>((max, pr) => max === null || pr.number > max.number ? pr : max, null);
  const reason: CreateReason = latest === null
    ? { kind: "noExistingPr" }
    : { kind: "previousPrClosed", number: latest.number, version: latest.version };
  return [{ kind: "createPr", update, reason }, null];
}

/** Why an unclaimed open pull request on a branch `known` to belong to a candidate (or not) is closed. */
function closeReason(known: [TargetKind, Candidate] | undefined): CloseReason {
  if (known === undefined) return { kind: "dependencyNotFound" };
  const [kind, candidate] = known;
  if (candidate.versions === null) return { kind: "upToDate" };
  // A `next` update would have claimed it, so the dependency is at the newest version within its constraints.
  // Likewise, for `latest` the latest version is no longer beyond the `next` one.
  return kind === "next" ? { kind: "noUpdateWithinConstraints" } : { kind: "latestWithinConstraints" };
}
