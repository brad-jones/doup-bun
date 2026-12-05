/**
 * The errors doup can run into while updating repos.
 *
 * None of them stop the whole run: a `RepoError` stops one repo, a `DependencyError` stops one dependency & an
 * `ActionError` stops one action. They are all collected into the `UpdateReport`.
 *
 * Messages only describe their own context, the underlying error is always their `cause`. Use `errorChain` to render
 * the whole chain.
 */

/** The fields every doup error shares: narrow on `kind`, then read the rest from `detail`. */
abstract class DetailedError<D extends { kind: string }> extends Error {
  readonly detail: D;

  constructor(name: string, detail: D, message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = name;
    this.detail = detail;
  }

  get kind(): D["kind"] {
    return this.detail.kind;
  }

  /** Whether this is a `kind` error, narrowing `detail` to its details. */
  is<K extends D["kind"]>(kind: K): this is this & { detail: Extract<D, { kind: K }> } {
    return this.detail.kind === kind;
  }
}

export type RepoErrorDetail =
  | { kind: "sshKeyNotLoaded" }
  | { kind: "tempDir" }
  | { kind: "clone" }
  | { kind: "config" }
  | { kind: "loadPlatform"; plugin: string }
  | { kind: "loadEcosystem"; plugin: string }
  | { kind: "discoverDeps"; ecosystem: string }
  | { kind: "listBranches" }
  | { kind: "inspectBranches" }
  | { kind: "inspectBranch"; branch: string }
  | { kind: "listOpenPrs" }
  | { kind: "listClosedPrs" }
  /** The run was aborted, see `UpdaterRunOptions.signal`. */
  | { kind: "aborted" }
  /** Anything else that went wrong, eg: a bug. */
  | { kind: "unexpected" };

export type RepoErrorKind = RepoErrorDetail["kind"];

function describeRepoError(detail: RepoErrorDetail): string {
  switch (detail.kind) {
    case "sshKeyNotLoaded":
      return "the repo uses SSH auth, but no key was loaded";
    case "tempDir":
      return "failed to create a temporary directory to clone into";
    case "clone":
      return "failed to clone the repo";
    case "config":
      return "failed to load the repo's doup config";
    case "loadPlatform":
      return `failed to load the platform plugin '${detail.plugin}'`;
    case "loadEcosystem":
      return `failed to load the ecosystem plugin '${detail.plugin}'`;
    case "discoverDeps":
      return `failed to discover the repo's dependencies with plugin '${detail.ecosystem}'`;
    case "listBranches":
      return "failed to list the remote's branches";
    case "inspectBranches":
      return "failed to inspect the remote's branches with the platform plugin";
    case "inspectBranch":
      return `failed to inspect branch '${detail.branch}'`;
    case "listOpenPrs":
      return "failed to list open pull requests";
    case "listClosedPrs":
      return "failed to list closed pull requests";
    case "aborted":
      return "the run was aborted";
    case "unexpected":
      return "updating the repo failed unexpectedly";
  }
}

/** Why a repo could not be updated at all. */
export class RepoError extends DetailedError<RepoErrorDetail> {
  constructor(detail: RepoErrorDetail, options?: ErrorOptions) {
    super("RepoError", detail, describeRepoError(detail), options);
  }
}

export type DependencyErrorDetail = { kind: "lookupVersions"; ecosystem: string; dependency: string };

/**
 * Why one dependency of a repo could not be considered for updates.
 *
 * Its existing pull requests & branches are left alone, as there's no telling whether they're still wanted.
 */
export class DependencyError extends DetailedError<DependencyErrorDetail> {
  constructor(detail: DependencyErrorDetail, options?: ErrorOptions) {
    super(
      "DependencyError",
      detail,
      `failed to look up the versions of '${detail.dependency}' with plugin '${detail.ecosystem}'`,
      options,
    );
  }
}

export type ActionErrorDetail =
  | { kind: "checkout"; branch: string }
  | { kind: "applyUpdate" }
  | { kind: "commit" }
  | { kind: "push"; branch: string }
  | { kind: "createPr" }
  | { kind: "updatePr"; number: number }
  | { kind: "closePr"; number: number }
  | { kind: "deleteBranch"; branch: string }
  /** The plugin the update belongs to is not loaded. Only possible if the action wasn't planned by doup. */
  | { kind: "unknownEcosystem"; plugin: string }
  /** Anything else that went wrong, eg: a bug. */
  | { kind: "unexpected" };

export type ActionErrorKind = ActionErrorDetail["kind"];

function describeActionError(detail: ActionErrorDetail): string {
  switch (detail.kind) {
    case "checkout":
      return `failed to check out branch '${detail.branch}'`;
    case "applyUpdate":
      return "failed to apply the update";
    case "commit":
      return "failed to commit the update";
    case "push":
      return `failed to push branch '${detail.branch}'`;
    case "createPr":
      return "failed to open the pull request";
    case "updatePr":
      return `failed to update pull request #${detail.number}`;
    case "closePr":
      return `failed to close pull request #${detail.number}`;
    case "deleteBranch":
      return `failed to delete branch '${detail.branch}'`;
    case "unknownEcosystem":
      return `ecosystem plugin '${detail.plugin}' is not loaded`;
    case "unexpected":
      return "the action failed unexpectedly";
  }
}

/** Why an `Action` failed. */
export class ActionError extends DetailedError<ActionErrorDetail> {
  constructor(detail: ActionErrorDetail, options?: ErrorOptions) {
    super("ActionError", detail, describeActionError(detail), options);
  }
}

/** `error` & every `cause` under it, joined by `: `, eg: `failed to clone the repo: repository '...' not found`. */
export function errorChain(error: unknown): string {
  const messages: string[] = [];
  const seen = new Set<unknown>();
  for (let current = error; current !== undefined && current !== null && !seen.has(current);) {
    seen.add(current);
    messages.push(current instanceof Error ? current.message : String(current));
    current = current instanceof Error ? current.cause : undefined;
  }
  return messages.join(": ");
}
