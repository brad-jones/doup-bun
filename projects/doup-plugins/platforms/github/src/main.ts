import { createOctokit } from "./octokit.ts";
import { GithubPlatformPlugin } from "./plugin.ts";

new GithubPlatformPlugin(process.env, (config) => createOctokit(config)).listen();
