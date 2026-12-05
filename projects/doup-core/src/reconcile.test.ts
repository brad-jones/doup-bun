import { DoupRepoPlugin } from "@doup/config";
import { updateBranch } from "@doup/git";
import type { Versions } from "@doup/plugin-client";
import { describe, expect, test } from "bun:test";
import { type Action, actionUpdate, describeAction } from "./action.ts";
import { Fingerprint, PluginFingerprint } from "./fingerprint.ts";
import { describeReason, type Reason } from "./reason.ts";
import {
  type Candidate,
  type ExistingPr,
  type HeadStatus,
  type PrState,
  reconcile,
  type RepoState,
} from "./reconcile.ts";

const ORPHAN = "doup/cargo/next/orphan-1234";

const plugin = new DoupRepoPlugin("ecosystem", "cargo");
const dependency = { name: "serde", registry: null, occurrences: [], currentVersion: "1.0.0" };

const versions = (next: string, latest: string | null = null): Versions => ({ next, latest });

const fingerprintWith = (ecosystemDigest: string) =>
  new Fingerprint(new PluginFingerprint("sha256:bbbbbbbb"), new PluginFingerprint(ecosystemDigest));
/** The fingerprint every candidate is built with, unless a test says otherwise. */
const fingerprint = () => fingerprintWith("sha256:aaaaaaaa");

const candidate = (v: Versions | null): Candidate => ({
  ecosystem: plugin,
  dependency,
  versions: v,
  fingerprint: fingerprint(),
});

const branch = (latest: boolean) => updateBranch(plugin.name(), dependency, latest);

const pr = (number: number, version: string, headBranch: string, state: PrState, headStatus: HeadStatus) => ({
  number,
  version,
  headBranch,
  fingerprint: fingerprint().toString(),
  state,
  headStatus,
});
const open = (number: number, version: string, headBranch: string) =>
  pr(number, version, headBranch, "open", "upToDate");
const closed = (number: number, version: string, headBranch: string) =>
  pr(number, version, headBranch, "closed", "upToDate");

const state = (candidates: Candidate[], prs: ExistingPr[], branches: string[]): RepoState => ({
  candidates,
  prs,
  branches,
  protectedBranches: new Set(),
  foreignBranches: new Set(),
});

const summaries = (actions: Action[]) => actions.map(describeAction);

/** Reconciles a single `serde` 1.0.0 -> 1.1.0 candidate against one open PR for it, recording `recorded`. */
function reconcileOpenPr(version: string, headStatus: HeadStatus, recorded = fingerprint().toString()) {
  const existing = { ...pr(7, version, branch(false), "open", headStatus), fingerprint: recorded };
  return reconcile(state([candidate(versions("1.1.0"))], [existing], []));
}

