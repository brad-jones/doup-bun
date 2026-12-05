import {
  type Dependency,
  ErrorCode,
  HostErrorCode,
  type RunExit,
  type RunOutput,
  type RunRequest,
} from "@doup/plugin-ecosystem";
import { readFile, rm, stat } from "node:fs/promises";
import { join, posix } from "node:path";
import semver, { type SemVer } from "semver";
import { dirOf, projectDirOf } from "./discover.ts";
import { fail, withContext } from "./errors.ts";
import { BINARY_LOCK, lockedEntry, parseLock, TEXT_LOCK } from "./lockfile.ts";
import { parseTarget } from "./lookup.ts";
import { declarations, declaredValue, readManifest, setValue, writeManifest } from "./manifest.ts";
import { allows, bump, widen } from "./range.ts";
import { Registries, registryKey } from "./registry.ts";

/** Where the host mounts the workspace in the containers the plugin runs. */
const CONTAINER_WORKSPACE = "/workspace";

/**
 * Bun's cache lives in `/container-cache`, which outlives a run, so packages are only downloaded once. `HOME` is there
 * too, as the workspace's owner, who the container runs as, may have no home in the image.
 */
const CACHE_ENV: [string, string][] = [
  ["BUN_INSTALL_CACHE_DIR", "/container-cache/bun/install-cache"],
  ["HOME", "/container-cache/bun/home"],
];

export interface ApplyContext {
  /** The workspace, as the plugin sees it. */
  root: string;
  env: Record<string, string | undefined>;
  /** Overrides the image `bun` is run in. */
  bunImage: string | null;
  /** Runs a container, ie: `host.run`. */
  run: (request: RunRequest) => Promise<RunOutput>;
}

/**
 * Updates every occurrence of `dependency` to `to`. The manifests are bumped here, keeping their formatting, then each
 * lockfile is re-resolved by real bun, run in a container by the host, rather than replicating bun's resolver.
 */
export async function apply(ctx: ApplyContext, dependency: Dependency, to: string): Promise<void> {
  const target = parseTarget(dependency.name, to);

  const manifests = new Map(dependency.occurrences.map((o) => [o.manifestPath, projectDirOf(o)]));
  for (const [path, projectDir] of manifests) {
    await withContext(`failed to update ${path}`, () => updateManifest(ctx, dependency, path, projectDir, target));
  }

  const locks = new Set(dependency.occurrences.flatMap((o) => o.lockPath ?? []));
  for (const lockPath of locks) {
    await withContext(`failed to update ${lockPath}`, () => updateLock(ctx, dependency, lockPath, target));
  }
}

/** The declarations of `dependency` in the manifest at `path`, from the registry it is installed from. */
async function declarationsOf(ctx: ApplyContext, dependency: Dependency, path: string, projectDir: string) {
  const manifest = await readManifest(ctx.root, path);
  const registries = await Registries.load(ctx.root, projectDir, ctx.env);
  const matching = declarations(manifest).filter((d) =>
    d.name === dependency.name && registryKey(registries.registryFor(d.name).url) === dependency.registry
  );
  return { manifest, declarations: matching };
}

async function updateManifest(
  ctx: ApplyContext,
  dependency: Dependency,
  path: string,
  projectDir: string,
  target: SemVer,
): Promise<void> {
  const { manifest, declarations } = await declarationsOf(ctx, dependency, path, projectDir);
  let text = manifest.text;
  for (const declaration of declarations) {
    const range = declaration.kind === "peerDependencies"
      ? widen(declaration.range, target)
      : bump(declaration.range, target);
    if (range !== declaration.range) text = setValue(text, declaration.path, declaredValue(declaration, range));
  }
  if (text !== manifest.text) await writeManifest(ctx.root, path, text);
}

