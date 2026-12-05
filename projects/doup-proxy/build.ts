#!/usr/bin/env bun
import { mkdir, rm } from "node:fs/promises";

const pkg = await Bun.file(`${import.meta.dir}/package.json`).json() as { name: string; version: string };
const image = `ghcr.io/brad-jones/doup-bun/${pkg.name.replace("@doup/", "")}`;
const tags = ["latest", pkg.version];

await Bun.build({
  entrypoints: [`${import.meta.dir}/src/main.ts`],
  outdir: `${import.meta.dir}/out`,
  target: "bun",
  format: "esm",
});

// Copied in empty, so that the cache volume mounted over it is owned by the user the proxy runs as.
await mkdir(`${import.meta.dir}/out/cache`, { recursive: true });

const docker = Bun.spawn(
  ["docker", "build", ...tags.flatMap((tag) => ["-t", `${image}:${tag}`]), "-f", "-", import.meta.dir],
  { stdin: "pipe", stdout: "inherit", stderr: "inherit" },
);
await docker.stdin.write(`
FROM oven/bun:${Bun.version}-distroless
COPY --chown=65532:65532 ./out/cache /cache
COPY ./out/main.js /main.js
USER 65532:65532
CMD ["run", "/main.js"]
`);
await docker.stdin.end();
const exitCode = await docker.exited;
if (exitCode !== 0) process.exit(exitCode);

await rm(`${import.meta.dir}/out`, { recursive: true, force: true });
