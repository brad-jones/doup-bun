import type { ReleaseNote } from "@doup/plugin-client";
import semver, { SemVer } from "semver";

/**
 * Parses `version` as semver, leniently: a leading `v` is ignored & missing minor or patch numbers are taken as `0`,
 * eg: `v1.2` is `1.2.0`. Anything else that isn't semver gives `null`.
 */
export function parseVersion(version: string): SemVer | null {
  let text = version.trim();
  if (text.startsWith("v") || text.startsWith("V")) text = text.slice(1);
  const strict = (text: string) => /^\d/.test(text) ? semver.parse(text) : null;
  const parsed = strict(text);
  if (parsed) return parsed;

  const split = text.search(/[-+]/);
  const core = split === -1 ? text : text.slice(0, split);
  const rest = split === -1 ? "" : text.slice(split);
  const parts = core.split(".");
  if (parts.length >= 3 || !parts.every((part) => /^\d+$/.test(part))) return null;
  return strict(`${core}${".0".repeat(3 - parts.length)}${rest}`);
}

/**
 * The notes worth showing for an update to `target`, newest first.
 *
 * Notes for versions newer than `target` are dropped, which matters as notes are fetched once per dependency, up to its
 * newest target, then shared by its `next` & `latest` pull requests. Notes whose version (or `target`) can't be parsed
 * are kept, after the rest, in the order they were given.
 */
export function notesForTarget(notes: readonly ReleaseNote[], target: string): ReleaseNote[] {
  const to = parseVersion(target);
  return notes
    .map((note) => ({ note, version: parseVersion(note.version) }))
    .filter(({ version }) => version === null || to === null || semver.compareBuild(version, to) <= 0)
    .sort((a, b) => {
      if (a.version && b.version) return semver.compareBuild(b.version, a.version);
      if (a.version) return -1;
      if (b.version) return 1;
      return 0;
    })
    .map(({ note }) => note);
}