async function updateLock(ctx: ApplyContext, dependency: Dependency, lockPath: string, target: SemVer) {
  const dir = dirOf(lockPath);
  const textLock = posix.join(dir, TEXT_LOCK);
  const binaryLock = posix.join(dir, BINARY_LOCK);
  const image = await bunImage(ctx, dir);
  const registries = await Registries.load(ctx.root, dir, ctx.env);
  const install = async () => {
    // A bun.lockb is migrated to a bun.lock, which bun removes the bun.lockb for.
    const migrate = !await exists(ctx.root, textLock);
    await bun(ctx, image, dir, registries, [
      "install",
      "--lockfile-only",
      "--ignore-scripts",
      ...(migrate ? ["--save-text-lockfile"] : []),
    ]);
  };

  // Re-resolves just enough of the lockfile to satisfy the bumped manifests.
  await install();

  // A range that already allowed `to` wasn't changed by the bump, so its locked version is still older than `to`.
  // `bun update <name>` moves just that package, everywhere it is locked, to the newest version the ranges allow.
  const lock = parseLock(textLock, await read(ctx.root, textLock));
  const manifestPaths = new Set(
    dependency.occurrences.filter((o) => o.lockPath === lockPath).map((o) => o.manifestPath),
  );
  // By alias, which is what bun knows a dependency by, eg: `foo` for `"foo": "npm:bar@^1"`.
  const stale = new Set<string>();
  for (const manifestPath of manifestPaths) {
    const workspaceDir = posix.relative(dir, dirOf(manifestPath));
    for (const declaration of (await declarationsOf(ctx, dependency, manifestPath, dir)).declarations) {
      const entry = lockedEntry(lock, workspaceDir, declaration.alias, declaration.name);
      if (entry && semver.lt(entry.version, target) && allows(declaration.range, target)) {
        stale.add(declaration.alias);
      }
    }
  }
  if (stale.size > 0) {
    // bun update also rewrites (& reformats) the project's package.json, which has already been bumped as wanted.
    const manifests = new Map<string, string>();
    for (const path of [posix.join(dir, "package.json"), ...manifestPaths]) {
      if (await exists(ctx.root, path)) manifests.set(path, await read(ctx.root, path));
    }
    await bun(ctx, image, dir, registries, ["update", ...stale, "--lockfile-only", "--ignore-scripts"]);
    let restored = false;
    for (const [path, text] of manifests) {
      if (await read(ctx.root, path) === text) continue;
      await write(ctx.root, path, text);
      restored = true;
    }
    // Brings the lockfile's copy of the manifests back in line, keeping the versions bun update locked.
    if (restored) await install();
  }

  if (await exists(ctx.root, binaryLock)) {
    await rm(join(ctx.root, binaryLock), { force: true }).catch((e) =>
      fail(ErrorCode.Io, `failed to remove ${binaryLock}`, e instanceof Error ? e.message : String(e))
    );
  }
}

/** The oldest Bun with `install --lockfile-only` & `--save-text-lockfile`, older pins are run with it instead. */
export const MIN_BUN = "1.1.43";

/**
 * The image `bun` is run in: the `bunImage` of the plugin's config, else the version of Bun the project asks for in
 * its `packageManager` or `.bun-version` (at least `MIN_BUN`), else the plugin's own.
 */
export async function bunImage(ctx: Pick<ApplyContext, "root" | "bunImage">, dir: string): Promise<string> {
  if (ctx.bunImage) return ctx.bunImage;
  const pinned = await packageManagerVersion(ctx.root, dir) ?? await bunVersionFile(ctx.root, dir);
  const version = pinned === null ? Bun.version : semver.lt(pinned, MIN_BUN) ? MIN_BUN : pinned;
  return `docker.io/oven/bun:${version}`;
}

async function packageManagerVersion(root: string, dir: string): Promise<string | null> {
  const path = posix.join(dir, "package.json");
  if (!await exists(root, path)) return null;
  const { packageManager } = (await readManifest(root, path)).json;
  const match = typeof packageManager === "string" ? /^bun@([^+]+)/.exec(packageManager) : null;
  return match ? semver.valid(match[1]!) : null;
}

async function bunVersionFile(root: string, dir: string): Promise<string | null> {
  const path = posix.join(dir, ".bun-version");
  if (!await exists(root, path)) return null;
  return semver.valid((await read(root, path)).trim().replace(/^bun-v|^v/, ""));
}

/** Runs `bun` with `args` in a container, in the project at `dir`. */
async function bun(ctx: ApplyContext, image: string, dir: string, registries: Registries, args: string[]) {
  const request: RunRequest = {
    image,
    entrypoint: "bun",
    command: args,
    env: [...CACHE_ENV, ...registries.forwardedEnv(ctx.env)],
    workingDir: dir === "" ? CONTAINER_WORKSPACE : `${CONTAINER_WORKSPACE}/${dir}`,
  };
  try {
    await ctx.run(request);
  } catch (e) {
    fail(ErrorCode.Container, `\`bun ${args.join(" ")}\` ${describeRunError(e)}`);
  }
}

/** Completes the sentence "`<command>` …" for an error of `host.run`. */
export function describeRunError(error: unknown): string {
  const { code, message, data } = error as { code?: unknown; message?: unknown; data?: unknown };
  switch (code) {
    case HostErrorCode.NotPermitted:
      return "is not permitted to run a container here";
    case HostErrorCode.InvalidRequest:
      return `is an invalid container request: ${message}`;
    case HostErrorCode.Runtime:
      return `could not be run: ${message}`;
    case HostErrorCode.Exited: {
      const exit = data as Partial<RunExit> | undefined;
      const stderr = exit?.stderr?.trim() ?? "";
      return `exited with code ${exit?.code ?? "unknown"}${stderr ? `: ${stderr}` : ""}`;
    }
    default:
      return `failed: ${error instanceof Error ? error.message : String(error)}`;
  }
}

async function exists(root: string, path: string): Promise<boolean> {
  try {
    await stat(join(root, path));
    return true;
  } catch {
    return false;
  }
}

async function read(root: string, path: string): Promise<string> {
  try {
    return await readFile(join(root, path), "utf8");
  } catch (e) {
    return fail(ErrorCode.Io, `failed to read ${path}`, e instanceof Error ? e.message : String(e));
  }
}

async function write(root: string, path: string, text: string): Promise<void> {
  try {
    await Bun.write(join(root, path), text);
  } catch (e) {
    fail(ErrorCode.Io, `failed to write ${path}`, e instanceof Error ? e.message : String(e));
  }
}
