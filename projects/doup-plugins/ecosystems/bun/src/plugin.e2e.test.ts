import { DoupProxy, EcosystemPluginClient, MountPermission } from "@doup/plugin-client";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Needs docker & the proxy's image, see `task build:proxy`, & reaches out to the internet.
const enabled = process.env.DOUP_E2E === "1";
const image = "doup-e2e-ecosystem-bun:latest";

/** Runs the host's bun in `dir`, to set up a fixture's lockfile. */
async function bun(dir: string, ...args: string[]) {
  const proc = Bun.spawn(["bun", ...args], { cwd: dir, stdout: "ignore", stderr: "pipe" });
  if (await proc.exited !== 0) throw new Error(`bun ${args.join(" ")}: ${await new Response(proc.stderr).text()}`);
}

const write = (path: string, content: unknown) => {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, typeof content === "string" ? content : `${JSON.stringify(content, null, 2)}\n`);
};

describe.skipIf(!enabled)("bun ecosystem plugin (e2e)", () => {
  let build: string;
  let ws: string;
  let proxy: DoupProxy;
  let plugin: EcosystemPluginClient;

  beforeAll(async () => {
    build = mkdtempSync(join(tmpdir(), "doup-bun-build-"));
    const built = await Bun.build({ entrypoints: [join(import.meta.dir, "main.ts")], outdir: build, target: "bun" });
    expect(built.success).toBe(true);
    const docker = Bun.spawn(["docker", "build", "-q", "-t", image, "-f", "-", build], {
      stdin: new Blob([`FROM oven/bun:${Bun.version}-distroless\nCOPY main.js /main.js\nCMD ["run", "/main.js"]\n`]),
      stdout: "ignore",
    });
    expect(await docker.exited).toBe(0);

    ws = mkdtempSync(join(tmpdir(), "doup-bun-ws-"));
    // `ms` is locked at 2.1.1 although its range allows newer, so only the lockfile needs updating. `left-pad` is
    // likewise behind, but mustn't be touched by updating `ms`.
    write(join(ws, "app/package.json"), { name: "app", dependencies: { ms: "2.1.1", "left-pad": "1.1.0" } });
    await bun(join(ws, "app"), "install", "--lockfile-only");
    write(join(ws, "app/package.json"), { name: "app", dependencies: { ms: "^2", "left-pad": "^1.1.0" } });
    await bun(join(ws, "app"), "install", "--lockfile-only");
    // An old project, whose bun.lockb is migrated.
    write(join(ws, "old/package.json"), { name: "old", dependencies: { "is-number": "~6.0.0" } });
    write(join(ws, "old/bunfig.toml"), "[install]\nsaveTextLockfile = false\n");
    await bun(join(ws, "old"), "install", "--lockfile-only");
    rmSync(join(ws, "old/bunfig.toml"));

    proxy = await DoupProxy.start({ cache: false });
    plugin = await EcosystemPluginClient.connect({
      image,
      mounts: [{ hostPath: ws, containerPath: "/workspace", permissions: MountPermission.ReadWrite }],
      user: `${process.getuid!()}:${process.getgid!()}`,
      network: { proxy, allow: ["registry.npmjs.org", "api.github.com", "raw.githubusercontent.com"] },
    });
  }, 300_000);

  afterAll(async () => {
    await plugin?.dispose();
    await proxy?.dispose();
    for (const dir of [build, ws]) if (dir) rmSync(dir, { recursive: true, force: true });
  });

  test("discovers, looks up & applies updates with bun behind the proxy", async () => {
    const deps = await plugin.discoverDeps();
    const ms = deps.find((d) => d.name === "ms")!;
    const isNumber = deps.find((d) => d.name === "is-number")!;
    expect(ms.occurrences).toEqual([
      { manifestPath: "app/package.json", lockPath: "app/bun.lock", currentVersion: "^2", lockedVersion: "2.1.1" },
    ]);
    expect(isNumber.occurrences).toEqual([
      { manifestPath: "old/package.json", lockPath: "old/bun.lockb", currentVersion: "~6.0.0", lockedVersion: null },
    ]);

    expect(await plugin.lookupVersions(ms)).toEqual({ next: "2.1.3", latest: null });
    const notes = await plugin.fetchReleaseNotes(ms, "2.1.3");
    expect(notes.map((n) => n.version)).toEqual(["2.1.3", "2.1.2"]);

    await plugin.applyUpdates(ms, "2.1.3");
    expect(JSON.parse(readFileSync(join(ws, "app/package.json"), "utf8")).dependencies).toEqual({
      ms: "^2",
      "left-pad": "^1.1.0",
    });
    const lock = readFileSync(join(ws, "app/bun.lock"), "utf8");
    expect(lock).toContain(`"ms": ["ms@2.1.3"`);
    expect(lock).toContain(`"left-pad": ["left-pad@1.1.0"`);

    await plugin.applyUpdates(isNumber, "7.0.0");
    expect(JSON.parse(readFileSync(join(ws, "old/package.json"), "utf8")).dependencies).toEqual({
      "is-number": "~7.0.0",
    });
    expect(readFileSync(join(ws, "old/bun.lock"), "utf8")).toContain(`"is-number": ["is-number@7.0.0"`);
    expect(existsSync(join(ws, "old/bun.lockb"))).toBe(false);
  }, 300_000);
});
