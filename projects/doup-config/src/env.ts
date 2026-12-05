/**
 * Converts environment variables into a nested JSON value, the same way .NET's configuration reads them: the prefix
 * and a single `_`, then a path whose segments are separated by `__`.
 *
 * Examples (prefix = "APP"):
 *   APP_GIT_BACKEND=x       -> {"gitBackend":"x"}
 *   APP_FOO__BAR=baz        -> {"foo":{"bar":"baz"}}
 *   APP_LIST__0=a           -> {"list":["a"]}
 *   APP_LIST__1__KEY_PATH=x -> {"list":[null,{"keyPath":"x"}]}
 *
 * Each segment becomes a camelCase key, as every config key is camelCase: it is lowercased, & a single `_` starts a
 * new word, eg: `KEY_PATH` is `keyPath`. Only `__` goes a level deeper.
 *
 * Limitations:
 * - Values are always strings; schemas accept numeric & boolean strings wherever they take a number or boolean.
 * - Keys that aren't camelCase (eg: `some_key` or `URL` in a plugin's `with`) can't be targeted.
 * - Every var sharing the prefix becomes a key, and the schemas reject keys they don't know (other than in `with`
 *   config), so eg: `DOUP_BOT_LOG` fails validation.
 * - A segment that is empty, or starts or ends with `_`, is an error rather than being guessed at, eg: `APP__X`,
 *   `APP_X___Y` or `APP_X__`.
 */
import { ConfigError } from "./errors.ts";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

/** Numeric segments above this are treated as plain object keys, so a stray `FOO_999999999=x` can't allocate a gigantic array. */
export const MAX_ARRAY_INDEX = 65_535;

const SEPARATOR = "__";

type Segment = { key: string } | { index: number };

export const isObject = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** Reads the process environment, see `layeredVarsToValue`. */
export function envValue(prefix: string, scope?: string | null): Json {
  const vars = Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined);
  return layeredVarsToValue(vars, prefix, scope);
}

const needle = (prefix: string) => `${prefix.replace(/_+$/, "")}_`;

/** Whether `rest` (what follows `<prefix>_`) is `<n>` or starts `<n>_`, eg: `0_PLATFORM__USE`. */
function isScoped(rest: string): boolean {
  const first = rest.split("_")[0]!;
  return /^[0-9]+$/.test(first);
}

/**
 * Builds a value from vars starting with `<prefix>_`, then, if given, merges vars starting with `<scope>_` over the
 * top, eg: prefix `DOUP_REPO` with scope `DOUP_REPO_0`.
 *
 * Vars that look like a scope (`<prefix>_<n>_...`) are left out of the prefix layer, as no config's top-level key is
 * a number; this frees `<prefix>_<n>` up for use as a scope.
 */
export function layeredVarsToValue(
  vars: Iterable<readonly [string, string]>,
  prefix: string,
  scope?: string | null,
): Json {
  const all = [...vars];
  const start = needle(prefix);
  const base = all.filter(([name]) => !(name.startsWith(start) && isScoped(name.slice(start.length))));
  const value = varsToValue(base, prefix);
  return scope ? merge(value, varsToValue(all, scope)) : value;
}

/** Same as `envValue` but takes any (name, value) pairs, and has no scope. */
export function varsToValue(vars: Iterable<readonly [string, string]>, prefix: string): Json {
  const start = needle(prefix);
  // Sorted, so the output is deterministic whatever the env's order.
  const matched = [...vars].filter(([name]) => name.startsWith(start)).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);

  let root: Json = null;
  for (const [name, value] of matched) {
    const path = parsePath(name.slice(start.length));
    if (path === null) throw new ConfigError({ kind: "invalidEnvVar", name });
    root = insert(root, path, value);
  }
  return root ?? {};
}

/**
 * Overlays `over` onto `base`, returning the result (`base` is modified in place where it can be). Objects merge by
 * key & arrays by index; a `null` in `over` means "no override" (sparse array padding), anything else replaces.
 */
export function merge(base: Json, over: Json): Json {
  if (over === null) return base;
  if (isObject(base) && isObject(over)) {
    for (const [key, value] of Object.entries(over)) {
      base[key] = Object.hasOwn(base, key) ? merge(base[key]!, value) : value;
    }
    return base;
  }
  if (Array.isArray(base) && Array.isArray(over)) {
    over.forEach((value, i) => {
      if (i < base.length) base[i] = merge(base[i]!, value);
      else base.push(value);
    });
    return base;
  }
  return over;
}

/** `KEY_PATH` → `keyPath`. */
const camelCase = (segment: string) =>
  segment.toLowerCase().replace(/_([^_])/g, (_, first: string) => first.toUpperCase());

/** Splits `text` (what follows `<prefix>_`) into segments, or `null` if any is invalid. */
function parsePath(text: string): Segment[] | null {
  const segments: Segment[] = [];
  for (const part of text.split(SEPARATOR)) {
    if (part === "" || part.startsWith("_") || part.endsWith("_")) return null;
    const index = /^[0-9]+$/.test(part) ? Number(part) : NaN;
    segments.push(index <= MAX_ARRAY_INDEX ? { index } : { key: camelCase(part) });
  }
  return segments;
}

/**
 * Walks `path` from `node`, creating objects & arrays as needed, returning the updated node. A node of the wrong
 * shape (eg: a string where an object is needed) is replaced; as vars are processed in sorted order, the result is
 * deterministic.
 */
function insert(node: Json, path: Segment[], leaf: string): Json {
  const [segment, ...rest] = path;
  if (segment === undefined) return leaf;
  if ("key" in segment) {
    const object = isObject(node) ? node : {};
    object[segment.key] = insert(Object.hasOwn(object, segment.key) ? object[segment.key]! : null, rest, leaf);
    return object;
  }
  const array = Array.isArray(node) ? node : [];
  while (array.length <= segment.index) array.push(null);
  array[segment.index] = insert(array[segment.index]!, rest, leaf);
  return array;
}
