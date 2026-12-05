import semver from "semver";
import { ConfigError } from "./errors.ts";

/** What a plugin is used for, which decides the image a short name refers to. */
export type PluginRole = "platform" | "ecosystem";

/** Where the official plugins are published, eg: `ghcr.io/brad-jones/doup-bun/ecosystem-bun`. */
export const OFFICIAL_REPOSITORY = "ghcr.io/brad-jones/doup-bun";

const COMPONENT = "[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*";
const LABEL = "[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?";
const HOST = `${LABEL}(?:\\.${LABEL})*(?::[0-9]+)?`;
const REPOSITORY = new RegExp(`^(?:${HOST}/)?${COMPONENT}(?:/${COMPONENT})*$`);
const SHORT_NAME = new RegExp(`^${COMPONENT}$`);
const TAG = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
const DIGEST = /^[a-z0-9]+(?:[+._-][a-z0-9]+)*:[a-fA-F0-9]{32,}$/;

/**
 * A plugin's `use`, parsed, see `parseImageRef`. `repository` is the image without its tag or digest, eg:
 * `ghcr.io/brad-jones/doup-bun/ecosystem-bun`, with any short name expanded.
 */
export type ImageRef =
  & {
    /** As written in the config. */
    use: string;
    repository: string;
    /** Whether it is one of the official plugins, published under `OFFICIAL_REPOSITORY`. */
    official: boolean;
  }
  & (
    /** An exact tag, eg: `:1.2.3`, `@1.2.3` or `:latest` (the default). Pinned to a digest by the lock file. */
    | { kind: "tag"; tag: string }
    /** An npm semver range, eg: `@^0.1`, resolved to the highest matching tag & digest by the lock file. */
    | { kind: "range"; range: string }
    /** Already pinned to a digest, eg: `@sha256:...` or `:1.2.3@sha256:...`, so it isn't locked. */
    | { kind: "digest"; tag: string | null; digest: string }
  );

/**
 * Parses a plugin's `use`:
 *
 * - A name without a `/` is the short name of an official plugin: `bun` is
 *   `ghcr.io/brad-jones/doup-bun/<role>-bun`. Anything else is an image reference, eg: `ghcr.io/acme/doup-npm`.
 * - `:<tag>` is that exact tag, `latest` when there is no tag, range or digest.
 * - `@<version>` (eg: `@1.2.3`) is the same as `:<version>`, as is `@<tag>` when it isn't a range, eg: `@latest`.
 * - `@<range>` is an npm semver range (only when it isn't an exact version), eg: `@^0.1`, `@~1.2.3` or `@1.x`.
 * - `@<algorithm>:<hex>` is a digest, optionally after a tag, eg: `:1.2.3@sha256:...`.
 *
 * Throws a `ConfigError` of kind `invalidPluginRef` when it is none of these.
 */
export function parseImageRef(use: string, role: PluginRole): ImageRef {
  const invalid = (reason: string) => new ConfigError({ kind: "invalidPluginRef", plugin: use, reason });

  const at = use.indexOf("@");
  let name = at === -1 ? use : use.slice(0, at);
  const suffix = at === -1 ? null : use.slice(at + 1);
  if (suffix?.includes("@")) throw invalid("it has more than one `@`");

  // A tag follows the last `:`, unless that's the port of a registry, ie: followed by a `/`.
  const colon = name.lastIndexOf(":");
  let tag: string | null = null;
  if (colon > name.lastIndexOf("/")) {
    tag = name.slice(colon + 1);
    name = name.slice(0, colon);
    if (!TAG.test(tag)) throw invalid(`'${tag}' is not a valid tag`);
  }

  if (!REPOSITORY.test(name)) throw invalid(`'${name}' is not a valid image name`);
  const short = SHORT_NAME.test(name);
  const repository = short ? `${OFFICIAL_REPOSITORY}/${role}-${name}` : name;
  const official = short || repository.startsWith(`${OFFICIAL_REPOSITORY}/`);
  const common = { use, repository, official };

  if (suffix === null) return { ...common, kind: "tag", tag: tag ?? "latest" };
  if (DIGEST.test(suffix)) return { ...common, kind: "digest", tag, digest: suffix };
  if (tag !== null) throw invalid("it has both a tag and a version");
  const text = suffix.trim();
  if (text === "") throw invalid("it has nothing after the `@`");
  if (semver.valid(text) === text && TAG.test(text)) return { ...common, kind: "tag", tag: text };
  if (semver.validRange(text) !== null) return { ...common, kind: "range", range: text };
  if (TAG.test(text)) return { ...common, kind: "tag", tag: text };
  throw invalid(`'${suffix}' is not a valid tag, version, npm semver range or digest`);
}

/**
 * A short, version independent name for a plugin, which identifies its update branches:
 *
 * - An official plugin gives just its ecosystem or platform, eg: `bun` for `bun@^1` or
 *   `ghcr.io/brad-jones/doup-bun/ecosystem-bun:1.2.3`.
 * - Any other image gives its repository without the registry, with `/` as `-`, eg: `acme-doup-npm` for
 *   `ghcr.io/acme/doup-npm`.
 */
export function pluginName(ref: ImageRef): string {
  if (ref.official) {
    const name = ref.repository.slice(OFFICIAL_REPOSITORY.length + 1);
    const short = name.replace(/^(?:ecosystem|platform)-/, "");
    if (short !== "" && !short.includes("/")) return short;
  }
  const [first, ...rest] = ref.repository.split("/");
  const isHost = rest.length > 0 && (first!.includes(".") || first!.includes(":") || first === "localhost");
  return (isHost ? rest : [first!, ...rest]).join("-");
}

/** The range, normalised, so that equivalent ranges compare equal, eg: `^0.1` & `>=0.1.0 <0.2.0-0`. */
export function normalizeRange(range: string): string | null {
  return semver.validRange(range);
}

/**
 * The highest of `tags` that satisfies `range`, for `doup lock` to resolve a range with. Only tags that are exact
 * semver versions (eg: `1.2.3`, not `v1.2.3` or `latest`) are considered.
 */
export function highestMatchingTag(range: string, tags: Iterable<string>): string | null {
  const versions = [...tags].filter((tag) => semver.valid(tag) === tag);
  return semver.maxSatisfying(versions, range);
}
