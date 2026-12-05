import { describe, expect, test } from "bun:test";
import { Registries } from "./registry.ts";
import { workspace } from "./test-support.ts";

const basic = (credentials: string) => `Basic ${Buffer.from(credentials).toString("base64")}`;

describe("Registries", () => {
  test("npm's registry is the default", async () => {
    const registries = await Registries.load(workspace({}), "", {});
    expect(registries.registryFor("ms")).toEqual({ url: "https://registry.npmjs.org/", authorization: null });
  });

  test(".npmrc registries, scopes & credentials are read, with env var references", async () => {
    const root = workspace({
      "app/.npmrc": [
        "registry=https://npm.example.com/repo # the default",
        '@acme:registry = "https://acme.example.com/npm/"',
        "//npm.example.com/:_authToken=${NPM_TOKEN}",
        "//acme.example.com/npm/:username=bot",
        "//acme.example.com/npm/:_password=${ACME_PASSWORD}",
        "//other.example.com/:_authToken=${UNSET?}",
      ].join("\n"),
    });
    const password = Buffer.from("secret").toString("base64");
    const registries = await Registries.load(root, "app", { NPM_TOKEN: "doup_123", ACME_PASSWORD: password });
    // Credentials of a host apply to every path beneath it.
    expect(registries.registryFor("ms")).toEqual({
      url: "https://npm.example.com/repo/",
      authorization: "Bearer doup_123",
    });
    expect(registries.registryFor("@acme/widgets")).toEqual({
      url: "https://acme.example.com/npm/",
      authorization: basic("bot:secret"),
    });
    // An optional reference to an unset var is empty, so gives no credentials.
    expect(registries.authorizationFor("https://other.example.com/")).toBeNull();
    expect([...registries.envNames]).toEqual(["NPM_TOKEN", "ACME_PASSWORD", "UNSET"]);
  });

  test("bunfig.toml wins over .npmrc", async () => {
    const root = workspace({
      ".npmrc": "registry=https://npmrc.example.com/\n@acme:registry=https://npmrc.example.com/acme/\n",
      "bunfig.toml": [
        "[install]",
        'registry = { url = "https://bun.example.com/", token = "$BUN_TOKEN" }',
        "[install.scopes]",
        'acme = "https://user:p%40ss@acme.example.com/"',
        'other = { url = "https://other.example.com/", username = "u", password = "${PASS}" }',
      ].join("\n"),
    });
    const registries = await Registries.load(root, "", { BUN_TOKEN: "t", PASS: "p" });
    expect(registries.registryFor("ms")).toEqual({ url: "https://bun.example.com/", authorization: "Bearer t" });
    expect(registries.registryFor("@acme/x")).toEqual({
      url: "https://acme.example.com/",
      authorization: basic("user:p@ss"),
    });
    expect(registries.registryFor("@other/x").authorization).toBe(basic("u:p"));
    expect(registries.forwardedEnv({ BUN_TOKEN: "t", PASS: "p", UNRELATED: "x" })).toEqual([
      ["BUN_TOKEN", "t"],
      ["PASS", "p"],
    ]);
  });

  test("the env overrides the default registry & its token", async () => {
    const env = { NPM_CONFIG_REGISTRY: "https://env.example.com", BUN_CONFIG_TOKEN: "t" };
    const registries = await Registries.load(workspace({ ".npmrc": "registry=https://npmrc.example.com/" }), "", env);
    expect(registries.registryFor("ms")).toEqual({ url: "https://env.example.com/", authorization: "Bearer t" });
    expect(registries.forwardedEnv(env)).toEqual([
      ["NPM_CONFIG_REGISTRY", env.NPM_CONFIG_REGISTRY],
      ["BUN_CONFIG_TOKEN", "t"],
    ]);
  });

  test("an invalid bunfig.toml is an invalid workspace", async () => {
    const root = workspace({ "bunfig.toml": "[install\n" });
    await expect(Registries.load(root, "", {})).rejects.toMatchObject({
      code: -32003,
      data: { causes: [expect.stringContaining("failed to parse bunfig.toml"), expect.any(String)] },
    });
  });
});
