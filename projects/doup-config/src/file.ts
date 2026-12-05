import { Ajv2020 } from "ajv/dist/2020.js";
import { stat, writeFile } from "node:fs/promises";
import { dirname, extname, join, resolve as resolvePath } from "node:path";
import { envValue, isObject, type Json, type JsonObject, merge } from "./env.ts";
import { ConfigError, schemaViolation } from "./errors.ts";
import { check, processVars, resolve, type Vars } from "./interpolate.ts";

/**
 * Which view of a config a value belongs to.
 *
 * - `literal`: exactly as written, `${env:...}` references and all. Can be saved without leaking secrets.
 * - `resolved`: with env overrides merged, `${env:...}` references resolved & config wide defaults (eg: the repo
 *   config's top-level `with`) applied. The view to read config from.
 */
export type View = "literal" | "resolved";

/** The result of `load`. */
export interface Loaded<T> {
  /**
   * Exactly what is in the file (the `literal` view), env overrides excluded. Keeps its source so `save` works.
   * `null` when no config file was found.
   */
  file: T | null;
  /** The file with env overrides applied (the `resolved` view). Has no source, so it can never be saved. */
  merged: T;
}

export interface LoadOptions {
  /** Where `locateFile` starts looking, defaults to the current dir. */
  startDir?: string;
  /**
   * A further env prefix layered over the config's own, eg: `DOUP_REPO_0` so that `DOUP_REPO_0_PLATFORM__USE` beats
   * `DOUP_REPO_PLATFORM__USE`, see `DoupRepoConfigFile.repoEnvPrefix`.
   */
  envScope?: string;
  /**
   * Only env vars that this returns true for may be referenced with `${env:...}`, defaults to every var. Use it when
   * the config is less trusted than the process, eg: a repo's config, written by anyone who can commit to it,
   * shouldn't be able to read every secret the bot has.
   *
   * A reference to a var that is not allowed is never read: it is treated as unset when it has a default
   * (`${env:NAME:-default}`), otherwise it fails with `envVarNotAllowed`.
   */
  allowEnv?: (name: string) => boolean;
}

/** Runs after every successful schema validation & conversion, see `ConfigFile[hydrate]`. */
export const hydrate = Symbol("hydrate");

/** Runs on the resolved view only, see `ConfigFile[applyDefaults]`. */
export const applyDefaults = Symbol("applyDefaults");

const setSource = Symbol("setSource");

/** What `ConfigFile`'s static methods need of the class they are called on. */
export interface ConfigFileClass<T extends ConfigFile> {
  /** The names of the config file that `locateFile` looks for, earlier names win within a dir. */
  readonly defaultNames: readonly string[];
  /**
   * Env vars named `<envPrefix>_<PATH>` are read by `fromEnv` & `load`, with `__` between `<PATH>`'s segments, eg:
   * `DOUP_FOO_SOME_KEY__0__BAR=x`. Must be unique among configs (`<envPrefix>_` must not prefix another's), except
   * for scopes, which deliberately extend it (eg: `DOUP_REPO_0`).
   */
  readonly envPrefix: string;
  /** When true, `locateFile` looks no higher than the first dir containing `.git` (a repo's root). */
  readonly stopAtGitRoot: boolean;
  /** Whether the config's values may hold `${secret:...}` references, which the env vars they resolve to may not. */
  readonly secretRefs: boolean;
  /** Throws a `schema` `ConfigError` unless `value` matches the config's JSON schema, see `validator`. */
  readonly validate: (value: Json) => void;
  /** Converts a value that matches the config's JSON schema into the config. */
  fromValue(value: JsonObject): T;
}

const ajv = new Ajv2020({ strict: true, strictTypes: false, strictTuples: false, allErrors: false });

/** Compiles `schema`, see `ConfigFileClass.validate`. */
export function validator(schema: object): (value: Json) => void {
  const validate = ajv.compile(schema);
  return (value) => {
    if (!validate(value)) throw new ConfigError({ kind: "schema", violation: schemaViolation(validate.errors ?? []) });
  };
}

