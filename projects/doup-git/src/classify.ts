import { GitError } from "./errors.ts";
import { redactUrl } from "./remote-url.ts";

/** Failures only a clone can have, falling back to `classifyFailure`. */
export function classifyCloneFailure(
  options: { url: string; destination: string; branch?: string },
  stderr: string,
): GitError | undefined {
  const lower = stderr.toLowerCase();
  if (options.branch !== undefined && lower.includes("remote branch") && lower.includes("not found")) {
    return new GitError({ kind: "branchNotFound", branch: options.branch });
  }
  if (lower.includes("already exists and is not an empty directory")) {
    return new GitError({ kind: "destinationNotEmpty", path: options.destination });
  }
  return classifyFailure(options.url, stderr);
}

/** Failures only fetching a branch can have, falling back to `classifyFailure`. */
export function classifyFetchBranchFailure(url: string, branch: string, stderr: string): GitError | undefined {
  const lower = stderr.toLowerCase();
  // The first is git's own message; smart HTTP (e.g. GitHub) only reports the broken response.
  if (lower.includes("no commits selected for shallow requests") || lower.includes("error processing shallow info")) {
    return new GitError({ kind: "noUniqueCommits", branch });
  }
  if (lower.includes("couldn't find remote ref")) return new GitError({ kind: "branchNotFound", branch });
  return classifyFailure(url, stderr);
}

/**
 * Failures only a push can have, falling back to `classifyFailure`.
 *
 * git reports each refused ref as ` ! [rejected] <src> -> <dst> (<reason>)`, or `[remote rejected]`
 * when `origin` refused it, even with `--quiet`.
 */
export function classifyPushFailure(url: string, branch: string, stderr: string): GitError | undefined {
  const rejected = stderr.split("\n").map((line) => line.trim()).find((line) =>
    line.startsWith("! [") && line.includes("rejected]")
  );
  if (rejected === undefined) return classifyFailure(url, stderr);
  const open = rejected.lastIndexOf("(");
  const reason = open !== -1 && rejected.endsWith(")") ? rejected.slice(open + 1, -1) : rejected;
  return reason === "stale info"
    ? new GitError({ kind: "staleLease", branch })
    : new GitError({ kind: "pushRejected", branch, reason });
}

/** git exits 128 for nearly everything, so the cause of a failure reaching `url` has to be read from stderr. */
export function classifyFailure(url: string, stderr: string): GitError | undefined {
  const redacted = redactUrl(url);
  const lower = stderr.toLowerCase();
  const has = (...needles: string[]) => needles.some((needle) => lower.includes(needle));

  if (
    has(
      "authentication failed",
      "could not read username",
      "could not read password",
      "terminal prompts disabled",
      "invalid username or password",
      "permission denied (publickey",
      "returned error: 401",
      "returned error: 403",
    )
  ) {
    return new GitError({ kind: "authenticationFailed", url: redacted });
  }
  if (
    has("repository not found", "does not appear to be a git repository", "returned error: 404") ||
    (has("fatal: repository '") && has("' not found"))
  ) {
    return new GitError({ kind: "repositoryNotFound", url: redacted });
  }
  if (
    has(
      "could not resolve host",
      "connection refused",
      "timed out",
      "network is unreachable",
      "unable to access",
      "could not read from remote repository",
    )
  ) {
    return new GitError({ kind: "remoteUnreachable", url: redacted, reason: lastLine(stderr) });
  }
  return undefined;
}

function lastLine(stderr: string): string {
  const line = stderr.split("\n").map((line) => line.trim()).findLast((line) => line !== "") ?? "";
  return line.startsWith("fatal: ") ? line.slice("fatal: ".length) : line;
}
