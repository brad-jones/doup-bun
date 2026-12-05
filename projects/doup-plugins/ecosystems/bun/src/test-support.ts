import { afterEach } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const created: string[] = [];
afterEach(() => {
  for (const dir of created.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A temporary workspace holding `files`, removed after the test. */
export function workspace(files: Record<string, string | object>): string {
  const root = mkdtempSync(join(tmpdir(), "doup-bun-"));
  created.push(root);
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), typeof content === "string" ? content : JSON.stringify(content, null, 2));
  }
  return root;
}

/** A `bun.lock` holding `workspaces` & `packages`, the latter by key as `name@version`. */
export function bunLock(workspaces: Record<string, object>, packages: Record<string, string>): string {
  const entries = Object.entries(packages).map(([key, resolution]) =>
    `    "${key}": ["${resolution}", "", {}, "sha512-x"],`
  );
  return `{\n  "lockfileVersion": 1,\n  "workspaces": ${JSON.stringify(workspaces)},\n  "packages": {\n${
    entries.join("\n\n")
  }\n  }\n}\n`;
}
