import type { Dependency, ReleaseNote } from "@doup/plugin-ecosystem";
import semver, { type SemVer } from "semver";
import { z } from "zod";
import { parseResponse } from "./errors.ts";
import { type Fetch, get, json, success } from "./http.ts";
import { analyse, type Packument, parseTarget } from "./lookup.ts";
import { fetchPackument, fetchVersion } from "./npm.ts";
import type { Registry } from "./registry.ts";

const GITHUB_API = "https://api.github.com";
const RAW_GITHUB = "https://raw.githubusercontent.com";
const RELEASES_PER_PAGE = 100;
const MAX_RELEASE_PAGES = 5;

/** A repository hosted on github.com. */
export interface GithubRepo {
  owner: string;
  name: string;
}

/** Where a package's source lives, `directory` being its dir within a monorepo. */
export interface Source {
  repo: GithubRepo;
  directory: string | null;
}

/** The versions a release note is wanted for, newest first: every candidate after the installed version up to `to`. */
export function versionsBetween(dependency: Dependency, packument: Packument, to: string): SemVer[] {
  const target = parseTarget(dependency.name, to);
  const { installed, candidates } = analyse(dependency, packument);
  if (!installed) return [];
  return candidates
    .filter((v) => v.compare(installed) > 0 && v.compare(target) <= 0)
    .sort((a, b) => b.compare(a))
    .filter((v, i, all) => i === 0 || v.compare(all[i - 1]!) !== 0);
}

/**
 * Parses a github.com repository out of the `repository` of a `package.json`, eg: `https://github.com/o/r`,
 * `git+ssh://git@github.com/o/r.git`, `github:o/r` or npm's `o/r` shorthand. Anything below the repository (eg:
 * `/tree/main/pkg`) & a `.git` suffix are ignored.
 */
