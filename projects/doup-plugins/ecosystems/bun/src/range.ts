import semver, { type SemVer } from "semver";

/** A single version, as written, eg: `^1.2`, `~1.2.3`, `=1.2.3`, `1.x`, `v1`. */
const SINGLE =
  /^(\^|~>?|=|>=|<=|>|<)?\s*v?(\d+|[xX*])(?:\.(\d+|[xX*]))?(?:\.(\d+|[xX*]))?(-[0-9A-Za-z.-]+)?(\+[0-9A-Za-z.-]+)?$/;

/** Writes `version` to `precision` parts, build metadata is never written as npm ignores it in ranges. */
function formatVersion(version: SemVer, precision: number): string {
  if (precision === 1) return `${version.major}`;
  if (precision === 2) return `${version.major}.${version.minor}`;
  return `${version.major}.${version.minor}.${version.patch}${
    version.prerelease.length > 0 ? `-${version.prerelease.join(".")}` : ""
  }`;
}

/** Whether `version` satisfies `range`, a pre-release only when the range names the same major.minor.patch. */
export function allows(range: string, version: SemVer | string): boolean {
  return semver.satisfies(version, range);
}

/** Rewrites a range in the same style, or null when its style can't be kept, eg: `>=1.2.0 <2`. */
function bumpSingle(range: string, to: SemVer): string | null {
  const match = SINGLE.exec(range);
  if (!match) return null;
  const [, op = "", ...rest] = match;
  const parts = rest.slice(0, 3);
  const prefix = range.slice(0, range.search(/[\dxX*]/)).replace(/v$/, "");

  if (!["", "^", "~", "~>", "="].includes(op)) return null;

  const wildcard = parts.findIndex((p) => p !== undefined && /^[xX*]$/.test(p));
  if (wildcard === 0) return range;
  if (wildcard > 0) {
    // eg: `1.x` & `1.2.*`, keeping how the wildcard was written.
    const kept = [to.major, to.minor].slice(0, wildcard).join(".");
    return `${prefix}${kept}.${parts.slice(wildcard).filter((p) => p !== undefined).join(".")}`;
  }

  const precision = to.prerelease.length > 0 ? 3 : parts.filter((p) => p !== undefined).length;
  return `${prefix}${formatVersion(to, precision)}`;
}

/**
 * Bumps the range `original` so that it allows `to`, keeping its style.
 *
 * - A single `^`, `~`, `=` or bare version keeps its operator & precision, eg: with `to` of `1.9.4`, `1.0.100` becomes
 *   `1.9.4`, `^1.2` becomes `^1.9` & `1` stays `1`. A pre-release `to` is always written in full.
 * - Wildcards keep their shape, eg: `1.x` becomes `2.x`, while `*`, `x` & `""` never change.
 * - Anything else (eg: `>=1.2.0 <2`) is left alone if it already allows `to`, otherwise it is replaced by `^<to>`.
 */
export function bump(original: string, to: SemVer): string {
  const range = original.trim();
  if (range === "" || /^[xX*]$/.test(range)) return original;

  const bumped = bumpSingle(range, to);
  if (bumped !== null && semver.validRange(bumped) !== null && allows(bumped, to)) return bumped;
  if (semver.validRange(range) !== null && allows(range, to)) return original;
  return `^${formatVersion(to, 3)}`;
}

/**
 * Widens the peer range `original` so that it also allows `to`, as raising a peer's lower bound breaks the package's
 * consumers. A range that already allows `to` is kept, otherwise its last alternative is bumped & appended, eg:
 * `^1.2.0` becomes `^1.2.0 || ^2.0.0` & `^1 || ^2` becomes `^1 || ^2 || ^3`.
 */
export function widen(original: string, to: SemVer): string {
  if (semver.validRange(original) !== null && allows(original, to)) return original;
  const alternatives = original.split("||");
  const last = alternatives.at(-1)!.trim();
  const bumped = bump(last, to);
  return original.trim() === "" ? bumped : `${original.trim()} || ${bumped}`;
}
