import "reflect-metadata";
import * as x509 from "@peculiar/x509";
import { isIP } from "node:net";

const ALG = { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" } as const;
const DAY = 24 * 60 * 60 * 1000;
const LEAF_LIFETIME = 7 * DAY;
const MAX_LEAVES = 1000;

function pem(label: string, der: ArrayBuffer): string {
  const body = Buffer.from(der).toString("base64").match(/.{1,64}/g)!.join("\n");
  return `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
}

function serial(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[0]! &= 0x7f;
  return Buffer.from(bytes).toString("hex");
}

export interface LeafCert {
  cert: string;
  key: string;
}

/**
 * A throwaway certificate authority that lives only in this process, used to
 * mint a certificate for every host a plugin connects to. Only the CA's
 * certificate ever leaves the process.
 */
export class CertAuthority {
  readonly #keys: CryptoKeyPair;
  readonly #cert: x509.X509Certificate;
  readonly #leafKeys: CryptoKeyPair;
  readonly #leafKeyPem: string;
  readonly #leaves = new Map<string, { expires: number; leaf: Promise<LeafCert> }>();

  private constructor(keys: CryptoKeyPair, cert: x509.X509Certificate, leafKeys: CryptoKeyPair, leafKeyPem: string) {
    this.#keys = keys;
    this.#cert = cert;
    this.#leafKeys = leafKeys;
    this.#leafKeyPem = leafKeyPem;
  }

  static async create(): Promise<CertAuthority> {
    const keys = await crypto.subtle.generateKey(ALG, false, ["sign", "verify"]);
    const now = Date.now();
    const cert = await x509.X509CertificateGenerator.createSelfSigned({
      serialNumber: serial(),
      name: `CN=doup proxy CA ${serial().slice(0, 8)}, O=doup`,
      notBefore: new Date(now - DAY),
      notAfter: new Date(now + 365 * DAY),
      keys,
      signingAlgorithm: ALG,
      extensions: [
        new x509.BasicConstraintsExtension(true, 0, true),
        new x509.KeyUsagesExtension(x509.KeyUsageFlags.keyCertSign | x509.KeyUsageFlags.cRLSign, true),
        await x509.SubjectKeyIdentifierExtension.create(keys.publicKey),
      ],
    });
    // One key for every leaf is enough, they are all only trusted through the CA.
    const leafKeys = await crypto.subtle.generateKey(ALG, true, ["sign", "verify"]);
    const leafKeyPem = pem("PRIVATE KEY", await crypto.subtle.exportKey("pkcs8", leafKeys.privateKey));
    return new CertAuthority(keys, cert, leafKeys, leafKeyPem);
  }

  get certPem(): string {
    return this.#cert.toString("pem") + "\n";
  }

  /** A certificate & key for `host`, minted on first use & reused until it is close to expiring. */
  leafFor(host: string): Promise<LeafCert> {
    const name = host.toLowerCase().replace(/^\[|\]$/g, "");
    const cached = this.#leaves.get(name);
    if (cached && cached.expires > Date.now() + DAY) {
      this.#leaves.delete(name);
      this.#leaves.set(name, cached);
      return cached.leaf;
    }
    const expires = Date.now() + LEAF_LIFETIME;
    const leaf = this.#mint(name, expires);
    leaf.catch(() => this.#leaves.delete(name));
    this.#leaves.set(name, { expires, leaf });
    if (this.#leaves.size > MAX_LEAVES) this.#leaves.delete(this.#leaves.keys().next().value!);
    return leaf;
  }

  async #mint(name: string, expires: number): Promise<LeafCert> {
    const ip = isIP(name) !== 0;
    const cert = await x509.X509CertificateGenerator.create({
      serialNumber: serial(),
      subject: name.length <= 64 && !/[,=+<>#;"\\]/.test(name) ? `CN=${name}` : "CN=doup proxy",
      issuer: this.#cert.subject,
      notBefore: new Date(Date.now() - DAY),
      notAfter: new Date(expires),
      signingAlgorithm: ALG,
      publicKey: this.#leafKeys.publicKey,
      signingKey: this.#keys.privateKey,
      extensions: [
        new x509.BasicConstraintsExtension(false, undefined, true),
        new x509.KeyUsagesExtension(x509.KeyUsageFlags.digitalSignature, true),
        new x509.ExtendedKeyUsageExtension([x509.ExtendedKeyUsage.serverAuth]),
        new x509.SubjectAlternativeNameExtension([{ type: ip ? "ip" : "dns", value: name }]),
        await x509.AuthorityKeyIdentifierExtension.create(this.#cert),
        await x509.SubjectKeyIdentifierExtension.create(this.#leafKeys.publicKey),
      ],
    });
    return { cert: cert.toString("pem") + "\n" + this.certPem, key: this.#leafKeyPem };
  }
}
