import { ConfigError, DoupBotConfigFile, DoupRepoPlugin } from "@doup/config";
import { describe, expect, test } from "bun:test";
import { ContainerPlugins } from "./container-plugins.ts";
import { PluginEnvError } from "./env.ts";

describe("ContainerPlugins", () => {
  // Any call to docker fails the test.
  const docker = new Proxy(
    {},
    {
      get: (_, name) => {
        throw new Error(`docker.${String(name)} was called`);
      },
    },
  );
  const plugins = new ContainerPlugins({ bot: new DoupBotConfigFile(), docker: docker as never });
  const context = { workspace: "/tmp/nowhere", lock: null, lockFile: "doup.lock" };

  test("fails to load a plugin that isn't locked before touching docker", async () => {
    const error = await plugins.loadPlatform(new DoupRepoPlugin("platform", "github@^1"), context).catch((e) => e);
    expect(error).toBeInstanceOf(ConfigError);
    expect(error.kind).toBe("notLocked");
  });

  test("fails to load a plugin whose config can't be given as env vars before touching docker", async () => {
    const plugin = new DoupRepoPlugin("ecosystem", "ghcr.io/acme/eco:1@sha256:" + "a".repeat(64), { API_URL: "x" });
    const error = await plugins.loadEcosystem(plugin, context).catch((e) => e);
    expect(error).toBeInstanceOf(PluginEnvError);
  });

  test("fails to load a plugin referencing a secret the bot doesn't have", async () => {
    const plugin = new DoupRepoPlugin("platform", "ghcr.io/acme/p@sha256:" + "a".repeat(64), {
      token: "${secret:missing}",
    });
    const error = await plugins.loadPlatform(plugin, context).catch((e) => e);
    expect(error).toMatchObject({ kind: "unknownSecret" });
  });
});
