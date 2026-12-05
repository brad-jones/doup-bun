import { captureExecute } from "@crustjs/testing";
import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { app } from "./app.ts";

const dirs: string[] = [];
async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "doup-cli-"));
  dirs.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

test("--help shows the usage", async () => {
  const { exitCode, stdout } = await captureExecute(app, ["--help"]);
  expect(exitCode).toBe(0);
  expect(stdout).toContain("doup <command> [options]");
});

test("lock reports what it locked", async () => {
  const repo = await tempDir();
  await mkdir(join(repo, ".git"));
  const missing = await captureExecute(app, ["lock", "--dir", repo]);
  expect(missing.exitCode).toBe(1);
  expect(missing.stderr).toContain("no doup config file found");

  // Plugins pinned by digest aren't locked, so nothing reaches out to a registry.
  const digest = `sha256:${"0".repeat(64)}`;
  await writeFile(
    join(repo, "doup.yaml"),
    `platform: { use: "ghcr.io/x/platform@${digest}" }\necosystems: [{ use: "ghcr.io/x/eco@${digest}" }]\n`,
  );
  const locked = await captureExecute(app, ["lock", "--dir", repo]);
  expect(locked.exitCode).toBe(0);
  expect(locked.stdout).toContain("no plugins to lock");
});

test("update --local needs a git repo", async () => {
  const dir = await tempDir();
  const { exitCode, stderr } = await captureExecute(app, ["update", "--local", "--dry-run"], { cwd: dir });
  expect(exitCode).toBe(1);
  expect(stderr).toContain("is not inside a git repository's working tree");
});

test("--verbose & --quiet conflict", async () => {
  const { exitCode, stderr } = await captureExecute(app, ["lock", "-v", "-q"]);
  expect(exitCode).toBe(2);
  expect(stderr).toContain("--verbose can't be used with --quiet");
});

test("--dir of update needs --local", async () => {
  const { exitCode } = await captureExecute(app, ["update", "--dir", "."]);
  expect(exitCode).toBe(2);
});
