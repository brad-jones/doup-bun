import { type Dependency, ErrorCode } from "@doup/plugin-ecosystem";
import { describe, expect, test } from "bun:test";
import type { Fetch } from "./http.ts";
import { BunEcosystemPlugin } from "./plugin.ts";
import { workspace } from "./test-support.ts";

const dependency = (name: string, registry: string | null): Dependency => ({
  name,
  registry,
  currentVersion: "1.0.0",
  occurrences: [{
    manifestPath: "app/package.json",
    lockPath: "app/bun.lock",
    currentVersion: "^1.0.0",
    lockedVersion: "1.0.0",
  }],
});

/** A fetch answering `url` with `body`, & anything else with a 404, recording what was sent. */
function fakeFetch(responses: Record<string, unknown>) {
  const sent: { url: string; authorization: string | null }[] = [];
  const fetch: Fetch = async (url, init) => {
    sent.push({ url, authorization: new Headers(init.headers).get("authorization") });
    return url in responses ? Response.json(responses[url]) : new Response("not found", { status: 404 });
  };
  return { fetch, sent };
}

describe("BunEcosystemPlugin", () => {
  test("an invalid config fails every call", async () => {
    const plugin = new BunEcosystemPlugin({ GITHUB_TOKEN: "has spaces", BUN_IMAGE: "" }, { root: workspace({}) });
    const invalidConfig = {
      code: ErrorCode.InvalidConfig,
      data: { causes: ["GITHUB_TOKEN: GITHUB_TOKEN must be non-empty printable ASCII"] },
    };
    await expect(plugin.discoverDeps()).rejects.toMatchObject(invalidConfig);
    await expect(plugin.lookupVersions(dependency("ms", null))).rejects.toMatchObject(invalidConfig);
    await expect(plugin.fetchReleaseNotes(dependency("ms", null), "1.1.0")).rejects.toMatchObject(invalidConfig);
    await expect(plugin.applyUpdates(dependency("ms", null), "1.1.0")).rejects.toMatchObject(invalidConfig);
  });

  test("versions are looked up on the dependency's registry, with the workspace's credentials", async () => {
    const root = workspace({
      "app/.npmrc": "@acme:registry=https://acme.example.com/npm/\n//acme.example.com/:_authToken=${ACME_TOKEN}\n",
    });
    const { fetch, sent } = fakeFetch({
      "https://acme.example.com/npm/@acme%2fx": {
        "dist-tags": { latest: "1.1.0" },
        versions: { "1.0.0": {}, "1.1.0": {} },
      },
    });
    const plugin = new BunEcosystemPlugin({ ACME_TOKEN: "doup_acme" }, { root, fetch });

    expect(await plugin.lookupVersions(dependency("@acme/x", "https://acme.example.com/npm/")))
      .toEqual({ next: "1.1.0", latest: null });
    expect(sent).toEqual([{ url: "https://acme.example.com/npm/@acme%2fx", authorization: "Bearer doup_acme" }]);

    await expect(plugin.lookupVersions(dependency("missing", null))).rejects.toMatchObject({
      code: ErrorCode.NotFound,
      data: { causes: ["GET https://registry.npmjs.org/missing returned 404"] },
    });
  });
});
