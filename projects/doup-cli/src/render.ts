import { describeAction, describeReason, errorChain, type RepoReport, type UpdateReport } from "@doup/core";

/** A summary of `report` for humans: every action taken (or planned) in each repo, why, & any errors. */
export function render(report: UpdateReport): string {
  return report.repos.map(renderRepo).join("");
}

function renderRepo(repo: RepoReport): string {
  const line = (status: string, text: string) => `  ${status.padEnd(13)} ${text}\n`;
  let out = `\n${repo.origin}\n`;
  for (const error of repo.dependencyErrors) out += line("error", errorChain(error));
  for (const { action, outcome } of repo.actions) {
    const [status, detail] = outcome.kind === "done"
      ? ["done", outcome.url]
      : outcome.kind === "failed"
      ? ["failed", errorChain(outcome.error)]
      : outcome.kind === "notAttempted"
      ? ["not attempted", null]
      : [outcome.kind, null];
    out += line(status, describeAction(action));
    out += line("", describeReason(action.reason));
    if (detail) out += line("", detail);
  }
  if (repo.error) out += line("error", errorChain(repo.error));
  else if (repo.actions.length === 0 && repo.dependencyErrors.length === 0) out += "  nothing to do\n";
  return out;
}
