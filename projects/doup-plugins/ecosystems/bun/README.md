# @doup/ecosystem-bun

The doup ecosystem plugin for [Bun](https://bun.com). It discovers the dependencies of the Bun projects in a repo, looks
up their new versions on npm registries, gathers their release notes from GitHub & updates them, implementing
`EcosystemPlugin` from [`@doup/plugin-ecosystem`](../../../doup-plugin-ecosystem/).

It is published as `ghcr.io/brad-jones/doup-bun/ecosystem-bun`, which a repo config refers to by its short name, `bun`.

## Configuration

Like every plugin, it is configured by its `with` in the repo's `doup.yaml`. Each key of `with` reaches the plugin as an
environment variable named after it in SCREAMING_SNAKE_CASE, eg: `githubToken` as `GITHUB_TOKEN`. Values must be
strings. Every key is optional.

| `with` key    | Env var        | Description                                                                                                                                  |
| ------------- | -------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `githubToken` | `GITHUB_TOKEN` | Authenticates requests to the GitHub API for release notes, which are otherwise limited to 60 an hour. Only ever sent to `api.github.com`.   |
| `bunImage`    | `BUN_IMAGE`    | The image `bun` is run in to update lockfiles, see [lockfiles](#lockfiles). eg: an image with `git` for a project that has git dependencies. |
| anything else |                | Referenced by the project's `.npmrc` or `bunfig.toml`, eg: `npmToken` for `${NPM_TOKEN}`, see [private registries](#private-registries).     |

A missing or invalid value doesn't stop the plugin, every call fails with `invalidConfig`, naming the env vars that are
wrong (never their values).

## What is updated

Every `package.json` in the repo is read, except those in `node_modules`, `.git` or ignored by a `.gitignore`. A project
locked by `package-lock.json`, `npm-shrinkwrap.json`, `yarn.lock` or `pnpm-lock.yaml` is left to its own ecosystem.

A manifest belongs to the closest `bun.lock` (or `bun.lockb`) above it, as long as it is that project's root or one of
its `workspaces`. Its versions are locked by it, otherwise it has no lockfile.

These are updated:

- `dependencies`, `devDependencies` & `optionalDependencies`.
- `peerDependencies`, which are widened rather than bumped, as raising a peer's lower bound breaks the package's
  consumers, eg: `^1.2.0` becomes `^1.2.0 || ^2.0.0`. A range that already allows the new version is left alone.
- `overrides` & `resolutions`, the top-level ones Bun supports.
- Bun's catalogs, `catalog` & `catalogs`, at the top-level or in `workspaces`.

Only registry dependencies on a version range are updated, `npm:<name>@<range>` aliases included. `workspace:`,
`catalog:`, `file:`, `link:`, git, GitHub & URL dependencies, dist-tags such as `latest` & the project's own workspaces
are left alone.

### Versions

- `next` is the newest version that every range declaring the package allows, `latest` the newest overall.
- Deprecated versions are never offered, nor anything newer than the `latest` dist-tag (eg: a `next` channel), nor
  pre-releases unless one is already in use.
- Ranges are bumped keeping their style: `^1.2` becomes `^1.9`, `~1.2.3` becomes `~1.2.7`, `1.x` becomes `2.x` and `*`
  never changes. Any other range (eg: `>=1.2 <2`) is kept if it allows the new version, otherwise replaced by `^<new>`.

### Lockfiles

The manifests are bumped by the plugin, keeping their formatting & comments. Each lockfile is then re-resolved by real
bun, run with `host.run` in a container beside the plugin:

1. `bun install --lockfile-only --ignore-scripts` resolves whatever the bumped manifests need.
2. Where a range already allowed the new version, so wasn't bumped, `bun update <name> --lockfile-only` moves just that
   package, by the name bun knows it by (its alias for an `npm:` alias). The manifests it rewrites are put back & `bun
   install` brings the lockfile back in line with them.

Lifecycle scripts never run. A `bun.lockb` is migrated to a `bun.lock` (`--save-text-lockfile`), as only the text
lockfile can be read.

The image is `docker.io/oven/bun:<version>`, the version being the one the project asks for in its `packageManager` (eg:
`bun@1.2.3`) or `.bun-version`, else the plugin's own. A version older than 1.1.43, the first with `--lockfile-only`, is
raised to it. `bunImage` overrides it. Bun's cache is kept between runs.

### Release notes

The repository comes from the `package.json` the new version was published with. GitHub releases are preferred, their
tag being the version (`v1.2.3`), optionally prefixed with the package's name (`@scope/pkg@1.2.3`, `pkg-v1.2.3`). A tag
naming the package wins over a bare version, which in a monorepo may be another package's. Versions without a release
are filled in from the `CHANGELOG.md` of the package's own dir in a monorepo, then the repository's, so changesets'
changelogs work. A package without a GitHub repository has no release notes.

## Private registries

The registries come from the `.npmrc` & then the `bunfig.toml` beside each project's root `package.json`, as with Bun:

- `.npmrc`: `registry`, `@<scope>:registry` & the `//<host>/<path>/:_authToken`, `_auth`, `username` & `_password` of
  each registry, matched like npm.
- `bunfig.toml`: `install.registry` & `install.scopes`, either URLs or `{ url, token, username, password }`.
- `BUN_CONFIG_REGISTRY`/`NPM_CONFIG_REGISTRY` & `BUN_CONFIG_TOKEN`/`NPM_CONFIG_TOKEN`, ie: `with` keys such as
  `npmConfigToken`.

Their `${NAME}` (`$NAME` in `bunfig.toml`) references are read from the plugin's env, ie: its `with`. A dependency's
`registry` is null for npm's public registry, otherwise the URL it is installed from. Every env var they refer to is
passed on to the containers bun runs in.

As with the GitHub plugin, a token should always be a [secret](../../../doup-config/README.md#secrets): the plugin is
given a placeholder, which doup's proxy swaps for the token only in requests to the hosts the secret is for.

## Example

The bot config (`doupbot.yaml`) defines the secrets:

```yaml
secrets:
  npmToken:
    value: ${env:NPM_TOKEN}
    hosts: [npm.acme.example.com]
  githubToken:
    value: ${env:GITHUB_TOKEN}
    hosts: [api.github.com]
```

The repo has an `.npmrc` beside its root `package.json`:

```ini
@acme:registry=https://npm.acme.example.com/
//npm.acme.example.com/:_authToken=${NPM_TOKEN}
```

The repo config (`doup.yaml`):

```yaml
platform:
  use: github@^0.1
  # ...
ecosystems:
  - use: bun
    with:
      npmToken: ${secret:npmToken}
      githubToken: ${secret:githubToken}
    network:
      allow: [registry.npmjs.org, npm.acme.example.com, api.github.com, raw.githubusercontent.com]
```

`network.allow` is optional, without it the plugin may reach any public destination. The containers bun runs in are
behind the same proxy session, so need the same hosts.

## Development

```sh
bun test projects/doup-plugins/ecosystems/bun # from the repo root
DOUP_E2E=1 bun test projects/doup-plugins/ecosystems/bun/src/plugin.e2e.test.ts # needs docker & the proxy's image
./projects/doup-plugins/ecosystems/bun/build.ts # builds the image
```
