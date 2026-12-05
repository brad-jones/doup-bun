import type { Dependency } from "@doup/plugin-ecosystem";
import { createHash } from "node:crypto";
import { sanitizeRefName } from "./ref-name.ts";

/** Every branch doup creates starts with this prefix, any branch without it is never touched by doup. */
export const DOUP_BRANCH_PREFIX = "doup/";

/**
 * Segments longer than this many bytes are truncated, keeping well clear of the 255 byte filename limit most
 * filesystems impose on loose refs.
 */
const MAX_SEGMENT_LENGTH = 100;

/** Number of bytes of the SHA-256 digest kept, rendered as twice as many hex chars. */
const HASH_BYTES = 4;

/**
 * The branch a dependency update is pushed to: `doup/<plugin>/<next|latest>/<dependency>-<hash>`.
 *
 * - `<hash>` is a short SHA-256 of the dependency's identity: `plugin` (a short, version independent name for the
 *   plugin, so moving a wasm module or bumping a package version keeps the branch), the dependency's name and its
 *   registry. It alone keeps distinct dependencies on distinct branches.
 * - `<plugin>` & `<dependency>` are just for humans, sanitised with Git's own rules (lossy, which the hash makes
 *   safe) and with `/` replaced by `-`.
 * - Every branch is exactly this deep, as Git refuses a branch that is the prefix "directory" of another (eg:
 *   `doup/go/next/a/b` vs `doup/go/next/a/b/v2`).
 *
 * Set `latest` when updating to the latest (likely breaking) version rather than the next one, these get a branch of
 * their own.
 *
 * ```ts
 * updateBranch("cargo", { name: "serde", registry: null, ... }, true); // "doup/cargo/latest/serde-4ef397e7"
 * ```
 */
export function updateBranch(
  plugin: string,
  dependency: Pick<Dependency, "name" | "registry">,
  latest: boolean,
): string {
  const kind = latest ? "latest" : "next";
  const hash = identityHash(plugin, dependency.name, dependency.registry);
  return `${DOUP_BRANCH_PREFIX}${segment(plugin)}/${kind}/${segment(dependency.name)}-${hash}`;
}

/** Turns `value` into a single, nonempty, valid ref component. */
function segment(value: string): string {
  const sanitise = (value: string) => sanitizeRefName(value.replaceAll("/", "-"));
  const segment = sanitise(value);
  if (Buffer.byteLength(segment) <= MAX_SEGMENT_LENGTH) return segment;
  let truncated = "";
  for (const char of segment) {
    if (Buffer.byteLength(truncated + char) > MAX_SEGMENT_LENGTH) break;
    truncated += char;
  }
  // Again, as truncating may leave the segment ending in `.` or `.lock`.
  return sanitise(truncated);
}

/** A short, stable hash of a dependency's identity, the parts NUL separated so they can't run into each other. */
function identityHash(plugin: string, dependency: string, registry: string | null | undefined): string {
  const hash = createHash("sha256").update(plugin).update("\0").update(dependency);
  if (registry !== null && registry !== undefined) hash.update("\0").update(registry);
  return hash.digest().subarray(0, HASH_BYTES).toString("hex");
}
