/**
 * Resolves `${env:NAME}` references in a config's string values against environment variables.
 *
 * - `${env:NAME}` is replaced by the value of `NAME`. It is an error for `NAME` to be unset.
 * - `${env:NAME:-default}` falls back to `default` when `NAME` is unset or empty, as in a POSIX shell. The default is
 *   taken literally & ends at the first `}`.
 * - `$${env:` gives a literal `${env:`, for a value that must contain that text.
 *
 * `NAME` must match `[A-Za-z_][A-Za-z0-9_]*`. Anything else starting with `${` (eg: `${{ x }}` or `${FOO}`) is left as
 * it is, so other templating passes through untouched. A reference may appear anywhere in a string, any number of
 * times. Only values are resolved, never object keys.
 *
 * Resolution is a single pass, so a variable's value is never itself scanned for references.
 *
 * Which vars may be referenced can be restricted, see `Vars.allow`. A reference to a var that is not allowed is
 * treated as unset when it has a default, & is otherwise an error, so the var is never read.
 *
 * The repo config's `with` may also reference the bot config's secrets as `${secret:NAME}`, see `replaceSecretRefs`.
 * Those are only replaced when a plugin is resolved, after `${env:...}` references, so env var values are escaped as
 * they are inserted (`${secret:` becomes `$${secret:`) to keep them from ever being read as a secret reference.
 */
import { type Json } from "./env.ts";
import { ConfigError } from "./errors.ts";

/** Where `${env:...}` references are resolved from. */
export interface Vars {
  /** The value of the var `name`, undefined when unset. */
  lookup(name: string): string | undefined;
  /** Whether the var `name` may be referenced at all. */
  allow(name: string): boolean;
}

/** Vars looked up by name with `lookup`, of which only those `allow` returns true for may be referenced. */
export function vars(
  lookup: (name: string) => string | undefined,
  allow: (name: string) => boolean = () => true,
): Vars {
  return { lookup, allow };
}

/** The vars of the process environment. */
export const processVars = (allow?: (name: string) => boolean): Vars => vars((name) => process.env[name], allow);

const ENV_OPEN = "${env:";
const ESCAPED_ENV_OPEN = "$${env:";
const SECRET_OPEN = "${secret:";
const ESCAPED_SECRET_OPEN = "$${secret:";

const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const SECRET_NAME = /^[a-z][a-zA-Z0-9]*$/;

/** Whether `text` uses the env var interpolation syntax at all, escaped or not. */
export const hasRefs = (text: string) => text.includes(ENV_OPEN);

class Problem {
  constructor(
    readonly kind: "unset" | "notAllowed" | "invalid",
    readonly text: string,
  ) {}
}

/**
 * Visits every string in `value`, replacing it with what `f` returns. `pointer` is the JSON pointer of `value`, used
 * to say where any problem is. Objects & arrays are updated in place, the (possibly new) value is returned.
 */
function walk(value: Json, pointer: string, f: (text: string, pointer: string) => string): Json {
  if (typeof value === "string") return f(value, pointer);
  if (Array.isArray(value)) {
    value.forEach((item, i) => value[i] = walk(item, `${pointer}/${i}`, f));
  } else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      value[key] = walk(item, `${pointer}/${key.replaceAll("~", "~0").replaceAll("/", "~1")}`, f);
    }
  }
  return value;
}

function envError(problem: unknown, pointer: string): unknown {
  if (!(problem instanceof Problem)) return problem;
  switch (problem.kind) {
    case "unset":
      return new ConfigError({ kind: "unsetEnvVar", name: problem.text, pointer });
    case "notAllowed":
      return new ConfigError({ kind: "envVarNotAllowed", name: problem.text, pointer });
    case "invalid":
      return new ConfigError({ kind: "invalidInterpolation", pointer, reason: problem.text });
  }
}

const catching = (render: (text: string) => string) => (text: string, pointer: string) => {
  try {
    return render(text);
  } catch (problem) {
    throw envError(problem, pointer);
  }
};

/**
 * Replaces every `${env:...}` reference in every string value of `value`, looking vars up with `vars`.
 *
 * `escapeSecretRefs` escapes `${secret:` in the values of vars, for a config whose secret references are replaced
 * later, see the module docs.
 *
 * Throws a `ConfigError` of kind `unsetEnvVar` for a reference to an unset var that has no default,
 * `envVarNotAllowed` for one to a var that may not be referenced & has no default, or `invalidInterpolation` for a
 * malformed reference.
 */
