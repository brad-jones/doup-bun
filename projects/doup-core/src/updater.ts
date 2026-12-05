/** `Updater`, the entry point: updates every repo the bot is configured for. */
import {
  type Concurrency,
  DEFAULT_CONCURRENCY,
  DoupBotConfigFile,
  type DoupBotRepo,
  DoupRepoConfigFile,
  type RepoEnv,
} from "@doup/config";
import { Git, redactUrl } from "@doup/git";
import type Docker from "dockerode";
import { ContainerPlugins } from "./container-plugins.ts";
import { RepoError } from "./errors.ts";
import { log } from "./log.ts";
import type { PluginLoader } from "./plugins.ts";
import { updateRepo } from "./repo.ts";
import { RepoReport, UpdateReport } from "./report.ts";
import { Semaphore } from "./sync.ts";

/** A repo to update, & where its doup config comes from. */
interface Target {
  repo: DoupBotRepo;
  /** Layered over `DOUP_REPO_*` when loading the repo's config, eg: `DOUP_REPO_0`. */
  envScope: string | null;
  /** A local checkout to read the repo's config from, rather than its clone. */
  configDir: string | null;
}

export interface UpdaterRunOptions {
  /**
   * Aborts the run, eg: on `SIGINT`. Repos that haven't started yet fail with an `aborted` `RepoError`, as do those in
   * progress at their next stage, & every plugin container (& the proxy) is stopped, so calls in flight fail. `run`
   * still resolves, once everything has been cleaned up. A loader given to `plugins` must be stopped by its owner.
   */
  signal?: AbortSignal;
}

interface UpdaterState {
  bot: DoupBotConfigFile;
  targets: Target[];
  concurrency: Concurrency;
  repoEnv: RepoEnv;
  dryRun: boolean;
  plugins: PluginLoader | null;
  docker: Docker | null;
  allowUnlockedTags: boolean;
  git: Git;
}

/**
 * Updates the dependencies of a list of repos, opening, updating & closing pull requests as needed.
 *
 * Every method that configures it returns a new `Updater`, leaving this one as it is.
 *
 * ```ts
 * const { merged: bot } = await DoupBotConfigFile.load();
 * const report = await Updater.fromConfig(bot).dryRun(true).run();
 * for (const repo of report.repos) {
 *   for (const { action, outcome } of repo.actions) {
 *     console.log(repo.origin, describeAction(action), outcome.kind, describeReason(action.reason));
 *   }
 * }
 * ```
 */
export class Updater {
  #state: UpdaterState;