describe("reconcile", () => {
  test("a candidate without any PR is created", () => {
    const actions = reconcile(state([candidate(versions("1.1.0"))], [], []));
    expect(summaries(actions)).toEqual(["create PR: cargo serde 1.0.0 -> 1.1.0"]);
    expect(actions[0]).toMatchObject({ kind: "createPr", reason: { kind: "noExistingPr" } });
  });

  test("a candidate with latest creates two PRs that know about each other", () => {
    const actions = reconcile(state([candidate(versions("1.1.0", "2.0.0"))], [], []));
    expect(summaries(actions)).toEqual([
      "create PR: cargo serde 1.0.0 -> 1.1.0",
      "create PR: cargo serde 1.0.0 -> 2.0.0 (latest)",
    ]);
    expect(actions.map((a) => actionUpdate(a)!.companion)).toEqual([
      { version: "2.0.0", kind: "latest" },
      { version: "1.1.0", kind: "next" },
    ]);
  });

  test("only latest is created when next is the current version", () => {
    const actions = reconcile(state([candidate(versions("1.0.0", "2.0.0"))], [], []));
    expect(summaries(actions)).toEqual(["create PR: cargo serde 1.0.0 -> 2.0.0 (latest)"]);
    expect(actionUpdate(actions[0]!)!.companion).toBeNull();
  });

  test("a latest equal to next is only proposed once", () => {
    const actions = reconcile(state([candidate(versions("1.1.0", "1.1.0"))], [], []));
    expect(summaries(actions)).toEqual(["create PR: cargo serde 1.0.0 -> 1.1.0"]);
  });

  test("an up to date PR at the same version is skipped", () => {
    expect(reconcileOpenPr("1.1.0", "upToDate")).toMatchObject([
      { kind: "skip", reason: { kind: "alreadyProposed", number: 7 } },
    ]);
  });

  test("a behind PR at the same version is updated", () => {
    expect(reconcileOpenPr("1.1.0", "behind")).toMatchObject([
      { kind: "updatePr", number: 7, reason: { kind: "behindDefaultBranch" } },
    ]);
  });

  test("a PR built by another doup is updated", () => {
    for (const headStatus of ["upToDate", "behind"] as const) {
      const actions = reconcileOpenPr("1.1.0", headStatus, fingerprintWith("sha256:cccccccc").toString());
      expect(actions).toMatchObject([
        { kind: "updatePr", number: 7, reason: { kind: "doupChanged", changes: ["ecosystemPlugin"] } },
      ]);
    }
  });

  test("a PR that does not record what built it is updated", () => {
    expect(reconcileOpenPr("1.1.0", "upToDate", "")).toMatchObject([
      { kind: "updatePr", reason: { kind: "doupChanged", changes: ["unrecorded"] } },
    ]);
  });

  test("a newer version beats doup changing", () => {
    expect(reconcileOpenPr("1.0.5", "upToDate", "")).toMatchObject([
      { kind: "updatePr", reason: { kind: "newerVersion" } },
    ]);
  });

  test("a PR with foreign commits is skipped even when doup changed", () => {
    expect(reconcileOpenPr("1.1.0", "foreignCommits", "")).toMatchObject([
      { kind: "skip", reason: { kind: "foreignCommits" } },
    ]);
  });

  test("a closed PR is still respected when doup changed", () => {
    const existing = { ...closed(3, "1.1.0", branch(false)), fingerprint: "" };
    const actions = reconcile(state([candidate(versions("1.1.0"))], [existing], []));
    expect(actions).toMatchObject([{ kind: "skip", reason: { kind: "previouslyClosed" } }]);
  });

  test("a PR with foreign commits is skipped and kept open at any version", () => {
    for (const version of ["1.1.0", "1.0.5"]) {
      expect(reconcileOpenPr(version, "foreignCommits")).toMatchObject([
        { kind: "skip", reason: { kind: "foreignCommits" } },
      ]);
    }
  });

  test("a doup only PR at another version is updated", () => {
    for (const headStatus of ["upToDate", "behind"] as const) {
      expect(reconcileOpenPr("1.0.5", headStatus)).toMatchObject([
        { kind: "updatePr", reason: { kind: "newerVersion", previous: "1.0.5" } },
      ]);
    }
  });

  test("a skipped PR is never closed nor its branch deleted", () => {
    const next = branch(false);
    const actions = reconcile(state([candidate(versions("1.1.0"))], [open(7, "1.1.0", next)], [next]));
    expect(actions).toHaveLength(1);
  });

  test("a closed PR at the same version is skipped", () => {
    const actions = reconcile(state([candidate(versions("1.1.0"))], [closed(3, "1.1.0", branch(false))], []));
    expect(actions).toMatchObject([{ kind: "skip", reason: { kind: "previouslyClosed", number: 3 } }]);
  });

  test("any closed PR at the same version is skipped, not just the first", () => {
    const next = branch(false);
    const prs = [closed(5, "1.0.5", next), closed(3, "1.1.0", next)];
    const actions = reconcile(state([candidate(versions("1.1.0"))], prs, []));
    expect(actions).toMatchObject([{ kind: "skip", reason: { kind: "previouslyClosed", number: 3 } }]);
  });

  test("a closed PR at another version creates a new PR", () => {
    const next = branch(false);
    const prs = [closed(2, "1.0.2", next), closed(3, "1.0.5", next)];
    const actions = reconcile(state([candidate(versions("1.1.0"))], prs, [next]));
    expect(actions).toMatchObject([
      { kind: "createPr", reason: { kind: "previousPrClosed", number: 3, version: "1.0.5" } },
    ]);
  });

  test("an open PR wins over closed ones on the same branch", () => {
    const next = branch(false);
    const prs = [closed(3, "1.1.0", next), open(4, "1.0.5", next)];
    const actions = reconcile(state([candidate(versions("1.1.0"))], prs, []));
    expect(actions).toMatchObject([{ kind: "updatePr", number: 4 }]);
  });

  test("an update is never pushed over a foreign branch without an open PR", () => {
    const next = branch(false);
    // Never opened, or its pull request was closed (at another version) before someone pushed to it.
    for (const prs of [[], [closed(3, "1.0.5", next)]]) {
      const s = state([candidate(versions("1.1.0"))], prs, []);
      s.foreignBranches.add(next);
      expect(reconcile(s)).toMatchObject([{ kind: "skip", reason: { kind: "foreignBranch" } }]);
    }
  });

  test("a version closed on a foreign branch is still skipped as closed", () => {
    const next = branch(false);
    const s = state([candidate(versions("1.1.0"))], [closed(3, "1.1.0", next)], []);
    s.foreignBranches.add(next);
    expect(reconcile(s)).toMatchObject([{ kind: "skip", reason: { kind: "previouslyClosed", number: 3 } }]);
  });

  test("only the update on a foreign branch is skipped", () => {
    const s = state([candidate(versions("1.1.0", "2.0.0"))], [], []);
    s.foreignBranches.add(branch(true));
    expect(reconcile(s)).toMatchObject([{ kind: "createPr" }, { kind: "skip", reason: { kind: "foreignBranch" } }]);
  });

  test("the branch of a closed PR is deleted once unused", () => {
    const next = branch(false);
    const actions = reconcile(state([candidate(versions("1.1.0"))], [closed(3, "1.1.0", next)], [next]));
    expect(actions).toMatchObject([
      { kind: "skip" },
      { kind: "deleteBranch", branch: next, reason: { kind: "prClosed", number: 3 } },
    ]);
  });

  test("an unmatched open PR is closed and its branch deleted", () => {
    const actions = reconcile(state([], [open(9, "0.1.0", ORPHAN)], [ORPHAN]));
    expect(actions).toMatchObject([
      { kind: "closePr", number: 9, reason: { kind: "dependencyNotFound" } },
      { kind: "deleteBranch", branch: ORPHAN, reason: { kind: "prClosing", number: 9 } },
    ]);
  });

  test("an unmatched open PR with a foreign branch is closed but its branch kept", () => {
    // Foreign branches are never passed in `branches`.
    expect(reconcile(state([], [open(9, "0.1.0", ORPHAN)], []))).toMatchObject([{ kind: "closePr" }]);
  });

  test("open PRs not made by doup are ignored", () => {
    expect(reconcile(state([], [open(9, "0.1.0", "feature/x")], ["feature/x"]))).toEqual([]);
  });

  test("closing a PR explains why its update is gone", () => {
    const reason = (c: Candidate, latest: boolean) => {
      const actions = reconcile(state([c], [open(9, "1.0.5", branch(latest))], []));
      const close = actions.find((a) => a.kind === "closePr");
      if (close?.kind !== "closePr") throw new Error("expected the PR to be closed");
      return close.reason.kind;
    };
    expect(reason(candidate(null), false)).toBe("upToDate");
    expect(reason(candidate(null), true)).toBe("upToDate");
    expect(reason(candidate(versions("1.0.0", "2.0.0")), false)).toBe("noUpdateWithinConstraints");
    expect(reason(candidate(versions("2.0.0")), true)).toBe("latestWithinConstraints");
  });

  test("orphaned doup branches are deleted but others are not", () => {
    const next = branch(false);
    const actions = reconcile(state([candidate(versions("1.1.0"))], [], [next, ORPHAN, "main"]));
    expect(actions).toMatchObject([
      { kind: "createPr" },
      { kind: "deleteBranch", branch: ORPHAN, reason: { kind: "orphaned" } },
    ]);
    expect(actions).toHaveLength(2);
  });

  test("protected branches are never closed or deleted", () => {
    const s = state([], [open(9, "0.1.0", ORPHAN)], [ORPHAN]);
    s.protectedBranches.add(ORPHAN);
    expect(reconcile(s)).toEqual([]);
  });
});

