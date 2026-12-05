import type { DoupRepoPlugin } from "@doup/config";
import { updateBranch } from "@doup/git";
import type { Dependency } from "@doup/plugin-client";
import type { Fingerprint } from "./fingerprint.ts";
import type { CloseReason, CreateReason, DeleteReason, SkipReason, UpdateReason } from "./reason.ts";

/**
 * Which of a dependency's available versions an update targets. Each kind gets a branch, & so a pull request, of its
 * own.
 *
 * - `next`: the newest version within the dependency's version constraints, ie: `versions.next`.
 * - `latest`: the newest version regardless of its version constraints, ie: `versions.latest`. It may well contain
 *   breaking changes.
 */
export type TargetKind = "next" | "latest";

/** A version an update targets. */
export interface Target {
  version: string;
  kind: TargetKind;
}

/** An update of one dependency to one version. */
export interface PlannedUpdate {
  /** The ecosystem plugin that discovered the dependency, & so applies the update. */
  ecosystem: DoupRepoPlugin;
  dependency: Dependency;
  target: Target;
  /** The dependency's other update, if it has one, which has a pull request of its own. */
  companion: Target | null;
  /** What builds the update's pull request, recorded on it so it's rebuilt should that change. */
  fingerprint: Fingerprint;
}

/** Something doup should do, & why. */
export type Action =
  /** Push the update to its branch & open a pull request for it. */
  | { kind: "createPr"; update: PlannedUpdate; reason: CreateReason }
  /** Rebuild the update on its branch & refresh the open pull request `number`. */
  | { kind: "updatePr"; number: number; update: PlannedUpdate; reason: UpdateReason }
  /** Close the open pull request `number`, posting `reason` as a comment. */
  | { kind: "closePr"; number: number; headBranch: string; reason: CloseReason }
  /** Delete `branch` from `origin`. */
  | { kind: "deleteBranch"; branch: string; reason: DeleteReason }
  /** Do nothing about this update. */
  | { kind: "skip"; update: PlannedUpdate; reason: SkipReason };

/** The branch `update` is pushed to, see `@doup/git`'s `updateBranch`. */
export function updateBranchOf(update: PlannedUpdate): string {
  return updateBranch(update.ecosystem.name(), update.dependency, update.target.kind === "latest");
}

/** The dependency's name, prefixed by its registry when it is not from the ecosystem's default registry. */
export function dependencyLabel(update: PlannedUpdate): string {
  const { name, registry } = update.dependency;
  return registry === null ? name : `${registry}/${name}`;
}

/** eg: `1.1.0`, or `2.0.0 (latest)`. */
export function describeTarget(target: Target): string {
  return target.kind === "latest" ? `${target.version} (latest)` : target.version;
}

/** eg: `cargo serde 1.0.0 -> 1.1.0`. */
export function describeUpdate(update: PlannedUpdate): string {
  const { ecosystem, dependency, target } = update;
  return `${ecosystem.name()} ${dependencyLabel(update)} ${dependency.currentVersion} -> ${describeTarget(target)}`;
}

/** A one line summary, eg: `create PR: cargo serde 1.0.0 -> 1.1.0`. See `describeReason(action.reason)` for why. */
export function describeAction(action: Action): string {
  switch (action.kind) {
    case "createPr":
      return `create PR: ${describeUpdate(action.update)}`;
    case "updatePr":
      return `update PR #${action.number}: ${describeUpdate(action.update)}`;
    case "closePr":
      return `close PR #${action.number} (${action.headBranch})`;
    case "deleteBranch":
      return `delete branch ${action.branch}`;
    case "skip":
      return `skip: ${describeUpdate(action.update)}`;
  }
}

/** The update `action` is about, if any. */
export function actionUpdate(action: Action): PlannedUpdate | null {
  return "update" in action ? action.update : null;
}

/** The update `action` pushes to its branch, if any. */
export function pushedUpdate(action: Action): PlannedUpdate | null {
  return action.kind === "createPr" || action.kind === "updatePr" ? action.update : null;
}
