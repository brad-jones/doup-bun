import { type Auth, GitError, parseSshKey } from "@doup/git";
import { type OidcCredential, parseRules } from "@doup/proxy";
import { readFile } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import schema from "../schemas/bot.schema.json" with { type: "json" };
import { envValue, isObject, type Json, type JsonObject, merge } from "./env.ts";
import { ConfigError } from "./errors.ts";
import {
  applyDefaults,
  ConfigFile,
  hydrate,
  type Loaded,
  type LoadOptions,
  loadWithEnv,
  locateFile,
  resolved,
  validator,
  type View,
} from "./file.ts";
import { hasRefs, processVars, type Vars } from "./interpolate.ts";

/** Basic credentials for an HTTPS origin. */
export interface HttpsAuth {
  kind: "https";
  user: string;
  pass: string;
}

/** A private key, in OpenSSH format & not protected by a passphrase, for an SSH origin. */
export interface SshAuth {
  kind: "ssh";
  /**
   * The key itself, eg: `-----BEGIN OPENSSH PRIVATE KEY-----...`. Always set once loaded, even when it was given as a
   * `keyPath`, other than in the literal view when the key or its path references an env var.
   */
  key: string | null;
  /** Set when the key was given as a file path, exactly as written, so that it round trips as a path. */
  keyPath: string | null;
}

export type DoupBotRepoAuth = HttpsAuth | SshAuth;

/** Auth shared by every repo that has no `auth` of its own, see `DoupBotConfigFile.auth`. */
export interface DoupBotAuth {
  /** Used by every repo with an `http://` or `https://` origin & no auth of its own. */
  https: HttpsAuth | null;
  /** Used by every repo with an SSH origin & no auth of its own. */
  ssh: SshAuth | null;
}

export interface DoupBotRepo {
  /** The git origin URL (https or ssh). Without auth, doup assumes git is already configured correctly. */
  origin: string;
  /** In the resolved view, the shared auth for the origin's kind when the repo has none of its own. */
  auth: DoupBotRepoAuth | null;
}

/** Limits how much work doup does at once, see the schema for what each limit covers. */
export interface Concurrency {
  /** The maximum number of repos updated at once. */
  repos: number;
  /** The maximum number of plugin calls in flight at once, per repo. */
  pluginCalls: number;
  /** The maximum number of dependency updates applied at once, across every repo. */
  applyUpdates: number;
  /** The maximum number of git operations that reach a repo's remote at once (eg: fetches, pushes), per repo. */
  gitOperations: number;
}

export const DEFAULT_CONCURRENCY: Readonly<Concurrency> = Object.freeze({
  repos: 4,
  pluginCalls: 8,
  applyUpdates: 2,
  gitOperations: 4,
});

/**
 * Which env vars the doup config of each repo may reference with `${env:...}`: `allowAny`, accepting that anyone who
 * can commit to a repo can read every secret the bot has, or only the names listed (the default, with none).
 */
export type RepoEnv = "allowAny" | string[];

/**
 * A secret that plugins may use but never see, see the schema. The real value is only ever sent to `hosts`, which
 * the bot config gives, so that anyone who can commit to a repo can't send it anywhere else.
 */
export type BotSecret =
  | { value: string; hosts: string[] }
  | { oidc: OidcCredential; hosts: string[] };

/** The response cache of the proxy, the same as `@doup/plugin-client`'s `ProxyCacheOptions`. */
export interface ProxyCacheOptions {
  /** The docker volume the cache is kept in. */
  volume?: string;
  /** The most the cache may hold, in bytes. */
  maxSize?: number;
  /** Responses larger than this many bytes are not cached. */
  maxEntrySize?: number;
}

export interface ProxyConfig {
  /** `false` turns the cache off. */
  cache: false | ProxyCacheOptions;
}

export interface BotNetwork {
  /** Destinations no plugin may ever reach, added to the `deny` of every plugin. */
  deny: string[];
}

const validate = validator(schema);

