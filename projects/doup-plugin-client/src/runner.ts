import { HostErrorCode, type RunExit, type RunOutput, type RunRequest } from "@doup/plugin-ecosystem";
import { getLogger } from "@logtape/logtape";
import type Docker from "dockerode";
import { randomBytes } from "node:crypto";
import { statSync } from "node:fs";
import { posix } from "node:path";
import { Writable } from "node:stream";
import { ResponseError } from "vscode-jsonrpc/node";
import { ensureImage, LABELS, type Mount, MountPermission, tar, type TarEntry } from "./docker.ts";
import { CA_CERT_PATH, PROXY_ENV } from "./proxy.ts";

/** Where the workspace is mounted, both in the plugin & the containers it runs. */
export const WORKSPACE_DIR = "/workspace";

/** Where the plugin hands scripts, config, etc to the containers it runs, they only get to read it. */
export const INIT_DIR = "/container-init";

/** Where the containers a plugin runs keep their caches, the plugin itself never sees it. */
export const CACHE_DIR = "/container-cache";

/** The longest a container may take, not counting pulling its image, before it is killed. */
const RUN_TIMEOUT = 30 * 60 * 1000;

/** How much of a failed command's stderr is included in the error returned to the plugin. */
const MAX_ERROR_STDERR = 4096;

export interface RunnerOptions {
  docker: Docker;
  /** The plugin's mounts, containers get the same ones, except `/container-init` is always read-only. */
  mounts: Mount[];
  /** Who to run as when `/workspace` isn't mounted from the host, defaults to the image's user. */
  user?: string;
  /** The plugin's network, so containers are behind the same proxy session, or `none`. */
  network: string;
  /** The proxy's CA, when the plugin is behind it. */
  caCertPem: string | null;
  /** The image of the plugin that runs the containers, so what they write can be tied back to it. */
  plugin?: string;
  /** Where each line containers write is echoed, defaults to LogTape under `["doup", "plugin"]` at `debug`. */
  log?: (line: string) => void;
  /**
   * An existing volume to mount at `/container-cache`, which is left alone on dispose, so a cache can outlive the
   * plugin. Defaults to a fresh volume, created on first use & removed on dispose.
   */
  cacheVolume?: string;
}

/** Runs a container for a plugin, ie: serves `host.run`. */
export type Run = (request: RunRequest) => Promise<RunOutput>;

/** Collects what a container writes, echoing it line by line so the user can follow along. */
class Output extends Writable {
  readonly #chunks: Buffer[] = [];
  #partial = "";

  constructor(readonly echo: (line: string) => void) {
    super();
  }

  override _write(chunk: Buffer, _encoding: BufferEncoding, done: () => void) {
    this.#chunks.push(chunk);
    const lines = (this.#partial + chunk.toString("utf8")).split("\n");
    this.#partial = lines.pop()!;
    for (const line of lines) this.echo(line);
    done();
  }

  text(): string {
    if (this.#partial) this.echo(this.#partial);
    this.#partial = "";
    return Buffer.concat(this.#chunks).toString("utf8");
  }
}

function invalid(message: string): ResponseError<void> {
  return new ResponseError(HostErrorCode.InvalidRequest, message);
}

function runtime(message: string, cause?: unknown): ResponseError<void> {
  const detail = cause instanceof Error ? `: ${cause.message}` : cause === undefined ? "" : `: ${String(cause)}`;
  return new ResponseError(HostErrorCode.Runtime, message + detail);
}

/** The reference with its tag, docker would otherwise pull every tag of an untagged image. */
export function withTag(image: string): string {
  const name = image.slice(image.lastIndexOf("/") + 1);
  return name.includes(":") || name.includes("@") ? image : `${image}:latest`;
}

/**
 * Runs the short lived containers a plugin asks for with `host.run`, to
 * completion. They get the plugin's mounts, a `/container-cache` volume that
 * outlives each run & are on the plugin's network, so they reach no further
 * than the plugin can. The command runs as the owner of the workspace, so
 * files it writes there aren't owned by root.
 */
export class ContainerRunner {
  readonly #options: RunnerOptions;
  readonly #running = new Set<Docker.Container>();
  readonly #owner: { uid: number; gid: number } | null;
  #cacheVolume: Promise<string> | null = null;
  /** Whether the cache volume has been handed to the user the containers run as. */
  #cacheOwned = false;
  #disposed = false;

  constructor(options: RunnerOptions) {
    this.#options = options;
    const workspace = options.mounts.find((m) => posix.resolve(m.containerPath) === WORKSPACE_DIR);
    let owner = null;
    try {
      if (workspace) owner = statSync(workspace.hostPath);
    } catch {
      // Left to docker to complain about.
    }
    this.#owner = owner && { uid: owner.uid, gid: owner.gid };
    if (options.cacheVolume !== undefined) this.#cacheVolume = Promise.resolve(options.cacheVolume);
  }

  /** Created on first use, so plugins that never run a container don't leave anything behind. */
  #cache(): Promise<string> {
    return this.#cacheVolume ??= (async () => {
      const name = `doup-container-cache-${randomBytes(6).toString("hex")}`;
      await this.#options.docker.createVolume({ Name: name, Labels: LABELS });
      return name;
    })();
  }

