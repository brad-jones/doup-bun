import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RegistryClient } from "./client.ts";
import { type Credentials, dockerConfigCredentials } from "./credentials.ts";
import { RegistryError } from "./errors.ts";
import { parseRepository } from "./repository.ts";

const DIGEST = `sha256:${"a".repeat(64)}`;

/** A registry on localhost that wants a bearer token, which it only hands to `user:pass` for `acme/private`. */
function fakeRegistry() {
  const requests: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch(req): Response {
      const url = new URL(req.url);
      requests.push(`${req.method} ${url.pathname}${url.search}`);
      const auth = req.headers.get("authorization");
      if (url.pathname === "/token") {
        const scope = url.searchParams.get("scope");
        if (scope === "repository:acme/private:pull" && auth !== `Basic ${btoa("user:pass")}`) {
          return new Response("denied", { status: 401 });
        }
        return Response.json({ token: `token-for-${scope}` });
      }
      if (url.pathname.startsWith("/v2/basic/")) {
        if (auth !== `Basic ${btoa("user:pass")}`) {
          return new Response(null, { status: 401, headers: { "WWW-Authenticate": 'Basic realm="fake"' } });
        }
        return Response.json({ tags: ["1.0.0"] });
      }
      const name = url.pathname.split("/").slice(2, 4).join("/");
      if (auth !== `Bearer token-for-repository:${name}:pull`) {
        return new Response(null, {
          status: 401,
          headers: {
            "WWW-Authenticate": `Bearer realm="${url.origin}/token",service="fake"`,
          },
        });
      }
      if (url.pathname.endsWith("/tags/list")) {
        if (url.searchParams.get("last") === "b") return Response.json({ name, tags: ["c"] });
        return Response.json(
          { name, tags: ["a", "b"] },
          { headers: { Link: `</v2/${name}/tags/list?n=1000&last=b>; rel="next"` } },
        );
      }
      const reference = url.pathname.split("/manifests/")[1];
      if (!req.headers.get("accept")?.includes("application/vnd.oci.image.index.v1+json")) {
        return new Response(null, { status: 406 });
      }
      if (reference === "1.0.0" || reference === DIGEST) {
        return new Response(req.method === "HEAD" ? null : "{}", { headers: { "Docker-Content-Digest": DIGEST } });
      }
      if (reference === "no-digest") return new Response(req.method === "HEAD" ? null : "{}");
      return new Response(null, { status: 404 });
    },
  });
  return { server, requests, host: `localhost:${server.port}` };
}

describe("parseRepository", () => {
  test("splits off the registry like docker", () => {
    expect(parseRepository("ghcr.io/brad-jones/doup-bun/ecosystem-bun")).toEqual({
      registry: "ghcr.io",
      name: "brad-jones/doup-bun/ecosystem-bun",
    });
    expect(parseRepository("localhost:5000/plugin")).toEqual({ registry: "localhost:5000", name: "plugin" });
    expect(parseRepository("alpine")).toEqual({ registry: "docker.io", name: "library/alpine" });
    expect(parseRepository("oven/bun")).toEqual({ registry: "docker.io", name: "oven/bun" });
    expect(parseRepository("docker.io/alpine")).toEqual({ registry: "docker.io", name: "library/alpine" });
    expect(() => parseRepository("Not/Valid")).toThrow(RegistryError);
  });
});

describe("RegistryClient", () => {
  let registry: ReturnType<typeof fakeRegistry>;
  const credentials = (found: Credentials | null) => async () => found;

  beforeAll(() => {
    registry = fakeRegistry();
  });
  afterAll(() => registry.server.stop(true));

  test("lists every page of tags, fetching a token once", async () => {
    registry.requests.length = 0;
    const client = new RegistryClient({ credentials: credentials(null) });
    expect(await client.listTags(`${registry.host}/acme/plugin`)).toEqual(["a", "b", "c"]);
    expect(await client.listTags(`${registry.host}/acme/plugin`)).toEqual(["a", "b", "c"]);
    expect(registry.requests.filter((r) => r.startsWith("GET /token"))).toEqual([
      "GET /token?service=fake&scope=repository%3Aacme%2Fplugin%3Apull",
    ]);
  });

  test("resolves a tag to its digest, hashing the manifest when the registry doesn't say", async () => {
    const client = new RegistryClient({ credentials: credentials(null) });
    const repository = `${registry.host}/acme/plugin`;
    expect(await client.resolveDigest(repository, "1.0.0")).toBe(DIGEST);
    expect(await client.resolveDigest(repository, "no-digest")).toBe(
      `sha256:${createHash("sha256").update("{}").digest("hex")}`,
    );
    const missing = await client.resolveDigest(repository, "9.9.9").catch((e) => e);
    expect(missing).toBeInstanceOf(RegistryError);
    expect(missing.detail).toEqual({ kind: "notFound", repository, reference: "9.9.9" });
    expect(await client.hasManifest(repository, DIGEST)).toBe(true);
    expect(await client.hasManifest(repository, `sha256:${"b".repeat(64)}`)).toBe(false);
  });

  test("authenticates with the credentials found for the registry", async () => {
    const repository = `${registry.host}/acme/private`;
    const anonymous = await new RegistryClient({ credentials: credentials(null) }).listTags(repository).catch((e) => e);
    expect(anonymous).toMatchObject({ kind: "unauthorized" });

    const seen: string[] = [];
    const client = new RegistryClient({
      credentials: async (host) => {
        seen.push(host);
        return { username: "user", password: "pass" };
      },
    });
    expect(await client.listTags(repository)).toEqual(["a", "b", "c"]);
    expect(seen[0]).toBe(registry.host);
    expect(await client.listTags(`${registry.host}/basic/plugin`)).toEqual(["1.0.0"]);
  });
});

describe("dockerConfigCredentials", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "doup-registry-test-"));
    writeFileSync(
      join(dir, "config.json"),
      JSON.stringify({
        auths: {
          "https://index.docker.io/v1/": { auth: btoa("hub:secret:with:colons") },
          "ghcr.io": { username: "gh", password: "token" },
          "acr.example.io": { identitytoken: "refresh" },
        },
        credHelpers: { "helped.example.io": "fake", "unknown.example.io": "fake" },
      }),
    );
    // Knows only helped.example.io, as a real helper would.
    writeFileSync(
      join(dir, "docker-credential-fake"),
      '#!/bin/sh\nread server\nif [ "$server" = "helped.example.io" ]; then\n' +
        '  echo \'{"ServerURL":"helped.example.io","Username":"helper","Secret":"s3cret"}\'\n' +
        "else\n  echo 'credentials not found in native keychain'\n  exit 1\nfi\n",
    );
    chmodSync(join(dir, "docker-credential-fake"), 0o755);
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  test("reads docker's auths & credential helpers", async () => {
    const find = dockerConfigCredentials({ dir, env: { PATH: `${dir}:${process.env.PATH}` } });
    expect(await find("docker.io")).toEqual({ username: "hub", password: "secret:with:colons" });
    expect(await find("ghcr.io")).toEqual({ username: "gh", password: "token" });
    expect(await find("acr.example.io")).toEqual({ identityToken: "refresh" });
    expect(await find("helped.example.io")).toEqual({ username: "helper", password: "s3cret" });
    expect(await find("unknown.example.io")).toBeNull();
    expect(await find("quay.io")).toBeNull();
  });

  test("pulls anonymously without a docker config", async () => {
    expect(await dockerConfigCredentials({ dir: join(dir, "missing") })("ghcr.io")).toBeNull();
  });
});
