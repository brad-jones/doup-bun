import { describe, expect, test } from "bun:test";
import { parseConfig } from "./config.ts";

const VALID = { GITHUB_REPOSITORY: "acme/foo", GITHUB_TOKEN: "doup_abc" };

describe("parseConfig", () => {
  test("a minimal config is valid, the API URL defaulting to github.com", () => {
    expect(parseConfig(VALID)).toEqual({
      config: { owner: "acme", repo: "foo", token: "doup_abc", apiUrl: "https://api.github.com" },
    });
  });

  test("the API URL may be given, an empty one is the default", () => {
    const config = (apiUrl: string) => parseConfig({ ...VALID, GITHUB_API_URL: apiUrl });
    expect(config("https://ghe.example.com/api/v3/")).toMatchObject({
      config: { apiUrl: "https://ghe.example.com/api/v3" },
    });
    expect(config("")).toMatchObject({ config: { apiUrl: "https://api.github.com" } });
  });

  test("required vars are required, empty is the same as unset", () => {
    expect(parseConfig({})).toEqual({
      causes: ["GITHUB_REPOSITORY: must be set, eg: acme/widgets", "GITHUB_TOKEN: must be set"],
    });
    expect(parseConfig({ ...VALID, GITHUB_TOKEN: "" })).toEqual({ causes: ["GITHUB_TOKEN: must be set"] });
  });

  test("invalid values are rejected without being echoed", () => {
    for (
      const env of [
        { GITHUB_REPOSITORY: "evilcorp" },
        { GITHUB_REPOSITORY: "evilcorp/foo/bar" },
        { GITHUB_TOKEN: "a secret" },
        { GITHUB_API_URL: "ftp://evil.example.com" },
      ]
    ) {
      const parsed = parseConfig({ ...VALID, ...env });
      expect(parsed).toHaveProperty("causes");
      expect(JSON.stringify(parsed)).not.toContain(Object.values(env)[0]);
    }
  });
});
