/** Runs `Updater` end to end against real git remotes on disk, with fake plugins. Needs `git`. */
import { type Concurrency, ConfigError, DEFAULT_CONCURRENCY, type DoupBotRepo } from "@doup/config";
import { GitError, updateBranch } from "@doup/git";
import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describeAction } from "./action.ts";
import { describeReason, type UpdateReason } from "./reason.ts";
import type { RepoReport, UpdateReport } from "./report.ts";
import {
  config,
  dependency,
  ECOSYSTEM,
  FakeEcosystem,
  FakePlatform,
  FakePlugins,
  note,
  PLATFORM,
  Remote,
  versions,
} from "./test-support.ts";
import { Updater } from "./updater.ts";

setDefaultTimeout(60_000);

const remotes: Remote[] = [];
/** A remote, removed once the test is over. */
function remote(platform?: string, ecosystem?: string): Remote {
  const remote = new Remote(platform, ecosystem);
  remotes.push(remote);
  return remote;
}
afterEach(() => {
  for (const remote of remotes.splice(0)) remote[Symbol.dispose]();
});

const branch = (name: string, latest: boolean) => updateBranch("eco", dependency(name, "0.0.0"), latest);

const updater = (repos: DoupBotRepo[], plugins: FakePlugins) => new Updater(repos).plugins(plugins);

const summary = (repo: RepoReport) =>
  repo.actions.map(({ action, outcome }) => `${describeAction(action)} => ${JSON.stringify(outcome)}`);

function onlyRepo(report: UpdateReport): RepoReport {
  expect(report.repos).toHaveLength(1);
  return report.repos[0]!;
}

function expectSuccess(report: UpdateReport) {
  for (const repo of report.repos) {
    if (!repo.isSuccess()) {
      throw new Error(
        `${repo.origin}: ${repo.error?.stack} ${repo.dependencyErrors.map(String)} ${summary(repo).join("\n")}`,
      );
    }
  }
}

/** The kinds of each action & of its reason, eg: `["createPr", "noExistingPr"]`. */
const kinds = (repo: RepoReport) => repo.actions.map(({ action }) => [action.kind, action.reason.kind]);

const concurrency = (repos: number, pluginCalls: number, applyUpdates: number): Concurrency => ({
  ...DEFAULT_CONCURRENCY,
  repos,
  pluginCalls,
  applyUpdates,
});

