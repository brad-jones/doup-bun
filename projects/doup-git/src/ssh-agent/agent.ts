import { randomBytes } from "node:crypto";
import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Auth } from "../auth.ts";
import { GitError } from "../errors.ts";
import { parseSshKey, type SshKey } from "./key.ts";
import { WireReader, WireWriter } from "./wire.ts";

// Message numbers from draft-miller-ssh-agent.
const SSH_AGENT_FAILURE = 5;
const SSH_AGENTC_REQUEST_IDENTITIES = 11;
const SSH_AGENT_IDENTITIES_ANSWER = 12;
const SSH_AGENTC_SIGN_REQUEST = 13;
const SSH_AGENT_SIGN_RESPONSE = 14;

/** Messages are tiny, so anything this big is not a client worth serving. */
const MAX_MESSAGE_LENGTH = 256 * 1024;

const isWindows = process.platform === "win32";

/**
 * An ssh-agent served from this process, so the private key never touches disk.
 *
 * Only the public key and the socket (or on Windows, a small `ssh_config` naming the pipe) live on disk, in an
 * owner-only temp dir, so a killed process leaks no secret. Dispose of it (`await using`) once git is done with it.
 */
export class SshAgent implements AsyncDisposable {
  readonly #dir: string;
  readonly #socket: string;
  readonly #publicKey: string;
  readonly #sshConfig: string | undefined;
  readonly #server: Server;
  readonly #connections = new Set<Socket>();

