import { DoupRepoPlugin } from "@doup/config";
import type { ReleaseNote } from "@doup/plugin-client";
import { describe, expect, test } from "bun:test";
import type { PlannedUpdate, Target } from "./action.ts";
import {
  cellCode,
  closeComment,
  code,
  commitMessage,
  html,
  MAX_BODY_LEN,
  prBody,
  prContent,
  releaseNotes,
} from "./content.ts";
import { Fingerprint, PluginFingerprint } from "./fingerprint.ts";
import { describeReason } from "./reason.ts";

const update = (target: Target, companion: Target | null): PlannedUpdate => ({
  ecosystem: new DoupRepoPlugin("ecosystem", "cargo"),
  dependency: {
    name: "serde",
    registry: null,
    occurrences: [{
      manifestPath: "Cargo.toml",
      lockPath: "Cargo.lock",
      currentVersion: "^1.0 || ^0.9",
      lockedVersion: "1.0.0",
    }],
    currentVersion: "1.0.0",
  },
  target,
  companion,
  fingerprint: new Fingerprint(new PluginFingerprint("sha256:aa"), new PluginFingerprint("sha256:bb")),
});

const next = () => update({ version: "1.1.0", kind: "next" }, { version: "2.0.0", kind: "latest" });
const latest = () => update({ version: "2.0.0", kind: "latest" }, { version: "1.1.0", kind: "next" });
const note = (version: string, body: string): ReleaseNote => ({
  version,
  url: `https://example.com/${version}`,
  body,
});

describe("content", () => {
  test("the commit message names the update", () => {
    expect(commitMessage(next())).toBe("chore(doup): update serde from 1.0.0 to 1.1.0");
    const content = prContent("main", latest(), [], null);
    expect(content.title).toBe("chore(doup): update serde from 1.0.0 to 2.0.0");
    expect(content.fingerprint).toBe(latest().fingerprint.toString());
    expect([content.baseBranch, content.version]).toEqual(["main", "2.0.0"]);
  });

  test("the body summarises the update", () => {
    const body = prBody(next(), [], null);
    expect(body.startsWith("Updates `serde` from `1.0.0` to `1.1.0`.\n")).toBe(true);
    expect(body).toContain("| `serde` | `cargo` | default | `1.0.0` | `1.1.0` |");
    expect(body).toContain("| `Cargo.toml` | `^1.0 \\|\\| ^0.9` | `Cargo.lock` | `1.0.0` |");
    expect(body).toContain("_No release notes were found for this update._");
    expect(body).toContain("Close it to ignore this version");
  });

  test("next and latest bodies point at each other", () => {
    const nextBody = prBody(next(), [], null);
    expect(nextBody).not.toContain("[!WARNING]");
    expect(nextBody).toContain("> `2.0.0`, the latest release, is outside your version constraints");

    const latestBody = prBody(latest(), [], null);
    expect(latestBody).toContain("> [!WARNING]\n> `2.0.0` is the latest release of `serde`");
    expect(latestBody).toContain("> `1.1.0`, the newest version within your version constraints");
  });

  test("release notes are filtered to the target, newest first", () => {
    const notes = [note("1.0.1", "fixes"), note("2.0.0", "breaking"), note("1.1.0", "")];
    const body = prBody(next(), notes, null);
    expect(body).not.toContain("2.0.0</summary>");
    const newest = body.indexOf("<details open>\n<summary>1.1.0</summary>");
    const older = body.indexOf("<details>\n<summary>1.0.1</summary>");
    expect(newest).toBeGreaterThan(-1);
    expect(older).toBeGreaterThan(newest);
    expect(body).toContain("[Full release notes](https://example.com/1.0.1)\n\nfixes\n");
    expect(body).toContain("_No release notes were provided for this version._");

    expect(prBody(latest(), notes, null)).toContain("<details open>\n<summary>2.0.0</summary>");
  });

  test("missing release notes are explained", () => {
    expect(prBody(next(), null, null)).toContain("_doup couldn't fetch the release notes for this update._");
  });

  test("the update reason is noted", () => {
    const reason = { kind: "behindDefaultBranch" } as const;
    expect(prBody(next(), [], reason)).toContain(`_${describeReason(reason)}_`);
  });

  test("release notes that do not fit become links, then a count", () => {
    const notes = [5, 4, 3, 2, 1, 0].map((patch) => note(`1.0.${patch}`, "x".repeat(400)));
    let section = releaseNotes(notes, 1_200);
    expect(Buffer.byteLength(section)).toBeLessThanOrEqual(1_200);
    expect(section).toContain("<summary>1.0.5</summary>");
    expect(section).toContain("Older releases, too long to include here:");
    expect(section).not.toContain("<summary>1.0.0</summary>");

    section = releaseNotes(notes, 900);
    expect(section).toContain("- [1.0.4](https://example.com/1.0.4)\n");

    section = releaseNotes(notes, 100);
    expect(section).toContain("_...and 6 older release(s)._");
  });

  test("huge release notes never overflow the body, counted in bytes", () => {
    const notes = Array.from({ length: 200 }, (_, patch) => note(`1.0.${patch}`, "ÿ".repeat(5_000)));
    const body = prBody(update({ version: "1.0.200", kind: "next" }, null), notes, null);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(MAX_BODY_LEN);
    expect(body.endsWith("</sub>\n")).toBe(true);
  });

  test("markdown is escaped", () => {
    expect(code("a`b")).toBe("`` a`b ``");
    expect(cellCode("a|b")).toBe("`a\\|b`");
    expect(html("<b>&")).toBe("&lt;b&gt;&amp;");
  });

  test("the close comment explains why", () => {
    const comment = closeComment({ kind: "upToDate" });
    expect(comment.startsWith(describeReason({ kind: "upToDate" }))).toBe(true);
    expect(comment).toContain("Closed automatically by [doup]");
  });
});
