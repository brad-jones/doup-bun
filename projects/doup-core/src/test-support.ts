/** Test support: a real git remote on disk & fake plugins that record what doup did. */
import type { DoupBotRepo, DoupRepoPlugin } from "@doup/config";
import {
  type Dependency,
  ErrorCode,
  PluginError,
  type PullRequest,
  type PullRequestContent,
  type ReleaseNote,
  type RemoteBranches,
  type Versions,
} from "@doup/plugin-client";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import type { Ecosystem, LoadContext, Platform, PluginLoader } from "./plugins.ts";

export const PLATFORM = "fake-platform";
export const ECOSYSTEM = "eco";

/** A bare repo served over `file://`, whose `main` holds a `doup.yaml` naming a platform & an ecosystem plugin. */
export class Remote implements Disposable {
  readonly dir = mkdtempSync(join(tmpdir(), "doup-core-remote-"));
  readonly url = pathToFileURL(join(this.dir, "origin.git")).href;

  constructor(platform = PLATFORM, ecosystem = ECOSYSTEM) {
    writeFileSync(join(this.dir, "gitconfig"), "");
    this.git(["init", "-q", "--bare", "-b", "main", "origin.git"]);
    this.git(["--git-dir=origin.git", "config", "uploadpack.allowFilter", "true"]);
    this.git(["init", "-q", "-b", "main", "src"]);
    this.git(["-C", "src", "remote", "add", "origin", "../origin.git"]);
    this.commit("main", "dev@example.com", "doup.yaml", config(platform, ecosystem));
  }

  /** A full clone of the remote made with plain git, as a developer would have checked it out. */
  checkout(): string {
    this.git(["clone", "-q", this.url, "local"]);
    return join(this.dir, "local");
  }

  /** Runs git in the fixture's dir as `email`, isolated from the developer's own config (eg: commit signing). */
  git(args: string[], email = "dev@example.com"): string {
    const result = this.#run(args, email);
    if (result.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.toString();
  }

  #run(args: string[], email = "dev@example.com") {
    return Bun.spawnSync(["git", ...args], {
      cwd: this.dir,
      env: {
        ...process.env,
        GIT_CONFIG_GLOBAL: join(this.dir, "gitconfig"),
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_AUTHOR_NAME: "dev",
        GIT_AUTHOR_EMAIL: email,
        GIT_COMMITTER_NAME: "dev",
        GIT_COMMITTER_EMAIL: email,
      },
    });
  }

  /** Commits `contents` to `file` on top of `branch` (or of `main` when it doesn't exist yet) as `email` & pushes it. */
  commit(branch: string, email: string, file: string, contents: string): void {
    this.git(["-C", "src", "fetch", "-q", "origin"]);
    if (this.tip("main") !== null) {
      const start = this.tip(branch) !== null ? `origin/${branch}` : "origin/main";
      this.git(["-C", "src", "checkout", "-q", "-B", branch, start]);
    }
    const path = join(this.dir, "src", file);
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, contents);
    this.git(["-C", "src", "add", "."]);
    this.git(["-C", "src", "commit", "-q", "-m", `edit ${file}`], email);
    this.git(["-C", "src", "push", "-q", "origin", `+HEAD:refs/heads/${branch}`]);
  }

  /** Creates (or moves) `branch` on the remote to `rev`. */
  branchAt(branch: string, rev: string): void {
    this.git(["--git-dir=origin.git", "branch", "-f", branch, rev]);
  }

  branches(): string[] {
    const out = this.git(["--git-dir=origin.git", "for-each-ref", "--format=%(refname:short)", "refs/heads"]);
    return out.split("\n").filter((line) => line !== "");
  }

  tip(branch: string): string | null {
    const out = this.#run(["--git-dir=origin.git", "rev-parse", "-q", "--verify", `refs/heads/${branch}`]);
    return out.exitCode === 0 ? out.stdout.toString().trim() : null;
  }

  /** The contents of `file` on `branch`, if it exists there. */
  file(branch: string, file: string): string | null {
    const out = this.#run(["--git-dir=origin.git", "show", `${branch}:${file}`]);
    return out.exitCode === 0 ? out.stdout.toString() : null;
  }

  /** Whether `ancestor` is an ancestor of `branch`. */
  contains(branch: string, ancestor: string): boolean {
    return this.#run(["--git-dir=origin.git", "merge-base", "--is-ancestor", ancestor, branch]).exitCode === 0;
  }

  /**
   * What a platform's `inspectBranches` would say about the branches starting with `prefix`: each one's tip, the
   * authors of its commits that aren't on `main` & whether it's behind `main`.
   */
  inspectBranches(prefix: string): RemoteBranches {
    return {
      defaultBranch: "main",
      defaultTip: this.tip("main")!,
      branches: this.branches().filter((name) => name.startsWith(prefix)).map((name) => {
        const log = this.git(["--git-dir=origin.git", "log", "--format=%ae", `main..${name}`]);
        const authors = [...new Set(log.split("\n").filter((line) => line !== ""))].sort();
        return { name, tip: this.tip(name)!, comparison: { authors, behind: !this.contains(name, "main") } };
      }),
    };
  }

  botRepo(): DoupBotRepo {
    return { origin: this.url, auth: null };
  }

  [Symbol.dispose]() {
    rmSync(this.dir, { recursive: true, force: true });
  }
}