  private constructor(dir: string, socket: string, publicKey: string, sshConfig: string | undefined, server: Server) {
    this.#dir = dir;
    this.#socket = socket;
    this.#publicKey = publicKey;
    this.#sshConfig = sshConfig;
    this.#server = server;
    server.on("connection", (connection) => {
      this.#connections.add(connection);
      connection.on("close", () => this.#connections.delete(connection));
    });
  }

  /** The agent to use for `auth`, if it is SSH auth. */
  static async forAuth(auth: Auth | undefined): Promise<SshAgent | undefined> {
    return auth?.kind === "ssh" ? await SshAgent.start(auth.key) : undefined;
  }

  /** Starts serving `key`, an unencrypted OpenSSH private key. */
  static async start(key: string): Promise<SshAgent> {
    const sshKey = parseSshKey(key);
    const failed = (error: unknown) =>
      new GitError(
        { kind: "sshAgent", reason: error instanceof Error ? error.message : String(error) },
        { cause: error },
      );

    let dir: string;
    try {
      dir = await mkdtemp(join(tmpdir(), "doup-ssh-agent-"));
    } catch (error) {
      throw failed(error);
    }
    try {
      const publicKey = join(dir, "id.pub");
      await writeFile(publicKey, sshKey.publicOpenssh, { mode: 0o600 });
      const socket = isWindows
        ? `\\\\.\\pipe\\doup-ssh-agent-${randomBytes(16).toString("hex")}`
        : join(dir, "agent.sock");
      let sshConfig: string | undefined;
      if (isWindows) {
        // ssh reads `\\` in its config as one escaped backslash, which would break the `\\.\pipe\` prefix.
        sshConfig = join(dir, "ssh_config");
        await writeFile(sshConfig, `IdentityAgent ${socket.replaceAll("\\", "\\\\")}\n`, { mode: 0o600 });
      }
      const server = createServer((connection) => serve(connection, sshKey));
      await new Promise<void>((resolve, reject) => {
        server.once("error", reject);
        server.listen(socket, () => {
          server.off("error", reject);
          resolve();
        });
      });
      // Only the git child that uses it should keep the process alive.
      server.unref();
      return new SshAgent(dir, socket, publicKey, sshConfig, server);
    } catch (error) {
      await rm(dir, { recursive: true, force: true });
      throw failed(error);
    }
  }

  /** Where the agent listens: a unix socket, or on Windows a named pipe. */
  get socket(): string {
    return this.#socket;
  }

  /** The owner-only temp dir holding the public key & socket, deleted on dispose. */
  get dir(): string {
    return this.#dir;
  }

  /** The public key file, which `-i` names so ssh asks the agent for that key alone. */
  get publicKey(): string {
    return this.#publicKey;
  }

  /**
   * A `GIT_SSH_COMMAND` that only offers this agent's key and never prompts.
   *
   * The agent's location is inlined, rather than set in git's environment, so it only reaches ssh.
   */
  async sshCommand(): Promise<string> {
    const agent = this.#sshConfig === undefined
      ? { env: `SSH_AUTH_SOCK=${quote(this.#socket)} `, option: "-o IdentityAgent=SSH_AUTH_SOCK" }
      : { env: "", option: `-F ${quote(this.#sshConfig)}` };
    const ssh = quote(await sshProgram());
    return `${agent.env}${ssh} ${agent.option} -o IdentitiesOnly=yes -i ${quote(this.#publicKey)} ` +
      "-o BatchMode=yes -o StrictHostKeyChecking=accept-new";
  }

  async [Symbol.asyncDispose](): Promise<void> {
    for (const connection of this.#connections) connection.destroy();
    await new Promise<void>((resolve) => this.#server.close(() => resolve()));
    await rm(this.#dir, { recursive: true, force: true });
  }
}

/** Answers agent requests on `connection`, one length-prefixed message at a time. */
function serve(connection: Socket, key: SshKey): void {
  let buffered = new Uint8Array(0);
  connection.on("error", () => connection.destroy());
  connection.on("data", (chunk: Buffer) => {
    const joined = new Uint8Array(buffered.length + chunk.length);
    joined.set(buffered);
    joined.set(chunk, buffered.length);
    buffered = joined;
    while (buffered.length >= 4) {
      const length = new DataView(buffered.buffer, buffered.byteOffset, 4).getUint32(0);
      if (length === 0 || length > MAX_MESSAGE_LENGTH) {
        connection.destroy();
        return;
      }
      if (buffered.length < 4 + length) return;
      const response = respond(buffered.subarray(4, 4 + length), key);
      buffered = buffered.slice(4 + length);
      connection.write(new WireWriter().string(response).bytes());
    }
  });
}

/** The response to one agent request: only listing & signing with the one key are supported. */
export function respond(message: Uint8Array, key: SshKey): Uint8Array {
  const failure = Uint8Array.of(SSH_AGENT_FAILURE);
  try {
    const reader = new WireReader(message);
    switch (reader.byte()) {
      case SSH_AGENTC_REQUEST_IDENTITIES:
        return new WireWriter().byte(SSH_AGENT_IDENTITIES_ANSWER).uint32(1).string(key.publicBlob).string("doup")
          .bytes();
      case SSH_AGENTC_SIGN_REQUEST: {
        const blob = reader.string();
        const data = reader.string();
        const flags = reader.uint32();
        if (!equal(blob, key.publicBlob)) return failure;
        const signature = key.sign(data, flags);
        const encoded = new WireWriter().string(signature.algorithm).string(signature.blob).bytes();
        return new WireWriter().byte(SSH_AGENT_SIGN_RESPONSE).string(encoded).bytes();
      }
      default:
        return failure;
    }
  } catch {
    return failure;
  }
}

function equal(a: Uint8Array, b: Uint8Array): boolean {
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

/** Quotes `value` for the POSIX shell git runs `GIT_SSH_COMMAND` with. */
export function quote(value: string): string {
  if (value.includes("\0")) throw new GitError({ kind: "invalidSshPath", path: value });
  if (/^[\w@%+=:,./-]+$/.test(value)) return value;
  return `'${value.replaceAll("'", `'\\''`)}'`;
}

/** Git for Windows bundles an MSYS ssh that cannot reach named pipes, so use Windows' own OpenSSH. */
async function sshProgram(): Promise<string> {
  if (!isWindows) return "ssh";
  const path = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "OpenSSH", "ssh.exe");
  const isFile = await stat(path).then((stats) => stats.isFile(), () => false);
  if (!isFile) throw new GitError({ kind: "sshNotFound", path });
  return path;
}
