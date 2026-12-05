# @doup/config

Loads, validates and saves doup's config files. The rest of the workspace reads config through this package and never
parses the files itself.

| Class                | File names                                    | Env prefix  | Schema                                           |
| -------------------- | --------------------------------------------- | ----------- | ------------------------------------------------ |
| `DoupBotConfigFile`  | `doupbot.json`, `doupbot.yaml`, `doupbot.yml` | `DOUP_BOT`  | [`bot.schema.json`](./schemas/bot.schema.json)   |
| `DoupRepoConfigFile` | `doup.json`, `doup.yaml`, `doup.yml`          | `DOUP_REPO` | [`repo.schema.json`](./schemas/repo.schema.json) |

- The **bot config** sets up the bot itself: which repos to update, how to authenticate to each, the secrets plugins may
  use, what no plugin may reach and how much work to do at once.
- The **repo config** sits at the root of each repo being updated: which platform plugin to open pull requests with, and
  which ecosystem plugins to update dependencies with. Plugins are docker images.
- The **lock file** (`doup.lock`, `DoupLockFile`) sits next to the repo config and pins every plugin's image to a
  digest, see [below](#the-lock-file).

This is a port of the Rust `doup-config` crate, for plugins that are docker images rather than wasm modules, and that
are given placeholders for secrets rather than the secrets themselves, see [secrets](#secrets).

## Usage

```ts
import { DoupBotConfigFile, DoupLockFile, DoupRepoConfigFile, resolvePlugin } from "@doup/config";

// Find doupbot.{json,yaml,yml} in the current dir or a parent, then apply DOUP_BOT_* env vars over it.
const { merged: bot } = await DoupBotConfigFile.load();

for (const [index, repo] of bot.repos.entries()) {
  // ...clone repo.origin into `dir`, with gitAuth(repo.auth)...

  // Find doup.{json,yaml,yml} in `dir` or a parent up to the repo root, then apply DOUP_REPO_* and DOUP_REPO_<index>_*
  // env vars over it. Its `${env:...}` references may only name the vars the bot config's `repoEnv` allows.
  const { merged: config, file } = await DoupRepoConfigFile.load({
    startDir: dir,
    envScope: DoupRepoConfigFile.repoEnvPrefix(index),
    allowEnv: (name) => bot.allowsRepoEnv(name),
  });
  // Only the literal view knows where it was loaded from, the lock file is next to it.
  const lockPath = file?.lockPath();
  const lock = lockPath ? await DoupLockFile.load(lockPath) : null;

  for (const plugin of config.plugins()) {
    // { role, name, image, with, secrets, network }: the image pinned to a digest, `with` holding placeholders, and
    // the secrets & network rules for the proxy's session.
    const resolved = resolvePlugin(plugin, { bot, lock });
  }
}
```

`load` returns a `Loaded<T>` with two copies, or views, of the config:

- `merged`: the resolved view. The file with env overrides applied, [env var references](#env-var-references) resolved
  and config wide defaults applied (the repo config's top-level `with`, the bot config's top-level `auth`). Use this to
  read config. It has no `source`, so `save()` fails with `noSource`, and env overrides & resolved references (which may
  hold secrets) never end up in the file.
- `file`: the literal view. Exactly what is in the file, `${env:...}` references and all, or `null` when no file was
  found. Use this to change and `save()` the config, back to the path it was loaded from.

With no file, `merged` is built from the env alone. Either way it is validated against the schema as a whole.

`load` takes `{ startDir, envScope, allowEnv }`, all optional:

- `startDir`: where to start looking for the file, defaults to the current dir.
- `envScope`: a further env prefix layered over the config's own, see [per-repo overrides](#per-repo-overrides).
- `allowEnv`: which env vars `${env:...}` references may name, defaults to any. A var that is not allowed is never read:
  a reference to it uses its default if it has one, otherwise it fails with `envVarNotAllowed`.

`DoupBotConfigFile.loadOrDefault` is the same, except that a missing file with no `DOUP_BOT_REPOS__*` env vars gives a
config with no repos rather than a schema error. Local mode (`doup update --local`) uses it, as it needs no repos but
still honours the rest of the bot config, eg: `DOUP_BOT_SECRETS__*`.

The rest of `ConfigFile` does each step on its own:

| Method                                   | Does                                                                                       |
| ---------------------------------------- | ------------------------------------------------------------------------------------------ |
| `static locateFile(startDir?)`           | Walks up from `startDir` (default: current dir) to the first of `defaultNames`, see below. |
| `static fromFile(path)` / `toFile(path)` | Reads or writes JSON or YAML, chosen by the extension (`.json`, `.yaml`, `.yml`).          |
| `static fromJson` / `static fromYaml`    | Parses, validates and hydrates a string, giving the literal view.                          |
| `toJson()` / `toYaml()`                  | Serializes back to a string.                                                               |
| `static fromEnv(envScope?)`              | Builds a config from env vars alone, giving the resolved view.                             |
| `save()`                                 | `toFile` back to where `fromFile` read it from.                                            |

All file IO is async. Every config round trips: `$schema` is kept if the file has one, and an SSH key given as a
`keyPath` is written back as the path, not the key. Values that equal their defaults (eg: `concurrency`) are left out.

Every key is camelCase (`keyPath`, `pluginCalls`, `repoEnv`), in the files & the classes alike, as are enum values
(`allowAny`) and secret names (`githubToken`). Keys in a plugin's `with` are up to the plugin, but should be camelCase
too so that they can be set from the env, see [below](#environment-variables).

### Finding the file

`locateFile` looks in `startDir`, then each parent in turn, and returns the first file it finds. The nearest dir wins,
and within a dir `.json` beats `.yaml`, which beats `.yml`. The repo config (`stopAtGitRoot`) searches no higher than
the first dir containing `.git`, so a repo without a config never picks one up from outside it, eg: from `/tmp` above a
clone. The bot config searches all the way up.

### Validation

Every way of building a config goes through the same steps:

1. For the resolved view only, `${env:...}` references are resolved, see [below](#env-var-references). The literal view
   only checks they are well formed.
2. The raw JSON value is validated against the class's JSON schema, in [`schemas/`](./schemas/), with
   [Ajv](https://ajv.js.org/) (draft 2020-12).
3. It is converted into the class (`fromValue`).
4. `[hydrate](baseDir, view)` runs, for checks the schema can't express. `baseDir` is the config file's dir, if there is
   one, for resolving relative paths. For the bot config this reads every `keyPath` into `key`, checks each SSH key is
   an unencrypted OpenSSH private key, and checks every network rule. For the repo config it checks every plugin's
   `use`, `${secret:...}` reference and network rule. In the literal view a value that uses `${env:...}` is skipped, as
   it is only known once resolved.
5. For the resolved view only, `[applyDefaults]()` fills values in from config wide defaults: the repo config's
   top-level `with` and the bot config's top-level `auth`.

## The bot config

```yaml
$schema: https://raw.githubusercontent.com/brad-jones/doup-bun/refs/heads/master/schemas/bot.schema.json
concurrency: # optional, as is every limit in it
  repos: 4 # repos updated at once
  pluginCalls: 8 # plugin calls (version lookups, release notes, pull request changes) in flight at once, per repo
  applyUpdates: 2 # dependency updates applied at once across every repo, these may run containers
  gitOperations: 4 # git operations reaching a repo's remote at once (fetches, pushes, branch deletions), per repo
auth: # optional, used by every repo without an `auth` of its own
  https: # for repos with an https:// or http:// origin
    user: x-access-token
    pass: ${env:GITHUB_TOKEN}
  ssh: # for every other repo
    keyPath: /path/to/id_ed25519
repoEnv: [GITHUB_API_URL] # env vars each repo's doup.yaml may reference; optional, defaults to none, or `allowAny`
secrets: # optional, the secrets plugins may use without ever seeing them, see below
  githubToken:
    value: ${env:GITHUB_TOKEN}
    hosts: [api.github.com]
  azureFeed:
    oidc: { provider: azure, tenantId: ..., clientId: ... }
    hosts: [pkgs.dev.azure.com]
network:
  deny: [169.254.169.254] # optional, destinations no plugin may ever reach
proxy:
  cache: { volume: doup-proxy-cache, maxSize: 1073741824, maxEntrySize: 104857600 } # optional, or `false`
repos:
  # No auth: uses the top-level `auth.https` if given, otherwise the existing Git and SSH setup.
  - origin: https://github.com/owner/repo.git

  # An https:// or http:// origin takes a username and password (eg: a token).
  - origin: https://github.com/owner/repo.git
    auth:
      user: x-access-token
      pass: ghp_...

  # Any other origin (ssh:// or user@host:path) takes a private key, inline or as a path.
  - origin: git@github.com:owner/repo.git
    auth:
      key: |
        -----BEGIN OPENSSH PRIVATE KEY-----
        ...
        -----END OPENSSH PRIVATE KEY-----
  - origin: ssh://git@github.com/owner/repo.git
    auth:
      keyPath: /path/to/id_ed25519
```

- `repos` must have at least one repo.
- `auth` must match the origin: `user` + `pass` for HTTP(S), and exactly one of `key` or `keyPath` otherwise.
  `gitAuth(auth)` gives it as `@doup/git` takes it.
- The top-level `auth` is shared: in the resolved view, every repo without an `auth` of its own gets a copy of
  `auth.https` if its origin is `http(s)://`, otherwise of `auth.ssh` (when given). A repo's own `auth` always replaces
  it whole, the two are never merged.
- `repoEnv` lists the env vars that the doup config of each repo may [reference](#env-var-references), as anyone who can
  commit to a repo can write its config, while the bot's env may hold every repo's secrets. It defaults to none.
  `allowAny` allows every var, accepting that risk. Use `allowsRepoEnv(name)` to check it. Prefer [`secrets`](#secrets)
  for anything sensitive.
- `secrets` are described [below](#secrets). Their names are camelCase (`[a-z][a-zA-Z0-9]*`), eg: `githubToken`, set
  from the env as `DOUP_BOT_SECRETS__GITHUB_TOKEN__VALUE`.
- `network.deny` is added to the `deny` list of every plugin of every repo, eg: to keep plugins away from a cloud
  metadata endpoint.
- `proxy.cache` configures the proxy's response cache, shared by every plugin, & is shaped like `@doup/plugin-client`'s
  `ProxyCacheOptions`. `false` turns it off.
- SSH keys must be OpenSSH private keys (`-----BEGIN OPENSSH PRIVATE KEY-----`) without a passphrase.
- A relative `keyPath` (from the file or the env) is looked for next to the config file first, then in the current dir.
  With no config file, or from `fromJson`/`fromYaml`/`fromEnv`, only the current dir is used. A key found in neither
  fails with `sshKeyNotFound`, listing where it looked.
- After loading, the `key` of an `SshAuth` is always set, with `keyPath` also set, exactly as written, if that is where
  it came from. (Other than in the literal view, when the key or its path references an env var.)
- Every `concurrency` limit must be 1 or more. As env values are strings, a string of digits is also accepted, eg:
  `DOUP_BOT_CONCURRENCY__REPOS=1`. Booleans likewise accept `"true"` & `"false"`.

## The repo config

```yaml
$schema: https://raw.githubusercontent.com/brad-jones/doup-bun/refs/heads/master/schemas/repo.schema.json
with: # optional, shared by every plugin
  githubApiUrl: ${env:GITHUB_API_URL:-https://api.github.com}
platform:
  use: github@^0.1 # ghcr.io/brad-jones/doup-bun/platform-github, the highest 0.1.x tag
  with:
    githubRepository: owner/repo
    githubToken: ${secret:githubToken}
ecosystems:
  - use: bun # ghcr.io/brad-jones/doup-bun/ecosystem-bun:latest
  - use: ghcr.io/acme/doup-npm:1.2.3
    network:
      allow: [registry.npmjs.org]
  - use: ghcr.io/acme/doup-cargo@sha256:91ab6f3239a5b525b7d3ddca670f4cdabc0863ad1258041845774ee1b35c7425
    network: false
```

Exactly one `platform` and at least one ecosystem must be given. Each plugin is a `DoupRepoPlugin`:

- `use` is the plugin's docker image, parsed by `reference()` (`parseImageRef`) into an `ImageRef`:
  - A name without a `/` is the short name of an official plugin: `bun` is `ghcr.io/brad-jones/doup-bun/ecosystem-bun`
    as an ecosystem, `github` is `ghcr.io/brad-jones/doup-bun/platform-github` as the platform. Anything else is an
    image reference, eg: `ghcr.io/acme/doup-npm`, `localhost:5000/doup-npm`.
  - `:<tag>` is that exact tag, `latest` when there is no tag, range or digest.
  - `@<version>` (eg: `@1.2.3`) is the same as `:<version>`, as is `@<tag>` when it isn't a range, eg: `@latest`.
  - `@<range>` is an npm semver range, eg: `@^0.1`, `@~1.2.3`, `@1.x` or `@>=1 <2`. Only these are resolved, to the
    highest tag that is an exact version in range (`highestMatchingTag`), by `doup lock`.
  - `@sha256:<hex>`, optionally after a tag, is already pinned, so it isn't locked.
- `with` is an optional, untyped object handed to the plugin. The plugin validates it itself. Its strings may reference
  the bot config's secrets as `${secret:NAME}`, see [secrets](#secrets).
- The top-level `with` is shared by every plugin: in the resolved view it is merged into the `with` of the platform &
  every ecosystem. The merge is shallow, a plugin's own key replaces the shared one whole, even when both are objects.
  Plugins ignore keys they don't know, so a value needed by several plugins can be given once.
- `network` is the plugin's network access, which it only ever gets through doup's proxy. `allow` defaults to every
  public destination, `deny` always wins over it & has the bot config's `network.deny` added to it, and `cache` (whether
  the proxy's cache may answer the plugin's requests) defaults to true. `false` gives the plugin no network at all.
  Rules are hosts (`example.com`, `*.example.com`), IP addresses & CIDR ranges, each optionally with a port, as
  `@doup/proxy` takes them.
- `name()` is a short, version independent name: the short name of an official plugin (`bun@^1` → `bun`), or any other
  image's repository without its registry, with `/` as `-` (`ghcr.io/acme/doup-npm` → `acme-doup-npm`). It identifies
  the plugin's update branches.

## Secrets

Plugins are given placeholders instead of secrets, which `@doup/proxy` swaps for the real value only in the headers of
requests to the secret's hosts, blocking requests that carry a placeholder anywhere else. So that anyone who can commit
to a repo can't send a secret elsewhere, secrets & their hosts are only ever defined by the bot config:

```yaml
# doupbot.yaml
secrets:
  githubToken:
    value: ${env:GITHUB_TOKEN} # or `oidc`, for a short lived credential the proxy mints
    hosts: [api.github.com]
```

A repo config then references one in a plugin's `with`:

```yaml
# doup.yaml
platform:
  use: github
  with:
    githubToken: ${secret:githubToken}
    header: Bearer ${secret:githubToken} # anywhere in a string
    literal: $${secret:githubToken} # a literal `${secret:githubToken}`
```

- A secret is either a `value` or an `oidc` credential (`azure`, `jfrog`, `aws`, `cloudsmith` or `gcp`, the same as
  `@doup/proxy`'s `OidcCredential`), with the `hosts` it may be sent to, which must not be empty.
- `${secret:...}` references are kept in both views of the repo config, & are only replaced by `resolvePlugin`, with
  fresh placeholders every time. Every reference to the same secret gets the same placeholder.
- `resolvePlugin` returns the secrets a plugin references as `@doup/proxy` `SessionSecret`s (their `name` is the
  secret's name), for the proxy's session. A secret the bot config doesn't have fails with `unknownSecret`, naming the
  plugin & the JSON pointer of the reference, & a plugin with `network: false` that references any fails with
  `secretsNeedNetwork`.
- `${env:...}` references are resolved first, but a `${secret:` in the value of an env var is escaped as it is inserted,
  so an env var's value is never read as a secret reference.
- `${secret:` has no special meaning in the bot config.

## Resolving a plugin

`resolvePlugin(plugin, { bot, lock, allowUnlockedTags })` turns a plugin of the resolved view of a repo config into a
`ResolvedPlugin`, everything needed to run it:

| Field     | Is                                                                                                                               |
| --------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `role`    | `platform` or `ecosystem`.                                                                                                       |
| `name`    | See `DoupRepoPlugin.name()`.                                                                                                     |
| `image`   | Pinned to a digest, eg: `ghcr.io/brad-jones/doup-bun/ecosystem-bun:0.1.3@sha256:...`. Fails with `notLocked` if it isn't locked. |
| `with`    | The merged `with`, its `${secret:...}` references replaced by placeholders.                                                      |
| `secrets` | The `SessionSecret`s for the proxy, see [secrets](#secrets).                                                                     |
| `network` | `{ allow, deny, cache }` with the defaults applied & the bot's `network.deny` added, or `null` for no network.                   |

`allowUnlockedTags: true` runs an exact tag that isn't locked by its tag rather than failing, for local development, eg:
with an image that was only ever built locally & so has no digest. A range can never be run without the lock.

## The lock file

`DoupLockFile` is `doup.lock`, written by `doup lock` next to the repo config (`DoupRepoConfigFile.lockPath()`) and
meant to be committed. `doup update` only ever runs the exact images it pins:

```toml
# This file is automatically generated by `doup lock`.
# It is not intended for manual editing.
version = 1

[[images]]
name = "ghcr.io/brad-jones/doup-bun/ecosystem-bun"

[[images.versions]]
requirement = "^0.1"
tag = "0.1.3"
digest = "sha256:91ab6f3239a5b525b7d3ddca670f4cdabc0863ad1258041845774ee1b35c7425"

[[images.versions]]
tag = "latest"
digest = "sha256:..."
```

- A range (`bun@^0.1`) is pinned to the tag it resolved to & its digest, its `requirement` is the range as written. An
  exact tag (`bun:0.1.0`, or `bun`, ie: `latest`) is pinned to its digest, with no `requirement`.
- `find(ref)` matches an entry by its image, & its exact tag or an equivalent range (`^0.1` & `^0.1.0` are the same), so
  editing a plugin's `use` makes its entry stale. `insert(ref, { tag, digest })` adds or replaces one.
- Images are kept sorted, so an unchanged lock serializes identically, & it's written atomically.
- `load` returns `null` for a missing file, & a `version` other than `1` fails with `unsupportedLockVersion`.

## Environment variables

Any value can be set or overridden with an env var named `<ENV_PREFIX>_<PATH>`. `<PATH>` is the value's path in the
config, upper-cased, with `__` between its segments and array indexes as numbers, as in .NET's configuration. Within a
segment, a single `_` separates the words of the camelCase key, eg: `KEY_PATH` is `keyPath`:

```sh
DOUP_BOT_AUTH__HTTPS__PASS=ghp_...                           # auth.https.pass, shared by every https repo
DOUP_BOT_REPOS__0__ORIGIN=https://github.com/owner/repo.git  # repos[0].origin
DOUP_BOT_REPOS__0__AUTH__KEY_PATH=./id_ed25519               # repos[0].auth.keyPath
DOUP_BOT_SECRETS__GITHUB_TOKEN__VALUE='${env:GITHUB_TOKEN}'  # secrets.githubToken.value
DOUP_BOT_SECRETS__GITHUB_TOKEN__HOSTS__0=api.github.com      # secrets.githubToken.hosts[0]
DOUP_BOT_PROXY__CACHE=false                                  # proxy.cache
DOUP_REPO_PLATFORM__USE=github@^1                            # platform.use
DOUP_REPO_WITH__GITHUB_TOKEN='${secret:githubToken}'        # with.githubToken, shared by every plugin
DOUP_REPO_ECOSYSTEMS__0__NETWORK__ALLOW__0=registry.npmjs.org # ecosystems[0].network.allow[0]
```

- A segment is lowercased & each single `_` starts a new word, at any depth. Only `__` goes a level deeper.
- Env values are merged over the file: objects by key and arrays by index, so a var can override one field of an
  existing item or add a new item.
- A segment that is empty, or starts or ends with `_`, fails with `invalidEnvVar`, eg: `DOUP_BOT__X`, `DOUP_BOT_X___Y`
  or `DOUP_BOT_X__`. The error names the var but never includes its value.
- Keys that aren't camelCase, eg: `some_key` or `URL` in a plugin's `with`, can't be set from the env.
- Values are always strings, so numeric & boolean settings (eg: `concurrency.repos`, `network.cache`) accept strings.
- The schemas reject keys they don't know (other than in `with` config), so a typo, or any other var that shares the
  prefix (eg: `DOUP_BOT_LOG`), fails validation rather than being ignored.

### Per-repo overrides

`load` and `fromEnv` take an optional `envScope` that is layered over the config's prefix. doup passes
`DoupRepoConfigFile.repoEnvPrefix(index)` (eg: `DOUP_REPO_0`) when loading the repo config of the bot's `repos[index]`,
so one repo can be configured differently from the rest:

```sh
DOUP_REPO_PLATFORM__USE=gitlab@^2   # every repo
DOUP_REPO_0_PLATFORM__USE=github@^1 # just repos[0], wins over the above
```

Like the prefix, the scope is followed by a single `_`. Vars that look like a scope (`DOUP_REPO_<n>_...`) are only ever
read as one, never as part of the `DOUP_REPO` layer, as no top-level key is a number.

## Env var references

String values may reference env vars, so a value can come from the env without its own `DOUP_*` var:

```yaml
with:
  apiUrl: ${env:GITHUB_API_URL:-https://api.github.com} # the default is used when unset or empty
  org: ${env:GITHUB_ORG} # GITHUB_ORG must be set
  note: costs $${env:CASH} # a literal `${env:CASH}`
```

- `${env:NAME}` is replaced by the value of `NAME`, which must match `[A-Za-z_][A-Za-z0-9_]*`. An unset var fails with
  `unsetEnvVar`, naming the var & the JSON pointer of the value, eg: `/with/org`.
- `${env:NAME:-default}` falls back to `default` when `NAME` is unset or empty, as in a POSIX shell. The default is
  taken literally & ends at the first `}`.
- `$${env:` gives a literal `${env:`. Anything else starting with `${` (eg: `${{ secrets.X }}`, `${FOO}`) is left as it
  is, while a malformed `${env:...}` fails with `invalidInterpolation`, which never includes the value.
- References may appear anywhere in a string, any number of times, and in values set by env vars too, eg:
  `DOUP_BOT_AUTH__HTTPS__PASS='${env:GITHUB_TOKEN}'`. They are resolved in one pass, so a var's value is never itself
  scanned for references. Only values are resolved, never keys.
- They are only resolved in the resolved view (`merged`, `fromEnv`). The literal view (`file`, `fromFile`, `fromJson`,
  `fromYaml`) keeps them as written, so saving a config never writes a secret into it.
- A repo's config in bot mode may only reference the vars its bot config's `repoEnv` allows, see `allowEnv`. The bot
  config, & a repo config in local mode, may reference any var.
- Because the literal view must still match the schema, references only work where the schema allows them: any free form
  string (every `with` value, `user`, `pass`, `keyPath`, a secret's `value` & `hosts`, the path of an `origin`), an SSH
  `key` & the OIDC fields. A plugin's `use` (pinned by `doup lock`), `concurrency`, `proxy`, the name of a secret & the
  scheme of an `origin` (which picks the kind of auth) must be written literally; use their `DOUP_*` env vars to set
  them from the env instead.

## Errors

Everything fails with a `ConfigError`. Narrow it on `kind`, then read the rest from `detail`:

```ts
try {
  await DoupRepoConfigFile.load();
} catch (error) {
  if (error instanceof ConfigError && error.is("unsetEnvVar")) console.log(error.detail.name, error.detail.pointer);
  else throw error;
}
```

Its message only describes its own step, eg: `invalid config file 'doup.yaml'`, with the underlying cause (a parse
error, the schema violation, ...) as its `cause`. A `schema` error names where the violation is, as a JSON pointer, but
never the offending value, which may be a secret.

## Adding a field

1. Add it to the schema in [`schemas/`](./schemas/), which is the source of truth for editors and for validation.
2. Add the matching field to the class, & convert it in `fromValue` & `toValue`.
3. If it needs checks the schema can't express, or to load something it refers to, do that in `[hydrate]`, leaving
   values that use `${env:...}` alone in the literal view. If it is a default for other values, apply it in
   `[applyDefaults]`.
4. Add tests, including that it round trips.

## Testing

```sh
bun test projects/doup-config
```
