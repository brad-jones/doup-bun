import { describe, expect, test } from "bun:test";
import { parseRule } from "./rules.ts";
import { injectSecrets, scrubHeaders, type SecretSource } from "./secrets.ts";

const placeholder = "doup_ph_0123456789abcdef0123456789abcdef";
const secret: SecretSource = {
  name: "TOKEN",
  placeholder,
  hosts: [parseRule("api.github.com")],
  value: async () => "ghp_REAL€",
};
const github = { host: "api.github.com", port: 443, ip: "140.82.112.3" };

describe("injectSecrets", () => {
  test("replaces plain placeholders in headers", async () => {
    const result = await injectSecrets(
      [["Authorization", `Bearer ${placeholder}`], ["Accept", "*/*"]],
      [secret],
      github,
    );
    expect(result).toEqual({
      ok: true,
      headers: [["Authorization", "Bearer ghp_REAL€"], ["Accept", "*/*"]],
      used: [secret],
    });
  });

  test("replaces placeholders within base64 & base64url values, keeping their padding", async () => {
    const basic = Buffer.from(`x-access-token:${placeholder}`).toString("base64");
    const url = Buffer.from(`{"t":"${placeholder}"}`).toString("base64url");
    const result = await injectSecrets([["Authorization", `Basic ${basic}`], ["X-Token", url]], [secret], github);
    if (!result.ok) throw new Error(result.reason);
    const [auth, token] = result.headers;
    const decodedBasic = Buffer.from(auth![1].slice("Basic ".length), "base64").toString("utf8");
    expect(decodedBasic).toBe("x-access-token:ghp_REAL€");
    expect(auth![1].endsWith("=") || auth![1].length % 4 === 2).toBe(true);
    expect(Buffer.from(token![1], "base64url").toString("utf8")).toBe('{"t":"ghp_REAL€"}');
    expect(token![1]).not.toContain("=");
  });

  test("blocks a placeholder sent to a host outside the secret's hosts", async () => {
    const encoded = Buffer.from(`u:${placeholder}`).toString("base64");
    const evil = { host: "evil.com", port: 443, ip: "1.2.3.4" };
    for (const value of [`token ${placeholder}`, `Basic ${encoded}`]) {
      expect(await injectSecrets([["Authorization", value]], [secret], evil)).toEqual({
        ok: false,
        reason: "secret TOKEN may not be sent to evil.com:443",
      });
    }
  });

  test("leaves headers alone & doesn't resolve secrets that aren't used", async () => {
    let resolved = false;
    const lazy = { ...secret, value: async () => (resolved = true, "x") };
    const headers: [string, string][] = [["Authorization", "Basic dXNlcjpwYXNzd29yZA=="]];
    expect(await injectSecrets(headers, [lazy], github)).toEqual({ ok: true, headers, used: [] });
    expect(resolved).toBe(false);
  });
});

test("scrubHeaders swaps real values back for placeholders", () => {
  const reals = new Map([["ghp_REAL", placeholder]]);
  expect(scrubHeaders([["X-Echo", "token ghp_REAL"]], reals)).toEqual([["X-Echo", `token ${placeholder}`]]);
});
