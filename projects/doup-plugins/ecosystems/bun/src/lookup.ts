import { type Dependency, ErrorCode, type Occurrence, type Versions } from "@doup/plugin-ecosystem";
import semver, { type SemVer } from "semver";
import { z } from "zod";
import { fail, parseResponse } from "./errors.ts";
import { allows } from "./range.ts";

/** The fields of a registry's (abbreviated) packument that are used. */
export const Packument = z.object({
  "dist-tags": z.record(z.string(), z.string()).default({}),
  versions: z.record(z.string(), z.object({ deprecated: z.union([z.string(), z.boolean()]).optional() }).loose()),
});

export type Packument = z.infer<typeof Packument>;

/** Parses a registry's response for a package. */
export function parsePackument(value: unknown, name: string): Packument {
  return parseResponse(Packument, value, `registry ${name}`);
}

/** The ranges of every occurrence, which discover only ever records valid ones of. */
export function ranges(name: string, occurrences: Occurrence[]): string[] {
  return occurrences.map((o) => {
    if (semver.validRange(o.currentVersion) === null) {
      fail(ErrorCode.InvalidInput, `invalid version range \`${o.currentVersion}\` for ${name}`);
    }
    return o.currentVersion;
  });
}

/**
 * The lowest version installed across `occurrences`: an occurrence's locked version, or the lowest version its range
 * allows without a lock. Null without occurrences.
 */
export function installed(name: string, occurrences: Occurrence[]): SemVer | null {
  const versions = occurrences.map((o) => {
    if (o.lockedVersion !== null) {
      const locked = semver.parse(o.lockedVersion);
      return locked ?? fail(ErrorCode.InvalidInput, `invalid locked version \`${o.lockedVersion}\` for ${name}`);
    }
    return semver.minVersion(o.currentVersion);
  }).filter((v): v is SemVer => v !== null);
  return versions.length === 0 ? null : versions.reduce((min, v) => (v.compare(min) < 0 ? v : min));
}

/**
 * Whether a range was written with a pre-release, eg: `^1.0.0-beta.1`. `*` has no version at all & the `-0` of the
 * upper bound that `^1.2.3` expands to (`<2.0.0-0`) is semver's, not the range's.
 */
function namesPrerelease(range: string): boolean {
  return new semver.Range(range).set.flat().some(({ operator, semver: version }) =>
    version instanceof semver.SemVer && version.prerelease.length > 0 &&
    !(operator === "<" && version.prerelease.length === 1 && version.prerelease[0] === 0)
  );
}

/** What is installed & what could be installed for a dependency. */
export interface Analysis {
  installed: SemVer | null;
  ranges: string[];
  /**
   * Every version that may be offered. Deprecated versions are never included, pre-releases only when the dependency
   * already uses one & nothing newer than the `latest` dist-tag unless the dependency is already beyond it.
   */
  candidates: SemVer[];
}

export function analyse(dependency: Dependency, packument: Packument): Analysis {
  const declared = ranges(dependency.name, dependency.occurrences);
  const current = installed(dependency.name, dependency.occurrences);
  const allowPrerelease = (current?.prerelease.length ?? 0) > 0 || declared.some(namesPrerelease);

  const latestTag = semver.parse(packument["dist-tags"].latest ?? "");
  const ceiling = latestTag && !(current && current.compare(latestTag) > 0) ? latestTag : null;

  const candidates: SemVer[] = [];
  for (const [raw, meta] of Object.entries(packument.versions)) {
    const version = semver.parse(raw);
    if (!version || (meta.deprecated !== undefined && meta.deprecated !== false)) continue;
    if (version.prerelease.length > 0 && !allowPrerelease) continue;
    if (ceiling && version.compare(ceiling) > 0) continue;
    candidates.push(version);
  }
  return { installed: current, ranges: declared, candidates };
}

const max = (versions: SemVer[]) => versions.reduce<SemVer | null>((m, v) => (!m || v.compare(m) > 0 ? v : m), null);

/**
 * Chooses the versions to offer for `dependency`:
 *
 * - `next` is the highest candidate that every occurrence's range allows.
 * - `latest` is the highest candidate overall, if it is newer than `next`.
 *
 * Null when nothing newer than the installed version exists.
 */
export function select(dependency: Dependency, packument: Packument): Versions | null {
  const { installed, ranges, candidates } = analyse(dependency, packument);
  const next = max(candidates.filter((v) => ranges.every((range) => allows(range, v))));
  if (!next || !installed) return null;
  const highest = max(candidates)!;
  const latest = highest.compare(next) > 0 ? highest : null;
  if ((latest ?? next).compare(installed) <= 0) return null;
  return { next: next.version, latest: latest?.version ?? null };
}

/** Parses the target version of a call, failing with `invalidInput`. */
export function parseTarget(name: string, to: string): SemVer {
  const version = semver.parse(to);
  return version ?? fail(ErrorCode.InvalidInput, `invalid version \`${to}\` for ${name}`);
}
