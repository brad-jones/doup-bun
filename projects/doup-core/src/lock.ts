/**
 * Locks the plugins of a repo's doup config into its `doup.lock`, see `lock`.
 *
 * ```ts
 * const report = await lock({ startDir: "." });
 * for (const plugin of report.plugins) console.log(plugin.status, plugin.plugin, plugin.tag, plugin.digest);
 * ```
 */
import { DoupLockFile, DoupRepoConfigFile, highestMatchingTag, type ImageRef, LOCK_FILE_NAME } from "@doup/config";
import { RegistryClient } from "@doup/registry";
import { dirname, join, resolve } from "node:path";
import { log } from "./log.ts";

const lockLog = log.getChild("lock");

export type LockErrorDetail =
  | { kind: "noConfig"; dir: string }
  | { kind: "config" }
  | { kind: "noMatchingTag"; plugin: string; range: string }
  | { kind: "plugin"; plugin: string };

/** Why a repo's plugins could not be locked. */
export class LockError extends Error {
  readonly detail: LockErrorDetail;

  constructor(detail: LockErrorDetail, options?: ErrorOptions) {
    super(describe(detail), options);
    this.name = "LockError";
    this.detail = detail;
  }

  get kind(): LockErrorDetail["kind"] {
    return this.detail.kind;
  }

  is<K extends LockErrorDetail["kind"]>(
    kind: K,
  ): this is LockError & { detail: Extract<LockErrorDetail, { kind: K }> } {
    return this.detail.kind === kind;
  }
}

function describe(detail: LockErrorDetail): string {
  switch (detail.kind) {
    case "noConfig":
      return `no doup config file found in '${detail.dir}' or its parents`;
    case "config":
      return "failed to load the doup config";
    case "noMatchingTag":
      return `no tag of plugin '${detail.plugin}' is a version matching '${detail.range}'`;
    case "plugin":
      return `failed to lock plugin '${detail.plugin}'`;
  }
}

/** Whether a plugin's entry in the lock file is new: `kept` when it was already locked & still exists. */
export type LockStatus = "kept" | "added";

/** A plugin & what it's locked to. */
export interface LockedPlugin {
  /** The plugin's `use`, as written in the config. */
  plugin: string;
  /** The image's repository, eg: `ghcr.io/brad-jones/doup-bun/ecosystem-bun`. */
  image: string;
  tag: string;
  digest: string;
  status: LockStatus;
}

/** What `lock` did. */
export interface LockReport {
  /** Where the lock file is. */
  lockFile: string;
  /** Every plugin that is locked, in config order. Plugins already pinned to a digest in their `use` never are. */
  plugins: LockedPlugin[];
  /** Entries no plugin uses anymore, so were removed, as `<image>:<tag>`. */
  removed: string[];
  /** Whether the lock file was written, it's left alone when nothing changed. */
  written: boolean;
}

/** What `lock` needs of a registry, see `RegistryClient`. */
export type ImageRegistry = Pick<RegistryClient, "listTags" | "resolveDigest" | "hasManifest">;

export interface LockOptions {
  /** Where to look for the doup config (& its parents, up to the repo's root), defaults to the current dir. */
  startDir?: string;
  /** Defaults to a `RegistryClient` with the docker config's credentials. */
  registry?: ImageRegistry;
}

/**
 * Locks every plugin of the doup config found in `startDir` or its parents, writing `doup.lock` next to it.
 *
 * Plugins already locked keep what they're locked to (as long as the registry still has it), the rest are resolved:
 * a range to the highest tag that is a version in range, & a tag to its current digest. Plugins whose `use` has a
 * digest aren't locked, & entries no plugin uses anymore are removed. Env overrides are ignored, as the lock is for the
 * file. The lock file is only written when it changed.
 *
 * Fails with a `LockError`: `noConfig` without a config, `config` when it, or the lock file, can't be loaded,
 * `noMatchingTag` when no tag matches a range or `plugin` when the registry fails (its `cause` a `RegistryError`).
 */
