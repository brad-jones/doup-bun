import { describe, expect, test } from "bun:test";
import { envName, PluginEnvError, withToEnv } from "./env.ts";

describe("withToEnv", () => {
  test("names env vars in SCREAMING_SNAKE_CASE", () => {
    expect(envName("githubToken")).toBe("GITHUB_TOKEN");
    expect(envName("githubApiUrl")).toBe("GITHUB_API_URL");
    expect(envName("bun")).toBe("BUN");
    expect(envName("s3Bucket")).toBe("S3_BUCKET");
  });

  test("gives strings as they are, leaves nulls out & JSON encodes the rest", () => {
    expect(withToEnv({ token: "doup_abc", empty: "", none: null, n: 1, flag: true, list: [1, "a"], obj: { a: 1 } }))
      .toEqual({ TOKEN: "doup_abc", EMPTY: "", N: "1", FLAG: "true", LIST: '[1,"a"]', OBJ: '{"a":1}' });
    expect(withToEnv(null)).toEqual({});
  });

  test("rejects keys that can't be env vars or would clash", () => {
    const error = (() => {
      try {
        withToEnv({ some_key: "x", URL: "y", apiUrl: "a", apiURL: "b" });
      } catch (e) {
        return e;
      }
    })();
    expect(error).toBeInstanceOf(PluginEnvError);
    expect((error as PluginEnvError).causes).toEqual([
      "with.some_key: must be camelCase, starting with a lowercase letter",
      "with.URL: must be camelCase, starting with a lowercase letter",
      "with.apiURL: is given as API_URL, as is with.apiUrl",
    ]);
  });
});