/**
 * The base of every doup config file. A subclass describes its file (see `ConfigFileClass`), converts it to & from
 * the shape its schema describes, & inherits the rest, eg:
 *
 * ```ts
 * const { merged, file } = await DoupBotConfigFile.load();
 * ```
 */
export abstract class ConfigFile {
  #source: string | null = null;

  /** Where this config was loaded from, `null` unless it came from `fromFile` (or is a `Loaded.file`). */
  get source(): string | null {
    return this.#source;
  }

  [setSource](path: string): void {
    this.#source = path;
  }

  /** The config as its schema describes it, ie: as it is written to a file. */
  abstract toValue(): JsonObject;

  /**
   * Runs after every successful schema validation & conversion, for work the schema can't express (eg: reading a
   * referenced file into memory).
   *
   * `baseDir` is the dir of the config file the values came from, if any, for resolving relative paths against.
   *
   * In the `literal` view values may still hold `${env:...}` references, which are only resolved in the `resolved`
   * view, so values using that syntax should be left alone.
   */
  async [hydrate](_baseDir: string | null, _view: View): Promise<void> {}

  /**
   * Runs on the `resolved` view only, after `hydrate`, to fill values in from config wide defaults, eg: the repo
   * config's top-level `with`. The literal view is left as written so it can be saved.
   */
  [applyDefaults](): void {}

  /** Serializes the config as JSON. */
  toJson(): string {
    return `${JSON.stringify(this.toValue(), null, 2)}\n`;
  }

  /** Serializes the config as YAML. */
  toYaml(): string {
    return Bun.YAML.stringify(this.toValue(), null, 2);
  }

  /** Writes the config to `path`, as JSON or YAML according to its extension. */
  async toFile(path: string): Promise<void> {
    const format = formatOf(path);
    const data = format === "json" ? this.toJson() : this.toYaml();
    try {
      await writeFile(path, data);
    } catch (cause) {
      throw new ConfigError({ kind: "write", path }, { cause });
    }
  }

