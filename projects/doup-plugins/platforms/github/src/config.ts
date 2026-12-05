import { z } from "zod";

/** Used when `GITHUB_API_URL` is unset or empty. */
export const DEFAULT_API_URL = "https://api.github.com";

/**
 * The plugin's config. Each key of the plugin's `with` is given to it as an env var, its name in SCREAMING_SNAKE_CASE,
 * eg: `githubToken` as `GITHUB_TOKEN`.
 */
export interface Config {
  /** The owner half of `GITHUB_REPOSITORY`. */
  owner: string;
  /** The name half of `GITHUB_REPOSITORY`. */
  repo: string;
  /**
   * Authenticates requests to the GitHub API, which the GraphQL API requires. When the plugin is behind doup's proxy
   * this is a placeholder, which the proxy swaps for the real token.
   */
  token: string;
  /** The base URL of the REST API, eg: `https://github.example.com/api/v3` for GitHub Enterprise Server. */
  apiUrl: string;
}

const Env = z.object({
  GITHUB_REPOSITORY: z.string({ error: "must be set, eg: acme/widgets" })
    .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, "must be owner/name, eg: acme/widgets"),
  GITHUB_TOKEN: z.string({ error: "must be set" }).regex(
    /^[!-~]+$/,
    "must be non-empty printable ASCII, without spaces",
  ),
  GITHUB_API_URL: z.string().regex(/^https?:\/\/[!-~]+$/, "must be an http:// or https:// URL").optional(),
});

/** Parses the config from `env`, or describes what is wrong with it. Values are never included, they may be secret. */
export function parseConfig(env: Record<string, string | undefined>): { config: Config } | { causes: string[] } {
  const given = Object.fromEntries(
    Object.keys(Env.shape).flatMap((name) => env[name] === undefined || env[name] === "" ? [] : [[name, env[name]]]),
  );
  const parsed = Env.safeParse(given);
  if (!parsed.success) return { causes: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) };

  const { GITHUB_REPOSITORY, GITHUB_TOKEN, GITHUB_API_URL } = parsed.data;
  const [owner, repo] = GITHUB_REPOSITORY.split("/") as [string, string];
  const apiUrl = (GITHUB_API_URL ?? DEFAULT_API_URL).replace(/\/+$/, "");
  return { config: { owner, repo, token: GITHUB_TOKEN, apiUrl } };
}