/** Configuration to bootstrap the doup dependency updater bot. (`doupbot.{json,yaml,yml}`, `DOUP_BOT_*`) */
export class DoupBotConfigFile extends ConfigFile {
  static readonly defaultNames = ["doupbot.json", "doupbot.yaml", "doupbot.yml"] as const;
  static readonly envPrefix = "DOUP_BOT";
  static readonly stopAtGitRoot = false;
  static readonly secretRefs = false;
  static readonly validate = validate;

  /** Kept so that `$schema` round trips. */
  schemaUri: string | null = null;
  /** In the resolved view, it has already been copied into the `auth` of the repos without one. */
  auth: DoupBotAuth | null = null;
  concurrency: Concurrency = { ...DEFAULT_CONCURRENCY };
  repoEnv: RepoEnv = [];
  /** By name, as a repo config references them: `${secret:NAME}`. */
  secrets: Record<string, BotSecret> = {};
  network: BotNetwork = { deny: [] };
  proxy: ProxyConfig = { cache: {} };
  repos: DoupBotRepo[] = [];

  /** Whether a repo's config may reference the env var `name`, see `repoEnv`. */
  allowsRepoEnv(name: string): boolean {
    return this.repoEnv === "allowAny" || this.repoEnv.includes(name);
  }

  static fromValue(value: JsonObject): DoupBotConfigFile {
    const config = new DoupBotConfigFile();
    const v = value as BotValue;
    config.schemaUri = v.$schema ?? null;
    if (v.auth) {
      config.auth = {
        https: v.auth.https ? httpsFromValue(v.auth.https) : null,
        ssh: v.auth.ssh ? sshFromValue(v.auth.ssh) : null,
      };
    }
    if (v.concurrency) {
      const c = v.concurrency;
      config.concurrency = {
        repos: c.repos === undefined ? DEFAULT_CONCURRENCY.repos : Number(c.repos),
        pluginCalls: c.pluginCalls === undefined ? DEFAULT_CONCURRENCY.pluginCalls : Number(c.pluginCalls),
        applyUpdates: c.applyUpdates === undefined ? DEFAULT_CONCURRENCY.applyUpdates : Number(c.applyUpdates),
        gitOperations: c.gitOperations === undefined ? DEFAULT_CONCURRENCY.gitOperations : Number(c.gitOperations),
      };
    }
    if (v.repoEnv !== undefined) config.repoEnv = v.repoEnv === "allowAny" ? "allowAny" : [...v.repoEnv];
    for (const [name, secret] of Object.entries(v.secrets ?? {})) {
      config.secrets[name] = "value" in secret
        ? { value: secret.value, hosts: [...secret.hosts] }
        : { oidc: { ...secret.oidc }, hosts: [...secret.hosts] };
    }
    config.network = { deny: [...v.network?.deny ?? []] };
    const cache = v.proxy?.cache;
    if (cache === false || cache === "false") config.proxy = { cache: false };
    else if (isObject(cache)) {
      config.proxy = {
        cache: {
          ...(cache.volume === undefined ? {} : { volume: cache.volume }),
          ...(cache.maxSize === undefined ? {} : { maxSize: Number(cache.maxSize) }),
          ...(cache.maxEntrySize === undefined ? {} : { maxEntrySize: Number(cache.maxEntrySize) }),
        },
      };
    }
    config.repos = (v.repos ?? []).map((repo) => ({
      origin: repo.origin,
      auth: repo.auth === undefined ? null : "user" in repo.auth ? httpsFromValue(repo.auth) : sshFromValue(repo.auth),
    }));
    return config;
  }

