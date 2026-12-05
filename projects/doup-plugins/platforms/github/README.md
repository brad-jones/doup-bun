# @doup/platform-github

The doup platform plugin for GitHub (github.com & GitHub Enterprise Server). It opens, updates, closes & lists the pull
requests doup makes and inspects doup's update branches, implementing `PlatformPlugin` from
[`@doup/plugin-platform`](../../../doup-plugin-platform/). Every call to GitHub is made with
[octokit.js](https://github.com/octokit/octokit.js).

It is published as `ghcr.io/brad-jones/doup-bun/platform-github`, which a repo config refers to by its short name,
`github`.

## Configuration

Like every plugin, it is configured by its `with` in the repo's `doup.yaml`. Each key of `with` reaches the plugin as an
environment variable named after it in SCREAMING_SNAKE_CASE, eg: `githubToken` as `GITHUB_TOKEN`. Values must be
strings.

| `with` key         | Env var             | Required | Description                                                                                                                                                   |
| ------------------ | ------------------- | -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `githubRepository` | `GITHUB_REPOSITORY` | yes      | The repository pull requests are managed in, as `owner/name`, eg: `brad-jones/doup-bun`.                                                                      |
| `githubToken`      | `GITHUB_TOKEN`      | yes      | Authenticates requests to GitHub, whose GraphQL API rejects anonymous ones. Always reference a [secret](#the-token), never write a token here.                |
| `githubApiUrl`     | `GITHUB_API_URL`    | no       | The base URL of the REST API, defaults to `https://api.github.com`. For GitHub Enterprise Server use `https://<host>/api/v3`, GraphQL is then `/api/graphql`. |

A missing or invalid value doesn't stop the plugin, every call fails with `invalidConfig`, naming the env vars that are
wrong (never their values).

The keys are prefixed with `github` so that they can be given once in the repo config's top-level `with`, which every
plugin shares, without clashing with another plugin's keys.

### The token

The plugin never sees the token. The bot config defines it as a secret along with the hosts it may be sent to, and the
repo config references that secret. The plugin is given a placeholder (`doup_...`) in its place, which doup's proxy
swaps for the real token in the headers of requests to those hosts only. A request carrying the placeholder anywhere
else is blocked.

Likewise the plugin doesn't know it is behind the proxy: the plugin client points the container's `HTTPS_PROXY` at it &
trusts its CA through `NODE_EXTRA_CA_CERTS`, both of which Bun's `fetch`, & so octokit, honour.

The token needs these permissions on the repository:

| Permission    | Access       | For                                                                |
| ------------- | ------------ | ------------------------------------------------------------------ |
| Pull requests | Read & write | Opening, updating, commenting on, closing & listing pull requests. |
| Contents      | Read         | Listing & comparing doup's branches.                               |
| Metadata      | Read         | Always granted, finding the repository at all.                     |

A classic token needs the `repo` scope (`public_repo` for public repositories only).

## Example

The bot config (`doupbot.yaml`) defines the secret:

```yaml
secrets:
  githubToken:
    value: ${env:GITHUB_TOKEN}
    hosts: [api.github.com]
```

The repo config (`doup.yaml`) at the root of `brad-jones/doup-bun`:

```yaml
$schema: https://raw.githubusercontent.com/brad-jones/doup-bun/refs/heads/master/schemas/repo.schema.json
platform:
  use: github@^0.1
  with:
    githubRepository: brad-jones/doup-bun
    githubToken: ${secret:githubToken}
  network:
    allow: [api.github.com]
ecosystems:
  - use: bun
```

`network.allow` is optional, without it the plugin may reach any public destination, but the plugin only ever needs the
API's host.

### GitHub Enterprise Server

```yaml
# doupbot.yaml
repoEnv: [GITHUB_API_URL]
secrets:
  githubToken:
    value: ${env:GHES_TOKEN}
    hosts: [github.example.com]
```

```yaml
# doup.yaml
with: # shared by every plugin
  githubApiUrl: ${env:GITHUB_API_URL:-https://github.example.com/api/v3}
platform:
  use: github@^0.1
  with:
    githubRepository: acme/widgets
    githubToken: ${secret:githubToken}
  network:
    allow: [github.example.com]
ecosystems:
  - use: bun
```

## How it works

- doup's version & fingerprint are kept in hidden markers at the top of each pull request's body, eg: `<!--
  doup:version=1.2.3 -->`, so they survive a maintainer editing the title. Only the first marker of each kind counts, so
  marker-like text in release notes can't stand in for one. Bodies & comments longer than GitHub's 65,536 character
  limit are truncated, keeping the markers.
- Pull requests are created, updated & closed with the REST API. `closePr` posts its comment first & leaves the pull
  request open if that fails.
- Pull requests & branches are listed with the GraphQL API. Pull requests from forks are ignored. Closed (not merged)
  pull requests are looked up 25 branches per query.
- `inspectBranches` lists the branches under the prefix, then compares them to the default branch, 25 per query, paging
  through every commit to collect their authors. A branch deleted while it is inspected is left out, and one that can't
  be compared, or has a commit without an author email, has no comparison.
- octokit retries failed requests & waits out rate limits. Its log goes to stderr, as stdout is where the plugin speaks
  JSON-RPC.

## Development

```sh
bun test projects/doup-plugins/platforms/github # from the repo root
./projects/doup-plugins/platforms/github/build.ts # builds the image
```
