/**
 * Every way a Git operation can fail, as `GitError.detail`, discriminated by `kind`.
 *
 * Remote URLs held by these never include credentials.
 */
export type GitErrorDetail =
  | { kind: "invalidUrl"; url: string }
  | { kind: "authMismatch"; url: string; auth: "https" | "ssh" }
  | { kind: "invalidDepth"; depth: number }
  | { kind: "invalidSshPath"; path: string }
  | { kind: "invalidSshKey"; reason: string }
  | { kind: "encryptedSshKey" }
  | { kind: "unsupportedSshKey"; algorithm: string }
  | { kind: "sshNotFound"; path: string }
  | { kind: "sshAgent"; reason: string }
  | { kind: "emptyBranch" }
  | { kind: "invalidBranch"; branch: string }
  | { kind: "invalidIdentity"; name: string; email: string }
  | { kind: "emptyCommitMessage" }
  | { kind: "nothingToCommit" }
  | { kind: "pushRejected"; branch: string; reason: string }
  | { kind: "staleLease"; branch: string }
  | { kind: "notARepo"; path: string }
  | { kind: "noOrigin"; path: string }
  | { kind: "destinationNotEmpty"; path: string }
  | { kind: "authenticationFailed"; url: string }
  | { kind: "repositoryNotFound"; url: string }
  | { kind: "branchNotFound"; branch: string }
  | { kind: "noDefaultBranch"; url: string }
  | { kind: "deleteDefaultBranch"; branch: string }
  | { kind: "noUniqueCommits"; branch: string }
  | { kind: "invalidCommit"; id: string }
  | { kind: "remoteUnreachable"; url: string; reason: string }
  | { kind: "gitNotInstalled" }
  | { kind: "commandFailed"; exitCode: number | null; stderr: string }
  | { kind: "io"; reason: string };

export type GitErrorKind = GitErrorDetail["kind"];

/** The `GitErrorDetail` of a given `kind`. */
export type GitErrorDetailOf<K extends GitErrorKind> = Extract<GitErrorDetail, { kind: K }>;

function describe(detail: GitErrorDetail): string {
  switch (detail.kind) {
    case "invalidUrl":
      return `invalid remote url '${detail.url}'`;
    case "authMismatch":
      return `${detail.auth} authentication cannot be used with remote url '${detail.url}'`;
    case "invalidDepth":
      return `clone depth must be a positive 32 bit integer, not ${detail.depth}`;
    case "invalidSshPath":
      return `ssh path '${detail.path}' cannot be passed to ssh`;
    case "invalidSshKey":
      return `ssh key is not a valid OpenSSH private key: ${detail.reason}`;
    case "encryptedSshKey":
      return "ssh key must not be protected by a passphrase";
    case "unsupportedSshKey":
      return `ssh key type '${detail.algorithm}' is not supported`;
    case "sshNotFound":
      return `Windows' OpenSSH client was not found at '${detail.path}'`;
    case "sshAgent":
      return `failed to start the in-memory ssh agent: ${detail.reason}`;
    case "emptyBranch":
      return "branch name must not be empty";
    case "invalidBranch":
      return `'${detail.branch}' is not a valid branch name`;
    case "invalidIdentity":
      return `'${detail.name} <${detail.email}>' is not a valid commit identity`;
    case "emptyCommitMessage":
      return "commit message must not be empty";
    case "nothingToCommit":
      return "there are no changes to commit";
    case "pushRejected":
      return `push to remote branch '${detail.branch}' was rejected: ${detail.reason}`;
    case "staleLease":
      return `remote branch '${detail.branch}' changed since it was last seen, so it was not overwritten`;
    case "notARepo":
      return `'${detail.path}' is not inside a git repository's working tree`;
    case "noOrigin":
      return `the git repository at '${detail.path}' has no 'origin' remote`;
    case "destinationNotEmpty":
      return `destination '${detail.path}' already exists and is not an empty directory`;
    case "authenticationFailed":
      return `authentication failed for '${detail.url}'`;
    case "repositoryNotFound":
      return `repository '${detail.url}' not found`;
    case "branchNotFound":
      return `remote branch '${detail.branch}' not found`;
    case "noDefaultBranch":
      return `remote '${detail.url}' has no default branch`;
    case "deleteDefaultBranch":
      return `refusing to delete '${detail.branch}', the remote's default branch`;
    case "noUniqueCommits":
      return `remote branch '${detail.branch}' has no commits that are not already on the default branch`;
    case "invalidCommit":
      return `commit '${detail.id}' could not be parsed`;
    case "remoteUnreachable":
      return `remote '${detail.url}' is unreachable: ${detail.reason}`;
    case "gitNotInstalled":
      return "the git executable was not found on PATH";
    case "commandFailed":
      return `git failed (exit code ${detail.exitCode ?? "none"}): ${detail.stderr}`;
    case "io":
      return detail.reason;
  }
}

/**
 * The error every operation in this package fails with.
 *
 * Narrow on `kind`, then read the rest of the details from `detail`:
 *
 * ```ts
 * if (error instanceof GitError && error.is("pushRejected")) console.log(error.detail.reason);
 * ```
 */
export class GitError extends Error {
  readonly detail: GitErrorDetail;

  constructor(detail: GitErrorDetail, options?: ErrorOptions) {
    super(describe(detail), options);
    this.name = "GitError";
    this.detail = detail;
  }

  get kind(): GitErrorKind {
    return this.detail.kind;
  }

  /** Whether this is a `kind` error, narrowing `detail` to its details. */
  is<K extends GitErrorKind>(kind: K): this is GitError & { detail: GitErrorDetailOf<K> } {
    return this.detail.kind === kind;
  }

  /** Normalises anything thrown into a `GitError`, wrapping anything else as an `io` error. */
  static from(error: unknown): GitError {
    if (error instanceof GitError) return error;
    const reason = error instanceof Error ? error.message : String(error);
    return new GitError({ kind: "io", reason }, { cause: error });
  }
}

/** Awaits `promise`, turning anything it rejects with into a `GitError`. */
export async function io<T>(promise: Promise<T>): Promise<T> {
  try {
    return await promise;
  } catch (error) {
    throw GitError.from(error);
  }
}
