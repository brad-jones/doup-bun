/**
 * The plugins doup drives, behind interfaces so that something other than containers (eg: fakes in tests) can stand in
 * for them. `ContainerPlugins` loads the real thing.
 */
import type { DoupLockFile, DoupRepoPlugin } from "@doup/config";
import type {
  Dependency,
  PullRequest,
  PullRequestContent,
  ReleaseNote,
  RemoteBranches,
  Versions,
} from "@doup/plugin-client";

/** A hosting platform, where pull requests are opened. See `@doup/plugin-platform` for the contract. */
export interface Platform extends AsyncDisposable {
  /** The digest of the plugin's image, eg: `sha256:<hex>`, see `Fingerprint`. */
  readonly digest: string;

  /** Opens a new pull request from `headBranch`, which must already have been pushed. */
  createPr(headBranch: string, content: PullRequestContent): Promise<PullRequest>;

  /** Replaces the base branch, title, body, version & fingerprint of the open pull request `number`. */
  updatePr(number: number, content: PullRequestContent): Promise<PullRequest>;

  /** Closes the pull request `number` without merging it, first posting `comment` to it when given. */
  closePr(number: number, comment: string | null): Promise<PullRequest>;

  /** Lists every open pull request whose head branch starts with `headBranchPrefix`. */
  listOpenPrs(headBranchPrefix: string): Promise<PullRequest[]>;

  /** Lists every closed (not merged) pull request whose head branch is one of `headBranches`. */
  listClosedPrs(headBranches: string[]): Promise<PullRequest[]>;

  /**
   * Lists every branch starting with `headBranchPrefix`, with its tip & how it differs from the default branch.
   * `null` when the platform doesn't implement it, then doup inspects the branches with git.
   */
  inspectBranches(headBranchPrefix: string): Promise<RemoteBranches | null>;
}

/** A package ecosystem, whose dependencies doup updates. See `@doup/plugin-ecosystem` for the contract. */
export interface Ecosystem extends AsyncDisposable {
  /** The digest of the plugin's image, eg: `sha256:<hex>`, see `Fingerprint`. */
  readonly digest: string;

  /** Lists the dependencies found in the repo, ie: `LoadContext.workspace`. */
  discoverDeps(): Promise<Dependency[]>;

  /** Looks up the versions `dependency` may be updated to, `null` when it is up to date. */
  lookupVersions(dependency: Dependency): Promise<Versions | null>;

  /** Fetches the release notes of every version of `dependency` up to `to`. */
  fetchReleaseNotes(dependency: Dependency, to: string): Promise<ReleaseNote[]>;

  /**
   * Updates every occurrence of `dependency` in `workspace` to version `to`. `workspace` is a fresh worktree of the
   * repo, with the update's branch checked out, that the plugin may change.
   */
  applyUpdates(workspace: string, dependency: Dependency, to: string): Promise<void>;
}

/** Where a repo's plugins are loaded for. */
export interface LoadContext {
  /** The repo's clone, where an ecosystem plugin discovers dependencies. It must never be changed. */
  workspace: string;

  /** The repo's lock file, which pins every plugin's image, `null` when it has none. */
  lock: DoupLockFile | null;

  /** Where the lock file is (or would be), relative to the repo, for errors. */
  lockFile: string;
}

/** Loads the plugins a repo's config asks for. */
export interface PluginLoader {
  /** Loads `plugin`, from the resolved view of the repo's config. Disposed of once the repo is done. */
  loadPlatform(plugin: DoupRepoPlugin, context: LoadContext): Promise<Platform>;

  /** Loads `plugin`, from the resolved view of the repo's config. Disposed of once the repo is done. */
  loadEcosystem(plugin: DoupRepoPlugin, context: LoadContext): Promise<Ecosystem>;
}
