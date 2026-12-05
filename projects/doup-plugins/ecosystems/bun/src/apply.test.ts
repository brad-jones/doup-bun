import { type Dependency, HostErrorCode, type RunRequest } from "@doup/plugin-ecosystem";
import { describe, expect, test } from "bun:test";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { apply, type ApplyContext, bunImage } from "./apply.ts";
import { bunLock, workspace } from "./test-support.ts";

const occurrence = (manifestPath: string, lockPath: string | null, range: string, locked: string | null) => ({
  manifestPath,
  lockPath,
  currentVersion: range,
  lockedVersion: locked,
});

/** A context whose containers are `onRun`, which stands in for bun, recording each request. */
function context(root: string, onRun: (request: RunRequest, root: string) => void = () => {}) {
  const runs: RunRequest[] = [];
  const ctx: ApplyContext = {
    root,
    env: { NPM_TOKEN: "doup_1", OTHER: "x" },
    bunImage: null,
    run: async (request) => {
      runs.push(request);
      onRun(request, root);
      return { stdout: "", stderr: "" };
    },
  };
  return { ctx, runs };
}

describe("apply", () => {
  test("bumps every declaration, re-resolving the lockfile with bun", async () => {
    const root = workspace({
      "package.json": `{
  "name": "root",
  "packageManager": "bun@1.2.3",
  "workspaces": { "packages": ["pkgs/*"], "catalog": { "ms": "^2.0.0" } },
  "dependencies": { "ms": "2" }
}
`,
      "pkgs/a/package.json": `{
  "name": "a",
  "dependencies": { "ms2": "npm:ms@~2.0.0", "ms": "catalog:", "ms3": "npm:ms@2" },
  "peerDependencies": { "ms": "^1.0.0" }
}
`,
      ".npmrc": "//registry.npmjs.org/:_authToken=${NPM_TOKEN}\n",
      "bun.lock": bunLock(
        { "": { name: "root" }, "pkgs/a": { name: "a" } },
        { ms: "ms@2.0.0", ms2: "ms@2.0.0", ms3: "ms@2.0.0" },
      ),
    });
    const dependency: Dependency = {
      name: "ms",
      registry: null,
      currentVersion: "1.0.0",
      occurrences: [
        occurrence("package.json", "bun.lock", "2", "2.0.0"),
        occurrence("package.json", "bun.lock", "^2.0.0", "2.0.0"),
        occurrence("pkgs/a/package.json", "bun.lock", "~2.0.0", "2.0.0"),
        occurrence("pkgs/a/package.json", "bun.lock", "^1.0.0", "2.0.0"),
        occurrence("pkgs/a/package.json", "bun.lock", "2", "2.0.0"),
      ],
    };
    // Stands in for `bun update`, which rewrites the root package.json in its own way.
    const { ctx, runs } = context(root, (request, root) => {
      if (request.command[0] === "update") writeFileSync(join(root, "package.json"), `{"rewritten": true}`);
      // `ms2`'s range was bumped, so bun install resolves it afresh.
      else {
        const lock = { "": { name: "root" }, "pkgs/a": { name: "a" } };
        writeFileSync(join(root, "bun.lock"), bunLock(lock, { ms: "ms@2.0.0", ms2: "ms@2.1.3", ms3: "ms@2.0.0" }));
      }
    });

    await apply(ctx, dependency, "2.1.3");

    expect(readFileSync(join(root, "package.json"), "utf8")).toBe(`{
  "name": "root",
  "packageManager": "bun@1.2.3",
  "workspaces": { "packages": ["pkgs/*"], "catalog": { "ms": "^2.1.3" } },
  "dependencies": { "ms": "2" }
}
`);
    expect(readFileSync(join(root, "pkgs/a/package.json"), "utf8")).toBe(`{
  "name": "a",
  "dependencies": { "ms2": "npm:ms@~2.1.3", "ms": "catalog:", "ms3": "npm:ms@2" },
  "peerDependencies": { "ms": "^1.0.0 || ^2.1.3" }
}
`);

    const request = (...command: string[]): RunRequest => ({
      image: "docker.io/oven/bun:1.2.3",
      entrypoint: "bun",
      command,
      env: [
        ["BUN_INSTALL_CACHE_DIR", "/container-cache/bun/install-cache"],
        ["HOME", "/container-cache/bun/home"],
        ["NPM_TOKEN", "doup_1"],
      ],
      workingDir: "/workspace",
    });
    const install = request("install", "--lockfile-only", "--ignore-scripts");
    // `"ms": "2"` & `"ms3": "npm:ms@2"` already allowed 2.1.3 so weren't bumped, so bun updates their locked versions
    // by the names it knows them by, then the manifest it rewrote is restored & the lockfile brought back in line.
    expect(runs).toEqual([install, request("update", "ms", "ms3", "--lockfile-only", "--ignore-scripts"), install]);
  });

  test("a bun.lockb is migrated to a bun.lock", async () => {
    const root = workspace({
      "app/package.json": { dependencies: { ms: "^2.0.0" } },
      "app/bun.lockb": "binary",
      "app/.bun-version": "v1.2.0\n",
    });
    const dependency: Dependency = {
      name: "ms",
      registry: null,
      currentVersion: "2.0.0",
      occurrences: [occurrence("app/package.json", "app/bun.lockb", "^2.0.0", null)],
    };
    const { ctx, runs } = context(root, (request, root) => {
      writeFileSync(join(root, "app/bun.lock"), bunLock({ "": {} }, { ms: "ms@2.1.3" }));
      expect(request.command).toContain("--save-text-lockfile");
    });

    await apply(ctx, dependency, "2.1.3");

    expect(runs.map((r) => [r.image, r.workingDir])).toEqual([["docker.io/oven/bun:1.2.0", "/workspace/app"]]);
    expect(existsSync(join(root, "app/bun.lockb"))).toBe(false);
    expect(JSON.parse(readFileSync(join(root, "app/package.json"), "utf8"))).toEqual({
      dependencies: { ms: "^2.1.3" },
    });
  });

  test("a failed bun is a container error, naming the lockfile", async () => {
    const root = workspace({ "package.json": { dependencies: { ms: "^2.0.0" } }, "bun.lock": bunLock({ "": {} }, {}) });
    const dependency: Dependency = {
      name: "ms",
      registry: null,
      currentVersion: "2.0.0",
      occurrences: [occurrence("package.json", "bun.lock", "^2.0.0", "2.0.0")],
    };
    const { ctx } = context(root, () => {
      throw Object.assign(new Error("exited"), {
        code: HostErrorCode.Exited,
        data: { code: 1, stdout: "", stderr: "error: boom\n" },
      });
    });

    await expect(apply(ctx, dependency, "3.0.0")).rejects.toMatchObject({
      code: -32008,
      data: {
        causes: [
          "failed to update bun.lock",
          "`bun install --lockfile-only --ignore-scripts` exited with code 1: error: boom",
        ],
      },
    });
    await expect(apply(ctx, dependency, "nope")).rejects.toMatchObject({ code: -32002 });
  });

  test("the image is configurable, else the project's or the plugin's version of bun", async () => {
    const root = workspace({ "package.json": { packageManager: "npm@10.0.0" } });
    expect(await bunImage({ root, bunImage: "oven/bun:canary" }, "")).toBe("oven/bun:canary");
    expect(await bunImage({ root, bunImage: null }, "")).toBe(`docker.io/oven/bun:${Bun.version}`);
    // Too old for `--lockfile-only`.
    const old = workspace({ ".bun-version": "1.1.30\n" });
    expect(await bunImage({ root: old, bunImage: null }, "")).toBe("docker.io/oven/bun:1.1.43");
  });
});