  run: Run = async (request) => {
    if (this.#disposed) throw runtime("the plugin has been disposed");
    if (request.command.length === 0) throw invalid("a container command must be given");
    if (request.image.trim() === "") throw invalid("an image must be given");
    if (request.entrypoint === "") throw invalid("the entrypoint must not be empty, use null to keep the image's");
    if (request.workingDir !== null && !posix.isAbsolute(request.workingDir)) {
      throw invalid("the working directory must be an absolute path");
    }
    for (const [name] of request.env) {
      if (name === "" || name.includes("=")) throw invalid(`env ${name}: must be a non-empty name without "="`);
    }

    const { docker, mounts, network, caCertPem } = this.#options;
    const image = withTag(request.image);
    const echo = this.#options.log ??
      ((line: string) => {
        if (line.trim() === "") return;
        getLogger(["doup", "plugin"]).debug("{line}", { image: this.#options.plugin, container: request.image, line });
      });
    try {
      await ensureImage(docker, image);
    } catch (e) {
      throw runtime(`failed to pull ${image}`, e);
    }

    const env = new Map(Object.entries(network === "none" ? {} : PROXY_ENV));
    for (const [name, value] of request.env) env.set(name, value);

    let cache: string;
    try {
      cache = await this.#cache();
    } catch (e) {
      this.#cacheVolume = null;
      throw runtime("failed to create the volume for /container-cache", e);
    }

    let container: Docker.Container;
    try {
      container = await docker.createContainer({
        Image: image,
        Entrypoint: request.entrypoint === null ? undefined : [request.entrypoint],
        Cmd: request.command,
        WorkingDir: request.workingDir ?? WORKSPACE_DIR,
        User: this.#owner ? `${this.#owner.uid}:${this.#owner.gid}` : this.#options.user,
        Env: [...env].map(([name, value]) => `${name}=${value}`),
        Labels: LABELS,
        AttachStdout: true,
        AttachStderr: true,
        Tty: false,
        HostConfig: {
          NetworkMode: network,
          Mounts: [
            ...mounts.map((m) => ({
              Type: "bind" as const,
              Source: m.hostPath,
              Target: m.containerPath,
              ReadOnly: m.permissions === MountPermission.ReadOnly || posix.resolve(m.containerPath) === INIT_DIR,
            })),
            { Type: "volume" as const, Source: cache, Target: CACHE_DIR, ReadOnly: false },
          ],
        },
      });
    } catch (e) {
      throw runtime(`failed to create a container from ${image}`, e);
    }

    this.#running.add(container);
    const stdout = new Output(echo);
    const stderr = new Output(echo);
    let code: number | null;
    try {
      const files: TarEntry[] = [];
      if (caCertPem !== null) files.push({ path: CA_CERT_PATH.slice(1), content: caCertPem });
      // A new volume is owned by root, so it's handed to the workspace's owner, who
      // containers run as. Without one, who they run as is up to the image, so
      // anyone may write to it, like /tmp.
      if (!this.#cacheOwned) {
        files.push({ path: `${CACHE_DIR.slice(1)}/`, ...(this.#owner ?? { mode: 0o1777 }) });
      }
      if (files.length > 0) await container.putArchive(tar(files), { path: "/" });
      this.#cacheOwned = true;
      const stream = await container.attach({ stream: true, stdout: true, stderr: true });
      const drained = new Promise<void>((resolve) => {
        stream.on("end", resolve);
        stream.on("close", resolve);
        stream.on("error", () => resolve());
      });
      container.modem.demuxStream(stream, stdout, stderr);
      await container.start();

      let timer: ReturnType<typeof setTimeout> | undefined;
      const timedOut = new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(runtime(`${image} took longer than ${RUN_TIMEOUT / 60_000} minutes`)),
          RUN_TIMEOUT,
        );
      });
      try {
        const exited = await Promise.race([container.wait() as Promise<{ StatusCode?: number }>, timedOut]);
        code = typeof exited.StatusCode === "number" ? exited.StatusCode : null;
      } finally {
        clearTimeout(timer);
      }
      // The output may still be in flight once the container has exited.
      await Promise.race([drained, new Promise((resolve) => setTimeout(resolve, 5000))]);
    } catch (e) {
      if (e instanceof ResponseError) throw e;
      throw runtime(`failed to run ${image}`, e);
    } finally {
      this.#running.delete(container);
      await container.remove({ force: true }).catch(() => {});
    }

    const output = { stdout: stdout.text(), stderr: stderr.text() };
    if (code === 0) return output;
    const trimmed = output.stderr.trimEnd();
    const exit: RunExit = { code, stdout: output.stdout, stderr: trimmed.slice(-MAX_ERROR_STDERR) };
    throw new ResponseError(
      HostErrorCode.Exited,
      `\`${request.command.join(" ")}\` in ${request.image} exited with code ${code ?? "unknown"}`,
      exit,
    );
  };

  /** Kills the containers that are still running & removes the cache. Safe to call more than once. */
  async dispose(): Promise<void> {
    this.#disposed = true;
    await Promise.all([...this.#running].map((c) => c.remove({ force: true }).catch(() => {})));
    const volume = await this.#cacheVolume?.catch(() => null);
    this.#cacheVolume = null;
    if (!volume || volume === this.#options.cacheVolume) return;
    await this.#options.docker.getVolume(volume).remove().catch((e: Error) => {
      process.stderr.write(`doup: failed to remove the volume ${volume}: ${e.message}\n`);
    });
  }
}
