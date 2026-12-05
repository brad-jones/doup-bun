import { ActionError, DependencyError, RepoError, RepoReport, UpdateReport } from "@doup/core";
import { expect, test } from "bun:test";
import { render } from "./render.ts";

test("render lists each repo's actions, why & any errors", () => {
  const ok = new RepoReport("https://example.com/ok.git");
  ok.actions = [
    {
      action: { kind: "closePr", number: 7, headBranch: "doup/bun/next/react-1", reason: { kind: "upToDate" } },
      outcome: { kind: "done", url: "https://example.com/ok/pull/7" },
    },
    {
      action: { kind: "deleteBranch", branch: "doup/bun/next/react-1", reason: { kind: "prClosing", number: 7 } },
      outcome: { kind: "planned" },
    },
  ];

  const failed = new RepoReport("https://example.com/failed.git");
  failed.dependencyErrors.push(
    new DependencyError(
      { kind: "lookupVersions", ecosystem: "bun", dependency: "react" },
      { cause: new Error("registry down") },
    ),
  );
  failed.actions = [
    {
      action: { kind: "closePr", number: 8, headBranch: "doup/bun/next/vue-2", reason: { kind: "upToDate" } },
      outcome: { kind: "failed", error: new ActionError({ kind: "closePr", number: 8 }, { cause: new Error("403") }) },
    },
    {
      action: { kind: "deleteBranch", branch: "doup/bun/next/vue-2", reason: { kind: "prClosing", number: 8 } },
      outcome: { kind: "notAttempted" },
    },
  ];
  failed.error = new RepoError({ kind: "unexpected" }, { cause: new Error("boom") });

  const idle = new RepoReport("https://example.com/idle.git");

  expect(render(new UpdateReport([ok, failed, idle]))).toBe(`
https://example.com/ok.git
  done          close PR #7 (doup/bun/next/react-1)
                This dependency is already up to date on the default branch, so this pull request is no longer needed.
                https://example.com/ok/pull/7
  planned       delete branch doup/bun/next/react-1
                Pull request #7, which uses this branch, is being closed.

https://example.com/failed.git
  error         failed to look up the versions of 'react' with plugin 'bun': registry down
  failed        close PR #8 (doup/bun/next/vue-2)
                This dependency is already up to date on the default branch, so this pull request is no longer needed.
                failed to close pull request #8: 403
  not attempted delete branch doup/bun/next/vue-2
                Pull request #8, which uses this branch, is being closed.
  error         updating the repo failed unexpectedly: boom

https://example.com/idle.git
  nothing to do
`);
});
