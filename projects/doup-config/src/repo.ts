import { dirname, join } from "node:path";
import schema from "../schemas/repo.schema.json" with { type: "json" };
import { checkRules } from "./bot.ts";
import { type JsonObject } from "./env.ts";
import { applyDefaults, ConfigFile, hydrate, validator, type View } from "./file.ts";
import { type ImageRef, parseImageRef, pluginName, type PluginRole } from "./image-ref.ts";
import { checkSecretRefs } from "./interpolate.ts";
import { LOCK_FILE_NAME } from "./lock.ts";

/** A plugin's network access, as written. Every field is optional, see `resolvePlugin` for the defaults. */
export interface PluginNetworkConfig {
  /** Defaults to every public destination. */
  allow?: string[];
  /** Always wins over `allow`. The bot config's `network.deny` is always added to it. */
  deny?: string[];
  /** Whether the plugin's requests may be answered from & stored in the proxy's cache, defaults to true. */
  cache?: boolean;
}

/** A plugin to run, with optional plugin specific configuration. */
export class DoupRepoPlugin {
  /**
   * An untyped property bag passed to the plugin. In the resolved view the top-level `with` has been merged into it.
   * It may hold `${secret:NAME}` references, which only `resolvePlugin` replaces.
   */
  with: JsonObject | null;

  constructor(
    /** What the plugin is used for, which decides the image a short name refers to. */
    readonly role: PluginRole,
    /** The plugin's image, see `parseImageRef`. */
    public use: string,
    with_: JsonObject | null = null,
    /** `null` gives the defaults, `false` no network access at all. */
    public network: PluginNetworkConfig | false | null = null,
  ) {
    this.with = with_;
  }

  /** `use`, parsed. Already checked when the config was loaded, so it only throws for one built in memory. */
  reference(): ImageRef {
    return parseImageRef(this.use, this.role);
  }

  /**
   * A short, version independent name for the plugin, which identifies its update branches, see `pluginName`. So
   * switching a plugin to an image of a different name (or back) makes doup treat it as a different plugin.
   */
  name(): string {
    return pluginName(this.reference());
  }

  static fromValue(role: PluginRole, value: PluginValue): DoupRepoPlugin {
    let network: PluginNetworkConfig | false | null = null;
    if (value.network === false || value.network === "false") network = false;
    else if (value.network !== undefined) {
      const { allow, deny, cache } = value.network;
      network = {
        ...(allow === undefined ? {} : { allow: [...allow] }),
        ...(deny === undefined ? {} : { deny: [...deny] }),
        ...(cache === undefined ? {} : { cache: cache === true || cache === "true" }),
      };
    }
    return new DoupRepoPlugin(role, value.use, value.with ?? null, network);
  }

  toValue(): JsonObject {
    const value: JsonObject = { use: this.use };
    if (this.with !== null) value.with = structuredClone(this.with);
    if (this.network === false) value.network = false;
    else if (this.network !== null) value.network = structuredClone(this.network) as JsonObject;
    return value;
  }
}

interface PluginValue {
  use: string;
  with?: JsonObject;
  network?: false | "false" | { allow?: string[]; deny?: string[]; cache?: boolean | "true" | "false" };
}

interface RepoValue {
  $schema?: string;
  with?: JsonObject;
  platform: PluginValue;
  ecosystems: PluginValue[];
}

const validate = validator(schema);

/**
 * Configuration found at the root of a git repo that is to be updated by the doup dependency updater bot.
 * (`doup.{json,yaml,yml}`, `DOUP_REPO_*` & `DOUP_REPO_<n>_*`)
 */
export class DoupRepoConfigFile extends ConfigFile {
  static readonly defaultNames = ["doup.json", "doup.yaml", "doup.yml"] as const;
  static readonly envPrefix = "DOUP_REPO";
  static readonly stopAtGitRoot = true;
  static readonly secretRefs = true;
  static readonly validate = validate;

  /** Kept so that `$schema` round trips. */
  schemaUri: string | null = null;

  /**
   * An untyped property bag shared by every plugin. In the resolved view it has been merged into the `with` of the
   * platform & every ecosystem, whose own keys win. eg: a value needed by several plugins can be given once here.
   */
  with: JsonObject | null = null;

  constructor(
    /** The platform that doup submits pull requests to, eg: github, gitlab, bitbucket. */
    public platform: DoupRepoPlugin,
    /** The ecosystems of dependencies that doup keeps up to date, eg: npm, nuget, go modules, rust crates. */
    public ecosystems: DoupRepoPlugin[],
  ) {
    super();
  }

  /** The env scope of the bot's repo at `index`, eg: `DOUP_REPO_0`, see `LoadOptions.envScope`. */
  static repoEnvPrefix(index: number): string {
    return `${DoupRepoConfigFile.envPrefix}_${index}`;
  }

  /** Where this config's lock file lives: next to the config file. `null` when it wasn't loaded from a file. */
  lockPath(): string | null {
    return this.source === null ? null : join(dirname(this.source), LOCK_FILE_NAME);
  }

  /** The platform followed by every ecosystem, in config order. */
  plugins(): DoupRepoPlugin[] {
    return [this.platform, ...this.ecosystems];
  }

  static fromValue(value: JsonObject): DoupRepoConfigFile {
    const v = value as unknown as RepoValue;
    const config = new DoupRepoConfigFile(
      DoupRepoPlugin.fromValue("platform", v.platform),
      v.ecosystems.map((ecosystem) => DoupRepoPlugin.fromValue("ecosystem", ecosystem)),
    );
    config.schemaUri = v.$schema ?? null;
    config.with = v.with ?? null;
    return config;
  }

  toValue(): JsonObject {
    return {
      ...(this.schemaUri === null ? {} : { $schema: this.schemaUri }),
      ...(this.with === null ? {} : { with: structuredClone(this.with) }),
      platform: this.platform.toValue(),
      ecosystems: this.ecosystems.map((ecosystem) => ecosystem.toValue()),
    };
  }

  /** Checks every plugin's `use`, `${secret:...}` references & network rules, for what the schema can't express. */
  override async [hydrate](_baseDir: string | null, view: View): Promise<void> {
    if (this.with !== null) checkSecretRefs(this.with, "/with");
    const plugins = [
      ["/platform", this.platform],
      ...this.ecosystems.map((e, i) => [`/ecosystems/${i}`, e] as const),
    ] as const;
    for (const [pointer, plugin] of plugins) {
      plugin.reference();
      if (plugin.with !== null) checkSecretRefs(plugin.with, `${pointer}/with`);
      if (plugin.network) {
        checkRules(plugin.network.allow ?? [], `${pointer}/network/allow`, view);
        checkRules(plugin.network.deny ?? [], `${pointer}/network/deny`, view);
      }
    }
  }

  /**
   * Merges the top-level `with` into every plugin's `with`, shallowly: a plugin's own key replaces the shared one
   * whole, even when both are objects.
   */
  override [applyDefaults](): void {
    const shared = this.with;
    if (shared === null || Object.keys(shared).length === 0) return;
    for (const plugin of this.plugins()) plugin.with = { ...structuredClone(shared), ...plugin.with };
  }
}
