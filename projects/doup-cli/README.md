# @doup/cli

The `doup` command: a thin wrapper around [`@doup/core`](../doup-core/README.md) &
[`@doup/config`](../doup-config/README.md), built with [Crust](https://crustjs.com). This is a port of the Rust
`doup-cli` crate, without its unimplemented commands (`init`, `add`, `remove` & `self-update`).

```sh
bun ./projects/doup-cli/src/main.ts --help    # from source
task build:cli                                # standalone executables, see building
```

## Commands

### `doup update [--dry-run] [--local [--dir DIR]] [--allow-unlocked]`

Updates the dependencies of every repo in the bot config, see `Updater` in `@doup/core`. Prints what was done (or
planned) in each repo & why to stdout, and exits `1` when any repo failed to update.

| Flag               | Does                                                                                                                    |
| ------------------ | ----------------------------------------------------------------------------------------------------------------------- |
| `--dry-run`        | Plans every action without carrying any out: no pushes, no pull requests touched.                                       |
| `--local`          | Updates only the repo checked out at `--dir`, see local mode in `@doup/core`. The bot config is optional.               |
| `--dir DIR`        | The checkout `--local` updates, default the current dir. Only with `--local`.                                           |
| `--allow-unlocked` | Runs a plugin with an exact tag missing from `doup.lock` by its tag rather than failing, eg: images only built locally. |

The first `SIGINT` (Ctrl+C) or `SIGTERM` aborts the run: every plugin container & the proxy are cleaned up before `doup`
exits with `130` (or `143`).

### `doup lock [--dir DIR]`

Locks the plugins of the repo's doup config into `doup.lock`, see `lock` in `@doup/core`. `--dir` is where to look for
the config (& its parents), default the current dir.

## Logging

Logs go to stderr, so stdout only has the report. These flags are accepted by every command:

| Flag                       | Does                                                             |
| -------------------------- | ---------------------------------------------------------------- |
| `-v`, `-vv`                | doup's logs at `debug`, `trace`. The default is `info`.          |
| `-q`, `-qq`                | doup's logs at `warning`, `error`. Can't be used with `-v`.      |
| `--log-format human\|json` | Human readable lines (the default), or one JSON object per line. |

Every other library only logs warnings & errors. `DOUP_LOG` overrides the flags with comma separated directives: a level
that is the default of every category (without one, categories not named log nothing) or a category & its level, eg:
`DOUP_LOG=doup.core=trace,doup.proxy=debug,info`. Levels are `trace`, `debug`, `info`, `warn`, `error`, `fatal` & `off`.
An invalid `DOUP_LOG` is ignored, with a warning.

When stderr is a terminal & logs are human readable, each repo whose branches are inspected with git shows a progress
indicator rather than a log line per branch. Plugin containers write their own logs straight to stderr.

## Environment

- `DOUP_BOT_*` & `DOUP_REPO_*` override the bot & repo configs, see `@doup/config`.
- `DOCKER_HOST` picks the docker daemon, `DOCKER_CONFIG` the docker config `doup lock` reads credentials from.

## Building

`task build:cli` compiles `src/main.ts` to a standalone executable per target with
[bytecode caching](https://bun.com/docs/compiler/bytecode), into `bin/` (ignored by git):

| Target              | Executable                       |
| ------------------- | -------------------------------- |
| `bun-linux-x64`     | `bin/doup-bun-linux-x64`         |
| `bun-linux-arm64`   | `bin/doup-bun-linux-arm64`       |
| `bun-darwin-x64`    | `bin/doup-bun-darwin-x64`        |
| `bun-darwin-arm64`  | `bin/doup-bun-darwin-arm64`      |
| `bun-windows-x64`   | `bin/doup-bun-windows-x64.exe`   |
| `bun-windows-arm64` | `bin/doup-bun-windows-arm64.exe` |

Bytecode is tied to the Bun version that built it, so rebuild after upgrading Bun. `BUN_JSC_verboseDiskCache=1` shows
whether an executable uses it.

## Testing

```sh
bun test projects/doup-cli
```
