import { ErrorCode } from "@doup/plugin-ecosystem";
import { applyEdits, modify } from "jsonc-parser";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import semver from "semver";
import { fail } from "./errors.ts";

/** Where in a `package.json` a dependency is declared. Every catalog, named or not, is a `catalog`. */
export type Kind =
  | "dependencies"
  | "devDependencies"
  | "optionalDependencies"
  | "peerDependencies"
  | "overrides"
  | "resolutions"
  | "catalog";

const DEPENDENCY_KINDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;

/** A dependency declared in a `package.json`, on a version range of a registry package. */
export interface Declaration {
  kind: Kind;
  /** Where its value is, eg: `["dependencies", "ms"]`. */
  path: string[];
  /** What it is installed as, eg: its key in `dependencies`, which bun.lock keys its package by. */
  alias: string;
  /** The name of the package on the registry, which differs from its alias for `npm:` aliases. */
  name: string;
  /** The version range, without any `npm:<name>@` prefix. */
  range: string;
  /** Whether it is written as `npm:<name>@<range>`. */
  npmAlias: boolean;
}

export interface Manifest {
  /** Relative to the workspace, eg: `packages/app/package.json`. */
  path: string;
  text: string;
  json: Record<string, unknown>;
}

const NAME = /^(?:@[A-Za-z0-9-~][A-Za-z0-9-._~]*\/)?[A-Za-z0-9-~][A-Za-z0-9-._~]*$/;

/** Reads & parses the `package.json` at `path`, relative to the workspace at `root`. */
export async function readManifest(root: string, path: string): Promise<Manifest> {
  let text: string;
  try {
    text = await readFile(join(root, path), "utf8");
  } catch (e) {
    return fail(ErrorCode.Io, `failed to read ${path}`, e instanceof Error ? e.message : String(e));
  }
  return { path, text, json: parseManifest(path, text) };
}

/** Writes `text` to the `package.json` at `path`, relative to the workspace at `root`. */
export async function writeManifest(root: string, path: string, text: string): Promise<void> {
  try {
    await writeFile(join(root, path), text);
  } catch (e) {
    fail(ErrorCode.Io, `failed to write ${path}`, e instanceof Error ? e.message : String(e));
  }
}

function parseManifest(path: string, text: string): Record<string, unknown> {
  let json: unknown;
  try {
    // Bun itself accepts comments & trailing commas in a package.json.
    json = Bun.JSONC.parse(text);
  } catch (e) {
    return fail(ErrorCode.InvalidWorkspace, `failed to parse ${path}`, e instanceof Error ? e.message : String(e));
  }
  if (!isObject(json)) return fail(ErrorCode.InvalidWorkspace, `failed to parse ${path}`, "it is not a JSON object");
  return json;
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** The `name` of a manifest, if it has one. */
export function packageName(manifest: Manifest): string | null {
  return typeof manifest.json.name === "string" ? manifest.json.name : null;
}

/** The globs of a manifest's `workspaces`, either an array or `{ packages }`. */
export function workspacePatterns(manifest: Manifest): string[] {
  const { workspaces } = manifest.json;
  const patterns = Array.isArray(workspaces) ? workspaces : isObject(workspaces) ? workspaces.packages : [];
  return Array.isArray(patterns) ? patterns.filter((p): p is string => typeof p === "string") : [];
}

/**
 * The registry package & range that a value declares, null for anything else, eg: `workspace:*`, `catalog:`,
 * `file:../x`, git & URL dependencies & dist-tags such as `latest`.
 */
export function parseSpec(key: string, value: unknown): Omit<Declaration, "kind" | "path" | "alias"> | null {
  if (typeof value !== "string") return null;
  let name = key;
  let range = value.trim();
  let npmAlias = false;
  if (range.startsWith("npm:")) {
    const rest = range.slice(4);
    const at = rest.indexOf("@", 1);
    if (at < 0) return null;
    [name, range, npmAlias] = [rest.slice(0, at), rest.slice(at + 1).trim(), true];
  }
  if (!NAME.test(name) || semver.validRange(range) === null || semver.minVersion(range) === null) return null;
  return { name, range, npmAlias };
}

/** Every dependency of a manifest that can be updated, in the order they are written. */
export function declarations(manifest: Manifest): Declaration[] {
  const found: Declaration[] = [];
  const add = (kind: Kind, path: string[], table: unknown, nameOf: (key: string) => string = (key) => key) => {
    if (!isObject(table)) return;
    for (const [key, value] of Object.entries(table)) {
      const alias = nameOf(key);
      const spec = parseSpec(alias, value);
      if (spec) found.push({ kind, path: [...path, key], alias, ...spec });
    }
  };

  const { json } = manifest;
  for (const kind of DEPENDENCY_KINDS) add(kind, [kind], json[kind]);
  // Bun only supports top-level overrides & resolutions, nested ones (eg: `parent/child`) aren't valid names.
  add("overrides", ["overrides"], json.overrides);
  add("resolutions", ["resolutions"], json.resolutions, (key) => key.replace(/^\*\*\//, ""));

  const catalogs = (owner: Record<string, unknown>, path: string[]) => {
    add("catalog", [...path, "catalog"], owner.catalog);
    if (isObject(owner.catalogs)) {
      for (const [name, catalog] of Object.entries(owner.catalogs)) {
        add("catalog", [...path, "catalogs", name], catalog);
      }
    }
  };
  catalogs(json, []);
  if (isObject(json.workspaces)) catalogs(json.workspaces, ["workspaces"]);
  return found;
}

/** The value a declaration is written as, given its new `range`. */
export function declaredValue(declaration: Declaration, range: string): string {
  return declaration.npmAlias ? `npm:${declaration.name}@${range}` : range;
}

/** Sets the string at `path` in the JSON `text`, keeping the rest of its formatting. */
export function setValue(text: string, path: string[], value: string): string {
  return applyEdits(text, modify(text, path, value, {}));
}
