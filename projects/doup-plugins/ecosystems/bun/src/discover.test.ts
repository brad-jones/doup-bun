import { describe, expect, test } from "bun:test";
import { discover } from "./discover.ts";
import { bunLock, workspace } from "./test-support.ts";

describe("discover", () => {
  test("finds the dependencies of a Bun workspace & its locked versions", async () => {
    const root = workspace({
      "package.json": {
        name: "root",
        workspaces: { packages: ["pkgs/*", "!pkgs/skipped"], catalog: { zod: "^4.0.0" } },
        dependencies: { ms: "^2.0.0", a: "1.0.0" },
        devDependencies: { "left-pad": "1.1.0", tag: "latest" },
      },
      "pkgs/a/package.json": {
        name: "a",
        version: "1.0.0",
        dependencies: { ms: "2.1.1", ms2: "npm:ms@^2.0.0", zod: "catalog:", root: "workspace:*" },
        peerDependencies: { ms: "^2.0.0" },
      },
      // Not one of the workspaces, so not locked by the root's lockfile.
      "pkgs/skipped/package.json": { dependencies: { ms: "^1.0.0" } },
      "bun.lock": bunLock(
        { "": { name: "root" }, "pkgs/a": { name: "a" } },
        { ms: "ms@2.1.3", ms2: "ms@2.1.3", "a/ms": "ms@2.1.1", zod: "zod@4.1.0", "left-pad": "left-pad@1.1.0" },
      ),
      ".gitignore": "vendor/\n",
      "vendor/package.json": { dependencies: { ms: "^0.1.0" } },
    });

    expect(await discover(root, {})).toEqual([
      {
        name: "left-pad",
        registry: null,
        currentVersion: "1.1.0",
        occurrences: [{
          manifestPath: "package.json",
          lockPath: "bun.lock",
          currentVersion: "1.1.0",
          lockedVersion: "1.1.0",
        }],
      },
      {
        name: "ms",
        registry: null,
        currentVersion: "1.0.0",
        occurrences: [
          { manifestPath: "package.json", lockPath: "bun.lock", currentVersion: "^2.0.0", lockedVersion: "2.1.3" },
          {
            manifestPath: "pkgs/a/package.json",
            lockPath: "bun.lock",
            currentVersion: "2.1.1",
            lockedVersion: "2.1.1",
          },
          // The `ms2` alias & the peer dependency, which have their own copies.
          {
            manifestPath: "pkgs/a/package.json",
            lockPath: "bun.lock",
            currentVersion: "^2.0.0",
            lockedVersion: "2.1.3",
          },
          {
            manifestPath: "pkgs/a/package.json",
            lockPath: "bun.lock",
            currentVersion: "^2.0.0",
            lockedVersion: "2.1.1",
          },
          { manifestPath: "pkgs/skipped/package.json", lockPath: null, currentVersion: "^1.0.0", lockedVersion: null },
        ],
      },
      {
        name: "zod",
        registry: null,
        currentVersion: "4.1.0",
        occurrences: [{
          manifestPath: "package.json",
          lockPath: "bun.lock",
          currentVersion: "^4.0.0",
          lockedVersion: "4.1.0",
        }],
      },
    ]);
  });

  test("projects of other package managers are skipped & registries are told apart", async () => {
    const root = workspace({
      "npm/package.json": { dependencies: { ms: "^2.0.0" } },
      "npm/package-lock.json": "{}",
      "old/package.json": { dependencies: { "@acme/x": "^1.0.0", ms: "^2.0.0" } },
      "old/bun.lockb": "binary",
      "old/.npmrc": "@acme:registry=https://acme.example.com/\n",
    });
    expect(await discover(root, {})).toEqual([
      {
        name: "@acme/x",
        registry: "https://acme.example.com/",
        currentVersion: "1.0.0",
        occurrences: [{
          manifestPath: "old/package.json",
          lockPath: "old/bun.lockb",
          currentVersion: "^1.0.0",
          lockedVersion: null,
        }],
      },
      {
        name: "ms",
        registry: null,
        currentVersion: "2.0.0",
        occurrences: [{
          manifestPath: "old/package.json",
          lockPath: "old/bun.lockb",
          currentVersion: "^2.0.0",
          lockedVersion: null,
        }],
      },
    ]);
  });

  test("an invalid package.json is an invalid workspace", async () => {
    await expect(discover(workspace({ "package.json": "{" }), {})).rejects.toMatchObject({
      code: -32003,
      data: { causes: [expect.stringContaining("failed to parse package.json"), expect.any(String)] },
    });
  });
});
