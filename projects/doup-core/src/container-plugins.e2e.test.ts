/**
 * Runs `Updater` end to end with real plugins in containers, behind the proxy. Needs docker, the proxy's image (see
 * `task build:proxy`) & reaches out to the internet.
 */
import { DoupBotConfigFile } from "@doup/config";
import { configure, reset } from "@logtape/logtape";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Remote } from "./test-support.ts";
import { Updater } from "./updater.ts";

const enabled = process.env.DOUP_E2E === "1";
const BASE_IMAGE = `oven/bun:${Bun.version}-distroless`;
const PLATFORM = "localhost/doup-e2e-core-platform:latest";
const ECOSYSTEM = "localhost/doup-e2e-core-ecosystem:latest";

async function buildImage(entrypoint: string, tag: string) {
  const dir = mkdtempSync(join(tmpdir(), "doup-core-e2e-"));
  try {
    const built = await Bun.build({
      entrypoints: [join(import.meta.dir, "e2e", entrypoint)],
      outdir: dir,
      target: "bun",
    });
    expect(built.success).toBe(true);
    const docker = Bun.spawn(["docker", "build", "-q", "-t", tag, "-f", "-", dir], {
      stdin: new Blob([
        `FROM ${BASE_IMAGE}\nCOPY ${entrypoint.replace(/\.ts$/, ".js")} /main.js\nCMD ["run", "/main.js"]\n`,
      ]),
      stdout: "ignore",
    });
    expect(await docker.exited).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Everything doup has left in docker, which must be the same before & after a run. */
function leftovers(): string {
  const list = (args: string[], field: string) => {
    const filter = ["--filter", "label=dev.doup.managed=true", "--format", `{{.${field}}}`];
    return Bun.spawnSync(["docker", ...args, ...filter]).stdout.toString().split("\n").sort().join(",");
  };
  return [list(["ps", "-a"], "Names"), list(["network", "ls"], "Name"), list(["volume", "ls"], "Name")].join(" | ");
}

/** A remote whose `main` has one dependency for the e2e ecosystem plugin, with `with` added to its config. */
function e2eRemote(with_ = ""): Remote {
  const remote = new Remote();
  remote.commit("main", "dev@example.com", "deps.json", JSON.stringify(["left-pad"]));
  remote.commit(
    "main",
    "dev@example.com",
    "doup.yaml",
    `with:
  greeting: hello
platform:
  use: ${PLATFORM}
  network: false
ecosystems:
  - use: ${ECOSYSTEM}
    with:
      count: 2
      auth: Bearer \${secret:echoToken}
      runImage: ${BASE_IMAGE}
${with_}    network:
      allow: [postman-echo.com]
`,
  );
  return remote;
}

describe.skipIf(!enabled)("Updater with container plugins (e2e)", () => {
  let remote: Remote;

  beforeAll(async () => {
    await Promise.all([buildImage("platform.ts", PLATFORM), buildImage("ecosystem.ts", ECOSYSTEM)]);
    remote = e2eRemote();
  }, 300_000);

  afterAll(() => remote?.[Symbol.dispose]());

  test("configures plugins with env vars, gives them placeholders for secrets & applies updates", async () => {
    const bot = new DoupBotConfigFile();
    bot.secrets = { echoToken: { value: "real-secret-value", hosts: ["postman-echo.com"] } };
    bot.proxy = { cache: false };
    const before = leftovers();

    const report = await Updater.fromConfig(bot).allowUnlockedTags(true)
      // Not in `bot.repos`, so it has no env scope of its own.
      .local(remote.checkout()).then((updater) => updater.run());

    const [repo] = report.repos;
    expect(repo?.error).toBeNull();
    expect(repo?.actions.map(({ action, outcome }) => [action.kind, outcome.kind])).toEqual([["createPr", "done"]]);
    const outcome = repo!.actions[0]!.outcome as { url: string };
    const seen = JSON.parse(decodeURIComponent(new URL(outcome.url).hash.slice(1)));
    expect(seen.greeting).toBe("hello");
    // Discovered in a read-only clone.
    expect(seen.body).toContain("| `deps.json` | `ro` | - | - |");
    expect(seen.body).toContain("Notes for 1.1.0");

    const branch = seen.headBranch as string;
    expect(remote.file(branch, "left-pad.version")).toBe("1.1.0");
    const env = JSON.parse(remote.file(branch, "env.json")!);
    expect(env).toMatchObject({ GREETING: "hello", COUNT: "2" });
    expect(env.AUTH).toMatch(/^Bearer doup_[0-9a-f]{40}$/);
    // The proxy swapped the placeholder for the secret, only on its way to its host.
    expect(remote.file(branch, "echo.txt")).toBe("Bearer real-secret-value");
    expect(remote.file(branch, "run.txt")).toBe("a container");
    expect(remote.file(branch, "probe.txt")).toBeNull();

    expect(leftovers()).toBe(before);
  }, 300_000);

  test("an aborted run stops every container & cleans up", async () => {
    using slow = e2eRemote("      applyDelayMs: 600000\n");
    const bot = new DoupBotConfigFile();
    bot.secrets = { echoToken: { value: "real-secret-value", hosts: ["postman-echo.com"] } };
    bot.proxy = { cache: false };
    const before = leftovers();

    // Aborted as soon as the update is being applied, in a container that would otherwise take 10 minutes.
    const controller = new AbortController();
    await configure({
      sinks: {
        abort: (record) => {
          if (record.rawMessage === "applying the update in {path}") controller.abort();
        },
      },
      loggers: [
        { category: ["doup", "core"], lowestLevel: "debug", sinks: ["abort"] },
        { category: ["logtape", "meta"], sinks: [] },
      ],
    });
    try {
      const started = performance.now();
      const updater = await Updater.fromConfig(bot).allowUnlockedTags(true).local(slow.checkout());
      const report = await updater.run({ signal: controller.signal });
      expect(performance.now() - started).toBeLessThan(120_000);
      expect(controller.signal.aborted).toBe(true);
      expect(report.repos[0]!.actions.map(({ outcome }) => outcome.kind)).toEqual(["failed"]);
      expect(slow.branches()).toEqual(["main"]);
    } finally {
      await reset();
    }
    expect(leftovers()).toBe(before);
  }, 300_000);
});
