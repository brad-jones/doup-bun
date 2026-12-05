import type { Dependency } from "@doup/plugin-ecosystem";
import { describe, expect, test } from "bun:test";
import semver from "semver";
import type { Fetch } from "./http.ts";
import {
  githubRepo,
  notesFromChangelog,
  notesFromReleases,
  releaseNotes,
  sourceOf,
  tagVersion,
  versionsBetween,
} from "./release-notes.ts";

const versions = (...v: string[]) => v.map((x) => semver.parse(x)!);

const dependency: Dependency = {
  name: "@acme/widgets",
  registry: null,
  currentVersion: "1.0.0",
  occurrences: [{
    manifestPath: "package.json",
    lockPath: "bun.lock",
    currentVersion: "^1.0.0",
    lockedVersion: "1.0.0",
  }],
};

describe("repositories", () => {
  test("are parsed from every form npm allows", () => {
    for (
      const url of [
        "https://github.com/acme/widgets",
        "git+https://github.com/acme/widgets.git",
        "git+ssh://git@github.com/acme/widgets.git",
        "git@github.com:acme/widgets.git",
        "git://github.com/acme/widgets",
        "https://www.github.com/acme/widgets/tree/main/packages/x",
        "github:acme/widgets",
        "acme/widgets",
      ]
    ) {
      expect(githubRepo(url)).toEqual({ owner: "acme", name: "widgets" });
    }
    expect(githubRepo("https://gitlab.com/acme/widgets")).toBeNull();
    expect(githubRepo("gitlab:acme/widgets")).toBeNull();
  });

  test("keep the package's dir within a monorepo", () => {
    expect(sourceOf({ repository: { url: "git+https://github.com/acme/mono.git", directory: "packages/w/" } }, "x"))
      .toEqual({ repo: { owner: "acme", name: "mono" }, directory: "packages/w" });
    expect(sourceOf({ repository: "acme/widgets" }, "x")).toEqual({
      repo: { owner: "acme", name: "widgets" },
      directory: null,
    });
    expect(sourceOf({}, "x")).toBeNull();
  });
});

describe("release tags", () => {
  test("may name the package", () => {
    const tag = (t: string) => {
      const found = tagVersion(t, "@acme/widgets");
      return found && [found.version.version, found.named];
    };
    expect(tag("v1.2.3")).toEqual(["1.2.3", false]);
    expect(tag("1.2.3")).toEqual(["1.2.3", false]);
    expect(tag("@acme/widgets@1.2.3")).toEqual(["1.2.3", true]);
    expect(tag("widgets@v1.2.3")).toEqual(["1.2.3", true]);
    expect(tag("widgets-v1.2.3")).toEqual(["1.2.3", true]);
    expect(tag("nightly")).toBeNull();
  });

  test("naming the package wins over a bare version & drafts are ignored", () => {
    const release = (tag_name: string, draft = false) => ({
      tag_name,
      html_url: `u/${tag_name}`,
      body: tag_name,
      draft,
    });
    const notes = notesFromReleases(
      "@acme/widgets",
      [release("v1.1.0"), release("@acme/widgets@1.1.0"), release("v1.2.0", true), release("v9.9.9")],
      versions("1.2.0", "1.1.0"),
    );
    expect(notes).toEqual([{ version: "1.1.0", url: "u/@acme/widgets@1.1.0", body: "@acme/widgets@1.1.0" }]);
  });
});

describe("changelogs", () => {
  const changelog = [
    "# @acme/widgets",
    "",
    "## 1.2.0",
    "",
    "### Minor Changes",
    "",
    "- Added [a thing](https://example.com).",
    "",
    "```md",
    "## 1.1.5",
    "```",
    "",
    "## [1.1.0] - 2024-01-31",
    "",
    "- Fixed it.",
    "## 1.0.0",
  ].join("\n");

  test("sections run until the next heading of the same level", () => {
    const repo = { owner: "acme", name: "mono" };
    expect(notesFromChangelog(repo, "packages/w/CHANGELOG.md", changelog, versions("1.2.0", "1.1.5", "1.1.0")))
      .toEqual([
        {
          version: "1.2.0",
          url: "https://github.com/acme/mono/blob/HEAD/packages/w/CHANGELOG.md#120",
          body: "### Minor Changes\n\n- Added [a thing](https://example.com).\n\n```md\n## 1.1.5\n```",
        },
        {
          version: "1.1.0",
          url: "https://github.com/acme/mono/blob/HEAD/packages/w/CHANGELOG.md#110---2024-01-31",
          body: "- Fixed it.",
        },
      ]);
  });
});

describe("releaseNotes", () => {
  test("prefers releases, filling in from the package's changelog", async () => {
    const requested: string[] = [];
    const responses: Record<string, [number, unknown]> = {
      "https://registry.npmjs.org/@acme%2fwidgets": [200, {
        "dist-tags": { latest: "1.2.0" },
        versions: { "1.0.0": {}, "1.1.0": {}, "1.2.0": {}, "2.0.0-beta.1": {} },
      }],
      "https://registry.npmjs.org/@acme%2fwidgets/1.2.0": [200, {
        repository: { url: "git+https://github.com/acme/mono.git", directory: "packages/w" },
      }],
      "https://api.github.com/repos/acme/mono/releases?per_page=100&page=1": [200, [
        { tag_name: "@acme/widgets@1.2.0", html_url: "https://github.com/r/1.2.0", body: "new" },
      ]],
      "https://raw.githubusercontent.com/acme/mono/HEAD/packages/w/CHANGELOG.md": [404, "Not Found"],
      "https://raw.githubusercontent.com/acme/mono/HEAD/CHANGELOG.md": [200, "## 1.1.0\nold\n"],
    };
    const fetch: Fetch = async (url, init) => {
      requested.push(`${url} ${new Headers(init.headers).get("authorization")}`);
      const [status, body] = responses[url] ?? [500, "unexpected"];
      return new Response(typeof body === "string" ? body : JSON.stringify(body), { status });
    };

    const registry = { url: "https://registry.npmjs.org/", authorization: "Bearer npm" };
    const notes = await releaseNotes({ fetch, registry, githubToken: "gh" }, dependency, "1.2.0");
    expect(notes).toEqual([
      { version: "1.2.0", url: "https://github.com/r/1.2.0", body: "new" },
      { version: "1.1.0", url: "https://github.com/acme/mono/blob/HEAD/CHANGELOG.md#110", body: "old" },
    ]);
    // Each token is only sent to its own host.
    expect(requested).toEqual([
      "https://registry.npmjs.org/@acme%2fwidgets Bearer npm",
      "https://registry.npmjs.org/@acme%2fwidgets/1.2.0 Bearer npm",
      "https://api.github.com/repos/acme/mono/releases?per_page=100&page=1 Bearer gh",
      "https://raw.githubusercontent.com/acme/mono/HEAD/packages/w/CHANGELOG.md null",
      "https://raw.githubusercontent.com/acme/mono/HEAD/CHANGELOG.md null",
    ]);
  });

  test("the versions wanted are those after the installed one up to the target", () => {
    const packument = {
      "dist-tags": { latest: "2.0.0" },
      versions: { "0.9.0": {}, "1.0.0": {}, "1.1.0": {}, "2.0.0": {} },
    };
    expect(versionsBetween(dependency, packument, "1.1.0").map((v) => v.version)).toEqual(["1.1.0"]);
    expect(() => versionsBetween(dependency, packument, "nope")).toThrow(expect.objectContaining({ code: -32002 }));
  });
});
