import { type DoupBotConfigFile, type DoupRepoPlugin, type ResolvedPlugin, resolvePlugin } from "@doup/config";
import {
  type Dependency,
  DoupProxy,
  EcosystemPluginClient,
  ErrorCode,
  MountPermission,
  PlatformPluginClient,
  type PluginContainerOptions,
  PluginError,
  type ProxyLogEntry,
  type PullRequestContent,
} from "@doup/plugin-client";
import { getLogger } from "@logtape/logtape";
import Docker from "dockerode";
import { randomBytes } from "node:crypto";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withToEnv } from "./env.ts";
import { log } from "./log.ts";
import type { Ecosystem, LoadContext, Platform, PluginLoader } from "./plugins.ts";

/** Where a plugin's workspace is mounted in its container. */
export const WORKSPACE_DIR = "/workspace";

/** Where an ecosystem plugin is given scratch space while applying an update, see `host.run`. */
export const INIT_DIR = "/container-init";

const proxyLog = getLogger(["doup", "proxy"]);

export interface ContainerPluginsOptions {
  /** The (resolved view of the) bot config: its `secrets`, `network.deny` & `proxy`. */
  bot: DoupBotConfigFile;
  /** Defaults to the daemon found through `DOCKER_HOST` or the standard socket. */
  docker?: Docker;
  /**
   * The proxy plugins reach the network through, which is left running once done. Defaults to starting one (with the
   * bot config's `proxy.cache`) the first time a plugin with network access is loaded, stopped by `dispose`.
   */
  proxy?: DoupProxy;
  /** The image of the proxy that is started, see `DoupProxyOptions.image`. */
  proxyImage?: string;
  /** Fetches an OIDC ID token for the proxy to exchange, see `DoupProxyOptions.idToken`. */
  idToken?: (audience: string) => Promise<string>;
  /** Runs plugins with an exact tag that isn't locked by that tag, see `ResolveOptions.allowUnlockedTags`. */
  allowUnlockedTags?: boolean;
}

/**
 * Loads plugins as docker containers, see `@doup/plugin-client`, every one of them behind a `DoupProxy` & configured by
 * env vars, see `withToEnv`.
 *
 * - The platform plugin runs in one container per repo, with nothing mounted.
 * - An ecosystem plugin runs in one container per repo, with the repo's clone mounted read-only at `/workspace`, for
 *   `discoverDeps`, `lookupVersions` & `fetchReleaseNotes`. Each `applyUpdates` runs in a fresh container of its own,
 *   with the update's worktree mounted read-write at `/workspace` & an empty `/container-init`, as the owner of the
 *   worktree. The containers it runs with `host.run` share one `/container-cache` for as long as the plugin is loaded.
 */
export class ContainerPlugins implements PluginLoader, AsyncDisposable {
  readonly #options: ContainerPluginsOptions;
  readonly #docker: Docker;
  #proxy: Promise<DoupProxy> | null = null;
  /** Every plugin loaded & not yet disposed of, so `dispose` can stop them all, eg: when a run is aborted. */
  readonly #live = new Set<AsyncDisposable>();
  /** Plugins being loaded, which `dispose` waits for, as their containers must be gone before the proxy's networks. */
  readonly #loading = new Set<Promise<unknown>>();
  #disposed = false;
  #disposing: Promise<void> | undefined;

  constructor(options: ContainerPluginsOptions) {
    this.#options = options;
    this.#docker = options.docker ?? new Docker();
    if (options.proxy) this.#proxy = Promise.resolve(options.proxy);
  }

