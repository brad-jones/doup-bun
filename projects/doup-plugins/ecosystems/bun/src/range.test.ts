import { describe, expect, test } from "bun:test";
import semver from "semver";
import { bump, widen } from "./range.ts";

const bumped = (original: string, to: string) => bump(original, semver.parse(to)!);
const widened = (original: string, to: string) => widen(original, semver.parse(to)!);

describe("bump", () => {
  test("keeps the operator & precision", () => {
    expect(bumped("1.0.100", "1.0.228")).toBe("1.0.228");
    expect(bumped("^1.0.100", "1.0.228")).toBe("^1.0.228");
    expect(bumped("^1.2", "1.9.4")).toBe("^1.9");
    expect(bumped("1", "1.9.0")).toBe("1");
    expect(bumped("~0.3.1", "0.3.7")).toBe("~0.3.7");
    expect(bumped("=1.2.3", "2.0.0")).toBe("=2.0.0");
    expect(bumped("v1.2.3", "1.2.4")).toBe("1.2.4");
    expect(bumped("1.2.2", "1.2.3+build.1")).toBe("1.2.3");
  });

  test("breaking bumps raise the range", () => {
    expect(bumped("^1.2", "2.1.0")).toBe("^2.1");
    expect(bumped("^0.3", "0.4.1")).toBe("^0.4");
    expect(bumped("~1.2.3", "1.3.0")).toBe("~1.3.0");
  });

  test("pre-releases are written in full", () => {
    expect(bumped("1.0.0-beta.1", "1.0.0-beta.2")).toBe("1.0.0-beta.2");
    expect(bumped("^1", "2.0.0-rc.1")).toBe("^2.0.0-rc.1");
  });

  test("wildcards keep their shape", () => {
    expect(bumped("*", "9.9.9")).toBe("*");
    expect(bumped("", "9.9.9")).toBe("");
    expect(bumped("1.x", "2.3.4")).toBe("2.x");
    expect(bumped("1.2.*", "1.3.0")).toBe("1.3.*");
  });

  test("other ranges are kept when they allow the version, otherwise replaced", () => {
    expect(bumped(">=1.2.0 <2", "1.9.0")).toBe(">=1.2.0 <2");
    expect(bumped(">=1.2.0 <2", "2.1.0")).toBe("^2.1.0");
    expect(bumped(">=1.2", "5.0.0")).toBe(">=1.2");
    expect(bumped("^1 || ^2", "2.5.0")).toBe("^1 || ^2");
    expect(bumped("1.0.0 - 1.5.0", "1.6.0")).toBe("^1.6.0");
  });
});

describe("widen", () => {
  test("keeps a range that already allows the version", () => {
    expect(widened("^1.2.0", "1.9.0")).toBe("^1.2.0");
    expect(widened("*", "9.0.0")).toBe("*");
  });

  test("appends the bumped last alternative", () => {
    expect(widened("^1.2.0", "2.0.0")).toBe("^1.2.0 || ^2.0.0");
    expect(widened("^1 || ^2", "3.1.0")).toBe("^1 || ^2 || ^3");
    expect(widened(">=16", "15.0.0")).toBe(">=16 || ^15.0.0");
  });
});