export async function lock(options: LockOptions = {}): Promise<LockReport> {
  const dir = resolve(options.startDir ?? ".");
  const registry = options.registry ?? new RegistryClient();
  const configError = (cause: unknown) => new LockError({ kind: "config" }, { cause });

  const configFile = await DoupRepoConfigFile.locateFile(dir).catch((cause) => Promise.reject(configError(cause)));
  if (configFile === null) throw new LockError({ kind: "noConfig", dir });
  const config = await DoupRepoConfigFile.fromFile(configFile).catch((cause) => Promise.reject(configError(cause)));
  const lockFile = config.lockPath() ?? join(dirname(configFile), LOCK_FILE_NAME);
  const existing = await DoupLockFile.load(lockFile).catch((cause) => Promise.reject(configError(cause)));
  const previous = existing ?? new DoupLockFile();

  // A ref used by several plugins is resolved once.
  const resolving = new Map<string, Promise<{ tag: string; digest: string; status: LockStatus }>>();
  const pinned = config.plugins().flatMap((plugin) => {
    const ref = plugin.reference();
    if (ref.kind === "digest") return [];
    const key = `${ref.repository} ${ref.kind === "tag" ? ref.tag : ref.range}`;
    let resolved = resolving.get(key);
    if (resolved === undefined) {
      resolved = resolveRef(registry, previous, ref).catch((cause) =>
        Promise.reject(
          cause instanceof LockError ? cause : new LockError({ kind: "plugin", plugin: ref.use }, { cause }),
        )
      );
      resolving.set(key, resolved);
    }
    return [{ ref, resolved }];
  });
  const results = await Promise.all(pinned.map(({ resolved }) => resolved));

  const updated = new DoupLockFile();
  const plugins = pinned.map(({ ref }, index): LockedPlugin => {
    const { tag, digest, status } = results[index]!;
    updated.insert(ref, { tag, digest });
    lockLog.debug("{status} {plugin}: {image}:{tag}@{digest}", {
      status,
      plugin: ref.use,
      image: ref.repository,
      tag,
      digest,
    });
    return { plugin: ref.use, image: ref.repository, tag, digest, status };
  });

  const removed = previous.images.flatMap(({ name, versions }) =>
    versions.filter((locked) => {
      const ref: ImageRef = locked.requirement === null
        ? { use: name, repository: name, official: false, kind: "tag", tag: locked.tag }
        : { use: name, repository: name, official: false, kind: "range", range: locked.requirement };
      const kept = updated.find(ref);
      return kept === null || kept.tag !== locked.tag || kept.digest !== locked.digest;
    }).map(({ tag }) => `${name}:${tag}`)
  );

  const written = existing === null ? !updated.isEmpty() : existing.toToml() !== updated.toToml();
  if (written) {
    await updated.write(lockFile).catch((cause) => Promise.reject(configError(cause)));
    lockLog.info("wrote {path}", { path: lockFile });
  }
  return { lockFile, plugins, removed, written };
}

/** What `ref` is locked to: what it already was, if the registry still has it, else what it resolves to now. */
async function resolveRef(
  registry: ImageRegistry,
  previous: DoupLockFile,
  ref: Extract<ImageRef, { kind: "tag" | "range" }>,
): Promise<{ tag: string; digest: string; status: LockStatus }> {
  const locked = previous.find(ref);
  if (locked !== null && await registry.hasManifest(ref.repository, locked.digest)) {
    return { tag: locked.tag, digest: locked.digest, status: "kept" };
  }
  let tag: string;
  if (ref.kind === "tag") tag = ref.tag;
  else {
    const matching = highestMatchingTag(ref.range, await registry.listTags(ref.repository));
    if (matching === null) throw new LockError({ kind: "noMatchingTag", plugin: ref.use, range: ref.range });
    tag = matching;
  }
  return { tag, digest: await registry.resolveDigest(ref.repository, tag), status: "added" };
}
