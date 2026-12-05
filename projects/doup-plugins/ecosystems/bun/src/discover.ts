import { type Dependency, ErrorCode, type Occurrence } from "@doup/plugin-ecosystem";
import { readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { fail } from "./errors.ts";
import { BINARY_LOCK, type BunLock, lockedEntry, parseLock, TEXT_LOCK } from "./lockfile.ts";
import { installed } from "./lookup.ts";
import { declarations, type Manifest, packageName, readManifest, workspacePatterns } from "./manifest.ts";
import { Registries, registryKey } from "./registry.ts";
import { walk } from "./walk.ts";

/** The lockfiles of other package managers, whose projects belong to another ecosystem. */
const OTHER_LOCKS = ["package-lock.json", "npm-shrinkwrap.json", "yarn.lock", "pnpm-lock.yaml"];

/** The dir of a relative path, `""` being the workspace root. */
export function dirOf(path: string): string {
  const dir = posix.dirname(path);
  return dir === "." ? "" : dir;
}

/** The dir whose `.npmrc` & `bunfig.toml` apply to an occurrence: its lockfile's, or else its manifest's. */
export function projectDirOf(occurrence: Occurrence): string {
  return dirOf(occurrence.lockPath ?? occurrence.manifestPath);
}

/** Whether the dir `rel`, relative to a project's root, is one of the project's `workspaces`. */
function isWorkspace(rel: string, patterns: string[]): boolean {
  if (rel === "") return true;
  const matches = (pattern: string) => new Bun.Glob(pattern.replace(/^\.\//, "").replace(/\/$/, "")).match(rel);
  const included = patterns.filter((p) => !p.startsWith("!"));
  const excluded = patterns.filter((p) => p.startsWith("!")).map((p) => p.slice(1));
  return included.some(matches) && !excluded.some(matches);
}

interface Located {
  manifest: Manifest;
  /** The Bun lockfile of its project, null when it is in none or its project has no lockfile yet. */
  lockPath: string | null;
  /** Its dir relative to the lockfile's, `""` being the project's root. */
  workspaceDir: string;
  /** The dir of the project it belongs to, see `projectDirOf`. */
  projectDir: string;
}

/**
 * Finds every `package.json` beneath `root` that belongs to Bun & the lockfile of each. A manifest belongs to the
 * project of the closest lockfile above it, as long as it is the project's root or one of its `workspaces`. Projects
 * locked by npm, yarn or pnpm are left to their own ecosystems.
 */
async function locate(root: string): Promise<Located[]> {
  const files = await walk(root);
  const locks = new Map<string, string | null>();
  for (const file of files) {
    const name = posix.basename(file);
    const dir = dirOf(file);
    // Sorted, a dir's bun.lock comes before its bun.lockb, which come before any other lockfile.
    if (name === TEXT_LOCK || (name === BINARY_LOCK && !locks.has(dir))) locks.set(dir, file);
    else if (OTHER_LOCKS.includes(name) && !locks.has(dir)) locks.set(dir, null);
  }

  const manifests = new Map<string, Manifest>();
  for (const file of files.filter((f) => posix.basename(f) === "package.json")) {
    manifests.set(file, await readManifest(root, file));
  }

  const located: Located[] = [];
  for (const [path, manifest] of manifests) {
    const dir = dirOf(path);
    let projectDir: string | null = dir;
    while (projectDir !== null && !locks.has(projectDir)) projectDir = projectDir === "" ? null : dirOf(projectDir);

    if (projectDir === null) {
      located.push({ manifest, lockPath: null, workspaceDir: "", projectDir: dir });
      continue;
    }
    const lockPath = locks.get(projectDir)!;
    if (lockPath === null) continue;

    const rel = posix.relative(projectDir, dir);
    const projectRoot = manifests.get(posix.join(projectDir, "package.json"));
    if (projectRoot && isWorkspace(rel, workspacePatterns(projectRoot))) {
      located.push({ manifest, lockPath, workspaceDir: rel, projectDir });
    } else {
      located.push({ manifest, lockPath: null, workspaceDir: "", projectDir: dir });
    }
  }
  return located;
}

/** Discovers every registry dependency declared by the `package.json` files beneath `root`. */
export async function discover(root: string, env: Record<string, string | undefined>): Promise<Dependency[]> {
  const located = await locate(root);

  // The packages of a project, which its manifests depend on locally rather than from a registry.
  const local = new Map<string, Set<string>>();
  for (const { manifest, lockPath } of located) {
    const key = lockPath ?? manifest.path;
    const names = local.get(key) ?? new Set();
    const name = packageName(manifest);
    if (name) names.add(name);
    local.set(key, names);
  }

  const registries = new Map<string, Promise<Registries>>();
  const locks = new Map<string, Promise<BunLock | null>>();
  const byKey = new Map<string, { name: string; registry: string | null; occurrences: Occurrence[] }>();

  for (const { manifest, lockPath, workspaceDir, projectDir } of located) {
    const config = await cached(registries, projectDir, () => Registries.load(root, projectDir, env));
    const lock = lockPath === null ? null : await cached(locks, lockPath, () => readLock(root, lockPath));
    const localNames = local.get(lockPath ?? manifest.path)!;

    for (const declaration of declarations(manifest)) {
      if (localNames.has(declaration.name)) continue;
      const registry = registryKey(config.registryFor(declaration.name).url);
      const entry = lock && lockedEntry(lock, workspaceDir, declaration.alias, declaration.name);
      const occurrence: Occurrence = {
        manifestPath: manifest.path,
        lockPath,
        currentVersion: declaration.range,
        lockedVersion: entry?.version ?? null,
      };

      const key = `${declaration.name}\0${registry ?? ""}`;
      const dependency = byKey.get(key) ?? { name: declaration.name, registry, occurrences: [] };
      byKey.set(key, dependency);
      const same = (o: Occurrence) =>
        o.manifestPath === occurrence.manifestPath && o.currentVersion === occurrence.currentVersion &&
        o.lockedVersion === occurrence.lockedVersion;
      if (!dependency.occurrences.some(same)) dependency.occurrences.push(occurrence);
    }
  }

  return [...byKey.values()]
    .sort((a, b) => a.name.localeCompare(b.name) || (a.registry ?? "").localeCompare(b.registry ?? ""))
    .map((dependency) => ({
      ...dependency,
      currentVersion: installed(dependency.name, dependency.occurrences)!.version,
    }));
}

function cached<T>(cache: Map<string, Promise<T>>, key: string, load: () => Promise<T>): Promise<T> {
  let value = cache.get(key);
  if (!value) cache.set(key, value = load());
  return value;
}

/** Reads a `bun.lock`, a `bun.lockb` can't be read so locks nothing as far as discover can tell. */
async function readLock(root: string, lockPath: string): Promise<BunLock | null> {
  if (posix.basename(lockPath) === BINARY_LOCK) return null;
  let text: string;
  try {
    text = await readFile(join(root, lockPath), "utf8");
  } catch (e) {
    return fail(ErrorCode.Io, `failed to read ${lockPath}`, e instanceof Error ? e.message : String(e));
  }
  return parseLock(lockPath, text);
}
