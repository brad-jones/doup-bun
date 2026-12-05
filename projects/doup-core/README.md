# @doup/core

The heart of doup: updates the dependencies of every repo the bot is configured for, opening, updating & closing pull
requests as needed. The CLI's `doup update` & `doup lock` are thin wrappers around this package, see
[building doup-cli](#building-doup-cli).

This is a port of the Rust `doup-core` crate. The idea is the same, the plumbing isn't:

| Rust `doup-core`                          | `@doup/core`                                                                               |
| ----------------------------------------- | ------------------------------------------------------------------------------------------ |
| WASM plugins (WASI), contracts in WIT     | Docker images speaking JSON-RPC over stdio, contracts in OpenRPC, see `@doup/plugin-*`     |
| Plugins configured by a `configure` call  | `with` given to the plugin as env vars, see [configuring plugins](#configuring-plugins)    |
| Plugins see secrets                       | Plugins see placeholders, which `@doup/proxy` swaps for the secret on the way to its hosts |
| `wkg` packages, `doup.lock` pins packages | Images, `doup.lock` pins image digests, resolved with `@doup/registry`                     |
| `tracing` spans                           | [LogTape](https://logtape.org) loggers with contexts, see [logging](#logging)              |
| Two git backends (git CLI & gitoxide)     | One, `@doup/git`                                                                           |
| `Updater::run` can't be cancelled         | `Updater.run({ signal })`, see [aborting](#aborting)                                       |
| `thiserror` enums, `source()` chains      | Error classes narrowed on `kind`, with a `cause` chain, see [errors](#errors)              |

## Usage

```ts
import { DoupBotConfigFile } from "@doup/config";
import { describeAction, describeReason, errorChain, Updater } from "@doup/core";

const { merged: bot } = await DoupBotConfigFile.load();
const report = await Updater.fromConfig(bot) // repos, concurrency, repo env, secrets, network & proxy from the config
  .dryRun(false) // true: work everything out, but push nothing & touch no pull request
  .run();

for (const repo of report.repos) {
  for (const { action, outcome } of repo.actions) {
    console.log(repo.origin, describeAction(action), outcome.kind);
    console.log("  because:", describeReason(action.reason));
  }
  if (repo.error) console.error(repo.origin, errorChain(repo.error));
}
if (!report.isSuccess()) console.error(`${report.failedRepos().length} repo(s) failed`);
```

`new Updater(repos, bot?)` builds one without a config file. Every builder method returns a new `Updater`:

| Method                    | Does                                                                                                          |
| ------------------------- | ------------------------------------------------------------------------------------------------------------- |
| `dryRun(bool)`            | Plans every action without carrying any out. Repos are still cloned & plugins still run.                      |
| `concurrency(c)`          | See [concurrency](#concurrency).                                                                              |
| `repoEnv(env)`            | Which env vars each repo's `doup.yaml` may reference with `${env:...}`: a list or `"allowAny"`, default none. |
| `plugins(loader)`         | Loads plugins with `loader` rather than `ContainerPlugins`, eg: fakes in tests. The caller disposes of it.    |
| `docker(docker)`          | The `dockerode` daemon plugins run on, default `DOCKER_HOST` or the standard socket.                          |
| `allowUnlockedTags(bool)` | Runs a plugin with an exact tag missing from `doup.lock` by its tag, rather than failing. For local images.   |
| `await local(dir)`        | Updates only the repo checked out at, or above, `dir`, see [local mode](#local-mode).                         |
| `await run({ signal? })`  | Updates every repo & returns an `UpdateReport`. Never rejects, see [errors](#errors).                         |

## How a repo is updated

Every repo goes through the same pipeline (`src/repo.ts`), up to `concurrency.repos` at once:

1. **Clone** the repo (depth 1) into a temp dir (`doup-repo-*`), with the repo's `auth` from the bot config.
2. **Load its config**: `doup.yaml` with `DOUP_REPO_*` & `DOUP_REPO_<index>_*` env overrides (see `@doup/config`), only
   referencing the env vars `repoEnv` allows, & the `doup.lock` next to it (a missing lock is empty). In
   [local mode](#local-mode) both come from the local checkout instead.
3. **Load its plugins**, the platform & every ecosystem, concurrently, see [plugins](#plugins). A bad config, an
   unlocked image or a plugin that won't start fails the repo here, before any work starts.
4. **Discover** the dependencies, with every ecosystem concurrently.
5. **Look up the versions** of every dependency, concurrently.
6. **Observe** the repo's existing work, concurrently: inspect every `doup/` branch (who committed to it & whether it is
   behind the default branch), list the open doup pull requests, & list the closed pull requests of the available
   updates. Branches are inspected by the platform plugin when it implements the optional `inspectBranches` (eg: GitHub,
   in a couple of API requests), otherwise with git: every branch is fetched into a throwaway repo, several at once. A
   failing plugin fails the repo rather than falling back. The tip each branch was inspected at becomes the lease for
   rebuilding or deleting it, so a branch someone pushed to since is never overwritten.
7. **Reconcile**: decide what to do, see [reconciliation](#reconciliation). This step is pure.
8. **Execute**, unless it's a dry run: build & push each update then open or update its pull request, then close pull
   requests, then delete branches (`src/execute.ts`).

Every plugin's container, the clone & its worktrees are removed once the repo is done, whatever happened.

## Plugins

Plugins are used through the `Platform`, `Ecosystem` & `PluginLoader` interfaces (`src/plugins.ts`). `ContainerPlugins`,
the default, runs the real plugins as docker containers with `@doup/plugin-client`:

| Container                  | Lives          | Mounts                                                                                | Runs as              |
| -------------------------- | -------------- | ------------------------------------------------------------------------------------- | -------------------- |
| Platform plugin            | One per repo   | Nothing                                                                               | The image's user     |
| Ecosystem plugin           | One per repo   | The clone at `/workspace`, **read-only**                                              | The image's user     |
| Ecosystem `applyUpdates`   | One per update | The update's worktree at `/workspace` (rw), an empty `/container-init` (rw)           | The worktree's owner |
| `host.run`, from the above | One per call   | As the `applyUpdates` container, `/container-init` read-only, plus `/container-cache` | The worktree's owner |

- `discoverDeps`, `lookupVersions` & `fetchReleaseNotes` go to the long lived ecosystem container. Each `applyUpdates`
  gets a fresh container, as the worktree mounted at `/workspace` differs per update. So several updates of one repo are
  applied at once, each in its own worktree. Running as the worktree's owner (the host's `uid:gid`) keeps what the
  plugin writes owned by doup, which commits & then removes it.
- The containers an ecosystem runs with `host.run` share one `/container-cache` volume for as long as the plugin is
  loaded (ie: the repo), so a tool's cache outlives each update, then it's removed.
- A worktree's `.git` is a file pointing at the clone on the host, so git doesn't work in the `applyUpdates` container.
  Plugins must not rely on it.
- Images are pulled when missing. Every image is run pinned to the digest in `doup.lock` (see `resolvePlugin` in
  `@doup/config`), or by its tag with `allowUnlockedTags`.
- Plugin containers write their logs to stderr, which is passed through to this process's stderr, as is every line a
  `host.run` container writes is logged to LogTape at `debug` under `doup.plugin`, with the plugin's `image` & the
  `container` image.
- Everything doup creates in docker is labelled `dev.doup.managed=true`.

### Configuring plugins

There is no `configure` call. A plugin's `with` (merged with the repo config's top-level `with`) is given to it as env
vars by `withToEnv`:

- Each key becomes its name in SCREAMING_SNAKE_CASE: `githubToken` is `GITHUB_TOKEN`, `githubApiUrl` is
  `GITHUB_API_URL`. Keys must be camelCase (`[a-z][a-zA-Z0-9]*`) & no two may give the same name.
- Strings are given as they are, `null`s are left out & anything else is JSON: `true` is `"true"`, `[1, 2]` is
  `"[1,2]"`.
- A plugin that is given network access also gets `HTTP(S)_PROXY`, `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS`, ... (see
  `PROXY_ENV` in `@doup/plugin-client`), which `with` can't override.

The same env is given to the long lived container & every `applyUpdates` container of a plugin.

### Secrets & the network

Every plugin reaches the network only through one `DoupProxy` (`@doup/proxy`), started on first use by
`ContainerPlugins` & shared by every plugin of every repo, with the bot config's `proxy.cache`. Each container gets a
session of its own, on an internal docker network only it & the proxy are on.

- `${secret:NAME}` references in a plugin's `with` are replaced by placeholders (`doup_<40 hex>`) by `resolvePlugin`,
  fresh for every repo, so the plugin only ever sees a placeholder, eg: `GITHUB_TOKEN=doup_…`, or `AUTH=Bearer doup_…`.
  The secrets go to the plugin's proxy sessions (`sessionSecrets` in `@doup/plugin-client`) & the proxy swaps the
  placeholder for the real value only in the headers of requests to the secret's `hosts`, blocking requests that carry
  it anywhere else.
- A plugin's `network` (from `doup.yaml`, plus the bot config's `network.deny`) is its session's `allow` & `deny`.
  `network: false` gives it no network at all, & no proxy session.
- An OIDC secret is minted by the proxy per session, so each `applyUpdates` container mints its own.
- The proxy logs every request a plugin makes, see [logging](#logging).
- Docker Engine 28 or newer is required, to isolate plugin networks from the host. The proxy's image is
  `ghcr.io/brad-jones/doup-bun/proxy:<@doup/proxy's version>`, see `task build:proxy` to build it locally.

### Fingerprints

Every pull request records a `Fingerprint` of what built it (`src/fingerprint.ts`): the host's `HOST_REVISION`, the
start of the platform & ecosystem images' digests (from `doup.lock`, or the local image's id for an unlocked tag) & a
hash of each plugin's `with` as written in the config file (the top-level `with` merged in, `${env:...}` &
`${secret:...}` unresolved, env overrides ignored, so rotating a secret never rebuilds anything). When it no longer
matches, the pull request is rebuilt with the `doupChanged` reason, saying what changed. **Bump `HOST_REVISION` whenever
a change to the host should rebuild every open pull request**, eg: a change to the pull request body.

## Local mode

`await updater.local(dir)` narrows an `Updater` down to the one repo checked out at, or above, `dir`, running the whole
pipeline. It's for trying out a `doup.yaml` change before committing it, and is what `doup update --local [DIR]` does:

```ts
const { merged: bot } = await DoupBotConfigFile.loadOrDefault(); // a bot config is optional
const report = await (await Updater.fromConfig(bot).local(".")).dryRun(true).run();
```

- The repo is found with `Git.discoverLocal`, failing with a `GitError` (`notARepo` or `noOrigin`) when `dir` isn't in a
  working tree or the repo has no `origin` remote.
- Step 2 reads `doup.yaml` & `doup.lock` from the checkout as they are, uncommitted changes included, without any git
  operations. It runs before the clone, so a broken config fails fast. The config may reference any env var.
- Every other step runs in a fresh clone of `origin`'s default branch, exactly as for the bot's repos. So unpushed
  commits & stray files in the checkout never end up in an update, and the checkout itself is never changed.
- The clone uses the auth & env scope (`DOUP_REPO_<index>_*`) of the bot config's repo with the same origin (ignoring a
  trailing `/` or `.git`, see `sameOrigin`), when there is one. Otherwise it relies on the user's own git setup
  (credential helpers, ssh-agent, ...) & only `DOUP_REPO_*` env overrides apply.
- Without a dry run, pull requests really are opened, updated & closed, so the platform plugin needs credentials with
  the permissions to do so, eg: a `githubToken: ${secret:githubToken}` in `with` & the secret in the bot config (or
  `DOUP_BOT_SECRETS__GITHUB_TOKEN__VALUE` & `__HOSTS__0`).
- Use `allowUnlockedTags(true)` to try out plugin images that were only built locally.

## Concurrency

| Limit                       | Default | Bounds                                                                                  |
| --------------------------- | ------- | --------------------------------------------------------------------------------------- |
| `concurrency.repos`         | 4       | Repos updated at once.                                                                  |
| `concurrency.pluginCalls`   | 8       | Plugin calls in flight per repo: version lookups, release notes & pull request changes. |
| `concurrency.applyUpdates`  | 2       | `applyUpdates` calls across **every** repo, as each runs containers.                    |
| `concurrency.gitOperations` | 4       | Git operations reaching `origin` per repo: inspecting branches, pushes & deletions.     |

They're set in the bot config (or `DOUP_BOT_CONCURRENCY__*` env vars), see `@doup/config`.

Git isn't built for concurrent writes to one clone: shallow fetches, commits (which may trigger `gc --auto`) & worktree
bookkeeping take locks that fail, rather than wait, when contended. So the git operations that write to a clone (adding
& removing worktrees, committing) run one at a time behind a mutex (`SharedRepo`). They're local, so quick. Everything
that reaches `origin` runs outside it, as none of it writes to the clone: inspecting branches fetches into throwaway
repos, and neither pushing a `doup/` branch nor deleting one with a known lease touches a single-branch clone. Plugin
calls run outside it too. Each update is built in a worktree of its own, so several updates of one repo can be applied &
pushed at once. Different repos are different clones, so never wait on each other.

## Reconciliation

`reconcile(state)` (`src/reconcile.ts`) takes a `RepoState` & returns a list of `Action`s, each with a reason. Each
dependency with an update available gets up to two updates, each with a branch
(`doup/<plugin>/<next|latest>/<dependency>-<hash>`, see `updateBranch` in `@doup/git`) & pull request of its own:

- `next`: the newest version within its version constraints, unless that's the version already used.
- `latest`: the newest version of all, likely with breaking changes, unless that's the version already used or `next`.

Then, for each update:

| Existing pull request on its branch                          | Action                                                 |
| ------------------------------------------------------------ | ------------------------------------------------------ |
| None                                                         | `createPr`                                             |
| Open, someone other than doup has pushed to it               | `skip`, never overwrite someone's work                 |
| Open, at another version                                     | `updatePr`                                             |
| Open, at this version, built by a different doup (see above) | `updatePr`, to pick up doup's fixes & improvements     |
| Open, at this version, behind the default branch             | `updatePr`, to re-run its checks on the latest changes |
| Open, at this version, up to date                            | `skip`                                                 |
| Closed (any of them) at this version                         | `skip`, that's how a maintainer ignores a version      |
| Closed or none, someone other than doup pushed to the branch | `skip`, never overwrite someone's work                 |
| Closed, at other versions only                               | `createPr`                                             |

A branch is in `RepoState.foreignBranches` when someone other than doup committed to it, or doup couldn't tell who did.
Deleting such a branch is how a maintainer lets doup propose its update again. doup is the clone's `Identity`, see
`@doup/git`.

Then cleanup:

- Every open `doup/` pull request no update claims is closed (`closePr`).
- Every branch in `RepoState.branches` (doup only branches) that no remaining pull request or update uses is deleted
  (`deleteBranch`): branches of pull requests being closed, of closed pull requests & orphans (eg: merged).
- Nothing on a branch in `RepoState.protectedBranches` is ever closed or deleted. The branches of a dependency whose
  versions couldn't be looked up are protected, as there's no telling if its pull requests are still wanted.

### Actions & reasons

`Action` is a union narrowed on `kind`: `createPr`, `updatePr`, `closePr`, `deleteBranch` & `skip`. `describeAction`
renders one as a one line summary, eg: `create PR: bun react 18.2.0 -> 19.0.0 (latest)`.

Each action's `reason` is a union narrowed on `kind` (`CreateReason`, `UpdateReason`, `SkipReason`, `CloseReason` &
`DeleteReason`, every `kind` unique across them all) that `describeReason` renders as sentences written for the repo's
maintainers, eg: _"Pull request #7, which proposed this version, was closed without being merged, so doup won't propose
it again."_ They're logged & reported, a `CloseReason` is posted as a comment on the pull request being closed and an
`UpdateReason` is noted in the updated pull request's body.

## Pull requests

The title (& commit message) is `chore(doup): update <name> from <current> to <version>`. The body (`src/content.ts`)
has:

- A summary of the update, with a warning on a `latest` update that it may contain breaking changes.
- A note pointing at the dependency's other update, when it has one.
- A table of the dependency, ecosystem, registry & versions, and one of every manifest & lockfile it's used in.
- The release notes, newest first, in collapsible sections (the newest open). Release notes are fetched once per
  dependency, up to its newest update, and each pull request only shows those up to its own version (compared as semver,
  leniently, notes that can't be compared are kept). They're cut down to keep the body within `MAX_BODY_LEN` UTF-8
  bytes: older notes become links, then a count. Failing to fetch them never fails the pull request.
- A footer explaining how doup manages the pull request.

## Errors

`run` never rejects: every error is confined to what it hit & recorded in the `UpdateReport`:

| Error             | Where                         | Stops                                                                                    |
| ----------------- | ----------------------------- | ---------------------------------------------------------------------------------------- |
| `RepoError`       | `RepoReport.error`            | The repo, eg: `clone`, `config`, `loadPlatform`, `aborted`. Other repos carry on.        |
| `DependencyError` | `RepoReport.dependencyErrors` | One dependency's lookup (`lookupVersions`). Its pull requests & branches are left alone. |
| `ActionError`     | `{ kind: "failed", error }`   | One action, eg: `applyUpdate`, `push`, `createPr`. The other actions carry on.           |

A branch is not deleted when closing its pull request failed (`{ kind: "notAttempted" }`), as that would close the pull
request without the comment explaining why. `RepoReport.isSuccess()` & `UpdateReport.isSuccess()` are `false` when any
of them happened, `isFailure(outcome)` tells a failed outcome.

Every error class narrows on `kind` (`error.is("clone")`, or `switch (error.kind)`), with its details in `detail`. Its
message only describes its own context, the underlying error is its `cause` (a `GitError`, `ConfigError`, `PluginError`,
...). `errorChain(error)` renders the whole chain, eg: `failed to clone the repo: repository 'https://…' not found`.

`Updater.local` rejects with a `GitError`, & `lock` with a `LockError`, see [locking](#locking).

## Aborting

`run({ signal })` takes an `AbortSignal`. Once aborted:

- Repos that haven't started fail with an `aborted` `RepoError`, as do those in progress at their next stage (before
  cloning, loading plugins & executing).
- Every plugin container & the proxy are stopped, so calls in flight fail (eg: an `applyUpdate` `ActionError`).
- `run` still resolves, once every container, network, volume, clone & worktree is gone. A push or clone in flight is
  left to finish.

When plugins are given with `plugins(loader)`, only the first point applies: stop the loader yourself, eg:
`ContainerPlugins.dispose()`.

## Logging

Progress is reported with [LogTape](https://logtape.org). The library never configures LogTape, so nothing is logged
until the application does, see [building doup-cli](#building-doup-cli). Every logger is under `["doup", "core"]`
(`LOG_CATEGORY`) & carries the properties of the work it's within, much like a tracing span:

| Category                    | Properties                          | Around                                                                                                                                |
| --------------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| `doup.core`                 |                                     | The run, the proxy & local mode.                                                                                                      |
| `doup.core.repo`            | `origin` (redacted)                 | Everything done to a repo.                                                                                                            |
| `doup.core.repo.ecosystem`  | `origin`, `ecosystem`               | Discovering an ecosystem's dependencies.                                                                                              |
| `doup.core.repo.dependency` | `origin`, `dependency`, `ecosystem` | Looking up a dependency's versions.                                                                                                   |
| `doup.core.repo.branch`     | `origin`, `branch`                  | Inspecting an existing doup branch.                                                                                                   |
| `doup.core.repo.action`     | `origin`, `action`                  | Carrying out an action, `action` is its `describeAction`.                                                                             |
| `doup.core.lock`            |                                     | Locking, see [locking](#locking).                                                                                                     |
| `doup.proxy`                | `@doup/proxy`'s `LogEntry`          | Every request a plugin made: `debug` when allowed, `warning` otherwise.                                                               |
| `doup.plugin`               | `image`, `container`, `line`        | A plugin's stderr: protocol errors (`error`) & its connection closing (`debug`), & each line a `host.run` container writes (`debug`). |

Levels: `info` for progress (eg: `update available: {current} -> {next} (latest: {latest})`, `planned {action}:
{reason}`, `done {url}`), `debug` for detail, `warning` for problems that don't fail anything (eg: release notes
couldn't be fetched) & `error` for failures, with the error in an `error` property. Messages are LogTape templates, so
the properties they name are rendered into them.

When branches are inspected with git, each logs `inspecting branch` (`debug`) as it starts & `inspected branch
{progress}: {headStatus}` (`info`, `progress` being eg: `3/12`) as it ends, which a terminal UI can turn into spinners,
keyed by `branch`. The platform plugin inspects every branch at once, so logs neither.

## Locking

`lock({ startDir?, registry? })` (`src/lock.ts`) is what `doup lock` runs:

1. Finds the repo config like `@doup/config`'s `locateFile` (in `startDir`, default the current dir, or a parent up to
   the repo's root) & reads it as written: env overrides are ignored, as the lock is for the file.
2. Keeps every entry of the existing `doup.lock` a plugin still uses, as long as its registry still has the digest.
3. Resolves the rest: a range (`bun@^0.1`) to the highest tag that is a version in range (`highestMatchingTag`) & its
   digest, an exact tag (`bun`, `bun:0.1.3`) to its digest. Plugins with a digest in their `use` aren't locked.
4. Removes entries no plugin uses anymore & writes `doup.lock` next to the config, only when it changed.

It returns a `LockReport`: `lockFile`, `plugins` (`{ plugin, image, tag, digest, status: "kept" | "added" }`, in config
order), `removed` (`<image>:<tag>`) & `written`. It rejects with a `LockError`: `noConfig`, `config` (the config or lock
can't be loaded or written), `noMatchingTag` or `plugin` (the registry failed, its `cause` a `RegistryError`).

The registry is a `RegistryClient` from `@doup/registry` by default, which authenticates with the docker config's
credentials (`docker login`, credential helpers), see its README.

## Building doup-cli

Everything the CLI needs is here, in `@doup/config` & in LogTape. Its commands map onto this package directly, as the
Rust CLI's did. The CLI itself is [`@doup/cli`](../doup-cli/README.md), what follows is how it uses this package.

### `doup update [--dry-run] [--local [DIR]]`

```ts
import { DoupBotConfigFile } from "@doup/config";
import { Updater } from "@doup/core";

const updater = args.local === undefined
  ? Updater.fromConfig((await DoupBotConfigFile.load()).merged)
  : await Updater.fromConfig((await DoupBotConfigFile.loadOrDefault()).merged).local(args.local ?? ".");

const controller = new AbortController();
process.once("SIGINT", () => controller.abort());
process.once("SIGTERM", () => controller.abort());

const report = await updater.dryRun(args.dryRun).run({ signal: controller.signal });
process.stdout.write(render(report));
process.exitCode = report.isSuccess() ? 0 : 1;
```

- `--dry-run`: `dryRun(true)`. `--local [DIR]`: local mode, `DIR` defaulting to `.`. Consider an `--allow-unlocked` flag
  for `allowUnlockedTags(true)`, handy with `--local`.
- Config errors (`ConfigError`) & `local`'s `GitError` reject before anything runs: print `errorChain(error)` & exit
  non-zero.
- Abort on the first signal, so that every container & the proxy are cleaned up, & exit with whatever `run` reports. A
  second signal may exit at once, leaving containers behind (labelled `dev.doup.managed=true`).
- Exit non-zero when any repo failed (`report.failedRepos().length`), as the Rust CLI did with `N repo(s) failed to
  update`.

`render` is a summary for humans: every action taken (or planned) in each repo, why, & any errors. The Rust CLI's, in
TS:

```ts
import { describeAction, describeReason, errorChain, type RepoReport, type UpdateReport } from "@doup/core";

function render(report: UpdateReport): string {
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
      : [outcome.kind, null]; // planned, skipped
    out += line(status, describeAction(action));
    out += line("", describeReason(action.reason));
    if (detail) out += line("", detail);
  }
  if (repo.error) out += line("error", errorChain(repo.error));
  else if (repo.actions.length === 0 && repo.dependencyErrors.length === 0) out += "  nothing to do\n";
  return out;
}
```

### `doup lock [--dir DIR]`

```ts
import { lock } from "@doup/core";

const report = await lock({ startDir: args.dir });
for (const plugin of report.plugins) {
  console.log(`${(plugin.status === "added" ? "added" : "locked").padEnd(8)} ${plugin.plugin} = ${plugin.tag}`);
}
for (const removed of report.removed) console.log(`${"removed".padEnd(8)} ${removed}`);
if (report.written) console.log(`wrote ${report.lockFile}`);
else if (report.plugins.length === 0) console.log("no plugins to lock");
else console.log(`${report.lockFile} is up to date`);
```

A `LockError` is a failure: print `errorChain(error)` & exit non-zero.

### Logging

Configure LogTape once, before anything runs, for both `["doup"]` (this package, `doup.proxy`, ...) & LogTape's own meta
logger. The Rust CLI's verbosity flags map onto levels: `info` by default, `-v` `debug`, `-vv` `trace`, `-q` `warning`,
`-qq` `error`. Write logs to stderr, so stdout only has the report:

```ts
import { ansiColorFormatter, configure, getStreamSink, jsonLinesFormatter } from "@logtape/logtape";
import { Writable } from "node:stream";

await configure({
  sinks: {
    stderr: getStreamSink(Writable.toWeb(process.stderr), {
      formatter: process.stderr.isTTY && !args.json ? ansiColorFormatter : jsonLinesFormatter,
    }),
  },
  loggers: [
    { category: ["doup"], lowestLevel: level, sinks: ["stderr"] },
    { category: ["logtape", "meta"], lowestLevel: "warning", sinks: ["stderr"] },
  ],
});
```

- The Rust CLI showed a spinner per branch being inspected with git, see [logging](#logging) for the events to drive one
  with, eg: a custom sink for `["doup", "core", "repo", "branch"]`.
- `doup.proxy` logs every request a plugin makes at `debug`, & each request the proxy refused at `warning`.
- Plugins' own stderr is passed straight through to the process's stderr, not through LogTape.

### Environment

- `DOUP_BOT_*` & `DOUP_REPO_*` override the bot & repo configs, see `@doup/config`.
- `DOCKER_HOST` picks the docker daemon, `DOCKER_CONFIG` the docker config `doup lock` reads credentials from.
- In GitHub Actions, OIDC secrets need the `id-token: write` permission, see `DoupProxyOptions.idToken` in
  `@doup/plugin-client`.

## Testing

```sh
bun test projects/doup-core                 # unit & integration tests, needs git
DOUP_E2E=1 bun test projects/doup-core      # & the e2e tests, needs docker, the proxy's image & the internet
task test:e2e                               # every e2e test, building the proxy's image first
```

- The unit tests cover reconciliation, reasons, fingerprints, pull request content, release notes, `withToEnv` & `lock`
  (against an in memory registry).
- The integration tests (`src/update.test.ts`) run the whole pipeline against real git remotes on disk (`file://`), with
  fake plugins (`src/test-support.ts`: `FakePlatform`, `FakeEcosystem` & `FakePlugins`) that record what doup did.
- The e2e tests (`src/container-plugins.e2e.test.ts`) build tiny plugin images (`src/e2e/`) & run the whole pipeline
  with `ContainerPlugins`: env from `with`, secrets swapped by the proxy, the read-only clone, `applyUpdates` with
  `/container-init` & `host.run`, & that an aborted run leaves nothing behind in docker.
