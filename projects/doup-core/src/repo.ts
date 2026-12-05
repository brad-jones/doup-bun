/** Updates one repo: clone it, find its dependencies & their updates, work out what to do, then do it. */
import {
  type DoupBotRepo,
  DoupLockFile,
  DoupRepoConfigFile,
  type DoupRepoPlugin,
  gitAuth,
  type JsonObject,
  LOCK_FILE_NAME,
} from "@doup/config";
import { type Auth, type ClonedRepo, DOUP_BRANCH_PREFIX, type Git, GitError, updateBranch } from "@doup/git";
import type { Dependency, PullRequest } from "@doup/plugin-client";
import type { Logger } from "@logtape/logtape";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative } from "node:path";
import { type Action, describeAction } from "./action.ts";
import { DependencyError, RepoError, type RepoErrorDetail } from "./errors.ts";
import { Executor } from "./execute.ts";
import { Fingerprint, PluginFingerprint } from "./fingerprint.ts";
import { log } from "./log.ts";
import type { Ecosystem, LoadContext, Platform, PluginLoader } from "./plugins.ts";
import { describeReason } from "./reason.ts";
import { type Candidate, type ExistingPr, type HeadStatus, reconcile, type RepoState } from "./reconcile.ts";
import { type ActionReport, RepoReport } from "./report.ts";
import { SharedRepo } from "./shared-repo.ts";
import { Semaphore } from "./sync.ts";

/** Everything needed to update one of the bot's repos. */
export interface RepoJob {
  repo: DoupBotRepo;
  /** Layered over `DOUP_REPO_*` when loading the repo's config, eg: `DOUP_REPO_0`. */
  envScope: string | null;
  /** Where the repo's config & lock file are read from, as they are, instead of the clone. */
  configDir: string | null;
  /** Which env vars the repo's config may reference. */
  allowEnv: (name: string) => boolean;
  /** The repo's origin, with any password removed. */
  origin: string;
  git: Git;
  plugins: PluginLoader;
  dryRun: boolean;
  /** Bounds this repo's concurrent plugin calls. */
  pluginCalls: number;
  /** Bounds this repo's concurrent git operations that reach its remote. */
  gitOperations: number;
  /** Shared by every repo, as applying updates runs containers. */
  applyPermits: Semaphore;
  /** Stops the repo at its next stage once aborted, see `UpdaterRunOptions.signal`. */
  signal: AbortSignal | null;
}

/** A repo's doup config, see `loadConfig`. */
interface RepoConfig {
  /** The resolved view, to read from. */
  merged: DoupRepoConfigFile;
  /**
   * The config file as written, `null` without one. Only used for `Fingerprint`s, so that env vars (eg: secrets) never
   * change them.
   */
  literal: DoupRepoConfigFile | null;
  lock: DoupLockFile | null;
  /** Where the lock file is (or would be), relative to the repo. */
  lockFile: string;
}

/** The plugins of one repo. Ecosystems are kept in config order. */
interface Plugins {
  platform: Platform;
  ecosystems: { config: DoupRepoPlugin; plugin: Ecosystem; fingerprint: Fingerprint }[];
}

/** Awaits `promise`, wrapping anything it rejects with in a `RepoError` of `detail`. */
async function failsWith<T>(detail: RepoErrorDetail, promise: Promise<T>): Promise<T> {
  try {
    return await promise;
  } catch (cause) {
    throw new RepoError(detail, { cause });
  }
}

/** Updates the repo, never failing: any error is recorded in the report instead. */
export async function updateRepo(job: RepoJob): Promise<RepoReport> {
  const repoLog = log.getChild("repo").with({ origin: job.origin });
  const report = new RepoReport(job.origin);
  try {
    await update(job, report, repoLog);
    if (report.isSuccess()) repoLog.info("repo updated");
    else repoLog.warn("repo updated, with errors");
  } catch (e) {
    const error = e instanceof RepoError ? e : new RepoError({ kind: "unexpected" }, { cause: e });
    repoLog.error("failed to update the repo: {error}", { error });
    report.error = error;
  }
  return report;
}

/** Fails with an `aborted` `RepoError` once the run has been aborted. */
function checkpoint(job: RepoJob): void {
  if (job.signal?.aborted) throw new RepoError({ kind: "aborted" }, { cause: job.signal.reason });
}

