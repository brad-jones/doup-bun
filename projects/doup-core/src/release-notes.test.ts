import type { ReleaseNote } from "@doup/plugin-client";
import { describe, expect, test } from "bun:test";
import { notesForTarget, parseVersion } from "./release-notes.ts";

const note = (version: string): ReleaseNote => ({ version, url: "", body: "" });
const versions = (notes: ReleaseNote[]) => notes.map((n) => n.version);

describe("parseVersion", () => {
  test("parses versions leniently", () => {
    expect(parseVersion("1.2.3")?.version).toBe("1.2.3");
    expect(parseVersion(" v1.2.3 ")?.version).toBe("1.2.3");
    expect(parseVersion("V2")?.version).toBe("2.0.0");
    expect(parseVersion("1.2")?.version).toBe("1.2.0");
    expect(parseVersion("1.2-beta.1")?.version).toBe("1.2.0-beta.1");
    for (const invalid of ["", "latest", "1.x", "1..2", "1.2.3.4", "vv1.2.3"]) {
      expect(parseVersion(invalid)).toBeNull();
    }
  });
});

describe("notesForTarget", () => {
  test("drops notes newer than the target and orders newest first", () => {
    const notes = [note("1.1.0"), note("2.0.0"), note("v1.2.0"), note("1.2.0-rc.1"), note("1.0.1")];
    expect(versions(notesForTarget(notes, "1.2.0"))).toEqual(["v1.2.0", "1.2.0-rc.1", "1.1.0", "1.0.1"]);
    expect(versions(notesForTarget(notes, "2.0.0"))).toEqual(["2.0.0", "v1.2.0", "1.2.0-rc.1", "1.1.0", "1.0.1"]);
  });

  test("keeps notes that can not be compared", () => {
    const notes = [note("nightly"), note("1.1.0"), note("stable"), note("3.0.0")];
    expect(versions(notesForTarget(notes, "2.0.0"))).toEqual(["1.1.0", "nightly", "stable"]);
    expect(versions(notesForTarget(notes, "main"))).toEqual(["3.0.0", "1.1.0", "nightly", "stable"]);
  });
});