  loadPlatform(plugin: DoupRepoPlugin, context: LoadContext): Promise<Platform> {
    return this.#load(async () => {
      const resolved = this.#resolve(plugin, context);
      const options = await this.#containerOptions(resolved);
      const client = await PlatformPluginClient.connect(options);
      return this.#track(client, async () => new ContainerPlatform(client, await this.#digest(resolved)));
    });
  }

  loadEcosystem(plugin: DoupRepoPlugin, context: LoadContext): Promise<Ecosystem> {
    return this.#load(async () => {
      const resolved = this.#resolve(plugin, context);
      const options = await this.#containerOptions(resolved);
      const client = await EcosystemPluginClient.connect({
        ...options,
        mounts: [{ hostPath: context.workspace, containerPath: WORKSPACE_DIR, permissions: MountPermission.ReadOnly }],
      });
      return this.#track(
        client,
        async () => new ContainerEcosystem(client, await this.#digest(resolved), options, this.#docker),
      );
    });
  }

  #load<T>(load: () => Promise<T>): Promise<T> {
    if (this.#disposed) return Promise.reject(new PluginError(ErrorCode.Other, ["the plugins have been disposed"]));
    const loading = load();
    this.#loading.add(loading);
    const done = () => void this.#loading.delete(loading);
    loading.then(done, done);
    return loading;
  }

  /** Wraps the plugin connected to by `client`, which is stopped should that fail or this have been disposed of. */
  async #track<T extends AsyncDisposable>(client: AsyncDisposable, wrap: () => Promise<T>): Promise<T> {
    let plugin: T;
    try {
      if (this.#disposed) throw new PluginError(ErrorCode.Other, ["the plugins have been disposed"]);
      plugin = await wrap();
    } catch (e) {
      await client[Symbol.asyncDispose]();
      throw e;
    }
    const dispose = plugin[Symbol.asyncDispose].bind(plugin);
    this.#live.add(plugin);
    // Once, however many times it's called, eg: by the repo that loaded it & by `dispose`.
    let disposed: Promise<void> | undefined;
    plugin[Symbol.asyncDispose] = () => {
      this.#live.delete(plugin);
      return disposed ??= Promise.resolve(dispose());
    };
    return plugin;
  }

  #resolve(plugin: DoupRepoPlugin, context: LoadContext): ResolvedPlugin {
    const { bot, allowUnlockedTags } = this.#options;
    return resolvePlugin(plugin, { bot, lock: context.lock, allowUnlockedTags });
  }

  async #containerOptions(resolved: ResolvedPlugin): Promise<PluginContainerOptions> {
    const options: PluginContainerOptions = {
      image: resolved.image,
      docker: this.#docker,
      env: withToEnv(resolved.with),
    };
    if (resolved.network === null) return options;
    return {
      ...options,
      network: { proxy: await this.#getProxy(), ...resolved.network },
      sessionSecrets: resolved.secrets,
    };
  }

  /** The digest the image is pinned to, or for an unlocked tag, the id of the image that was pulled. */
  async #digest(resolved: ResolvedPlugin): Promise<string> {
    const at = resolved.image.lastIndexOf("@");
    if (at !== -1) return resolved.image.slice(at + 1);
    const { Id } = await this.#docker.getImage(resolved.image).inspect();
    return Id;
  }

  #getProxy(): Promise<DoupProxy> {
    if (this.#disposed) return Promise.reject(new PluginError(ErrorCode.Other, ["the plugins have been disposed"]));
    return this.#proxy ??= (async () => {
      const { bot, proxyImage, idToken } = this.#options;
      log.debug("starting the proxy");
      const proxy = await DoupProxy.start({ docker: this.#docker, image: proxyImage, cache: bot.proxy.cache, idToken });
      proxy.onLog(logProxyRequest);
      log.info("started the proxy");
      return proxy;
    })().catch((e) => {
      // So a later repo may try again.
      this.#proxy = null;
      throw e;
    });
  }

  /**
   * Stops every plugin that's still running, failing any call in flight, & then the proxy, if it was started by this.
   * Nothing can be loaded once it has been called.
   */
  dispose(): Promise<void> {
    this.#disposed = true;
    return this.#disposing ??= (async () => {
      // A plugin that finishes loading now sees it's been disposed, so stops itself.
      await Promise.allSettled([...this.#loading]);
      await Promise.all([...this.#live].map((plugin) => plugin[Symbol.asyncDispose]()));
      const proxy = await this.#proxy?.catch(() => null);
      this.#proxy = null;
      if (proxy && proxy !== this.#options.proxy) await proxy.dispose();
    })();
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.dispose();
  }
}

function logProxyRequest(entry: ProxyLogEntry): void {
  const properties = { ...entry };
  const message = "{method} {url}: {decision} {status} ({cache}, {durationMs}ms)";
  if (entry.decision === "allowed") proxyLog.debug(message, properties);
  else proxyLog.warn(`${message}: {reason}`, properties);
}

class ContainerPlatform implements Platform {
  constructor(readonly client: PlatformPluginClient, readonly digest: string) {}

  createPr(headBranch: string, content: PullRequestContent) {
    return this.client.createPr(headBranch, content);
  }

  updatePr(number: number, content: PullRequestContent) {
    return this.client.updatePr(number, content);
  }

  closePr(number: number, comment: string | null) {
    return this.client.closePr(number, comment);
  }

  listOpenPrs(headBranchPrefix: string) {
    return this.client.listOpenPrs(headBranchPrefix);
  }

  listClosedPrs(headBranches: string[]) {
    return this.client.listClosedPrs(headBranches);
  }

  async inspectBranches(headBranchPrefix: string) {
    try {
      return await this.client.inspectBranches(headBranchPrefix);
    } catch (e) {
      if (e instanceof PluginError && e.code === ErrorCode.Unsupported) return null;
      throw e;
    }
  }

  [Symbol.asyncDispose]() {
    return this.client.dispose();
  }
}

class ContainerEcosystem implements Ecosystem {
  #cacheVolume: Promise<string> | null = null;
  /** The containers applying updates right now. */
  readonly #applying = new Set<EcosystemPluginClient>();
  /** Every `applyUpdates` in progress, which disposing waits for, as their containers must be gone before the proxy's. */
  readonly #pending = new Set<Promise<void>>();
  #disposed = false;

  constructor(
    readonly client: EcosystemPluginClient,
    readonly digest: string,
    readonly options: PluginContainerOptions,
    readonly docker: Docker,
  ) {}

  discoverDeps() {
    return this.client.discoverDeps();
  }

  lookupVersions(dependency: Dependency) {
    return this.client.lookupVersions(dependency);
  }

  fetchReleaseNotes(dependency: Dependency, to: string) {
    return this.client.fetchReleaseNotes(dependency, to);
  }

  applyUpdates(workspace: string, dependency: Dependency, to: string): Promise<void> {
    if (this.#disposed) return Promise.reject(new PluginError(ErrorCode.Other, ["the plugin has been disposed"]));
    const applying = this.#apply(workspace, dependency, to);
    this.#pending.add(applying);
    const done = () => void this.#pending.delete(applying);
    applying.then(done, done);
    return applying;
  }

  async #apply(workspace: string, dependency: Dependency, to: string): Promise<void> {
    const init = await mkdtemp(join(tmpdir(), "doup-container-init-"));
    try {
      // So that what the plugin writes to the worktree is owned by doup, which commits it & then removes it.
      const owner = process.platform === "win32" ? null : await stat(workspace);
      await using client = await EcosystemPluginClient.connect({
        ...this.options,
        mounts: [
          { hostPath: workspace, containerPath: WORKSPACE_DIR, permissions: MountPermission.ReadWrite },
          { hostPath: init, containerPath: INIT_DIR, permissions: MountPermission.ReadWrite },
        ],
        user: owner ? `${owner.uid}:${owner.gid}` : undefined,
        cacheVolume: await this.#cache(),
      });
      if (this.#disposed) throw new PluginError(ErrorCode.Other, ["the plugin has been disposed"]);
      this.#applying.add(client);
      try {
        await client.applyUpdates(dependency, to);
      } finally {
        this.#applying.delete(client);
      }
    } finally {
      await rm(init, { recursive: true, force: true });
    }
  }

  /** Created on first use, so a plugin that never applies an update leaves nothing behind. */
  #cache(): Promise<string> {
    return this.#cacheVolume ??= (async () => {
      const name = `doup-container-cache-${randomBytes(6).toString("hex")}`;
      await this.docker.createVolume({ Name: name, Labels: { "dev.doup.managed": "true" } });
      return name;
    })().catch((e) => {
      this.#cacheVolume = null;
      throw e;
    });
  }

  async [Symbol.asyncDispose]() {
    this.#disposed = true;
    await Promise.all([this.client.dispose(), ...[...this.#applying].map((client) => client.dispose())]);
    await Promise.allSettled([...this.#pending]);
    const volume = await this.#cacheVolume?.catch(() => null);
    if (!volume) return;
    await this.docker.getVolume(volume).remove().catch((error: Error) => {
      log.warn("failed to remove the volume {volume}", { volume, error });
    });
  }
}
