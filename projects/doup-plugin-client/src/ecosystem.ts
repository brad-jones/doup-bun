import {
  type Dependency,
  Dependency as DependencySchema,
  HostErrorCode,
  type ReleaseNote,
  ReleaseNote as ReleaseNoteSchema,
  type RunOutput,
  RunRequest,
  type Versions,
  Versions as VersionsSchema,
} from "@doup/plugin-ecosystem";
import { type MessageReader, type MessageWriter, ResponseError } from "vscode-jsonrpc/node";
import { z } from "zod";
import { PluginClient } from "./client.ts";
import { type ConnectOptions, openTransport, type PluginTransport } from "./container.ts";
import { issues } from "./errors.ts";

const RunParams = z.strictObject({ request: RunRequest });

/** Calls an ecosystem plugin, the host side of `EcosystemPlugin`, see `@doup/plugin-ecosystem`. */
export class EcosystemPluginClient extends PluginClient {
  /** The number of `applyUpdates` calls in flight, `host.run` is only permitted while it is above zero. */
  #applying = 0;

  /** Serves `host.run`, absent when the plugin wasn't started in a container by doup. */
  readonly #run: PluginTransport["run"];

  constructor(
    reader: MessageReader,
    writer: MessageWriter,
    onDispose?: () => Promise<void>,
    run?: PluginTransport["run"],
  ) {
    super(reader, writer, onDispose);
    this.#run = run;
    // Only ecosystem plugins may call this, a platform plugin gets "method not found".
    this.handle("host.run", (params) => this.#hostRun(params));
  }

  async #hostRun(params: unknown): Promise<RunOutput> {
    if (this.#applying === 0) {
      throw new ResponseError(HostErrorCode.NotPermitted, "host.run is only permitted during applyUpdates");
    }
    const parsed = RunParams.safeParse(params);
    if (!parsed.success) throw new ResponseError(HostErrorCode.InvalidRequest, issues(parsed.error).join(", "));
    if (!this.#run) {
      throw new ResponseError(HostErrorCode.Runtime, "host.run is unavailable, the plugin was not started by doup");
    }
    return this.#run(parsed.data.request);
  }

  /**
   * Runs the plugin's image in a container, or uses the reader & writer if they
   * are given. The container has no network access unless `network` is given,
   * in which case it only reaches the network through the proxy, which enforces
   * `network.allow` & `network.deny` & injects `secrets` the plugin never sees.
   */
  static async connect(options: ConnectOptions): Promise<EcosystemPluginClient> {
    const { reader, writer, dispose, run } = await openTransport(options);
    return new EcosystemPluginClient(reader, writer, dispose, run);
  }

  /** Discovers the dependencies in the plugin's workspace. */
  discoverDeps(): Promise<Dependency[]> {
    return this.call("discoverDeps", undefined, z.array(DependencySchema));
  }

  /** Looks up the newer versions of a dependency, null when it is up to date. */
  async lookupVersions(dependency: Dependency): Promise<Versions | null> {
    return this.call(
      "lookupVersions",
      { dependency: this.input(DependencySchema, dependency) },
      VersionsSchema.nullable(),
    );
  }

  /** Downloads the release notes of every version up to & including `to`. */
  async fetchReleaseNotes(dependency: Dependency, to: string): Promise<ReleaseNote[]> {
    return this.call(
      "fetchReleaseNotes",
      { dependency: this.input(DependencySchema, dependency), to: this.input(z.string(), to) },
      z.array(ReleaseNoteSchema),
    );
  }

  /** Updates every occurrence of the dependency in the workspace to `to`. */
  async applyUpdates(dependency: Dependency, to: string): Promise<void> {
    const params = { dependency: this.input(DependencySchema, dependency), to: this.input(z.string(), to) };
    this.#applying++;
    try {
      await this.call("applyUpdates", params, z.null());
    } finally {
      this.#applying--;
    }
  }
}
