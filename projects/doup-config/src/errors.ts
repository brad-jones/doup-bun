import type { ErrorObject } from "ajv";

/**
 * Every way loading, validating or saving a doup config can fail, as `ConfigError.detail`, discriminated by `kind`.
 *
 * None of these ever hold a value from a config, as it may be a (resolved) secret. They say where the problem is
 * instead, eg: a JSON pointer such as `/repos/0/auth/pass`.
 */
export type ConfigErrorDetail =
  | { kind: "read"; path: string }
  | { kind: "write"; path: string }
  | { kind: "unsupportedExtension"; path: string }
  | { kind: "noSource" }
  /** Wraps any parse, validation or hydration failure (its `cause`) with the file it came from. */
  | { kind: "file"; path: string }
  | { kind: "parseJson" }
  | { kind: "parseYaml" }
  | { kind: "schema"; violation: SchemaViolation }
  | { kind: "readSshKey"; path: string }
  | { kind: "invalidEnvVar"; name: string }
  | { kind: "unsetEnvVar"; name: string; pointer: string }
  | { kind: "invalidInterpolation"; pointer: string; reason: string }
  | { kind: "envVarNotAllowed"; name: string; pointer: string }
  | { kind: "sshKeyNotFound"; path: string; searched: string[] }
  | { kind: "invalidSshKey"; path: string | null; reason: string }
  | { kind: "encryptedSshKey"; path: string | null }
  | { kind: "invalidNetworkRule"; pointer: string; reason: string }
  | { kind: "invalidPluginRef"; plugin: string; reason: string }
  | { kind: "unknownSecret"; name: string; plugin: string; pointer: string }
  | { kind: "secretsNeedNetwork"; plugin: string }
  | { kind: "notLocked"; plugin: string }
  | { kind: "readLock"; path: string }
  | { kind: "writeLock"; path: string }
  | { kind: "parseLock"; reason: string }
  | { kind: "unsupportedLockVersion"; version: unknown };

export type ConfigErrorKind = ConfigErrorDetail["kind"];

/** The `ConfigErrorDetail` of a given `kind`. */
export type ConfigErrorDetailOf<K extends ConfigErrorKind> = Extract<ConfigErrorDetail, { kind: K }>;

/**
 * Why a config does not match its schema. Says where the violation is (a JSON pointer, empty for the whole config)
 * but never the offending value, as it may be a secret, eg: a password resolved from `${env:...}`.
 */
export interface SchemaViolation {
  pointer: string;
  message: string;
}

const COMPOSITE = new Set(["oneOf", "anyOf", "allOf", "if", "not", "$ref"]);

/**
 * Picks the most specific of Ajv's errors: the deepest, preferring a leaf keyword over one that just says a
 * combination of schemas failed. Ajv's messages describe the schema, never the value, so they are safe to keep.
 */
export function schemaViolation(errors: ErrorObject[]): SchemaViolation {
  const depth = (error: ErrorObject) => error.instancePath.split("/").length;
  let best = errors[0];
  for (const error of errors) {
    if (best === undefined || depth(error) > depth(best)) best = error;
    else if (depth(error) === depth(best) && COMPOSITE.has(best.keyword) && !COMPOSITE.has(error.keyword)) {
      best = error;
    }
  }
  if (best === undefined) return { pointer: "", message: "is invalid" };
  let message = best.message ?? "is invalid";
  // Keys are never resolved from env vars, so naming them is safe & helps spot a typo, eg: `DOUP_BOT_LOG`.
  if (best.keyword === "additionalProperties") message += ` ('${best.params.additionalProperty}')`;
  if (best.keyword === "propertyNames") message += ` ('${best.params.propertyName}')`;
  return { pointer: best.instancePath, message };
}

const at = (pointer: string) => pointer === "" ? "" : ` (at '${pointer}')`;
const keyLabel = (path: string | null) => path === null ? "key" : `key file '${path}'`;

function describe(detail: ConfigErrorDetail): string {
  switch (detail.kind) {
    case "read":
      return `failed to read config file '${detail.path}'`;
    case "write":
      return `failed to write config file '${detail.path}'`;
    case "unsupportedExtension":
      return `unsupported config file extension: '${detail.path}'`;
    case "noSource":
      return "config has no source path; use toFile instead";
    case "file":
      return `invalid config file '${detail.path}'`;
    case "parseJson":
      return "failed to parse config as JSON";
    case "parseYaml":
      return "failed to parse config as YAML";
    case "schema":
      return `config does not match its schema: ${detail.violation.message}${at(detail.violation.pointer)}`;
    case "readSshKey":
      return `failed to read key '${detail.path}'`;
    case "invalidEnvVar":
      return `env var '${detail.name}' is not a valid config path: segments are separated by \`__\` and must not be empty, or start or end with \`_\``;
    case "unsetEnvVar":
      return `env var '${detail.name}' is not set, it is referenced by the config at '${detail.pointer}' (use \`\${env:${detail.name}:-default}\` to make it optional)`;
    case "invalidInterpolation":
      return `invalid reference in the config at '${detail.pointer}': ${detail.reason}`;
    case "envVarNotAllowed":
      return `env var '${detail.name}' may not be referenced by the config at '${detail.pointer}' (for a repo config, the bot config's \`repoEnv\` must allow it)`;
    case "sshKeyNotFound":
      return `key file '${detail.path}' not found, looked for ${detail.searched.map((p) => `'${p}'`).join(" and ")}`;
    case "invalidSshKey":
      return `${keyLabel(detail.path)} is not a valid OpenSSH private key: ${detail.reason}`;
    case "encryptedSshKey":
      return `${keyLabel(detail.path)} must not be protected by a passphrase`;
    case "invalidNetworkRule":
      return `invalid network rule in the config at '${detail.pointer}': ${detail.reason}`;
    case "invalidPluginRef":
      return `plugin '${detail.plugin}' is not a valid plugin reference: ${detail.reason}`;
    case "unknownSecret":
      return `secret '${detail.name}', referenced by plugin '${detail.plugin}' at '${detail.pointer}', is not one of the bot config's \`secrets\``;
    case "secretsNeedNetwork":
      return `plugin '${detail.plugin}' references secrets, so it needs network access, but its \`network\` is false`;
    case "notLocked":
      return `plugin '${detail.plugin}' is not in the lock file, run \`doup lock\``;
    case "readLock":
      return `failed to read lock file '${detail.path}'`;
    case "writeLock":
      return `failed to write lock file '${detail.path}'`;
    case "parseLock":
      return `failed to parse lock file: ${detail.reason}`;
    case "unsupportedLockVersion":
      return `lock file version ${
        JSON.stringify(detail.version)
      } is not supported, it was probably written by a newer doup`;
  }
}

/**
 * The error everything in this package fails with. Its message only describes its own step, the underlying cause (a
 * parse error, ...) is its `cause`.
 *
 * Narrow on `kind`, then read the rest of the details from `detail`:
 *
 * ```ts
 * if (error instanceof ConfigError && error.is("unsetEnvVar")) console.log(error.detail.name);
 * ```
 */
export class ConfigError extends Error {
  readonly detail: ConfigErrorDetail;

  constructor(detail: ConfigErrorDetail, options?: ErrorOptions) {
    super(describe(detail), options);
    this.name = "ConfigError";
    this.detail = detail;
  }

  get kind(): ConfigErrorKind {
    return this.detail.kind;
  }

  /** Whether this is a `kind` error, narrowing `detail` to its details. */
  is<K extends ConfigErrorKind>(kind: K): this is ConfigError & { detail: ConfigErrorDetailOf<K> } {
    return this.detail.kind === kind;
  }
}