export function resolve(value: Json, vars: Vars, { escapeSecretRefs = false } = {}): Json {
  return walk(value, "", catching((text) => render(text, vars, escapeSecretRefs)));
}

/** Checks every `${env:...}` reference in `value` is well formed, without resolving any of them. */
export function check(value: Json): void {
  walk(value, "", catching((text) => (render(text, { lookup: () => "", allow: () => true }, false), text)));
}

/** Renders the references in `text`. */
function render(text: string, vars: Vars, escapeSecretRefs: boolean): string {
  if (!hasRefs(text)) return text;

  let out = "";
  let rest = text;
  for (let start = rest.indexOf("$"); start !== -1; start = rest.indexOf("$")) {
    out += rest.slice(0, start);
    rest = rest.slice(start);
    if (rest.startsWith(ESCAPED_ENV_OPEN)) {
      out += ENV_OPEN;
      rest = rest.slice(ESCAPED_ENV_OPEN.length);
    } else if (rest.startsWith(ENV_OPEN)) {
      const after = rest.slice(ENV_OPEN.length);
      const end = after.indexOf("}");
      if (end === -1) throw new Problem("invalid", "a `${env:` reference is missing its closing `}`");
      const body = after.slice(0, end);
      const split = body.indexOf(":-");
      const name = split === -1 ? body : body.slice(0, split);
      const fallback = split === -1 ? undefined : body.slice(split + 2);
      if (!VAR_NAME.test(name)) {
        throw new Problem("invalid", "a `${env:NAME}` reference needs a NAME matching `[A-Za-z_][A-Za-z0-9_]*`");
      }
      const allowed = vars.allow(name);
      const value = allowed ? vars.lookup(name) : undefined;
      if (value !== undefined && (fallback === undefined || value !== "")) {
        out += escapeSecretRefs ? value.replaceAll(SECRET_OPEN, () => ESCAPED_SECRET_OPEN) : value;
      } else if (fallback !== undefined) {
        out += fallback;
      } else {
        throw new Problem(allowed ? "unset" : "notAllowed", name);
      }
      rest = after.slice(end + 1);
    } else {
      out += "$";
      rest = rest.slice(1);
    }
  }
  return out + rest;
}

/**
 * Replaces every `${secret:NAME}` reference in every string value of `value` with what `replace` returns for it.
 * `$${secret:` gives a literal `${secret:`. `pointer` is the JSON pointer of `value`, prefixed to that of each
 * reference. Objects & arrays are updated in place, the (possibly new) value is returned.
 *
 * Throws a `ConfigError` of kind `invalidInterpolation` for a malformed reference, & whatever `replace` throws.
 */
export function replaceSecretRefs(
  value: Json,
  replace: (name: string, pointer: string) => string,
  pointer = "",
): Json {
  return walk(value, pointer, (text, at) => {
    try {
      return renderSecrets(text, (name) => replace(name, at));
    } catch (problem) {
      throw envError(problem, at);
    }
  });
}

/** Checks every `${secret:NAME}` reference in `value` is well formed, without replacing any of them. */
export function checkSecretRefs(value: Json, pointer = ""): void {
  replaceSecretRefs(structuredClone(value), () => "", pointer);
}

function renderSecrets(text: string, replace: (name: string) => string): string {
  if (!text.includes(SECRET_OPEN)) return text;

  let out = "";
  let rest = text;
  for (let start = rest.indexOf("$"); start !== -1; start = rest.indexOf("$")) {
    out += rest.slice(0, start);
    rest = rest.slice(start);
    if (rest.startsWith(ESCAPED_SECRET_OPEN)) {
      out += SECRET_OPEN;
      rest = rest.slice(ESCAPED_SECRET_OPEN.length);
    } else if (rest.startsWith(SECRET_OPEN)) {
      const after = rest.slice(SECRET_OPEN.length);
      const end = after.indexOf("}");
      if (end === -1) throw new Problem("invalid", "a `${secret:` reference is missing its closing `}`");
      const name = after.slice(0, end);
      if (!SECRET_NAME.test(name)) {
        throw new Problem(
          "invalid",
          "a `${secret:NAME}` reference needs a camelCase NAME, matching `[a-z][a-zA-Z0-9]*`",
        );
      }
      out += replace(name);
      rest = after.slice(end + 1);
    } else {
      out += "$";
      rest = rest.slice(1);
    }
  }
  return out + rest;
}