/** A repo config naming `platform` & `ecosystem`, with `ecosystemWith` as the ecosystem's `with`. */
export function config(platform = PLATFORM, ecosystem = ECOSYSTEM, ecosystemWith = ""): string {
  return `platform:\n  use: ${platform}\necosystems:\n  - use: ${ecosystem}\n${ecosystemWith}`;
}

export const dependency = (name: string, currentVersion: string): Dependency => ({
  name,
  registry: null,
  occurrences: [],
  currentVersion,
});

export const versions = (next: string, latest: string | null = null): Versions => ({ next, latest });

export const note = (version: string): ReleaseNote => ({
  version,
  url: `https://example.com/${version}`,
  body: `Notes for ${version}`,
});

const fakeError = (what: string) => new PluginError(ErrorCode.NotFound, [what]);

/** A pull request held by `FakePlatform`. */
export interface FakePr {
  number: number;
  headBranch: string;
  baseBranch: string;
  title: string;
  body: string;
  version: string;
  fingerprint: string;
  open: boolean;
  comments: string[];
}

const toPullRequest = (pr: FakePr): PullRequest => ({
  number: pr.number,
  url: `https://example.com/pull/${pr.number}`,
  headBranch: pr.headBranch,
  baseBranch: pr.baseBranch,
  version: pr.version,
  fingerprint: pr.fingerprint,
});

/** A platform that keeps its pull requests in memory. */
export class FakePlatform implements Platform {
  readonly prs: FakePr[] = [];
  /** Closing these pull requests fails. */
  readonly failClose = new Set<number>();
  /** How `inspectBranches` is answered, `null` is a platform that doesn't implement it. */
  inspect: ((prefix: string) => RemoteBranches) | null = null;
  /** How many times `inspectBranches` was answered. */
  inspected = 0;
  /** The digest of the plugin's image, change it to act as if the plugin was updated. */
  digest = "sha256:bbbbbbbb";
  disposed = 0;

  openPrs(): FakePr[] {
    return this.prs.filter((pr) => pr.open);
  }

  pr(number: number): FakePr {
    return this.prs.find((pr) => pr.number === number)!;
  }

  /** The open pull request for `branch`. */
  openPr(branch: string): FakePr {
    return this.openPrs().find((pr) => pr.headBranch === branch)!;
  }

  /** Adds a pull request, as if opened by a previous run. */
  addPr(headBranch: string, version: string, open: boolean): FakePr {
    const pr = {
      number: this.prs.length + 1,
      headBranch,
      baseBranch: "main",
      title: "",
      body: "",
      version,
      fingerprint: "",
      open,
      comments: [],
    };
    this.prs.push(pr);
    return pr;
  }

  async createPr(headBranch: string, content: PullRequestContent) {
    const pr = this.addPr(headBranch, content.version, true);
    Object.assign(pr, content);
    return toPullRequest(pr);
  }

  async updatePr(number: number, content: PullRequestContent) {
    const pr = this.prs.find((pr) => pr.number === number && pr.open);
    if (!pr) throw fakeError("updatePr");
    Object.assign(pr, content);
    return toPullRequest(pr);
  }