describe("Updater", () => {
  test("opens a pull request per update, then leaves them be", async () => {
    const origin = remote();
    const [plugins, platform, ecosystem] = FakePlugins.single();
    ecosystem.set("serde", "1.0.0", versions("1.1.0", "2.0.0"));
    ecosystem.notes = [note("1.1.0"), note("2.0.0")];

    let report = await updater([origin.botRepo()], plugins).run();
    expectSuccess(report);
    expect(kinds(onlyRepo(report))).toEqual([["createPr", "noExistingPr"], ["createPr", "noExistingPr"]]);
    for (const { outcome } of onlyRepo(report).actions) {
      expect(outcome).toMatchObject({ kind: "done", url: expect.stringMatching(/^https/) });
    }

    const next = platform.openPr(branch("serde", false));
    expect(next.title).toBe("chore(doup): update serde from 1.0.0 to 1.1.0");
    expect([next.version, next.baseBranch]).toEqual(["1.1.0", "main"]);
    expect(next.body).toContain("<summary>1.1.0</summary>");
    expect(next.body).not.toContain("<summary>2.0.0</summary>");
    const latest = platform.openPr(branch("serde", true));
    expect(latest.body).toContain("[!WARNING]");
    expect(latest.body).toContain("<summary>2.0.0</summary>");
    // Fetched once, up to the newest version, for both pull requests.
    expect(ecosystem.fetchedNotes).toEqual([["serde", "2.0.0"]]);

    expect(origin.file(branch("serde", false), "serde.version")).toBe("1.1.0");
    expect(origin.file(branch("serde", true), "serde.version")).toBe("2.0.0");
    expect(origin.contains(branch("serde", false), "main")).toBe(true);
    // Every plugin is disposed of once the repo is done.
    expect([platform.disposed, ecosystem.disposed]).toEqual([1, 1]);

    const tips = [origin.tip(branch("serde", false)), origin.tip(branch("serde", true))];
    report = await updater([origin.botRepo()], plugins).run();
    expectSuccess(report);
    expect(kinds(onlyRepo(report))).toEqual([["skip", "alreadyProposed"], ["skip", "alreadyProposed"]]);
    expect(platform.prs).toHaveLength(2);
    expect([origin.tip(branch("serde", false)), origin.tip(branch("serde", true))]).toEqual(tips);
  });

  test("a dry run plans every repo but changes nothing", async () => {
    const [first, second] = [remote(), remote()];
    const [plugins, platform, ecosystem] = FakePlugins.single();
    ecosystem.set("serde", "1.0.0", versions("1.1.0"));
    ecosystem.set("tokio", "1.0.0", versions("1.2.0"));

    const report = await updater([first.botRepo(), second.botRepo()], plugins).dryRun(true).run();
    expectSuccess(report);
    expect(report.repos).toHaveLength(2);
    for (const repo of report.repos) {
      expect(repo.actions).toHaveLength(2);
      for (const { outcome } of repo.actions) expect(outcome).toEqual({ kind: "planned" });
    }
    expect(platform.prs).toEqual([]);
    expect(first.branches()).toEqual(["main"]);
    expect(second.branches()).toEqual(["main"]);
  });

  test("a failing repo does not stop the others", async () => {
    const good = remote();
    const badPlugin = remote("missing", ECOSYSTEM);
    const [plugins, platform, ecosystem] = FakePlugins.single();
    ecosystem.set("serde", "1.0.0", versions("1.1.0"));
    const missing = { origin: "file:///does/not/exist.git", auth: null };

    const report = await updater([badPlugin.botRepo(), missing, good.botRepo()], plugins).run();
    const [badPluginReport, missingReport, goodReport] = report.repos;
    expect(badPluginReport!.error?.kind).toBe("loadPlatform");
    expect(missingReport!.error?.kind).toBe("clone");
    expect(goodReport!.isSuccess()).toBe(true);
    expect(report.failedRepos()).toHaveLength(2);
    expect(platform.openPrs()).toHaveLength(1);
    // The plugins that did load are disposed of, even when another failed.
    expect(ecosystem.disposed).toBe(2);
  });

  test("a failed lookup leaves the dependency's pull requests alone", async () => {
    const origin = remote();
    const [plugins, platform, ecosystem] = FakePlugins.single();
    ecosystem.set("serde", "1.0.0", versions("1.1.0"));
    ecosystem.set("tokio", "1.0.0", versions("1.2.0"));
    await updater([origin.botRepo()], plugins).run();
    expect(platform.openPrs()).toHaveLength(2);

    ecosystem.failLookup("serde");
    ecosystem.set("tokio", "1.0.0", versions("1.3.0"));
    const report = await updater([origin.botRepo()], plugins).run();
    const repo = onlyRepo(report);
    expect(repo.isSuccess()).toBe(false);
    expect(repo.dependencyErrors).toHaveLength(1);
    expect(repo.dependencyErrors[0]!.message).toContain("'serde'");
    // The other dependency is still updated.
    expect(kinds(repo)).toEqual([["updatePr", "newerVersion"]]);
    expect(platform.openPrs()).toHaveLength(2);
    expect(origin.tip(branch("serde", false))).not.toBeNull();
  });

  test("closes pull requests that are no longer needed and deletes their branches", async () => {
    const origin = remote();
    const [plugins, platform, ecosystem] = FakePlugins.single();
    ecosystem.set("serde", "1.0.0", versions("1.1.0"));
    ecosystem.set("tokio", "1.0.0", versions("1.2.0"));
    await updater([origin.botRepo()], plugins).run();

    ecosystem.set("serde", "1.1.0", null);
    ecosystem.remove("tokio");
    const report = await updater([origin.botRepo()], plugins).run();
    expectSuccess(report);
    expect(onlyRepo(report).actions).toHaveLength(4);

    const serde = platform.pr(1);
    expect(serde.open).toBe(false);
    expect(serde.comments[0]!.startsWith(describeReason({ kind: "upToDate" }))).toBe(true);
    const tokio = platform.pr(2);
    expect(tokio.comments[0]!.startsWith(describeReason({ kind: "dependencyNotFound" }))).toBe(true);
    expect(origin.branches()).toEqual(["main"]);
  });

  test("a branch is kept when closing its pull request fails", async () => {
    const origin = remote();
    const [plugins, platform, ecosystem] = FakePlugins.single();
    ecosystem.set("serde", "1.0.0", versions("1.1.0"));
    await updater([origin.botRepo()], plugins).run();

    ecosystem.set("serde", "1.1.0", null);
    platform.failClose.add(1);
    const report = await updater([origin.botRepo()], plugins).run();
    const repo = onlyRepo(report);
    expect(repo.actions.map(({ outcome }) => outcome.kind)).toEqual(["failed", "notAttempted"]);
    expect(report.isSuccess()).toBe(false);
    expect(platform.pr(1).open).toBe(true);
    expect(origin.tip(branch("serde", false))).not.toBeNull();
  });

  test("rebuilds a pull request that has fallen behind", async () => {
    const origin = remote();
    const [plugins, platform, ecosystem] = FakePlugins.single();
    ecosystem.set("serde", "1.0.0", versions("1.1.0"));
    await updater([origin.botRepo()], plugins).run();

    origin.commit("main", "dev@example.com", "README", "moved on");
    const report = await updater([origin.botRepo()], plugins).run();
    expectSuccess(report);
    expect(kinds(onlyRepo(report))).toEqual([["updatePr", "behindDefaultBranch"]]);
    expect(origin.contains(branch("serde", false), "main")).toBe(true);
    expect(platform.pr(1).body).toContain(describeReason({ kind: "behindDefaultBranch" }));
  });

  test("rebuilds a pull request when a plugin changes", async () => {
    const origin = remote();
    const [plugins, platform, ecosystem] = FakePlugins.single();
    ecosystem.set("serde", "1.0.0", versions("1.1.0"));
    ecosystem.digest = "sha256:11111111";
    await updater([origin.botRepo()], plugins).run();
    const builtWith = platform.pr(1).fingerprint;
    expect(builtWith).not.toBe("");

    ecosystem.digest = "sha256:22222222";
    let report = await updater([origin.botRepo()], plugins).run();
    expectSuccess(report);
    const reason: UpdateReason = { kind: "doupChanged", changes: ["ecosystemPlugin"] };
    expect(onlyRepo(report).actions.map(({ action }) => action)).toMatchObject([{ kind: "updatePr", reason }]);
    const serde = platform.pr(1);
    expect(serde.fingerprint).not.toBe(builtWith);
    expect(serde.body).toContain(describeReason(reason));

    report = await updater([origin.botRepo()], plugins).run();
    expect(kinds(onlyRepo(report))).toEqual([["skip", "alreadyProposed"]]);
  });

  test("rebuilds a pull request when a plugin's config changes", async () => {
    const origin = remote();
    const [plugins, platform, ecosystem] = FakePlugins.single();
    ecosystem.set("serde", "1.0.0", versions("1.1.0"));
    await updater([origin.botRepo()], plugins).run();

    origin.commit("main", "dev@example.com", "doup.yaml", config(PLATFORM, ECOSYSTEM, "    with:\n      x: 1\n"));
    const report = await updater([origin.botRepo()], plugins).run();
    expectSuccess(report);
    // Also behind the default branch, but doup changing says more about why it was rebuilt.
    expect(onlyRepo(report).actions.map(({ action }) => action)).toMatchObject([
      { kind: "updatePr", reason: { kind: "doupChanged", changes: ["ecosystemConfig"] } },
    ]);
    expect(origin.contains(branch("serde", false), "main")).toBe(true);
    expect(platform.openPrs()).toHaveLength(1);
  });

  test("never rebuilds a branch someone else has pushed to", async () => {
    const origin = remote();
    const [plugins, platform, ecosystem] = FakePlugins.single();
    ecosystem.set("serde", "1.0.0", versions("1.1.0"));
    await updater([origin.botRepo()], plugins).run();

    const serde = branch("serde", false);
    origin.commit(serde, "someone@example.com", "fix.txt", "a fix");
    const tip = origin.tip(serde);
    ecosystem.set("serde", "1.0.0", versions("1.2.0"));
    const report = await updater([origin.botRepo()], plugins).run();
    expectSuccess(report);
    expect(kinds(onlyRepo(report))).toEqual([["skip", "foreignCommits"]]);
    expect(origin.tip(serde)).toBe(tip);
    expect(platform.pr(1).version).toBe("1.1.0");
  });

  test("never pushes over someone's work on the branch of a closed pull request", async () => {
    const origin = remote();
    const [plugins, platform, ecosystem] = FakePlugins.single();
    ecosystem.set("serde", "1.0.0", versions("1.1.0"));
    await updater([origin.botRepo()], plugins).run();
    platform.prs[0]!.open = false;

    const serde = branch("serde", false);
    origin.commit(serde, "someone@example.com", "fix.txt", "a fix");
    const tip = origin.tip(serde);
    ecosystem.set("serde", "1.0.0", versions("1.2.0"));
    const report = await updater([origin.botRepo()], plugins).run();
    expectSuccess(report);
    expect(kinds(onlyRepo(report))).toEqual([["skip", "foreignBranch"]]);
    expect(origin.tip(serde)).toBe(tip);
    expect(platform.prs).toHaveLength(1);
  });

  test("a closed pull request ignores its version and its branch is cleaned up", async () => {
    const origin = remote();
    const [plugins, platform, ecosystem] = FakePlugins.single();
    ecosystem.set("serde", "1.0.0", versions("1.1.0"));
    await updater([origin.botRepo()], plugins).run();
    platform.prs[0]!.open = false;

    let report = await updater([origin.botRepo()], plugins).run();
    expectSuccess(report);
    expect(kinds(onlyRepo(report))).toEqual([["skip", "previouslyClosed"], ["deleteBranch", "prClosed"]]);
    expect(origin.branches()).toEqual(["main"]);

    // A newer version gets a new pull request, on the same branch name.
    ecosystem.set("serde", "1.0.0", versions("1.2.0"));
    report = await updater([origin.botRepo()], plugins).run();
    expectSuccess(report);
    expect(kinds(onlyRepo(report))[0]).toEqual(["createPr", "previousPrClosed"]);
    expect(platform.openPr(branch("serde", false)).version).toBe("1.2.0");
  });

  test("deletes a merged doup branch without commits of its own", async () => {
    const origin = remote();
    const [plugins] = FakePlugins.single();
    origin.branchAt("doup/eco/next/merged-1234", "main");
    origin.commit("main", "dev@example.com", "README", "moved on");

    const report = await updater([origin.botRepo()], plugins).run();
    expectSuccess(report);
    expect(kinds(onlyRepo(report))).toEqual([["deleteBranch", "orphaned"]]);
    expect(origin.branches()).toEqual(["main"]);
  });

  test("inspects branches with the platform when it can", async () => {
    const origin = remote();
    const [plugins, platform, ecosystem] = FakePlugins.single();
    platform.inspect = (prefix) => origin.inspectBranches(prefix);
    ecosystem.set("serde", "1.0.0", versions("1.1.0"));
    expectSuccess(await updater([origin.botRepo()], plugins).run());

    const [merged, foreign] = ["doup/eco/next/merged-1234", "doup/eco/next/foreign-1234"];
    origin.branchAt(merged, "main");
    origin.commit(foreign, "someone@example.com", "fix.txt", "a fix");
    origin.commit("main", "dev@example.com", "README", "moved on");
    const report = await updater([origin.botRepo()], plugins).run();
    expectSuccess(report);
    expect(onlyRepo(report).actions.map(({ action }) => action)).toMatchObject([
      { kind: "updatePr", reason: { kind: "behindDefaultBranch" } },
      { kind: "deleteBranch", branch: merged, reason: { kind: "orphaned" } },
    ]);
    expect(origin.contains(branch("serde", false), "main")).toBe(true);
    expect(origin.branches()).toEqual([foreign, branch("serde", false), "main"]);
    expect(platform.inspected).toBe(2);
  });

  test("trusts the platform's inspection over git", async () => {
    const origin = remote();
    const [plugins, platform] = FakePlugins.single();
    // Git would find no commits of its own on it, so delete it.
    const merged = "doup/eco/next/merged-1234";
    origin.branchAt(merged, "main");
    platform.inspect = (prefix) => {
      const branches = origin.inspectBranches(prefix);
      branches.branches[0]!.comparison!.authors = ["someone@example.com"];
      return branches;
    };

    const report = await updater([origin.botRepo()], plugins).run();
    expectSuccess(report);
    expect(onlyRepo(report).actions).toEqual([]);
    expect(origin.tip(merged)).not.toBeNull();
  });

  test("a failing platform inspection fails the repo rather than falling back", async () => {
    const origin = remote();
    const [plugins, platform, ecosystem] = FakePlugins.single();
    ecosystem.set("serde", "1.0.0", versions("1.1.0"));
    platform.inspect = () => {
      throw new Error("boom");
    };

    const report = await updater([origin.botRepo()], plugins).run();
    expect(onlyRepo(report).error?.kind).toBe("inspectBranches");
    expect(platform.prs).toEqual([]);
    expect(origin.branches()).toEqual(["main"]);
  });

  test("never deletes a branch pushed to since it was inspected", async () => {
    const origin = remote();
    const [plugins, platform] = FakePlugins.single();
    const merged = "doup/eco/next/merged-1234";
    origin.branchAt(merged, "main");
    const inspected = origin.inspectBranches("doup/");
    // Someone pushes to it after doup inspected it.
    origin.commit(merged, "someone@example.com", "fix.txt", "a fix");
    const tip = origin.tip(merged);
    platform.inspect = () => structuredClone(inspected);

    const report = await updater([origin.botRepo()], plugins).run();
    const repo = onlyRepo(report);
    expect(repo.actions.map(({ action, outcome }) => [action.kind, outcome.kind])).toEqual([
      ["deleteBranch", "failed"],
    ]);
    expect(origin.tip(merged)).toBe(tip);
  });

  test("applying updates is limited across every repo", async () => {
    const [first, second] = [remote(), remote("other-platform", ECOSYSTEM)];
    const [plugins, platform, ecosystem] = FakePlugins.single();
    const otherPlatform = new FakePlatform();
    plugins.platforms.set("other-platform", otherPlatform);
    ecosystem.applyDelay = 100;
    for (const name of ["a", "b", "c"]) ecosystem.set(name, "1.0.0", versions("1.1.0"));

    const report = await updater([first.botRepo(), second.botRepo()], plugins).concurrency(concurrency(2, 4, 2)).run();
    expectSuccess(report);
    expect([platform.openPrs().length, otherPlatform.openPrs().length]).toEqual([3, 3]);
    expect(ecosystem.maxConcurrentApplies).toBe(2);
  });

  test("local mode uses the checkout's config but updates a clean clone", async () => {
    const origin = remote();
    const local = origin.checkout();
    // Only in the checkout: an unpushed commit, an uncommitted config naming another ecosystem & lock file, a stray
    // file.
    origin.git(["-C", "local", "commit", "-q", "--allow-empty", "-m", "unpushed"]);
    const head = origin.git(["-C", "local", "rev-parse", "HEAD"]);
    writeFileSync(join(local, "doup.yaml"), config(PLATFORM, "local-eco"));
    writeFileSync(join(local, "doup.lock"), "version = 1\n");
    writeFileSync(join(local, "stray.txt"), "stray");
    const sub = join(local, "a/b");
    mkdirSync(sub, { recursive: true });

    const [plugins, platform] = FakePlugins.single();
    const ecosystem = new FakeEcosystem();
    plugins.ecosystems.set("local-eco", ecosystem);
    ecosystem.set("serde", "1.0.0", versions("1.1.0"));

    const report = await (await updater([], plugins).local(sub)).run();
    expectSuccess(report);
    expect(onlyRepo(report).origin).toBe(origin.url);
    // The lock file is the checkout's, while plugins work in the clone.
    expect(plugins.contexts.map(({ lock, lockFile }) => [lock?.isEmpty(), lockFile])).toEqual([[true, "doup.lock"]]);
    const { workspace } = plugins.contexts[0]!;
    expect(workspace.startsWith(realpathSync(local)) || workspace.startsWith(local)).toBe(false);
    // The clone is removed once the repo is done.
    expect(existsSync(workspace)).toBe(false);

    const prs = platform.openPrs();
    expect(prs).toHaveLength(1);
    const { headBranch } = prs[0]!;
    expect(headBranch).toStartWith("doup/local-eco/");
    expect(origin.file(headBranch, "serde.version")).toBe("1.1.0");
    expect(origin.contains(headBranch, "main")).toBe(true);
    expect(origin.file(headBranch, "stray.txt")).toBeNull();
    expect(origin.file(headBranch, "doup.yaml")).toBe(origin.file("main", "doup.yaml"));

    // The checkout is left exactly as it was.
    expect(origin.git(["-C", "local", "rev-parse", "HEAD"])).toBe(head);
    expect(origin.git(["-C", "local", "branch", "--list", "doup/*"])).toBe("");
    expect(origin.git(["-C", "local", "status", "--porcelain"])).toBe(" M doup.yaml\n?? doup.lock\n?? stray.txt\n");
  });

  test("local mode uses the auth of a repo with the same origin", async () => {
    const origin = remote();
    const local = origin.checkout();
    const [plugins] = FakePlugins.single();
    const other: DoupBotRepo = {
      origin: "https://example.com/a/b.git",
      auth: { kind: "https", user: "u", pass: "p" },
    };

    // Https auth can't be used with a file:// origin, so the clone only fails when the auth is picked up.
    let report = await (await updater([other], plugins).local(local)).run();
    expectSuccess(report);
    const matching = { ...other, origin: origin.url };
    report = await (await updater([other, matching], plugins).local(local)).run();
    const error = onlyRepo(report).error;
    expect(error?.kind).toBe("clone");
    expect(error?.cause).toBeInstanceOf(GitError);
    expect((error?.cause as GitError).kind).toBe("authMismatch");
  });

  test("repo configs may only reference the env vars the bot allows", async () => {
    const origin = remote();
    origin.commit("main", "dev@example.com", "doup.yaml", `with:\n  token: \${env:DOUP_TEST_UNSET}\n${config()}`);
    const [plugins] = FakePlugins.single();
    const configError = (report: UpdateReport) => {
      const error = onlyRepo(report).error;
      expect(error?.kind).toBe("config");
      let cause = error?.cause;
      while (cause instanceof ConfigError && cause.cause instanceof ConfigError) cause = cause.cause;
      return (cause as ConfigError).kind;
    };

    // A var that is not allowed is never read, so it fails whether it is set or not.
    expect(configError(await updater([origin.botRepo()], plugins).run())).toBe("envVarNotAllowed");

    // Once allowed it is read, & as it is unset, fails on that instead.
    const allowed = updater([origin.botRepo()], plugins).repoEnv(["DOUP_TEST_UNSET"]);
    expect(configError(await allowed.run())).toBe("unsetEnvVar");

    // The checkout in local mode is the user's own, so may reference any var.
    const local = origin.checkout();
    expect(configError(await (await updater([], plugins).local(local)).run())).toBe("unsetEnvVar");
  });

  test("an aborted run stops every repo at its next stage, before changing anything", async () => {
    const [first, second] = [remote(), remote()];
    const [plugins, platform, ecosystem] = FakePlugins.single();
    ecosystem.set("serde", "1.0.0", versions("1.1.0"));
    const controller = new AbortController();
    // Aborted while the first repo is looking up versions, before the second has started.
    ecosystem.lookupVersions = async () => {
      controller.abort();
      return versions("1.1.0");
    };

    const report = await updater([first.botRepo(), second.botRepo()], plugins)
      .concurrency(concurrency(1, 1, 1))
      .run({ signal: controller.signal });
    expect(report.repos.map((repo) => repo.error?.kind)).toEqual(["aborted", "aborted"]);
    expect(platform.prs).toEqual([]);
    expect(first.branches()).toEqual(["main"]);
    expect(ecosystem.disposed).toBe(1);
  });

  test("local mode needs a repo with an origin", async () => {
    const [plugins] = FakePlugins.single();
    const dir = mkdtempSync(join(tmpdir(), "doup-core-local-"));
    try {
      expect(await updater([], plugins).local(dir).catch((e) => e)).toMatchObject({ kind: "notARepo" });
      Bun.spawnSync(["git", "init", "-q", dir]);
      expect(await updater([], plugins).local(dir).catch((e) => e)).toMatchObject({ kind: "noOrigin" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
