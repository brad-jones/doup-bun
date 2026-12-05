import { createPrivateKey, type KeyObject, sign } from "node:crypto";
import { GitError } from "../errors.ts";
import { concat, stripLeadingZeros, WireReader, WireWriter } from "./wire.ts";

/** Asks for an `rsa-sha2-256` signature, see draft-miller-ssh-agent §5.3. */
export const RSA_SHA2_256 = 2;
/** Asks for an `rsa-sha2-512` signature. */
export const RSA_SHA2_512 = 4;

/** A signature in the SSH wire encoding's parts: its algorithm & its algorithm specific blob. */
export interface SshSignature {
  algorithm: string;
  blob: Uint8Array;
}

/** An unencrypted OpenSSH private key, able to sign as an ssh-agent would. */
export interface SshKey {
  /** The key's algorithm, eg: `ssh-ed25519`. */
  readonly algorithm: string;
  /** The SSH wire encoding of the public key, which clients identify the key by. */
  readonly publicBlob: Uint8Array;
  /** The public key as an `authorized_keys` line, ending in a newline. */
  readonly publicOpenssh: string;
  /** Signs `data`; `flags` select the hash of an RSA signature. Throws when it can't honour them. */
  sign(data: Uint8Array, flags: number): SshSignature;
}

const MAGIC = new TextEncoder().encode("openssh-key-v1\0");

const CURVES: Record<string, { jwk: string; hash: string }> = {
  nistp256: { jwk: "P-256", hash: "sha256" },
  nistp384: { jwk: "P-384", hash: "sha384" },
  nistp521: { jwk: "P-521", hash: "sha512" },
};

/**
 * Parses an OpenSSH private key (`-----BEGIN OPENSSH PRIVATE KEY-----`), as written by `ssh-keygen`.
 *
 * Ed25519, ECDSA (P-256, P-384 & P-521) & RSA keys are supported. Throws a `GitError` of kind
 * `invalidSshKey`, `encryptedSshKey` or `unsupportedSshKey` otherwise.
 */
export function parseSshKey(text: string): SshKey {
  const invalid = (reason: string, cause?: unknown) => new GitError({ kind: "invalidSshKey", reason }, { cause });
  const armor = /-----BEGIN OPENSSH PRIVATE KEY-----([\s\S]*?)-----END OPENSSH PRIVATE KEY-----/.exec(text);
  if (armor === null) throw invalid("missing the OPENSSH PRIVATE KEY armor");
  const bytes = new Uint8Array(Buffer.from(armor[1]!.replace(/\s+/g, ""), "base64"));
  if (bytes.length < MAGIC.length || !MAGIC.every((byte, i) => bytes[i] === byte)) {
    throw invalid("not an openssh-key-v1 key");
  }

  try {
    const outer = new WireReader(bytes.subarray(MAGIC.length));
    const cipher = outer.text();
    outer.text(); // kdf name
    outer.string(); // kdf options
    if (cipher !== "none") throw new GitError({ kind: "encryptedSshKey" });
    if (outer.uint32() !== 1) throw invalid("only files holding exactly one key are supported");
    const publicBlob = outer.string();
    const inner = new WireReader(outer.string());
    if (inner.uint32() !== inner.uint32()) throw invalid("corrupt private section");
    const algorithm = inner.text();
    const sign = signer(algorithm, inner);
    const comment = inner.text();
    const publicOpenssh = [algorithm, Buffer.from(publicBlob).toString("base64"), comment].filter(Boolean).join(" ");
    return { algorithm, publicBlob, publicOpenssh: `${publicOpenssh}\n`, sign };
  } catch (error) {
    if (error instanceof GitError) throw error;
    throw invalid(error instanceof Error ? error.message : String(error), error);
  }
}

/** Reads the private key of type `algorithm` from `reader` & returns what signs with it. */
function signer(algorithm: string, reader: WireReader): SshKey["sign"] {
  if (algorithm === "ssh-ed25519") {
    const publicKey = reader.string();
    const privateKey = reader.string();
    const key = jwk({ kty: "OKP", crv: "Ed25519", x: b64(publicKey), d: b64(privateKey.subarray(0, 32)) });
    return (data) => ({ algorithm, blob: sign(null, data, key) });
  }

  const ecdsa = /^ecdsa-sha2-(nistp\d+)$/.exec(algorithm);
  if (ecdsa !== null) {
    const curve = CURVES[ecdsa[1]!];
    if (curve === undefined || reader.text() !== ecdsa[1]) throw unsupported(algorithm);
    const point = reader.string();
    const size = (point.length - 1) / 2;
    if (point[0] !== 0x04 || !Number.isInteger(size)) throw new RangeError("unsupported ecdsa point encoding");
    const d = pad(reader.mpint(), size);
    const x = point.subarray(1, 1 + size);
    const y = point.subarray(1 + size);
    const key = jwk({ kty: "EC", crv: curve.jwk, x: b64(x), y: b64(y), d: b64(d) });
    return (data) => {
      const signature = sign(curve.hash, data, { key, dsaEncoding: "ieee-p1363" });
      const half = signature.length / 2;
      const blob = new WireWriter().mpint(signature.subarray(0, half)).mpint(signature.subarray(half)).bytes();
      return { algorithm, blob };
    };
  }

  if (algorithm === "ssh-rsa") {
    const [n, e, d, iqmp, p, q] = Array.from({ length: 6 }, () => reader.mpint());
    const int = (bytes: Uint8Array) => BigInt(`0x${Buffer.from(bytes).toString("hex") || "0"}`);
    const dp = toBytes(int(d!) % (int(p!) - 1n));
    const dq = toBytes(int(d!) % (int(q!) - 1n));
    const key = jwk({
      kty: "RSA",
      n: b64(n!),
      e: b64(e!),
      d: b64(d!),
      p: b64(p!),
      q: b64(q!),
      dp: b64(dp),
      dq: b64(dq),
      qi: b64(iqmp!),
    });
    return (data, flags) => {
      // SHA-1 (`ssh-rsa`) signatures are refused, as modern OpenSSH does.
      const [name, hash] = flags & RSA_SHA2_512
        ? ["rsa-sha2-512", "sha512"]
        : flags & RSA_SHA2_256
        ? ["rsa-sha2-256", "sha256"]
        : [];
      if (name === undefined) throw new Error("ssh-rsa (SHA-1) signatures are not supported");
      return { algorithm: name, blob: sign(hash!, data, key) };
    };
  }

  throw unsupported(algorithm);
}

function unsupported(algorithm: string): GitError {
  return new GitError({ kind: "unsupportedSshKey", algorithm });
}

function jwk(key: Record<string, string>): KeyObject {
  return createPrivateKey({ key, format: "jwk" });
}

function b64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

function pad(bytes: Uint8Array, size: number): Uint8Array {
  if (bytes.length > size) throw new RangeError("private scalar is too large for its curve");
  return concat([new Uint8Array(size - bytes.length), bytes]);
}

function toBytes(value: bigint): Uint8Array {
  const hex = value.toString(16);
  return stripLeadingZeros(new Uint8Array(Buffer.from(hex.length % 2 ? `0${hex}` : hex, "hex")));
}
