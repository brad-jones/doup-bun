# @doup/registry

A minimal client for the [OCI distribution API](https://github.com/opencontainers/distribution-spec) (`/v2/`), enough
for `doup lock` to pin plugin images: list a repository's tags & resolve a tag to its digest. It authenticates like
docker does.

## Usage

```ts
import { RegistryClient } from "@doup/registry";

const client = new RegistryClient(); // credentials from the docker config, see below
const tags = await client.listTags("ghcr.io/brad-jones/doup-bun/ecosystem-bun"); // every page of them
const digest = await client.resolveDigest("alpine", "3.20"); // "sha256:..."
const exists = await client.hasManifest("alpine", digest); // true
```

- A repository is an image reference without a tag or digest. It's split like docker does (`parseRepository`): the first
  component is the registry when it has a `.` or `:`, or is `localhost`, otherwise it's Docker Hub, where single
  component names are in `library/` (`alpine` is `docker.io/library/alpine`, served from `registry-1.docker.io`).
- `resolveDigest` asks for every kind of manifest (OCI & docker, image indexes & single images), so for a multi-platform
  image it's the digest of its index, the one docker pins `image@digest` to. A registry that doesn't send
  `Docker-Content-Digest` gets the manifest hashed instead.
- Registries on the loopback interface (`localhost`, `127.0.0.0/8`, `::1`) are spoken to over plain HTTP, like docker,
  see `plainHttp`.

## Authentication

Every request is made anonymously first. When the registry asks (a `401` with `WWW-Authenticate`), it is answered with
the credentials found for the registry:

- `Bearer`: a token is fetched from the challenge's `realm` for the repository's `pull` scope, with the credentials as
  basic auth (or anonymously without), or for an identity token, with an OAuth2 refresh token grant. Tokens are cached
  per registry & scope, for as long as the client lives.
- `Basic`: the credentials are sent as basic auth.

Credentials come from `options.credentials`, a `(registry) => Promise<Credentials | null>`, defaulting to
`dockerConfigCredentials()`: the docker config (`$DOCKER_CONFIG/config.json`, or `~/.docker/config.json`), as `docker
login` stores them, looked up like docker does:

1. `credHelpers[registry]`, then `credsStore`: runs `docker-credential-<helper> get`. A helper that has none is fine.
2. `auths[registry]`: its `identitytoken`, `username` & `password`, or base64 `auth`.

Docker Hub is found under any of its names, including the legacy `https://index.docker.io/v1/`.

## Errors

Everything fails with a `RegistryError`, narrowed on `kind`: `invalidRepository`, `unauthorized`, `notFound`, `http`,
`network`, `invalidResponse` or `credentials`, with the rest in `detail`. ghcr.io answers `unauthorized`, rather than
`notFound`, for a repository that doesn't exist or isn't public.

## Testing

```sh
bun test projects/doup-registry                # against a fake registry, served by Bun
DOUP_E2E=1 bun test projects/doup-registry     # & against Docker Hub & ghcr.io, anonymously
```