async function update(job: RepoJob, report: RepoReport, repoLog: Logger): Promise<void> {
  checkpoint(job);
  const auth = cloneAuth(job.repo);
  // Loaded before cloning, so a mistake in a local config fails fast.
  let config: RepoConfig | null = null;
  if (job.configDir !== null) {
    repoLog.info("loading config from the local repo at {path}", { path: job.configDir });
    config = await loadConfig(job, job.configDir);
  }

  // Disposed of in reverse: every plugin's container, then the clone & every worktree in it.
  await using stack = new AsyncDisposableStack();
  const workspace = await failsWith({ kind: "tempDir" }, mkdtemp(join(tmpdir(), "doup-repo-")));
  stack.defer(() => rm(workspace, { recursive: true, force: true }));

  repoLog.info("cloning into {path}", { path: workspace });
  const cloned = await failsWith(
    { kind: "clone" },
    job.git.cloneRepo({ url: job.repo.origin, destination: workspace, depth: 1, auth: auth ?? undefined }),
  );
  const repo = new SharedRepo(cloned);
  config ??= await loadConfig(job, workspace);
  checkpoint(job);

  const pluginPermits = new Semaphore(job.pluginCalls);
  const gitPermits = new Semaphore(job.gitOperations);

  // Every plugin is loaded before any work starts, so a bad config or image fails fast.
  const plugins = await loadPlugins(
    job,
    config,
    { workspace, lock: config.lock, lockFile: config.lockFile },
    stack,
    repoLog,
  );
  const dependencies = await discover(plugins, repoLog);
  const { candidates, protectedBranches } = await lookupVersions(plugins, dependencies, pluginPermits, report, repoLog);
  const observed = await observe(job, cloned, plugins.platform, candidates, protectedBranches, gitPermits, repoLog);

  const actions = reconcile(observed.state);
  repoLog.info("planned {count} actions", { count: actions.length });
  for (const action of actions) {
    repoLog.info("planned {action}: {reason}", {
      action: describeAction(action),
      reason: describeReason(action.reason),
    });
  }

  checkpoint(job);
  if (observed.baseBranch === null) {
    // A dry run never reads the base branch, it's only needed to carry the actions out.
    report.actions = actions.map((action): ActionReport => ({ action, outcome: planned(action) }));
    return;
  }
  const executor = new Executor({
    repo,
    platform: plugins.platform,
    ecosystems: new Map(plugins.ecosystems.map(({ config, plugin }) => [config, plugin])),
    baseBranch: observed.baseBranch,
    tips: observed.tips,
    permits: { plugins: pluginPermits, apply: job.applyPermits, git: gitPermits },
    log: repoLog,
  });
  report.actions = await executor.run(actions);
}

/** The outcome of an action that is not carried out. */
function planned(action: Action) {
  return action.kind === "skip" ? { kind: "skipped" as const } : { kind: "planned" as const };
}

function cloneAuth(repo: DoupBotRepo): Auth | null {
  if (repo.auth === null) return null;
  if (repo.auth.kind === "ssh" && repo.auth.key === null) throw new RepoError({ kind: "sshKeyNotLoaded" });
  return gitAuth(repo.auth);
}

/**
 * Loads the repo's doup config from `dir` (a clone or a local checkout), along with the `doup.lock` next to it. A
 * missing lock file is treated as empty, so only plugins that need it fail.
 */
async function loadConfig(job: RepoJob, dir: string): Promise<RepoConfig> {
  const loaded = await failsWith(
    { kind: "config" },
    DoupRepoConfigFile.load({ startDir: dir, envScope: job.envScope ?? undefined, allowEnv: job.allowEnv }),
  );
  const path = loaded.file?.lockPath() ?? join(dir, LOCK_FILE_NAME);
  const lock = await failsWith({ kind: "config" }, DoupLockFile.load(path));
  // Relative to the repo, as the clone is temporary & the same file is in the local checkout.
  const inRepo = relative(dir, path);
  const lockFile = inRepo.startsWith("..") || isAbsolute(inRepo) ? path : inRepo;
  return { merged: loaded.merged, literal: loaded.file, lock, lockFile };
}

/** A plugin's `with` as written, with the config's top-level `with` merged in, as `applyDefaults` does. */
function literalWith(config: DoupRepoConfigFile | null, plugin: DoupRepoPlugin | undefined): JsonObject | null {
  if (config === null || plugin === undefined) return null;
  return { ...config.with, ...plugin.with };
}