  toValue(): JsonObject {
    const value: JsonObject = {};
    if (this.schemaUri !== null) value.$schema = this.schemaUri;
    if (this.auth && (this.auth.https || this.auth.ssh)) {
      value.auth = {
        ...(this.auth.https ? { https: authToValue(this.auth.https) } : {}),
        ...(this.auth.ssh ? { ssh: authToValue(this.auth.ssh) } : {}),
      };
    }
    const concurrency: JsonObject = {};
    for (const key of Object.keys(DEFAULT_CONCURRENCY) as (keyof Concurrency)[]) {
      if (this.concurrency[key] !== DEFAULT_CONCURRENCY[key]) concurrency[key] = this.concurrency[key];
    }
    if (Object.keys(concurrency).length > 0) value.concurrency = concurrency;
    if (this.repoEnv === "allowAny") value.repoEnv = "allowAny";
    else if (this.repoEnv.length > 0) value.repoEnv = [...this.repoEnv];
    if (Object.keys(this.secrets).length > 0) {
      value.secrets = Object.fromEntries(
        Object.entries(this.secrets).map(([name, secret]): [string, JsonObject] => [
          name,
          "value" in secret
            ? { value: secret.value, hosts: [...secret.hosts] }
            : { oidc: { ...secret.oidc }, hosts: [...secret.hosts] },
        ]),
      );
    }
    if (this.network.deny.length > 0) value.network = { deny: [...this.network.deny] };
    const { cache } = this.proxy;
    if (cache === false) value.proxy = { cache: false };
    else if (Object.keys(cache).length > 0) {
      value.proxy = {
        cache: {
          ...(cache.volume === undefined ? {} : { volume: cache.volume }),
          ...(cache.maxSize === undefined ? {} : { maxSize: cache.maxSize }),
          ...(cache.maxEntrySize === undefined ? {} : { maxEntrySize: cache.maxEntrySize }),
        },
      };
    }
    value.repos = this.repos.map((repo) => ({
      origin: repo.origin,
      ...(repo.auth ? { auth: authToValue(repo.auth) } : {}),
    }));
    return value;
  }

  /** Reads every `keyPath` into `key`, checks every SSH key is a usable OpenSSH key & every network rule is valid. */
  override async [hydrate](baseDir: string | null, view: View): Promise<void> {
    const ssh = [this.auth?.ssh, ...this.repos.map((repo) => repo.auth)]
      .filter((auth): auth is SshAuth => auth?.kind === "ssh");
    for (const auth of ssh) await hydrateSsh(auth, baseDir, view);

    for (const [name, secret] of Object.entries(this.secrets)) checkRules(secret.hosts, `/secrets/${name}/hosts`, view);
    checkRules(this.network.deny, "/network/deny", view);
  }

  /** Gives every repo without an `auth` of its own the shared auth for its kind of origin, if there is one. */
  override [applyDefaults](): void {
    if (!this.auth) return;
    for (const repo of this.repos) repo.auth ??= sharedAuthFor(this.auth, repo.origin);
  }

  /**
   * Like `load`, but a config with no repos is fine when no config file is found, rather than a schema error. So the
   * file is optional, while `DOUP_BOT_*` env vars still apply. For running doup against a local repo, which needs no
   * repos.
   */
  static loadOrDefault(options: LoadOptions = {}): Promise<Loaded<DoupBotConfigFile>> {
    const env = envValue(DoupBotConfigFile.envPrefix, options.envScope);
    return loadOrDefaultWithEnv(options.startDir, env, processVars(options.allowEnv));
  }
}

/** `DoupBotConfigFile.loadOrDefault` with the env supplied by the caller, see `loadWithEnv`. */
export async function loadOrDefaultWithEnv(
  startDir: string | undefined,
  env: Json,
  vars: Vars,
): Promise<Loaded<DoupBotConfigFile>> {
  if ((isObject(env) && env.repos !== undefined) || await locateFile(DoupBotConfigFile, startDir) !== null) {
    return loadWithEnv(DoupBotConfigFile, startDir, env, vars);
  }
  // The schema demands a repo, so one stands in while the env is validated & is then dropped.
  const instance = merge({ repos: [{ origin: "https://localhost/placeholder.git" }] }, structuredClone(env));
  const merged = await resolved(DoupBotConfigFile, instance, null, vars);
  merged.repos = [];
  return { file: null, merged };
}

/** The auth that a repo at `origin`, with none of its own, uses. */
export function sharedAuthFor(auth: DoupBotAuth, origin: string): DoupBotRepoAuth | null {
  const shared = /^https?:\/\//.test(origin) ? auth.https : auth.ssh;
  return shared && { ...shared };
}

