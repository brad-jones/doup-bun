import { z } from "zod";

/**
 * The plugin's config. Each key of the plugin's `with` is given to it as an env var, its name in SCREAMING_SNAKE_CASE,
 * eg: `githubToken` as `GITHUB_TOKEN`.
 */
export interface Config {
  /** Authenticates requests to the GitHub API for release notes, which are otherwise limited to 60 an hour. */
  githubToken: string | null;
  /** The image `bun install` is run in, overriding the version the workspace asks for. */
  bunImage: string | null;
  /** Every env var, for the `${NAME}` references of `.npmrc` & `bunfig.toml`. */
  env: Record<string, string | undefined>;
}

const printable = (name: string) => z.string().regex(/^[!-~]+$/, `${name} must be non-empty printable ASCII`);

const Env = z.object({
  GITHUB_TOKEN: printable("GITHUB_TOKEN").optional(),
  BUN_IMAGE: printable("BUN_IMAGE").optional(),
});

/** Parses the config from `env`, or describes what is wrong with it. Values are never included, they may be secret. */
export function parseConfig(env: Record<string, string | undefined>): { config: Config } | { causes: string[] } {
  const given = Object.fromEntries(
    Object.keys(Env.shape).flatMap((name) => env[name] === undefined || env[name] === "" ? [] : [[name, env[name]]]),
  );
  const parsed = Env.safeParse(given);
  if (!parsed.success) return { causes: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`) };
  return {
    config: { githubToken: parsed.data.GITHUB_TOKEN ?? null, bunImage: parsed.data.BUN_IMAGE ?? null, env },
  };
}
