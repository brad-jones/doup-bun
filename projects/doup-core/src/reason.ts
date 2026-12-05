/**
 * Why `reconcile` decided on each `Action`.
 *
 * Every reason renders, via `describeReason`, as one or more full sentences written for the people who maintain the
 * repo. They end up in doup's output, a `CloseReason` is posted as a comment on the pull request being closed & an
 * `UpdateReason` is noted in the updated pull request's body. Every `kind` is unique across all of them.
 */

/** Why doup is opening a new pull request. */
export type CreateReason =
  /** No pull request has ever been opened for this update. */
  | { kind: "noExistingPr" }
  /** The most recent pull request for this update, `number`, was closed while proposing `version`. */
  | { kind: "previousPrClosed"; number: number; version: string };

/** Why doup is rebuilding an open pull request. */
export type UpdateReason =
  /** The pull request proposes `previous`, but there's a newer version to propose. */
  | { kind: "newerVersion"; previous: string }
  /** The pull request proposes the right version, but its branch has fallen behind the default branch. */
  | { kind: "behindDefaultBranch" }
  /** The pull request proposes the right version, but doup has changed since it was built. Never empty. */
  | { kind: "doupChanged"; changes: DoupChange[] };

/** What about doup changed since a pull request was built, see `Fingerprint.changesSince`. */
export type DoupChange =
  /** The host was updated, see `HOST_REVISION`. */
  | "host"
  /** The platform plugin's image changed. */
  | "platformPlugin"
  /** The platform plugin's `with` config changed. */
  | "platformConfig"
  /** The image of the ecosystem plugin that applies the update changed. */
  | "ecosystemPlugin"
  /** The `with` config of the ecosystem plugin that applies the update changed. */
  | "ecosystemConfig"
  /** The pull request doesn't record what built it, or the record can't be read, so there's no telling what changed. */
  | "unrecorded";

/** Why doup is leaving an update alone. */
export type SkipReason =
  /** The open pull request `number` already proposes this version & is up to date with the default branch. */
  | { kind: "alreadyProposed"; number: number }
  /** Someone other than doup has pushed to the open pull request `number`. */
  | { kind: "foreignCommits"; number: number }
  /** The pull request `number`, proposing this exact version, was closed without being merged. */
  | { kind: "previouslyClosed"; number: number }
  /** There's no open pull request for this update, but someone other than doup has pushed to its branch. */
  | { kind: "foreignBranch" };

/** Why doup is closing an open pull request. Posted as a comment on the pull request as it's closed. */
export type CloseReason =
  /** The dependency no longer has any update available. */
  | { kind: "upToDate" }
  /** The pull request proposes a version within the constraints, but the dependency is already at the newest such. */
  | { kind: "noUpdateWithinConstraints" }
  /** The pull request proposes the latest version, which is now within the constraints, so `next` proposes it. */
  | { kind: "latestWithinConstraints" }
  /** doup can no longer find the dependency the pull request updates. */
  | { kind: "dependencyNotFound" };

/** Why doup is deleting one of its branches. */
export type DeleteReason =
  /** The pull request `number` that uses the branch is being closed by doup. */
  | { kind: "prClosing"; number: number }
  /** The pull request `number` that used the branch was closed. */
  | { kind: "prClosed"; number: number }
  /** No pull request uses the branch & doup has no update to push to it. */
  | { kind: "orphaned" };

export type Reason = CreateReason | UpdateReason | SkipReason | CloseReason | DeleteReason;

const CHANGES: Record<DoupChange, string> = {
  host: "doup itself was updated",
  platformPlugin: "the platform plugin was updated",
  platformConfig: "the platform plugin's config changed",
  ecosystemPlugin: "the ecosystem plugin was updated",
  ecosystemConfig: "the ecosystem plugin's config changed",
  unrecorded: "what built it wasn't recorded",
};

export function describeDoupChange(change: DoupChange): string {
  return CHANGES[change];
}

/** `reason` as sentences for the people who maintain the repo. */
export function describeReason(reason: Reason): string {
  switch (reason.kind) {
    case "noExistingPr":
      return "A new version is available and there is no pull request for it yet.";
    case "previousPrClosed":
      return `Pull request #${reason.number}, which proposed ${reason.version}, was closed but a different version is ` +
        "now available.";
    case "newerVersion":
      return `This pull request proposed ${reason.previous}, but a newer version is now available.`;
    case "doupChanged": {
      if (reason.changes.includes("unrecorded")) {
        return "This pull request was built by a version of doup that didn't record how it was built, so it was " +
          "rebuilt to pick up any fixes and improvements since.";
      }
      const changes = reason.changes.map(describeDoupChange);
      const last = changes.pop();
      const listed = last === undefined
        ? "doup changed"
        : changes.length === 0
        ? last
        : `${changes.join(", ")} and ${last}`;
      return `Since this pull request was built, ${listed}, so it was rebuilt to pick up those changes.`;
    }
    case "behindDefaultBranch":
      return "This pull request had fallen behind the default branch, so it was rebuilt on top of it to run its " +
        "checks against the latest changes.";
    case "alreadyProposed":
      return `Pull request #${reason.number} already proposes this version and is up to date with the default branch.`;
    case "foreignCommits":
      return `Someone other than doup has pushed to pull request #${reason.number}, so doup is leaving it alone ` +
        "rather than overwrite their work.";
    case "previouslyClosed":
      return `Pull request #${reason.number}, which proposed this version, was closed without being merged, so doup ` +
        "won't propose it again.";
    case "foreignBranch":
      return "This update's branch has commits that doup didn't make, or couldn't tell who made, so doup is leaving " +
        "it alone rather than overwrite them. Delete the branch for doup to propose this update again.";
    case "upToDate":
      return "This dependency is already up to date on the default branch, so this pull request is no longer needed.";
    case "noUpdateWithinConstraints":
      return "This dependency is already at the newest version allowed by its version constraints, so this pull " +
        "request is no longer needed. Any newer version, which may contain breaking changes, is proposed by a " +
        "separate pull request.";
    case "latestWithinConstraints":
      return "The latest version of this dependency is now allowed by its version constraints, so doup proposes it " +
        "in its other pull request for this dependency instead.";
    case "dependencyNotFound":
      return "doup can no longer find this dependency in the repository. It may have been removed, or its ecosystem " +
        "may no longer be configured for doup.";
    case "prClosing":
      return `Pull request #${reason.number}, which uses this branch, is being closed.`;
    case "prClosed":
      return `Pull request #${reason.number}, which used this branch, was closed so the branch is no longer needed.`;
    case "orphaned":
      return "No pull request uses this branch and doup has no update to push to it.";
  }
}
