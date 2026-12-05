import type Docker from "dockerode";
import { createInterface } from "node:readline";
import { PassThrough } from "node:stream";

/** How a plugin may access a `Mount`. */
export const MountPermission = {
  ReadOnly: "ReadOnly",
  ReadWrite: "ReadWrite",
} as const;

export type MountPermission = (typeof MountPermission)[keyof typeof MountPermission];

/** A directory or file of the host, made available inside the plugin's container. */
export interface Mount {
  /** Absolute path on the host, it must already exist. */
  hostPath: string;
  /** Absolute path in the container, eg: `/workspace`. */
  containerPath: string;
  permissions: MountPermission;
}

/** Put on everything doup creates in docker, to find what a crashed host left behind. */
export const LABELS = { "dev.doup.managed": "true" };

/** Pulls `image` unless it is already present. */
export async function ensureImage(docker: Docker, image: string) {
  try {
    await docker.getImage(image).inspect();
    return;
  } catch (e) {
    if ((e as { statusCode?: number }).statusCode !== 404) throw e;
  }
  const progress = await docker.pull(image);
  await new Promise<void>((resolve, reject) => {
    docker.modem.followProgress(progress, (err: Error | null) => err ? reject(err) : resolve());
  });
}

export interface Attached {
  container: Docker.Container;
  /** What the container writes to stdout. */
  stdout: PassThrough;
  /** Writes to the container's stdin. */
  stdin: NodeJS.ReadWriteStream;
  /** Stops & removes the container. */
  dispose: () => Promise<void>;
}

/**
 * Creates a container, attaches to its stdio & starts it. What it writes to
 * stderr is passed through to this process's stderr, unless `onStderr` is given
 * to take each line of it. `beforeStart` may prepare the created container, eg:
 * copy files into it.
 */
export async function runAttached(
  docker: Docker,
  options: Docker.ContainerCreateOptions,
  beforeStart?: (container: Docker.Container) => Promise<void>,
  onStderr?: (line: string) => void,
): Promise<Attached> {
  const container = await docker.createContainer({
    ...options,
    OpenStdin: true,
    StdinOnce: true,
    AttachStdin: true,
    AttachStdout: true,
    AttachStderr: true,
    Tty: false,
  });

  try {
    await beforeStart?.(container);
    const stream = await container.attach({ stream: true, stdin: true, stdout: true, stderr: true, hijack: true });
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    if (onStderr) createInterface({ input: stderr }).on("line", onStderr);
    else stderr.pipe(process.stderr, { end: false });
    container.modem.demuxStream(stream, stdout, stderr);
    stream.on("end", () => {
      stdout.end();
      stderr.end();
    });
    // Without this a container that dies leaves the connection waiting forever.
    stream.on("error", (e: Error) => stdout.destroy(e));

    await container.start();

    return {
      container,
      stdout,
      stdin: stream,
      dispose: async () => {
        stream.end();
        await container.stop({ t: 2 }).catch(() => {});
        await container.remove({ force: true }).catch(() => {});
      },
    };
  } catch (e) {
    await container.remove({ force: true }).catch(() => {});
    throw e;
  }
}

/**
 * What to put in a container with `tar`, a path ending in `/` is a directory.
 * Owned by root unless told otherwise.
 */
export interface TarEntry {
  path: string;
  content?: string;
  mode?: number;
  uid?: number;
  gid?: number;
}

/** A tar archive of `entries`, to copy into a container without writing them to the host's disk. */
export function tar(entries: TarEntry[]): Buffer {
  const blocks: Buffer[] = [];
  const octal = (value: number, width: number) => `${value.toString(8).padStart(width - 1, "0")}\0`;
  const entry = (path: string, type: "0" | "5", mode: number, body: Buffer, uid = 0, gid = 0) => {
    const header = Buffer.alloc(512);
    header.write(path, 0, 100);
    header.write(octal(mode, 8), 100);
    header.write(octal(uid, 8), 108);
    header.write(octal(gid, 8), 116);
    header.write(octal(body.length, 12), 124);
    header.write(octal(Math.floor(Date.now() / 1000), 12), 136);
    header.write("        ", 148);
    header.write(type, 156);
    header.write("ustar\0", 257);
    header.write("00", 263);
    const checksum = header.reduce((sum, byte) => sum + byte, 0);
    header.write(`${checksum.toString(8).padStart(6, "0")}\0 `, 148);
    blocks.push(header, body, Buffer.alloc((512 - (body.length % 512)) % 512));
  };
  const dirs = new Set<string>();
  for (const { path, content = "", mode, uid, gid } of entries) {
    if (path.endsWith("/")) {
      entry(path, "5", mode ?? 0o755, Buffer.alloc(0), uid, gid);
      dirs.add(path);
      continue;
    }
    const parts = path.split("/").slice(0, -1);
    for (let i = 1; i <= parts.length; i++) {
      const dir = `${parts.slice(0, i).join("/")}/`;
      // Leave the image's own top level directories (eg: /etc) as they are.
      if (i > 1 && !dirs.has(dir)) entry(dir, "5", 0o755, Buffer.alloc(0));
      dirs.add(dir);
    }
    entry(path, "0", mode ?? 0o644, Buffer.from(content), uid, gid);
  }
  blocks.push(Buffer.alloc(1024));
  return Buffer.concat(blocks);
}
