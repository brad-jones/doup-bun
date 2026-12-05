import { describe, expect, test } from "bun:test";
import { createPublicKey, type KeyObject, verify } from "node:crypto";
import { existsSync } from "node:fs";
import { readdir, readFile, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { GitError } from "../errors.ts";
import { exec, generateSshKey, sshKeygen, tempDir } from "../test-support.ts";
import { quote, SshAgent } from "./agent.ts";
import { parseSshKey, RSA_SHA2_256, RSA_SHA2_512 } from "./key.ts";
import { WireReader, WireWriter } from "./wire.ts";

/** Sends one agent request to `agent` & returns the response's payload. */
async function request(agent: SshAgent, message: Uint8Array): Promise<Uint8Array> {
  const socket = connect(agent.socket);
  try {
    let received = Buffer.alloc(0);
    return await new Promise<Uint8Array>((resolve, reject) => {
      socket.on("error", reject);
      socket.on("data", (chunk: Buffer) => {
        received = Buffer.concat([received, chunk]);
        if (received.length >= 4 && received.length >= 4 + received.readUInt32BE(0)) {
          resolve(new Uint8Array(received.subarray(4, 4 + received.readUInt32BE(0))));
        }
      });
      socket.write(new WireWriter().string(message).bytes());
    });
  } finally {
    socket.destroy();
  }
}

async function sign(agent: SshAgent, publicBlob: Uint8Array, flags: number) {
  const message = new WireWriter().byte(13).string(publicBlob).string("data").uint32(flags).bytes();
  const response = new WireReader(await request(agent, message));
  if (response.byte() !== 14) return undefined;
  const signature = new WireReader(response.string());
  return { algorithm: signature.text(), blob: signature.string() };
}

/** Runs `command` through the shell git runs `GIT_SSH_COMMAND` with (MSYS `sh` on Windows), as a git alias. */
async function inGitShell(command: string): Promise<string> {
  return await exec(["git", "-c", `alias.doup-probe=!${command}`, "doup-probe"]);
}

/** The public key in `key`'s `.pub` line, as ssh-keygen derives it. */
async function publicKeyOf(key: string): Promise<{ blob: Uint8Array; object: KeyObject }> {
  await using dir = await tempDir();
  const path = join(dir.path, "key");
  await writeFile(path, key, { mode: 0o600 });
  const line = await exec([sshKeygen, "-y", "-f", path]);
  const blob = new Uint8Array(Buffer.from(line.split(" ")[1]!, "base64"));
  const wire = new WireReader(blob);
  if (wire.text() === "ssh-ed25519") {
    const x = Buffer.from(wire.string()).toString("base64url");
    return { blob, object: createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x }, format: "jwk" }) };
  }
  await writeFile(`${path}.pub`, line);
  const pem = await exec([sshKeygen, "-e", "-m", "PKCS8", "-f", `${path}.pub`]);
  return { blob, object: createPublicKey(pem) };
}

/** Checks `blob`, an SSH signature blob of `algorithm`, over "data" with `key`. */
function verifies(algorithm: string, blob: Uint8Array, key: KeyObject): boolean {
  const data = Buffer.from("data");
  if (algorithm === "ssh-ed25519") return verify(null, data, key, blob);
  if (algorithm.startsWith("rsa-sha2-")) return verify(`sha${algorithm.slice(-3)}`, data, key, blob);
  const wire = new WireReader(blob);
  const size = Math.ceil((key.asymmetricKeyDetails!.namedCurve === "secp521r1" ? 521 : 256) / 8);
  const pad = (bytes: Uint8Array) => Buffer.concat([Buffer.alloc(size - bytes.length), bytes]);
  const p1363 = Buffer.concat([pad(wire.mpint()), pad(wire.mpint())]);
  return verify("sha256", data, { key, dsaEncoding: "ieee-p1363" }, p1363);
}

describe("parseSshKey", () => {
  test("rejects keys it cannot serve", async () => {
    expect(() => parseSshKey("not a key")).toThrow(expect.objectContaining({ kind: "invalidSshKey" }));
    const encrypted = await generateSshKey("ed25519", "hunter2");
    expect(() => parseSshKey(encrypted)).toThrow(expect.objectContaining({ kind: "encryptedSshKey" }));
  });

  test("derives the same public key as ssh-keygen", async () => {
    for (const kind of ["ed25519", "ecdsa", "rsa"]) {
      const key = await generateSshKey(kind);
      expect(parseSshKey(key).publicBlob, kind).toEqual((await publicKeyOf(key)).blob);
    }
  });
});