/** `auth` as `@doup/git` takes it. Fails for an SSH key that hasn't been read, which only the literal view has. */
export function gitAuth(auth: DoupBotRepoAuth): Auth {
  if (auth.kind === "https") return { kind: "https", user: auth.user, pass: auth.pass };
  if (auth.key === null) throw new Error("the ssh key has not been read, use the resolved view of the config");
  return { kind: "ssh", key: auth.key };
}

/** The shape of the file, as the schema guarantees. */
interface BotValue {
  $schema?: string;
  auth?: { https?: HttpsValue; ssh?: SshValue };
  concurrency?: Partial<Record<keyof Concurrency, number | string>>;
  repoEnv?: "allowAny" | string[];
  secrets?: Record<string, { value: string; hosts: string[] } | { oidc: OidcCredential; hosts: string[] }>;
  network?: { deny?: string[] };
  proxy?: {
    cache?: boolean | "true" | "false" | {
      volume?: string;
      maxSize?: number | string;
      maxEntrySize?: number | string;
    };
  };
  repos?: { origin: string; auth?: HttpsValue | SshValue }[];
}

type HttpsValue = { user: string; pass: string };
type SshValue = { key: string } | { keyPath: string };

const httpsFromValue = ({ user, pass }: HttpsValue): HttpsAuth => ({ kind: "https", user, pass });

const sshFromValue = (value: SshValue): SshAuth =>
  "key" in value ? { kind: "ssh", key: value.key, keyPath: null } : { kind: "ssh", key: null, keyPath: value.keyPath };

/** The schema allows `key` or `keyPath` but never both, so only one is written back out. */
function authToValue(auth: DoupBotRepoAuth): JsonObject {
  if (auth.kind === "https") return { user: auth.user, pass: auth.pass };
  if (auth.keyPath !== null) return { keyPath: auth.keyPath };
  if (auth.key !== null) return { key: auth.key };
  throw new Error("ssh auth needs a key or a keyPath");
}

/**
 * Reads any `keyPath` into `key` & checks the key is a usable OpenSSH key. In the literal view, a key or path that
 * uses `${env:...}` is left alone, as it is not resolved yet.
 */
async function hydrateSsh(auth: SshAuth, baseDir: string | null, view: View): Promise<void> {
  if (view === "literal" && (hasRefs(auth.key ?? "") || hasRefs(auth.keyPath ?? ""))) return;
  let path: string | null = null;
  if (auth.keyPath !== null) [path, auth.key] = await readKey(auth.keyPath, baseDir);
  try {
    parseSshKey(auth.key ?? "");
  } catch (cause) {
    if (!(cause instanceof GitError)) throw cause;
    if (cause.is("encryptedSshKey")) throw new ConfigError({ kind: "encryptedSshKey", path }, { cause });
    throw new ConfigError({ kind: "invalidSshKey", path, reason: cause.message }, { cause });
  }
}

/**
 * Reads the key file at `keyPath`, returning the path it was found at and its contents. A relative `keyPath` is
 * looked for in `baseDir` (the config file's dir) first, then in the current dir. Only a missing file moves on to the
 * next place, any other error is thrown.
 */
async function readKey(keyPath: string, baseDir: string | null): Promise<[string, string]> {
  const searched = baseDir !== null && !isAbsolute(keyPath) ? [join(baseDir, keyPath), keyPath] : [keyPath];
  for (const path of new Set(searched)) {
    try {
      return [path, await readFile(path, "utf8")];
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code === "ENOENT") continue;
      throw new ConfigError({ kind: "readSshKey", path }, { cause });
    }
  }
  throw new ConfigError({ kind: "sshKeyNotFound", path: keyPath, searched: [...new Set(searched)] });
}

/** Checks network rules are valid, other than those using `${env:...}` in the literal view, as they aren't resolved. */
export function checkRules(rules: string[], pointer: string, view: View): void {
  rules.forEach((rule, i) => {
    if (view === "literal" && hasRefs(rule)) return;
    const [reason] = parseRules([rule]).errors;
    if (reason !== undefined) throw new ConfigError({ kind: "invalidNetworkRule", pointer: `${pointer}/${i}`, reason });
  });
}
