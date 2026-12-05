import type { Dependency, Occurrence } from "@doup/plugin-ecosystem";
import { describe, expect, test } from "bun:test";
import { type Packument, select } from "./lookup.ts";

const occurrence = (range: string, locked: string | null): Occurrence => ({
  manifestPath: "package.json",
  lockPath: locked === null ? null : "bun.lock",
  currentVersion: range,
  lockedVersion: locked,
});

const dependency = (...occurrences: Occurrence[]): Dependency => ({
  name: "foo",
  registry: null,
  currentVersion: "",
  occurrences,
});

/** A packument of `versions`, a deprecated one marked with a `!`, its latest tag being the last stable one. */
function packument(versions: string[], latest?: string): Packument {
  const clean = versions.map((v) => v.replace("!", ""));
  return {
    "dist-tags": { latest: latest ?? clean.filter((v) => !v.includes("-")).at(-1)! },
    versions: Object.fromEntries(
      versions.map((v) => [v.replace("!", ""), v.endsWith("!") ? { deprecated: "no" } : {}]),
    ),
  };
}

describe("select", () => {
  test("next respects the range & latest ignores it", () => {
    expect(select(dependency(occurrence("^1.2.0", "1.2.3")), packument(["1.2.3", "1.9.0", "2.0.0", "2.1.0"])))
      .toEqual({ next: "1.9.0", latest: "2.1.0" });
  });

  test("an up to date dependency has nothing to offer", () => {
    expect(select(dependency(occurrence("^1.0.0", "1.9.0")), packument(["1.8.0", "1.9.0"]))).toBeNull();
  });

  test("deprecated versions & pre-releases are skipped, as is anything past the latest tag", () => {
    const versions = packument(["1.0.0", "1.1.0!", "1.2.0-beta.1", "1.0.1", "2.0.0"], "1.0.1");
    expect(select(dependency(occurrence("^1.0.0", "1.0.0")), versions)).toEqual({ next: "1.0.1", latest: null });
  });

  test("pre-releases aren't offered for ranges without one, nor for any range", () => {
    // Beyond the latest tag, so only the pre-release rule keeps 3.1.0-beta.1 out.
    const versions = packument(["3.0.0", "3.0.1", "3.1.0-beta.1"], "2.0.0");
    expect(select(dependency(occurrence("^3.0.0", "3.0.0")), versions)).toEqual({ next: "3.0.1", latest: null });
    expect(select(dependency(occurrence("*", "3.0.0")), versions)).toEqual({ next: "3.0.1", latest: null });
    expect(select(dependency(occurrence("", null), occurrence("x", null)), packument(["1.0.0"])))
      .toEqual({ next: "1.0.0", latest: null });
  });

  test("pre-releases are offered when already in use", () => {
    const versions = packument(["1.0.0-beta.1", "1.0.0-beta.2"], "1.0.0-beta.2");
    expect(select(dependency(occurrence("^1.0.0-beta.1", "1.0.0-beta.1")), versions))
      .toEqual({ next: "1.0.0-beta.2", latest: null });
  });

  test("next satisfies every occurrence & a lagging one still needs updating", () => {
    expect(select(
      dependency(occurrence("^1.0.0", "1.9.0"), occurrence("<1.5.0", "1.0.0")),
      packument(["1.0.0", "1.4.0", "1.6.0", "1.9.0"]),
    )).toEqual({ next: "1.4.0", latest: "1.9.0" });
  });

  test("without a lockfile the lowest version the range allows is installed", () => {
    expect(select(dependency(occurrence("~1.0.0", null)), packument(["1.0.0", "1.0.5"])))
      .toEqual({ next: "1.0.5", latest: null });
    expect(select(dependency(occurrence("1.0.5", null)), packument(["1.0.0", "1.0.5"]))).toBeNull();
  });

  test("an invalid range is invalid input", () => {
    expect(() => select(dependency(occurrence("not a range", null)), packument(["1.0.0"])))
      .toThrow(expect.objectContaining({ code: -32002 }));
  });
});
