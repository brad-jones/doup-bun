import { describe, expect, test } from "bun:test";
import { RegistryClient } from "./client.ts";

// Reaches out to Docker Hub & ghcr.io, anonymously.
const enabled = process.env.DOUP_E2E === "1";

describe.skipIf(!enabled)("RegistryClient (e2e)", () => {
  const client = new RegistryClient({ credentials: async () => null });

  test("lists the tags of & resolves a digest on Docker Hub", async () => {
    expect(await client.listTags("alpine")).toContain("3.20");
    expect(await client.resolveDigest("alpine", "3.20")).toMatch(/^sha256:[0-9a-f]{64}$/);
  }, 60_000);

  test("lists the tags of & resolves a digest on ghcr.io", async () => {
    expect(await client.listTags("ghcr.io/oras-project/oras")).toContain("v1.2.0");
    const digest = await client.resolveDigest("ghcr.io/oras-project/oras", "v1.2.0");
    expect(await client.hasManifest("ghcr.io/oras-project/oras", digest)).toBe(true);
  }, 60_000);
});
