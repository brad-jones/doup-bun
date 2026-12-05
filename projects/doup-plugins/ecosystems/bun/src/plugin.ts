import {
  type Dependency,
  EcosystemPlugin,
  ErrorCode,
  type ReleaseNote,
  type RunOutput,
  type RunRequest,
  type Versions,
} from "@doup/plugin-ecosystem";
import { apply } from "./apply.ts";
import { type Config, parseConfig } from "./config.ts";
import { discover, projectDirOf } from "./discover.ts";
import { fail } from "./errors.ts";
import type { Fetch } from "./http.ts";
import { select } from "./lookup.ts";
import { fetchPackument } from "./npm.ts";
import { DEFAULT_REGISTRY, normalizeUrl, Registries, type Registry, registryKey } from "./registry.ts";
import { releaseNotes } from "./release-notes.ts";

export interface BunPluginOptions {
  /** The workspace, defaults to `/workspace` where doup mounts it. */
  root?: string;
  /** Defaults to Bun's `fetch`, which reaches the network through doup's proxy. */
  fetch?: Fetch;
  /** Runs a container, defaults to `host.run`. */
  run?: (request: RunRequest) => Promise<RunOutput>;
}

/**
 * Discovers & updates the dependencies of Bun projects, see `@doup/plugin-ecosystem`.
 *
 * Its config comes from `env`, see `parseConfig`. An invalid config doesn't stop the plugin from serving the host, so
 * that every call can fail with `invalidConfig` & say what is wrong, rather than the plugin just going away.
 */
export class BunEcosystemPlugin extends EcosystemPlugin {
  readonly #config: { config: Config } | { causes: string[] };
  readonly #root: string;
  readonly #fetch: Fetch;
  readonly #run: (request: RunRequest) => Promise<RunOutput>;

  constructor(env: Record<string, string | undefined>, options: BunPluginOptions = {}) {
    super();
    this.#config = parseConfig(env);
    this.#root = options.root ?? "/workspace";
    this.#fetch = options.fetch ?? ((url, init) => fetch(url, init));
    this.#run = options.run ?? ((request) => this.hostRun(request));
  }

  #configured(): Config {
    const parsed = this.#config;
    return "causes" in parsed ? fail(ErrorCode.InvalidConfig, ...parsed.causes) : parsed.config;
  }

  /**
   * The registry `dependency` is installed from, with the credentials the workspace's config gives it. The workspace
   * may have changed since discovery, so a registry it no longer configures is still used, without credentials.
   */
  async #registryOf(dependency: Dependency, config: Config): Promise<Registry> {
    const url = dependency.registry === null ? null : normalizeUrl(dependency.registry);
    const occurrence = dependency.occurrences[0];
    if (occurrence) {
      const registries = await Registries.load(this.#root, projectDirOf(occurrence), config.env);
      const registry = registries.registryFor(dependency.name);
      if (registryKey(registry.url) === dependency.registry) return registry;
      if (url) return { url, authorization: registries.authorizationFor(url) };
    }
    return { url: url ?? DEFAULT_REGISTRY, authorization: null };
  }

  async discoverDeps(): Promise<Dependency[]> {
    const config = this.#configured();
    return discover(this.#root, config.env);
  }

  async lookupVersions(dependency: Dependency): Promise<Versions | null> {
    const config = this.#configured();
    const registry = await this.#registryOf(dependency, config);
    return select(dependency, await fetchPackument(this.#fetch, registry, dependency.name));
  }

  async fetchReleaseNotes(dependency: Dependency, to: string): Promise<ReleaseNote[]> {
    const config = this.#configured();
    const registry = await this.#registryOf(dependency, config);
    return releaseNotes({ fetch: this.#fetch, registry, githubToken: config.githubToken }, dependency, to);
  }

  async applyUpdates(dependency: Dependency, to: string): Promise<void> {
    const config = this.#configured();
    await apply({ root: this.#root, env: config.env, bunImage: config.bunImage, run: this.#run }, dependency, to);
  }
}
