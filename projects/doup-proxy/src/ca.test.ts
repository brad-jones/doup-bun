import { expect, test } from "bun:test";
import { type AddressInfo, isIP } from "node:net";
import tls from "node:tls";
import { CertAuthority } from "./ca.ts";

async function handshake(ca: CertAuthority, certHost: string, connectAs: string) {
  const leaf = await ca.leafFor(certHost);
  const server = tls.createServer({ ...leaf }, (socket) => socket.end("ok"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  try {
    return await new Promise<string>((resolve, reject) => {
      const socket = tls.connect({
        host: "127.0.0.1",
        port: (server.address() as AddressInfo).port,
        servername: isIP(connectAs) === 0 ? connectAs : undefined,
        ca: ca.certPem,
        checkServerIdentity: (_host, cert) => tls.checkServerIdentity(connectAs, cert),
      });
      socket.on("data", (d) => resolve(d.toString()));
      socket.on("error", reject);
    });
  } finally {
    server.close();
  }
}

test("mints leaf certificates trusted through the CA", async () => {
  const ca = await CertAuthority.create();
  expect(await handshake(ca, "registry.npmjs.org", "registry.npmjs.org")).toBe("ok");
  expect(await handshake(ca, "10.0.0.1", "10.0.0.1")).toBe("ok");
  await expect(handshake(ca, "registry.npmjs.org", "evil.com")).rejects.toThrow();
  expect(await ca.leafFor("REGISTRY.npmjs.org")).toBe(await ca.leafFor("registry.npmjs.org"));
});

test("a leaf of one CA is not trusted by another", async () => {
  const [a, b] = await Promise.all([CertAuthority.create(), CertAuthority.create()]);
  const leaf = await a.leafFor("example.com");
  expect(leaf.cert).not.toContain(b.certPem.trim());
  expect(a.certPem).not.toContain("PRIVATE KEY");
});
