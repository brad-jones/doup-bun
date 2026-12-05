import { ErrorCode } from "@doup/plugin-ecosystem";
import { readdir, readFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { fail } from "./errors.ts";

/** Never walked into, whatever the `.gitignore` files say. */
const SKIPPED_DIRS = new Set([".git", "node_modules"]);

interface IgnoreRule {
  /** The dir of the `.gitignore` it is from, relative to the root. */
  base: string;
  glob: Bun.Glob;
  negate: boolean;
  dirOnly: boolean;
  /** Matched against the path relative to `base`, rather than just the name, as the pattern has a `/` in it. */
  anchored: boolean;
}

/** The rules of a `.gitignore` in the dir `base`. */
export function parseGitignore(base: string, text: string): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const line of text.split(/\r?\n/)) {
    let pattern = line.replace(/(?<!\\)\s+$/, "");
    if (pattern === "" || pattern.startsWith("#")) continue;
    const negate = pattern.startsWith("!");
    if (negate) pattern = pattern.slice(1);
    pattern = pattern.replace(/^\\([#!])/, "$1");
    const dirOnly = pattern.endsWith("/");
    if (dirOnly) pattern = pattern.slice(0, -1);
    const anchored = pattern.includes("/");
    if (anchored) pattern = pattern.replace(/^\//, "");
    if (pattern === "") continue;
    rules.push({ base, glob: new Bun.Glob(pattern), negate, dirOnly, anchored });
  }
  return rules;
}

/** Whether `path`, relative to the root, is ignored by `rules`. The last rule that matches wins, like git. */
export function isIgnored(rules: IgnoreRule[], path: string, isDir: boolean): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.dirOnly && !isDir) continue;
    let rel = path;
    if (rule.base !== "") {
      if (!path.startsWith(`${rule.base}/`)) continue;
      rel = path.slice(rule.base.length + 1);
    }
    if (rule.glob.match(rule.anchored ? rel : posix.basename(rel))) ignored = !rule.negate;
  }
  return ignored;
}

/**
 * Every file beneath `root`, relative to it & sorted. `.git` & `node_modules` are always skipped & the `.gitignore`
 * files found along the way are honoured, so that vendored & generated `package.json` files aren't updated.
 */
export async function walk(root: string, dir = "", rules: IgnoreRule[] = []): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(join(root, dir), { withFileTypes: true });
  } catch (e) {
    return fail(ErrorCode.Io, `failed to read ${dir || "."}`, e instanceof Error ? e.message : String(e));
  }
  if (entries.some((e) => e.isFile() && e.name === ".gitignore")) {
    const path = dir === "" ? ".gitignore" : `${dir}/.gitignore`;
    try {
      rules = [...rules, ...parseGitignore(dir, await readFile(join(root, path), "utf8"))];
    } catch (e) {
      return fail(ErrorCode.Io, `failed to read ${path}`, e instanceof Error ? e.message : String(e));
    }
  }

  const files: string[] = [];
  for (const entry of entries) {
    const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
    if (entry.isDirectory()) {
      if (!SKIPPED_DIRS.has(entry.name) && !isIgnored(rules, path, true)) files.push(...await walk(root, path, rules));
    } else if (entry.isFile() && !isIgnored(rules, path, false)) files.push(path);
  }
  return files.sort();
}