describe("reasons", () => {
  test("read as sentences", () => {
    const number = 3;
    const reasons: Reason[] = [
      { kind: "noExistingPr" },
      { kind: "previousPrClosed", number, version: "1.0.5" },
      { kind: "newerVersion", previous: "1.0.5" },
      { kind: "behindDefaultBranch" },
      { kind: "doupChanged", changes: ["host"] },
      { kind: "alreadyProposed", number },
      { kind: "foreignCommits", number },
      { kind: "previouslyClosed", number },
      { kind: "foreignBranch" },
      { kind: "upToDate" },
      { kind: "noUpdateWithinConstraints" },
      { kind: "latestWithinConstraints" },
      { kind: "dependencyNotFound" },
      { kind: "prClosing", number },
      { kind: "prClosed", number },
      { kind: "orphaned" },
    ];
    for (const reason of reasons) {
      const text = describeReason(reason);
      expect(text.endsWith(".") && !text.includes("  ") && !text.includes("\n")).toBe(true);
    }
    expect(describeReason({ kind: "previousPrClosed", number, version: "1.0.5" })).toContain("#3");
  });

  test("doup changes are listed as a sentence", () => {
    expect(describeReason({ kind: "doupChanged", changes: ["host"] })).toBe(
      "Since this pull request was built, doup itself was updated, so it was rebuilt to pick up those changes.",
    );
    expect(describeReason({ kind: "doupChanged", changes: ["host", "platformConfig", "ecosystemPlugin"] })).toBe(
      "Since this pull request was built, doup itself was updated, the platform plugin's config changed and the " +
        "ecosystem plugin was updated, so it was rebuilt to pick up those changes.",
    );
  });

  test("an unrecorded build is explained on its own", () => {
    expect(describeReason({ kind: "doupChanged", changes: ["unrecorded"] })).toContain(
      "didn't record how it was built",
    );
  });
});