export function githubRepo(url: string): GithubRepo | null {
  let path = url.trim();
  const shorthand = /^(?:github:)?([^/:@\s]+\/[^/:@\s]+)$/.exec(path);
  if (shorthand) path = shorthand[1]!;
  else {
    const scheme = [
      "git+https://",
      "git+ssh://git@",
      "git+ssh://",
      "https://",
      "http://",
      "git://",
      "ssh://git@",
      "git@",
    ]
      .find((s) => path.startsWith(s));
    if (!scheme) return null;
    path = path.slice(scheme.length).replace(/^www\./, "");
    if (!/^github\.com[/:]/.test(path)) return null;
    path = path.slice("github.com/".length);
  }
  const [owner, name] = path.split(/[/#?]/);
  const valid = (s: string | undefined): s is string => !!s && /^[A-Za-z0-9._-]+$/.test(s);
  const repo = name?.replace(/\.git$/, "");
  return valid(owner) && valid(repo) ? { owner, name: repo } : null;
}

const VersionDoc = z.object({
  repository: z.union([
    z.string(),
    z.object({ url: z.string().optional(), directory: z.string().optional() }).loose(),
  ]).optional(),
}).loose();

/** Where the package published as `versionDoc` (its `package.json` on the registry) is developed, if on GitHub. */
export function sourceOf(versionDoc: unknown, what: string): Source | null {
  const { repository } = parseResponse(VersionDoc, versionDoc, what);
  const url = typeof repository === "string" ? repository : repository?.url;
  const repo = url ? githubRepo(url) : null;
  if (!repo) return null;
  const directory = typeof repository === "object" && repository.directory
    ? repository.directory.replace(/^\.?\/+|\/+$/g, "") || null
    : null;
  return { repo, directory };
}

const GithubRelease = z.object({
  tag_name: z.string(),
  html_url: z.string(),
  body: z.string().nullable().optional(),
  draft: z.boolean().default(false),
});

export type GithubRelease = z.infer<typeof GithubRelease>;

/** Parses the JSON returned by GitHub's list releases endpoint. */
export function parseReleases(value: unknown): GithubRelease[] {
  return parseResponse(z.array(GithubRelease), value, "GitHub releases");
}

/**
 * The version a release tag stands for & whether it names the package, eg: `v1.2.3` & `1.2.3` don't but
 * `ms@1.2.3`, `@scope/pkg@v1.2.3`, `pkg-v1.2.3` & `pkg/1.2.3` do.
 */
export function tagVersion(tag: string, name: string): { version: SemVer; named: boolean } | null {
  const lower = tag.toLowerCase();
  for (const prefix of new Set([name, name.replace(/^@[^/]+\//, "")])) {
    for (const separator of ["@", "-", "_", "/"]) {
      if (!lower.startsWith(`${prefix.toLowerCase()}${separator}`)) continue;
      const version = semver.parse(tag.slice(prefix.length + 1).replace(/^v/, ""));
      if (version) return { version, named: true };
    }
  }
  const version = semver.parse(tag.replace(/^v/, ""));
  return version ? { version, named: false } : null;
}

/**
 * A release note for each of the `wanted` versions that has a release. A tag naming the package wins over a bare
 * version, which in a monorepo may be another package's. Drafts are ignored as they aren't public.
 */
export function notesFromReleases(name: string, releases: GithubRelease[], wanted: SemVer[]): ReleaseNote[] {
  const found = new Map<string, { note: ReleaseNote; named: boolean }>();
  for (const release of releases.filter((r) => !r.draft)) {
    const tag = tagVersion(release.tag_name, name);
    if (!tag || !wanted.some((w) => w.compare(tag.version) === 0)) continue;
    const key = tag.version.version;
    const existing = found.get(key);
    if (existing && (existing.named || !tag.named)) continue;
    found.set(key, { note: { version: key, url: release.html_url, body: release.body ?? "" }, named: tag.named });
  }
  return [...found.values()].map((f) => f.note);
}

interface Heading {
  /** Zero based index of the line the heading is on. */
  line: number;
  level: number;
  text: string;
  /** The anchor GitHub generates for it. */
  anchor: string;
}

/** The ATX headings (`## Title`) of `markdown`, skipping anything inside fenced code blocks. */
function headings(markdown: string): Heading[] {
  const found: Heading[] = [];
  const seen = new Map<string, number>();
  let fence: string | null = null;
  for (const [line, content] of markdown.split(/\r?\n/).entries()) {
    const trimmed = content.trimStart();
    const marker = /^(`{3,}|~{3,})/.exec(trimmed)?.[1]?.[0];
    if (marker) {
      if (fence === null) fence = marker;
      else if (fence === marker) fence = null;
      continue;
    }
    // Markdown allows up to three spaces of indentation before a heading.
    if (fence !== null || content.length - trimmed.length > 3) continue;
    const heading = /^(#{1,6})[ \t]+(.*)$/.exec(trimmed);
    if (!heading) continue;
    const text = heading[2]!.trim().replace(/#+$/, "").trim();
    const base = slug(text);
    const count = seen.get(base) ?? 0;
    seen.set(base, count + 1);
    found.push({ line, level: heading[1]!.length, text, anchor: count === 0 ? base : `${base}-${count}` });
  }
  return found;
}

/** The first version a changelog heading names, eg: `[1.2.3] - 2024-01-31`, `v1.2.3` or `pkg@1.2.3`. */
function headingVersion(text: string): SemVer | null {
  for (const token of text.split(/[\s[\](),:*`]+/)) {
    const version = semver.parse(token.replace(/^.*@/, "").replace(/^v/, ""));
    if (version) return version;
  }
  return null;
}

/** How GitHub turns a heading into an anchor: lowercased, punctuation removed & spaces made hyphens. */
function slug(heading: string): string {
  // A link renders as its text, so its destination is dropped.
  return heading.replace(/\]\([^)]*\)/g, "]").toLowerCase().replace(/[^\p{L}\p{N} _-]/gu, "").replace(/ /g, "-");
}

/**
 * A release note for each of the `wanted` versions with a section in `changelog`, the `CHANGELOG.md` at `path` of
 * `repo`. A section starts at a heading naming the version & runs until the next heading of the same or a higher
 * level, so the `### Patch Changes` of changesets are included.
 */
export function notesFromChangelog(repo: GithubRepo, path: string, changelog: string, wanted: SemVer[]): ReleaseNote[] {
  const found = headings(changelog);
  const lines = changelog.split(/\r?\n/);
  const notes = new Map<string, ReleaseNote>();
  for (const [position, heading] of found.entries()) {
    const version = headingVersion(heading.text);
    if (!version || !wanted.some((w) => w.compare(version) === 0) || notes.has(version.version)) continue;
    const end = found.slice(position + 1).find((h) => h.level <= heading.level)?.line ?? lines.length;
    notes.set(version.version, {
      version: version.version,
      url: `https://github.com/${repo.owner}/${repo.name}/blob/HEAD/${path}#${heading.anchor}`,
      body: lines.slice(heading.line + 1, end).join("\n").trim(),
    });
  }
  return [...notes.values()];
}

export interface ReleaseNotesContext {
  fetch: Fetch;
  registry: Registry;
  githubToken: string | null;
}

/**
 * The release notes of every version after the installed one up to `to`, newest first. The repository comes from the
 * `package.json` that `to` was published with, then GitHub releases are preferred with `CHANGELOG.md` (the package's
 * own in a monorepo, then the repository's) filling in any versions without one.
 *
 * Packages without a GitHub repository have no release notes. Any failure to reach GitHub is an error, so problems
 * aren't masked, other than a repository without a `CHANGELOG.md`.
 */
export async function releaseNotes(
  { fetch, registry, githubToken }: ReleaseNotesContext,
  dependency: Dependency,
  to: string,
): Promise<ReleaseNote[]> {
  const wanted = versionsBetween(dependency, await fetchPackument(fetch, registry, dependency.name), to);
  if (wanted.length === 0) return [];

  const source = sourceOf(
    await fetchVersion(fetch, registry, dependency.name, to),
    `registry ${dependency.name}@${to}`,
  );
  if (!source) return [];
  const { owner, name } = source.repo;

  const notes = new Map<string, ReleaseNote>();
  const missing = () => wanted.filter((v) => !notes.has(v.version));

  const apiHeaders: Record<string, string> = {
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
    ...(githubToken ? { Authorization: `Bearer ${githubToken}` } : {}),
  };
  // Paging stops as soon as every wanted version has a release, as most releases are never looked at.
  for (let page = 1; page <= MAX_RELEASE_PAGES; page++) {
    const url = `${GITHUB_API}/repos/${owner}/${name}/releases?per_page=${RELEASES_PER_PAGE}&page=${page}`;
    const releases = parseReleases(json(success(await get(fetch, url, apiHeaders), url), "GitHub releases"));
    for (const note of notesFromReleases(dependency.name, releases, missing())) notes.set(note.version, note);
    if (missing().length === 0 || releases.length < RELEASES_PER_PAGE) break;
  }

  const changelogs = [...new Set([source.directory && `${source.directory}/CHANGELOG.md`, "CHANGELOG.md"])];
  for (const path of changelogs.filter((p): p is string => !!p)) {
    if (missing().length === 0) break;
    const url = `${RAW_GITHUB}/${owner}/${name}/HEAD/${path}`;
    const response = await get(fetch, url);
    // A repository simply may not have a changelog, anything else is unexpected.
    if (response.status === 404) continue;
    for (const note of notesFromChangelog(source.repo, path, success(response, url), missing())) {
      notes.set(note.version, note);
    }
  }

  return wanted.flatMap((v) => notes.get(v.version) ?? []);
}
