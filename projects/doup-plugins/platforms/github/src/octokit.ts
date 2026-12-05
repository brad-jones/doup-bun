import pkg from "../package.json" with { type: "json" };
import { Octokit } from "octokit";
import type { Config } from "./config.ts";

/** See https://docs.github.com/en/rest/about-the-rest-api/api-versions. */
export const API_VERSION = "2022-11-28";

export type OctokitOptions = ConstructorParameters<typeof Octokit>[0];

const log = (level: string) => (message: string) => process.stderr.write(`doup github plugin: ${level}: ${message}\n`);

/**
 * The client every call to GitHub is made with. It reaches GitHub through doup's proxy without knowing it, as Bun's
 * `fetch` honours `HTTPS_PROXY` & trusts the proxy's CA through `NODE_EXTRA_CA_CERTS`. octokit's log goes to stderr,
 * as stdout is where the plugin speaks JSON-RPC. `overrides` are for tests, eg: a fake `request.fetch`.
 */
export function createOctokit(config: Config, overrides: OctokitOptions = {}): Octokit {
  const octokit = new Octokit({
    auth: config.token,
    baseUrl: config.apiUrl,
    userAgent: `doup-platform-github/${pkg.version}`,
    log: { debug: () => {}, info: log("info"), warn: log("warn"), error: log("error") },
    ...overrides,
  });
  octokit.hook.before("request", (options) => {
    options.headers["x-github-api-version"] = API_VERSION;
  });
  return octokit;
}