  async closePr(number: number, comment: string | null) {
    if (this.failClose.has(number)) throw fakeError("closePr");
    const pr = this.prs.find((pr) => pr.number === number);
    if (!pr) throw fakeError("closePr");
    pr.open = false;
    if (comment !== null) pr.comments.push(comment);
    return toPullRequest(pr);
  }

  async listOpenPrs(headBranchPrefix: string) {
    return this.openPrs().filter((pr) => pr.headBranch.startsWith(headBranchPrefix)).map(toPullRequest);
  }

  async listClosedPrs(headBranches: string[]) {
    return this.prs.filter((pr) => !pr.open && headBranches.includes(pr.headBranch)).map(toPullRequest);
  }

  async inspectBranches(headBranchPrefix: string) {
    if (this.inspect === null) return null;
    this.inspected++;
    return this.inspect(headBranchPrefix);
  }

  async [Symbol.asyncDispose]() {
    this.disposed++;
  }
}

/** An ecosystem with a set list of dependencies, that applies an update by writing `<name>.version`. */
export class FakeEcosystem implements Ecosystem {
  readonly dependencies: Dependency[] = [];
  /** The versions of each dependency, by name. A missing entry makes the lookup fail. */
  readonly versions = new Map<string, Versions | null>();
  notes: ReleaseNote[] = [];
  /** The `[name, to]` of every dependency release notes were fetched for. */
  readonly fetchedNotes: [string, string][] = [];
  /** How long each `applyUpdates` call takes, in ms. */
  applyDelay = 0;
  #applying = 0;
  maxConcurrentApplies = 0;
  /** The digest of the plugin's image, change it to act as if the plugin was updated. */
  digest = "sha256:aaaaaaaa";
  disposed = 0;

  /** Adds (or replaces) dependency `name` at `current`, with `versions` available. */
  set(name: string, current: string, versions: Versions | null): void {
    this.remove(name);
    this.dependencies.push(dependency(name, current));
    this.versions.set(name, versions);
  }

  /** Makes looking up `name`'s versions fail. */
  failLookup(name: string): void {
    this.versions.delete(name);
  }

  remove(name: string): void {
    const index = this.dependencies.findIndex((dependency) => dependency.name === name);
    if (index !== -1) this.dependencies.splice(index, 1);
  }

  async discoverDeps() {
    return structuredClone(this.dependencies);
  }

  async lookupVersions(dependency: Dependency) {
    const versions = this.versions.get(dependency.name);
    if (versions === undefined) throw fakeError("lookupVersions");
    return versions;
  }

  async fetchReleaseNotes(dependency: Dependency, to: string) {
    this.fetchedNotes.push([dependency.name, to]);
    return structuredClone(this.notes);
  }

  async applyUpdates(workspace: string, dependency: Dependency, to: string) {
    this.maxConcurrentApplies = Math.max(this.maxConcurrentApplies, ++this.#applying);
    await Bun.sleep(this.applyDelay);
    writeFileSync(join(workspace, `${dependency.name}.version`), to);
    this.#applying--;
  }

  async [Symbol.asyncDispose]() {
    this.disposed++;
  }
}

/** Hands out fakes by plugin `use`, failing to load any other plugin. */
export class FakePlugins implements PluginLoader {
  readonly platforms = new Map<string, FakePlatform>();
  readonly ecosystems = new Map<string, FakeEcosystem>();
  /** The context every platform plugin was loaded with. */
  readonly contexts: LoadContext[] = [];

  /** One platform & one ecosystem, as named by `Remote`'s default config. */
  static single(): [FakePlugins, FakePlatform, FakeEcosystem] {
    const plugins = new FakePlugins();
    const [platform, ecosystem] = [new FakePlatform(), new FakeEcosystem()];
    plugins.platforms.set(PLATFORM, platform);
    plugins.ecosystems.set(ECOSYSTEM, ecosystem);
    return [plugins, platform, ecosystem];
  }

  async loadPlatform(plugin: DoupRepoPlugin, context: LoadContext) {
    this.contexts.push(context);
    const platform = this.platforms.get(plugin.use);
    if (!platform) throw fakeError(plugin.use);
    return platform;
  }

  async loadEcosystem(plugin: DoupRepoPlugin) {
    const ecosystem = this.ecosystems.get(plugin.use);
    if (!ecosystem) throw fakeError(plugin.use);
    return ecosystem;
  }
}