/** Loads every plugin concurrently, each added to `stack` to be disposed of, & fingerprints every ecosystem. */
async function loadPlugins(
  job: RepoJob,
  config: RepoConfig,
  context: LoadContext,
  stack: AsyncDisposableStack,
  repoLog: Logger,
): Promise<Plugins> {
  const { merged, literal } = config;
  const loading = [
    failsWith(
      { kind: "loadPlatform", plugin: merged.platform.use },
      job.plugins.loadPlatform(merged.platform, context),
    ),
    ...merged.ecosystems.map((ecosystem) =>
      failsWith({ kind: "loadEcosystem", plugin: ecosystem.use }, job.plugins.loadEcosystem(ecosystem, context))
    ),
  ];
  // Every plugin that did load is disposed of, even when another failed.
  const settled = await Promise.allSettled(loading);
  for (const result of settled) if (result.status === "fulfilled") stack.use(result.value);
  const failed = settled.find((result) => result.status === "rejected");
  if (failed) throw failed.reason;
  const [platform, ...ecosystems] = settled.map((result) => (result as PromiseFulfilledResult<unknown>).value) as [
    Platform,
    ...Ecosystem[],
  ];
  repoLog.info("loaded {count} ecosystem plugins", { count: ecosystems.length });

  const platformFingerprint = new PluginFingerprint(platform.digest, literalWith(literal, literal?.platform));
  return {
    platform,
    ecosystems: ecosystems.map((plugin, index) => {
      // By index, as an env override may have changed the ecosystem's `use`, but never its position.
      const with_ = literalWith(literal, literal?.ecosystems[index]);
      const fingerprint = new Fingerprint(platformFingerprint, new PluginFingerprint(plugin.digest, with_));
      const ecosystem = merged.ecosystems[index]!;
      repoLog.debug("fingerprinted {ecosystem}: {fingerprint}", {
        ecosystem: ecosystem.name(),
        fingerprint: fingerprint.toString(),
      });
      return { config: ecosystem, plugin, fingerprint };
    }),
  };
}

/** Lists every dependency in the repo, each with the index of the ecosystem that found it. */
async function discover(plugins: Plugins, repoLog: Logger): Promise<[number, Dependency][]> {
  const discovered = await Promise.all(plugins.ecosystems.map(async ({ config, plugin }, index) => {
    const name = config.name();
    const dependencies = await failsWith({ kind: "discoverDeps", ecosystem: name }, plugin.discoverDeps());
    repoLog.getChild("ecosystem").with({ ecosystem: name }).info("discovered {count} dependencies", {
      count: dependencies.length,
    });
    return dependencies.map((dependency): [number, Dependency] => [index, dependency]);
  }));
  return discovered.flat();
}

/**
 * Looks up the versions of every dependency, concurrently.
 *
 * A failed lookup is recorded in `report` and the dependency's branches are returned as protected, so that its pull
 * requests aren't closed just because its versions are unknown.
 */
async function lookupVersions(
  plugins: Plugins,
  dependencies: [number, Dependency][],
  permits: Semaphore,
  report: RepoReport,
  repoLog: Logger,
): Promise<{ candidates: Candidate[]; protectedBranches: Set<string> }> {
  const lookups = await Promise.all(dependencies.map(async ([index, dependency]) => {
    const ecosystem = plugins.ecosystems[index]!;
    const versions = await permits.run(() => ecosystem.plugin.lookupVersions(dependency)).then(
      (versions) => ({ ok: true as const, versions }),
      (error: unknown) => ({ ok: false as const, error }),
    );
    return { ecosystem, dependency, versions };
  }));

  const candidates: Candidate[] = [];
  const protectedBranches = new Set<string>();
  for (const { ecosystem, dependency, versions } of lookups) {
    const name = ecosystem.config.name();
    const depLog = repoLog.getChild("dependency").with({ dependency: dependency.name, ecosystem: name });
    if (versions.ok) {
      const current = dependency.currentVersion;
      if (versions.versions === null) depLog.debug("up to date at {current}", { current });
      else {
        const { next, latest } = versions.versions;
        depLog.info("update available: {current} -> {next} (latest: {latest})", { current, next, latest });
      }
      candidates.push({
        ecosystem: ecosystem.config,
        dependency,
        versions: versions.versions,
        fingerprint: ecosystem.fingerprint,
      });
    } else {
      const error = new DependencyError(
        { kind: "lookupVersions", ecosystem: name, dependency: dependency.name },
        { cause: versions.error },
      );
      depLog.error("leaving the dependency's pull requests alone: {error}", { error });
      for (const latest of [false, true]) protectedBranches.add(updateBranch(name, dependency, latest));
      report.dependencyErrors.push(error);
    }
  }
  return { candidates, protectedBranches };
}