describe("SshAgent", () => {
  test("only starts an agent for ssh auth", async () => {
    expect(await SshAgent.forAuth(undefined)).toBeUndefined();
    expect(await SshAgent.forAuth({ kind: "https", user: "u", pass: "p" })).toBeUndefined();
    await using agent = await SshAgent.forAuth({ kind: "ssh", key: await generateSshKey("ed25519") });
    expect(agent).toBeInstanceOf(SshAgent);
  });

  test("lists only its own key", async () => {
    const key = await generateSshKey("ed25519");
    await using agent = await SshAgent.start(key);
    const response = new WireReader(await request(agent, Uint8Array.of(11)));
    expect(response.byte()).toBe(12);
    expect(response.uint32()).toBe(1);
    expect(response.string()).toEqual((await publicKeyOf(key)).blob);
  });

  test("signs with every supported key type", async () => {
    for (
      const [kind, flags, algorithm] of [
        ["ed25519", 0, "ssh-ed25519"],
        ["ecdsa", 0, "ecdsa-sha2-nistp256"],
        ["rsa", RSA_SHA2_512, "rsa-sha2-512"],
        ["rsa", RSA_SHA2_256, "rsa-sha2-256"],
      ] as const
    ) {
      const key = await generateSshKey(kind);
      const publicKey = await publicKeyOf(key);
      await using agent = await SshAgent.start(key);
      const signature = await sign(agent, publicKey.blob, flags);
      expect(signature?.algorithm, kind).toBe(algorithm);
      expect(verifies(signature!.algorithm, signature!.blob, publicKey.object), kind).toBe(true);
    }
  });

  test("refuses sha1 rsa and keys it does not hold", async () => {
    const key = await generateSshKey("rsa");
    await using agent = await SshAgent.start(key);
    expect(await sign(agent, (await publicKeyOf(key)).blob, 0)).toBeUndefined();
    const other = await publicKeyOf(await generateSshKey("ed25519"));
    expect(await sign(agent, other.blob, 0)).toBeUndefined();
    expect(await request(agent, Uint8Array.of(27))).toEqual(Uint8Array.of(5));
  });

  test("keeps only public files on disk and removes them on dispose", async () => {
    const key = await generateSshKey("ed25519");
    const agent = await SshAgent.start(key);
    const dir = agent.dir;
    expect((await readdir(dir)).sort()).toEqual(
      process.platform === "win32" ? ["id.pub", "ssh_config"] : [
        "agent.sock",
        "id.pub",
      ],
    );
    const line = (await readFile(agent.publicKey, "utf8")).split(" ");
    expect(Buffer.from(line[1]!, "base64").equals((await publicKeyOf(key)).blob)).toBe(true);
    await agent[Symbol.asyncDispose]();
    expect(existsSync(dir)).toBe(false);
  });

  test("ssh command only offers the agent's key, as git's shell runs it", async () => {
    await using agent = await SshAgent.start(await generateSshKey("ed25519"));
    const command = await agent.sshCommand();
    // `-G` makes ssh print the config it resolved, without connecting anywhere.
    const resolved = (await inGitShell(`${command} -G example.com`)).split("\n");
    const config = (key: string) =>
      resolved.filter((line) => line.startsWith(`${key} `)).map((line) => line.slice(key.length + 1).trim());
    expect(config("identityfile")).toEqual([agent.publicKey]);
    expect(config("identitiesonly")).toEqual(["yes"]);
    expect(config("batchmode")).toEqual(["yes"]);
    expect(config("stricthostkeychecking")).toEqual(["accept-new"]);
    if (process.platform === "win32") {
      // Read back from the `ssh_config` beside the public key, so its escaping must hold.
      expect(config("identityagent")).toEqual([agent.socket]);
      expect(agent.socket).toStartWith("\\\\.\\pipe\\doup-ssh-agent-");
    } else {
      expect(config("identityagent")).toEqual(["SSH_AUTH_SOCK"]);
      expect(command).toStartWith(`SSH_AUTH_SOCK=${quote(agent.socket)} ssh `);
    }
  });

  test("real OpenSSH tooling signs through the agent", async () => {
    for (const kind of ["ed25519", "ecdsa", "rsa"]) {
      await using agent = await SshAgent.start(await generateSshKey(kind));
      await using dir = await tempDir();
      const message = join(dir.path, "message");
      await writeFile(message, "data");
      // On Windows, `SSH_AUTH_SOCK` is the agent's named pipe.
      await exec([sshKeygen, "-Y", "sign", "-n", "test", "-f", agent.publicKey, message], {
        env: { SSH_AUTH_SOCK: agent.socket },
      });
      await exec([sshKeygen, "-Y", "check-novalidate", "-n", "test", "-s", `${message}.sig`], {
        stdin: await readFile(message),
      });
    }
  });
});

test("quote leaves safe words alone and single quotes the rest", async () => {
  expect(quote("/tmp/a-b_c.d")).toBe("/tmp/a-b_c.d");
  for (const value of ["a b", "it's", "$HOME", "a\\b"]) {
    expect(await inGitShell(`printf '%s' ${quote(value)}`)).toBe(value);
  }
  expect(() => quote("a\0b")).toThrow(GitError);
});
