import { HostErrorCode, type RunRequest } from "@doup/plugin-ecosystem";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import Docker from "dockerode";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { MountPermission } from "./docker.ts";
import { DoupProxy } from "./proxy.ts";
import { ContainerRunner } from "./runner.ts";

// Needs docker & the proxy's image, see `task build:proxy`, & reaches out to the internet.
const enabled = process.env.DOUP_E2E === "1";

const request = (command: string[], extra: Partial<RunRequest> = {}): RunRequest => ({
  image: "docker.io/library/busybox:stable",
  entrypoint: null,
  command,
  env: [["GREETING", "hello"]],
  workingDir: null,
  ...extra,
});

describe.skipIf(!enabled)("host.run (e2e)", () => {
  const docker = new Docker();
  let workspace: string;
  let init: string;
  let runner: ContainerRunner;

  beforeAll(() => {
    workspace = mkdtempSync(`${tmpdir()}/doup-ws-`);
    init = mkdtempSync(`${tmpdir()}/doup-init-`);
    runner = new ContainerRunner({
      docker,
      mounts: [
        { hostPath: workspace, containerPath: "/workspace", permissions: MountPermission.ReadWrite },
        // The plugin may write here, the containers it runs may not.
        { hostPath: init, containerPath: "/container-init", permissions: MountPermission.ReadWrite },
      ],
      network: "none",
      caCertPem: null,
      log: () => {},
    });
  });

  afterAll(async () => {
    await runner?.dispose();
    rmSync(workspace, { recursive: true, force: true });
    rmSync(init, { recursive: true, force: true });
  });

  test("runs against the mounted dirs, as the owner of the workspace", async () => {
    writeFileSync(`${init}/run.sh`, 'echo "$GREETING from $(pwd)" | tee out.txt\n');
    const output = await runner.run(request(["sh", "/container-init/run.sh"]));
    expect(output.stdout).toBe("hello from /workspace\n");
    expect(readFileSync(`${workspace}/out.txt`, "utf8")).toBe("hello from /workspace\n");
    const [dir, file] = [statSync(workspace), statSync(`${workspace}/out.txt`)];
    expect([file.uid, file.gid]).toEqual([dir.uid, dir.gid]);

    await expect(runner.run(request(["touch", "/container-init/new"]))).rejects.toMatchObject({
      code: HostErrorCode.Exited,
      data: { code: 1 },
    });
    expect(existsSync(`${init}/new`)).toBe(false);

    // The cache is writable & outlives a run.
    await runner.run(request(["sh", "-c", "echo cached > /container-cache/hit"]));
    expect((await runner.run(request(["cat", "/container-cache/hit"]))).stdout).toBe("cached\n");
  }, 120_000);

  test("a failed command is an error", async () => {
    await expect(runner.run(request(["sh", "-c", "echo oops >&2; exit 3"]))).rejects.toMatchObject({
      code: HostErrorCode.Exited,
      message: "`sh -c echo oops >&2; exit 3` in docker.io/library/busybox:stable exited with code 3",
      data: { code: 3, stdout: "", stderr: "oops" },
    });
  }, 60_000);

  test("has no network when the plugin has none", async () => {
    await expect(runner.run(request(["wget", "-T", "3", "-O-", "http://1.1.1.1/"]))).rejects.toMatchObject({
      code: HostErrorCode.Exited,
    });
  }, 60_000);

  test("removes the cache volume when disposed", async () => {
    const volumes = async () =>
      ((await docker.listVolumes({ filters: { label: ["dev.doup.managed=true"] } })).Volumes ?? [])
        .filter((v) => v.Name.startsWith("doup-container-cache-"));
    expect(await volumes()).toHaveLength(1);
    await runner.dispose();
    expect(await volumes()).toHaveLength(0);
  }, 60_000);

  test("is behind the plugin's proxy session, so it gets the plugin's secrets", async () => {
    const proxy = await DoupProxy.start({ cache: false });
    const placeholder = `doup_${"0".repeat(40)}`;
    const attachment = await proxy.attach({
      allow: ["postman-echo.com"],
      deny: [],
      cache: false,
      secrets: [{ name: "TOKEN", placeholder, hosts: ["postman-echo.com"], value: "real-secret-value" }],
    });
    const behindProxy = new ContainerRunner({
      docker,
      mounts: [{ hostPath: workspace, containerPath: "/workspace", permissions: MountPermission.ReadWrite }],
      network: attachment.network,
      caCertPem: attachment.caCertPem,
      log: () => {},
    });
    try {
      const fetchAuth = `const r = await fetch("https://postman-echo.com/headers", {
        headers: { authorization: "Bearer " + process.env.TOKEN },
      });
      console.log((await r.json()).headers.authorization);`;
      const output = await behindProxy.run(request(["-e", fetchAuth], {
        image: `oven/bun:${Bun.version}-distroless`,
        env: [["TOKEN", placeholder]],
      }));
      // The echo service puts the request's headers in the body, which isn't scrubbed.
      expect(output.stdout).toBe("Bearer real-secret-value\n");

      const denied = `console.log(await fetch("https://www.wikipedia.org/").then(() => "reached", () => "blocked"))`;
      expect((await behindProxy.run(request(["-e", denied], { image: `oven/bun:${Bun.version}-distroless` }))).stdout)
        .toBe("blocked\n");
    } finally {
      await behindProxy.dispose();
      await attachment.dispose();
      await proxy.dispose();
    }
  }, 120_000);
});