/** What `observe` found. */
interface Observed {
  state: RepoState;
  /** The branch pull requests are opened against, `null` on a dry run. */
  baseBranch: string | null;
  /** The tip every doup branch was inspected at, the lease for rebuilding or deleting it. */
  tips: Map<string, string>;
}

/** Gathers the state of the repo's branches & pull requests, concurrently. */
async function observe(
  job: RepoJob,
  cloned: ClonedRepo,
  platform: Platform,
  candidates: Candidate[],
  protectedBranches: Set<string>,
  gitPermits: Semaphore,
  repoLog: Logger,
): Promise<Observed> {
  // Closed pull requests only matter when they're for an update that is available now.
  const candidateBranches = candidates.flatMap(({ ecosystem, dependency, versions }) => {
    if (versions === null) return [];
    const name = ecosystem.name();
    const branches = [updateBranch(name, dependency, false)];
    if (versions.latest !== null) branches.push(updateBranch(name, dependency, true));
    return branches;
  });

  repoLog.info("looking for existing work");
  const [inspected, openPrs, closedPrs] = await Promise.all([
    inspectBranches(platform, cloned, gitPermits, repoLog),
    failsWith({ kind: "listOpenPrs" }, platform.listOpenPrs(DOUP_BRANCH_PREFIX)),
    candidateBranches.length === 0
      ? Promise.resolve([])
      : failsWith({ kind: "listClosedPrs" }, platform.listClosedPrs(candidateBranches)),
  ]);
  repoLog.info("found {branches} branches, {openPrs} open & {closedPrs} closed pull requests", {
    branches: inspected.branches.length,
    openPrs: openPrs.length,
    closedPrs: closedPrs.length,
  });

  const foreignBranches = new Set(
    [...inspected.headStatuses].filter(([, status]) => status === "foreignCommits").map(([branch]) => branch),
  );
  const existing = (pr: PullRequest, state: "open" | "closed"): ExistingPr => ({
    number: pr.number,
    version: pr.version,
    fingerprint: pr.fingerprint,
    headBranch: pr.headBranch,
    state,
    // A branch we know nothing about is assumed up to date, so it is never needlessly rebuilt.
    headStatus: state === "open" ? inspected.headStatuses.get(pr.headBranch) ?? "upToDate" : "upToDate",
  });
  const prs = [...openPrs.map((pr) => existing(pr, "open")), ...closedPrs.map((pr) => existing(pr, "closed"))];
  return {
    state: { candidates, prs, branches: inspected.branches, protectedBranches, foreignBranches },
    baseBranch: job.dryRun ? null : inspected.defaultBranch,
    tips: inspected.tips,
  };
}

/** What `inspectBranches` found on `origin`. */
class InspectedBranches {
  /** The doup branches doup may rebuild or delete. */
  readonly branches: string[] = [];
  /** The status of every doup branch. */
  readonly headStatuses = new Map<string, HeadStatus>();
  /** The tip every doup branch was inspected at, the lease for rebuilding or deleting it. */
  readonly tips = new Map<string, string>();

  constructor(readonly defaultBranch: string, readonly identity: string) {}

  /** Records `branch` at `tip`, whose own commits were authored by `authors` (`null` when unknown). */
  add(branch: string, tip: string, authors: readonly string[] | null, behind: boolean): HeadStatus {
    const [onlyDoup, headStatus] = classify(authors, behind, this.identity);
    this.headStatuses.set(branch, headStatus);
    this.tips.set(branch, tip);
    if (onlyDoup) this.branches.push(branch);
    return headStatus;
  }
}

