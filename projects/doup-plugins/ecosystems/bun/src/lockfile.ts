import { ErrorCode } from "@doup/plugin-ecosystem";
import semver from "semver";
import { z } from "zod";
import { fail } from "./errors.ts";

/** The text lockfile, written by Bun 1.2 & newer. */
export const TEXT_LOCK = "bun.lock";

/** The binary lockfile of older Bun versions, which can't be read, so is migrated to `bun.lock` by `applyUpdates`. */
export const BINARY_LOCK = "bun.lockb";

const BunLock = z.object({
  workspaces: z.record(z.string(), z.object({ name: z.string().optional() }).loose()).default({}),
  packages: z.record(z.string(), z.array(z.unknown())).default({}),
});

export type BunLock = z.infer<typeof BunLock>;

/** A package of a `bun.lock`, by its key, eg: `ms` or `my-workspace/ms` when the workspace has its own copy. */
export interface LockEntry {
  key: string;
  version: string;
}

/** Parses the `bun.lock` at `path` (for errors) holding `text`. */
export function parseLock(path: string, text: string): BunLock {
  let value: unknown;
  try {
    value = Bun.JSONC.parse(text);
  } catch (e) {
    return fail(ErrorCode.InvalidWorkspace, `failed to parse ${path}`, e instanceof Error ? e.message : String(e));
  }
  const parsed = BunLock.safeParse(value);
  if (parsed.success) return parsed.data;
  return fail(
    ErrorCode.InvalidWorkspace,
    `failed to parse ${path}`,
    ...parsed.error.issues.map((i) => `${i.path.join(".") || "<root>"}: ${i.message}`),
  );
}

/**
 * The entry that the dependency `alias` of the workspace at `workspaceDir` (relative to the lockfile, `""` being the
 * root) is locked by, if it is `name` at a valid version. A workspace's own copy, keyed `<workspace name>/<alias>`,
 * wins over the hoisted one, keyed `<alias>`.
 */
export function lockedEntry(lock: BunLock, workspaceDir: string, alias: string, name: string): LockEntry | null {
  const workspace = workspaceDir === "" ? undefined : lock.workspaces[workspaceDir]?.name;
  const keys = workspace ? [`${workspace}/${alias}`, alias] : [alias];
  for (const key of keys) {
    const resolution = lock.packages[key]?.[0];
    if (typeof resolution !== "string") continue;
    const at = resolution.lastIndexOf("@");
    if (at <= 0 || resolution.slice(0, at) !== name) continue;
    const version = resolution.slice(at + 1);
    return semver.valid(version) === null ? null : { key, version };
  }
  return null;
}
