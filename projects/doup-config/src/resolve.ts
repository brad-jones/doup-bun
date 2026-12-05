import type { SessionSecret } from "@doup/proxy";
import { randomBytes } from "node:crypto";
import type { DoupBotConfigFile } from "./bot.ts";
import type { JsonObject } from "./env.ts";
import { ConfigError } from "./errors.ts";
import type { PluginRole } from "./image-ref.ts";
import { replaceSecretRefs } from "./interpolate.ts";
import type { DoupLockFile } from "./lock.ts";
import type { DoupRepoPlugin } from "./repo.ts";

/** A plugin's network access, as `@doup/plugin-client`'s `NetworkOptions` takes it. */
export interface ResolvedNetwork {
  /** Empty allows every public destination. */
  allow: string[];
  /** Always wins over `allow`. Includes the bot config's `network.deny`. */
  deny: string[];
  cache: boolean;
}

/** Everything needed to run a plugin, see `resolvePlugin`. */
export interface ResolvedPlugin {
  role: PluginRole;
  /** See `DoupRepoPlugin.name`. */
  name: string;
  /** The image to run, pinned to a digest, eg: `ghcr.io/brad-jones/doup-bun/ecosystem-bun:0.1.3@sha256:...`. */
  image: string;
  /** The plugin's merged `with`, its `${secret:NAME}` references replaced by placeholders. */
  with: JsonObject;
  /**
   * The secrets the plugin's `with` references, for the proxy's session (see `@doup/proxy`'s `SessionSpec`), so it
   * can swap their placeholders for the real values in requests to their hosts. `name` is the secret's name.
   */
  secrets: SessionSecret[];
  /** `null` when the plugin gets no network access at all. */
  network: ResolvedNetwork | null;
}

export interface ResolveOptions {
  /** The (resolved view of the) bot config, for its `secrets` & `network.deny`. */
  bot: DoupBotConfigFile;
  /** The repo's lock file, `null` when it has none. */
  lock: DoupLockFile | null;
  /**
   * Whether a plugin with an exact tag that isn't in the lock is run by its tag, rather than failing with
   * `notLocked`. For local development, eg: with an image that was only ever built locally, so has no digest.
   * Defaults to false. A range can never be run without the lock.
   */
  allowUnlockedTags?: boolean;
}

/** What a plugin sees instead of a secret, the same format as `@doup/plugin-client`'s. */
const placeholder = () => `doup_${randomBytes(20).toString("hex")}`;

/**
 * Resolves a plugin of the resolved view of a repo config into what's needed to run it:
 *
 * - The image is pinned to the digest in the lock, unless `use` already has one. One that isn't in the lock fails with
 *   `notLocked`, see `ResolveOptions.allowUnlockedTags`.
 * - Each `${secret:NAME}` in `with` is replaced by a placeholder, fresh for every call & shared by every reference to
 *   the same secret. A secret that isn't in the bot config fails with `unknownSecret`, & a plugin without network
 *   access that references any fails with `secretsNeedNetwork`.
 * - The network defaults to every public destination & the cache on, the bot config's `network.deny` is always added.
 */
export function resolvePlugin(plugin: DoupRepoPlugin, options: ResolveOptions): ResolvedPlugin {
  const { bot, lock, allowUnlockedTags = false } = options;
  const ref = plugin.reference();

  let image: string;
  if (ref.kind === "digest") {
    image = `${ref.repository}${ref.tag === null ? "" : `:${ref.tag}`}@${ref.digest}`;
  } else {
    const locked = lock?.find(ref);
    if (locked) image = `${ref.repository}:${locked.tag}@${locked.digest}`;
    else if (ref.kind === "tag" && allowUnlockedTags) image = `${ref.repository}:${ref.tag}`;
    else throw new ConfigError({ kind: "notLocked", plugin: plugin.use });
  }

  const placeholders = new Map<string, string>();
  const with_ = replaceSecretRefs(structuredClone(plugin.with ?? {}), (name, pointer) => {
    if (!Object.hasOwn(bot.secrets, name)) {
      throw new ConfigError({ kind: "unknownSecret", name, plugin: plugin.use, pointer });
    }
    let value = placeholders.get(name);
    if (value === undefined) placeholders.set(name, value = placeholder());
    return value;
  }, "/with") as JsonObject;
  if (placeholders.size > 0 && plugin.network === false) {
    throw new ConfigError({ kind: "secretsNeedNetwork", plugin: plugin.use });
  }

  const secrets = [...placeholders].map(([name, placeholder]): SessionSecret => {
    const secret = bot.secrets[name]!;
    const hosts = [...secret.hosts];
    return "value" in secret
      ? { name, placeholder, hosts, value: secret.value }
      : { name, placeholder, hosts, oidc: structuredClone(secret.oidc) };
  });

  const network = plugin.network === false ? null : {
    allow: [...plugin.network?.allow ?? []],
    deny: [...new Set([...plugin.network?.deny ?? [], ...bot.network.deny])],
    cache: plugin.network?.cache ?? true,
  };

  return { role: plugin.role, name: plugin.name(), image, with: with_, secrets, network };
}