/** Whether only `identity` (doup) authored a branch's own commits, so it may be rebuilt or deleted, & its status. */
export function classify(authors: readonly string[] | null, behind: boolean, identity: string): [boolean, HeadStatus] {
  // A branch with no authors has no commits of its own (eg: it was merged), so it's safe to delete. Unknown authors
  // could be anyone.
  const onlyDoup = authors !== null && authors.every((author) => author === identity);
  return [onlyDoup, !onlyDoup ? "foreignCommits" : behind ? "behind" : "upToDate"];
}

/**
 * Lists the doup branches on `origin` that doup may rebuild or delete, along with the status & tip of every doup
 * branch. A branch that someone other than doup has committed to is never returned, so it is never deleted, & its
 * status is `foreignCommits`, so it is never rebuilt.
 *
 * The platform plugin is asked first, as it can answer for every branch at once. When it doesn't implement
 * `inspectBranches`, every branch is fetched with git instead, into throwaway repos so they can be fetched
 * concurrently (up to `gitPermits`) without touching the clone. A real failure of the plugin is not hidden by falling
 * back.
 */
async function inspectBranches(
  platform: Platform,
  cloned: ClonedRepo,
  gitPermits: Semaphore,
  repoLog: Logger,
): Promise<InspectedBranches> {
  const started = performance.now();
  const identity = cloned.identity.email;
  const remote = await failsWith({ kind: "inspectBranches" }, platform.inspectBranches(DOUP_BRANCH_PREFIX));
  if (remote === null) {
    repoLog.debug("the platform plugin can't inspect branches, inspecting them with git");
    return await inspectBranchesWithGit(cloned, identity, gitPermits, repoLog);
  }

  const inspected = new InspectedBranches(remote.defaultBranch, identity);
  for (const branch of remote.branches.filter(({ name }) => name.startsWith(DOUP_BRANCH_PREFIX))) {
    const { comparison } = branch;
    const headStatus = inspected.add(branch.name, branch.tip, comparison?.authors ?? null, comparison?.behind ?? false);
    repoLog.getChild("branch").with({ branch: branch.name }).debug("inspected branch: {headStatus}", { headStatus });
  }
  repoLog.info("inspected {count} branches with the platform plugin in {elapsedMs}ms", {
    count: inspected.tips.size,
    elapsedMs: Math.round(performance.now() - started),
  });
  return inspected;
}

/**
 * `inspectBranches` with git: every tip comes from one listing of `origin`, then each branch is fetched into a
 * throwaway repo, up to `gitPermits` at once. Each is logged as it starts & ends, to show progress.
 */
async function inspectBranchesWithGit(
  cloned: ClonedRepo,
  identity: string,
  gitPermits: Semaphore,
  repoLog: Logger,
): Promise<InspectedBranches> {
  const heads = await failsWith({ kind: "listBranches" }, gitPermits.run(() => cloned.remoteHeads()));
  const doupBranches = heads.branches().filter((branch) => branch.startsWith(DOUP_BRANCH_PREFIX));
  const total = doupBranches.length;
  if (total > 0) repoLog.info("inspecting {count} branches with git", { count: total });

  let done = 0;
  const statuses = await Promise.all(doupBranches.map((branch) =>
    gitPermits.run(async () => {
      const branchLog = repoLog.getChild("branch").with({ branch });
      const started = performance.now();
      branchLog.debug("inspecting branch");
      try {
        const status = await cloned.branchStatusIsolated(branch, heads);
        const [, headStatus] = classify(status.authors, status.isBehind, identity);
        branchLog.info("inspected branch {progress}: {headStatus}", {
          progress: `${++done}/${total}`,
          headStatus,
          elapsedMs: Math.round(performance.now() - started),
        });
        return { branch, status };
      } catch (cause) {
        // Deleted since it was listed, so there's nothing left to inspect.
        if (cause instanceof GitError && cause.is("branchNotFound")) return null;
        throw new RepoError({ kind: "inspectBranch", branch }, { cause });
      }
    })
  ));

  const inspected = new InspectedBranches(heads.defaultBranch, identity);
  for (const inspection of statuses) {
    if (inspection === null) continue;
    // The tip listed, not fetched: should the branch have moved in between, the lease fails rather than letting doup
    // overwrite commits it never vetted.
    const tip = heads.branchTips.get(inspection.branch);
    if (tip !== undefined) inspected.add(inspection.branch, tip, inspection.status.authors, inspection.status.isBehind);
  }
  return inspected;
}