  /**
   * Updates `repos`, with the default concurrency & plugins run as containers. `bot` gives the secrets, network rules &
   * proxy cache plugins are run with, defaults to none.
   *
   * The config of each repo is overridden by `DOUP_REPO_*` & `DOUP_REPO_<index>_*` env vars, `<index>` being its
   * position in `repos`.
   */
  constructor(repos: DoupBotRepo[], bot: DoupBotConfigFile = new DoupBotConfigFile()) {
    this.#state = {
      bot,
      targets: repos.map((repo, index) => ({
        repo,
        envScope: DoupRepoConfigFile.repoEnvPrefix(index),
        configDir: null,
      })),
      concurrency: { ...DEFAULT_CONCURRENCY },
      repoEnv: [],
      dryRun: false,
      plugins: null,
      docker: null,
      allowUnlockedTags: false,
      git: new Git(),
    };
  }

  /** Updates the repos in `bot` (its resolved view), with its concurrency, repo env, secrets, network & proxy. */
  static fromConfig(bot: DoupBotConfigFile): Updater {
    return new Updater(bot.repos, bot).concurrency(bot.concurrency).repoEnv(bot.repoEnv);
  }

  #with(changes: Partial<UpdaterState>): Updater {
    const updater = new Updater([], this.#state.bot);
    updater.#state = { ...this.#state, ...changes };
    return updater;
  }

  /**
   * When set, works out what to do to every repo without doing any of it. Repos are still cloned & plugins still run,
   * but nothing is pushed & no pull request is touched.
   */
  dryRun(dryRun: boolean): Updater {
    return this.#with({ dryRun });
  }

  concurrency(concurrency: Concurrency): Updater {
    return this.#with({ concurrency: { ...concurrency } });
  }

  /**
   * Which env vars each repo's doup config may reference with `${env:...}`. None by default, as a repo's config is
   * written by anyone who can commit to it, while the bot's env may hold every repo's secrets.
   */
  repoEnv(repoEnv: RepoEnv): Updater {
    return this.#with({ repoEnv });
  }

  /**
   * Loads plugins with `plugins` rather than as containers, eg: fakes in tests or a shared `ContainerPlugins`. The
   * caller disposes of it, if needs be, once `run` is done.
   */
  plugins(plugins: PluginLoader): Updater {
    return this.#with({ plugins });
  }

  /** The docker daemon plugins run on, defaults to the one found through `DOCKER_HOST` or the standard socket. */
  docker(docker: Docker): Updater {
    return this.#with({ docker });
  }

  /**
   * Runs plugins with an exact tag that isn't in the repo's `doup.lock` by that tag, rather than failing. For local
   * development, eg: with a plugin image that was only ever built locally, so has no digest.
   */
  allowUnlockedTags(allowUnlockedTags: boolean): Updater {
    return this.#with({ allowUnlockedTags });
  }

  /**
   * Updates only the repo checked out at, or above, `dir` instead: "local mode".
   *
   * The repo's config & lock file are read from the checkout as they are, uncommitted changes included. Everything
   * else, from discovering dependencies to pushing updates, is done in a fresh clone of the default branch of its
   * `origin` remote, exactly as for any other repo. So the checkout is never changed, & what's in it besides doup's
   * own files never matters.
   *
   * When one of the repos given so far has the same origin, its auth & env scope (eg: `DOUP_REPO_0_*`) are used.
   * Otherwise the clone relies on the user's own git setup (eg: a credential helper or ssh-agent) & only the
   * `DOUP_REPO_*` env vars apply.
   *
   * The repo's config is the user's own checkout, so it may reference any env var, whatever `repoEnv` says.
   *
   * Throws a `GitError` when `dir` is not inside a git repo's working tree (`notARepo`), or the repo has no `origin`
   * remote (`noOrigin`).
   */
  async local(dir: string): Promise<Updater> {
    const local = await this.#state.git.discoverLocal(dir);
    log.info("found the local repo at {root}, with origin {origin}", {
      root: local.root,
      origin: redactUrl(local.origin),
    });
    const configured = this.#state.targets.find((target) => sameOrigin(target.repo.origin, local.origin));
    return this.#with({
      targets: [{
        repo: { origin: local.origin, auth: configured?.repo.auth ?? null },
        envScope: configured?.envScope ?? null,
        configDir: local.root,
      }],
      repoEnv: "allowAny",
    });
  }

  /**
   * Updates every repo, up to `concurrency.repos` at once.
   *
   * Never fails as a whole: every error is confined to the repo, dependency or action it hit & recorded in the report,
   * so one bad repo never stops the others.
   */
  async run(options: UpdaterRunOptions = {}): Promise<UpdateReport> {
    const { bot, targets, concurrency, repoEnv, dryRun, git } = this.#state;
    const signal = options.signal ?? null;
    log.info("updating {count} repos", { count: targets.length, dryRun });

    await using owned = new AsyncDisposableStack();
    let plugins = this.#state.plugins;
    if (plugins === null) {
      const containers = owned.use(
        new ContainerPlugins({
          bot,
          docker: this.#state.docker ?? undefined,
          allowUnlockedTags: this.#state.allowUnlockedTags,
        }),
      );
      if (signal) {
        const stop = () => {
          log.warn("aborting the run, stopping every plugin");
          void containers.dispose();
        };
        signal.addEventListener("abort", stop, { once: true });
        owned.defer(() => signal.removeEventListener("abort", stop));
        if (signal.aborted) stop();
      }
      plugins = containers;
    }

    const repoPermits = new Semaphore(concurrency.repos);
    const applyPermits = new Semaphore(concurrency.applyUpdates);
    const allowEnv = (name: string) => repoEnv === "allowAny" || repoEnv.includes(name);
    const reports = await Promise.all(targets.map(({ repo, envScope, configDir }) => {
      const origin = redactUrl(repo.origin);
      return repoPermits.run(() =>
        updateRepo({
          repo,
          envScope,
          configDir,
          allowEnv,
          origin,
          git,
          plugins,
          dryRun,
          pluginCalls: concurrency.pluginCalls,
          gitOperations: concurrency.gitOperations,
          applyPermits,
          signal,
        })
      ).catch((cause) => {
        const report = new RepoReport(origin);
        report.error = new RepoError({ kind: "unexpected" }, { cause });
        return report;
      });
    }));

    const report = new UpdateReport(reports);
    log.info("updated {count} repos, {failed} failed", { count: reports.length, failed: report.failedRepos().length });
    return report;
  }
}

/** Whether two origin URLs name the same repo, ignoring a trailing `/` or `.git`. */
export function sameOrigin(a: string, b: string): boolean {
  const normalise = (url: string) => url.replace(/\/+$/, "").replace(/\.git$/, "");
  return normalise(a) === normalise(b);
}