  /** Writes the config back to the file it was loaded from, fails with `noSource` if it wasn't loaded from one. */
  async save(): Promise<void> {
    if (this.#source === null) throw new ConfigError({ kind: "noSource" });
    await this.toFile(this.#source);
  }

  /**
   * Walks up from `startDir` (default: the current dir) to the first dir holding one of `defaultNames`, returning
   * its path, or `null` if there is none. See `ConfigFileClass.stopAtGitRoot`.
   */
  static locateFile<T extends ConfigFile>(this: ConfigFileClass<T>, startDir?: string): Promise<string | null> {
    return locateFile(this, startDir);
  }

  /**
   * Loads the config file found by `locateFile`, with env overrides applied.
   *
   * If no config file is found, the merged result is built from the env alone. Either way it must satisfy the schema
   * as a whole, so an override that gives an invalid combination is an error.
   *
   * Most of the time, when just reading config, use `merged`. To persist changes to the config, use `file`.
   */
  static load<T extends ConfigFile>(this: ConfigFileClass<T>, options: LoadOptions = {}): Promise<Loaded<T>> {
    const env = envValue(this.envPrefix, options.envScope);
    return loadWithEnv(this, options.startDir, env, processVars(options.allowEnv));
  }

  /**
   * Reads, validates & hydrates the JSON or YAML file at `path`, giving the `literal` view. Parse, validation &
   * hydration failures are wrapped in a `file` error to name the file.
   */
  static fromFile<T extends ConfigFile>(this: ConfigFileClass<T>, path: string): Promise<T> {
    return fromFile(this, path);
  }

  /** Parses, validates & hydrates JSON, giving the `literal` view. Relative paths resolve against the current dir. */
  static fromJson<T extends ConfigFile>(this: ConfigFileClass<T>, text: string): Promise<T> {
    return validated(this, parse("json", text), null);
  }

  /** Parses, validates & hydrates YAML, giving the `literal` view. Relative paths resolve against the current dir. */
  static fromYaml<T extends ConfigFile>(this: ConfigFileClass<T>, text: string): Promise<T> {
    return validated(this, parse("yaml", text), null);
  }

  /** Builds the config from the process env alone, giving the `resolved` view. See `LoadOptions.envScope`. */
  static fromEnv<T extends ConfigFile>(this: ConfigFileClass<T>, envScope?: string): Promise<T> {
    return resolved(this, envValue(this.envPrefix, envScope), null, processVars());
  }
}

function formatOf(path: string): "json" | "yaml" {
  switch (extname(path)) {
    case ".json":
      return "json";
    case ".yaml":
    case ".yml":
      return "yaml";
    default:
      throw new ConfigError({ kind: "unsupportedExtension", path });
  }
}

function parse(format: "json" | "yaml", text: string): Json {
  try {
    return format === "json" ? JSON.parse(text) : Bun.YAML.parse(text) as Json;
  } catch (cause) {
    throw new ConfigError({ kind: format === "json" ? "parseJson" : "parseYaml" }, { cause });
  }
}

async function exists(path: string, kind: "file" | "any"): Promise<boolean> {
  try {
    const stats = await stat(path);
    return kind === "any" || stats.isFile();
  } catch {
    return false;
  }
}

export async function locateFile<T extends ConfigFile>(
  cls: ConfigFileClass<T>,
  startDir?: string,
): Promise<string | null> {
  let dir = resolvePath(startDir ?? process.cwd());
  while (true) {
    for (const name of cls.defaultNames) {
      const candidate = join(dir, name);
      if (await exists(candidate, "file")) return candidate;
    }
    // Any kind, as `.git` is a file, not a dir, in a linked worktree.
    if (cls.stopAtGitRoot && await exists(join(dir, ".git"), "any")) return null;
    const parent = dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

export async function fromFile<T extends ConfigFile>(cls: ConfigFileClass<T>, path: string): Promise<T> {
  let text: string;
  try {
    text = await Bun.file(path).text();
  } catch (cause) {
    throw new ConfigError({ kind: "read", path }, { cause });
  }
  const format = formatOf(path);
  let config: T;
  try {
    config = await validated(cls, parse(format, text), dirname(path));
  } catch (cause) {
    throw new ConfigError({ kind: "file", path }, { cause });
  }
  config[setSource](path);
  return config;
}

/**
 * `ConfigFile.load` with the env supplied by the caller rather than read from the process. `env` is merged over the
 * file before validating, so it may be a partial override. `vars` are what `${env:...}` references resolve to.
 */
export async function loadWithEnv<T extends ConfigFile>(
  cls: ConfigFileClass<T>,
  startDir: string | undefined,
  env: Json,
  vars: Vars,
): Promise<Loaded<T>> {
  const path = await locateFile(cls, startDir);
  const file = path === null ? null : await fromFile(cls, path);
  const instance = merge(file === null ? {} : structuredClone(file.toValue()), structuredClone(env));
  // Relative paths in the merged config, from the file or the env, resolve against the file's dir.
  const merged = await resolved(cls, instance, path === null ? null : dirname(path), vars);
  return { file, merged };
}

/**
 * Builds the `resolved` view of `instance`: resolves its `${env:...}` references with `vars`, then validates,
 * converts & hydrates it, before applying config wide defaults.
 */
export async function resolved<T extends ConfigFile>(
  cls: ConfigFileClass<T>,
  instance: Json,
  baseDir: string | null,
  vars: Vars,
): Promise<T> {
  const config = await deserialize(
    cls,
    resolve(instance, vars, { escapeSecretRefs: cls.secretRefs }),
    baseDir,
    "resolved",
  );
  config[applyDefaults]();
  return config;
}

/** Builds the `literal` view of `instance`: its `${env:...}` references are checked to be well formed, but kept. */
async function validated<T extends ConfigFile>(cls: ConfigFileClass<T>, instance: Json, baseDir: string | null) {
  check(instance);
  return deserialize(cls, instance, baseDir, "literal");
}

async function deserialize<T extends ConfigFile>(
  cls: ConfigFileClass<T>,
  instance: Json,
  baseDir: string | null,
  view: View,
): Promise<T> {
  cls.validate(instance);
  // Every config's schema is an object, but `validate` may be a stand in, eg: in tests.
  if (!isObject(instance)) {
    throw new ConfigError({ kind: "schema", violation: { pointer: "", message: "must be object" } });
  }
  const config = cls.fromValue(instance);
  await config[hydrate](baseDir, view);
  return config;
}
