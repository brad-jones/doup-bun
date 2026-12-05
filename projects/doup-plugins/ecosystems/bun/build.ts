#!/usr/bin/env bun
import { rm } from "node:fs/promises";

const pkg = await Bun.file(`${import.meta.dir}/package.json`).json() as { name: string; version: string };
const image = `ghcr.io/brad-jones/doup-bun/${pkg.name.replace("@doup/", "")}`;
const tags = ["latest", pkg.version];

await Bun.build({
  entrypoints: [`${import.meta.dir}/src/main.ts`],
  outdir: `${import.meta.dir}/out`,
  target: "bun",
  format: "esm",
});

const docker = Bun.spawn(
  ["docker", "build", ...tags.flatMap((tag) => ["-t", `${image}:${tag}`]), "-f", "-", import.meta.dir],
  { stdin: "pipe", stdout: "inherit", stderr: "inherit" },
);
await docker.stdin.write(`
FROM oven/bun:${Bun.version}-distroless
COPY ./out/main.js /main.js
CMD ["run", "/main.js"]
`);
await docker.stdin.end();
const exitCode = await docker.exited;
if (exitCode !== 0) process.exit(exitCode);

await rm(`${import.meta.dir}/out`, { recursive: true, force: true });
