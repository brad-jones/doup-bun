import type { Json, JsonObject } from "@doup/config";

/** A `with` key that can be given to a plugin as an env var: camelCase, starting with a lowercase letter. */
const KEY = /^[a-z][a-zA-Z0-9]*$/;

/** Why a plugin's `with` can't be given to it as env vars. */
export class PluginEnvError extends Error {
  constructor(readonly causes: string[]) {
    super(`the plugin's config can't be given to it as env vars: ${causes.join(", ")}`);
    this.name = "PluginEnvError";
  }
}

/** The env var a `with` key is given to a plugin as: SCREAMING_SNAKE_CASE, eg: `githubToken` as `GITHUB_TOKEN`. */
export function envName(key: string): string {
  return key.replace(/([a-z0-9])([A-Z])/g, "$1_$2").toUpperCase();
}

/**
 * A plugin's `with`, as the env vars the plugin is configured by: each key in SCREAMING_SNAKE_CASE (see `envName`),
 * strings as they are, `null`s left out & anything else as JSON, eg: `true` as `"true"` & `[1, 2]` as `"[1,2]"`.
 *
 * Fails with a `PluginEnvError` for keys that aren't camelCase, or that would give the same env var.
 */
export function withToEnv(with_: JsonObject | null): Record<string, string> {
  const env: Record<string, string> = {};
  const from = new Map<string, string>();
  const causes: string[] = [];
  for (const [key, value] of Object.entries(with_ ?? {}) as [string, Json][]) {
    if (!KEY.test(key)) {
      causes.push(`with.${key}: must be camelCase, starting with a lowercase letter`);
      continue;
    }
    const name = envName(key);
    const other = from.get(name);
    if (other !== undefined) {
      causes.push(`with.${key}: is given as ${name}, as is with.${other}`);
      continue;
    }
    from.set(name, key);
    if (value === null) continue;
    env[name] = typeof value === "string" ? value : JSON.stringify(value);
  }
  if (causes.length > 0) throw new PluginEnvError(causes);
  return env;
}
