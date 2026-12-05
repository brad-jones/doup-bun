import { describe, expect, test } from "bun:test";
import { Policy } from "./policy.ts";
import { isNonPublicIp, normalizeIp, parseRule, parseRules, ruleMatches } from "./rules.ts";

const rules = (...entries: string[]) => entries.map(parseRule);

describe("parseRule", () => {
  test("parses hosts, wildcards, IPs, CIDRs & ports", () => {
    expect(parseRule("Example.COM:8443")).toMatchObject({ kind: "host", host: "example.com", port: 8443 });
    expect(parseRule("*.example.com")).toMatchObject({ kind: "host", host: "example.com", wildcard: true });
    expect(parseRule("1.2.3.4:80")).toMatchObject({ kind: "cidr", port: 80, prefix: { version: 4, length: 32 } });
    expect(parseRule("[::1]:8080")).toMatchObject({ kind: "cidr", port: 8080, prefix: { version: 6, length: 128 } });
    expect(parseRule("fd00::/8")).toMatchObject({ kind: "cidr", prefix: { version: 6, length: 8 } });
  });

  test("rejects what is not an address", () => {
    const { errors } = parseRules(["", "exa mple.com", "example.com:0", "10.0.0.0/33", "http://x", "-a.com"]);
    expect(errors).toHaveLength(6);
  });
});

describe("ruleMatches", () => {
  test("a wildcard matches subdomains only", () => {
    const [rule] = rules("*.example.com");
    expect(ruleMatches(rule!, { host: "a.b.example.com", port: 443 })).toBe(true);
    expect(ruleMatches(rule!, { host: "example.com", port: 443 })).toBe(false);
    expect(ruleMatches(rule!, { host: "badexample.com", port: 443 })).toBe(false);
  });

  test("a CIDR matches the resolved IP, including IPv4-mapped IPv6", () => {
    const [rule] = rules("10.0.0.0/8");
    expect(ruleMatches(rule!, { host: "internal", port: 443, ip: "10.1.2.3" })).toBe(true);
    expect(ruleMatches(rule!, { host: "::ffff:10.1.2.3", port: 443 })).toBe(true);
    expect(ruleMatches(rule!, { host: "internal", port: 443, ip: "11.0.0.1" })).toBe(false);
  });

  test("normalises & classifies addresses", () => {
    expect(normalizeIp("::ffff:172.18.0.2")).toBe("172.18.0.2");
    for (const ip of ["127.0.0.1", "10.0.0.1", "172.17.0.1", "169.254.169.254", "::1", "fd00::1", "fe80::1"]) {
      expect(isNonPublicIp(ip)).toBe(true);
    }
    for (const ip of ["1.1.1.1", "140.82.112.3", "2606:4700::1111"]) expect(isNonPublicIp(ip)).toBe(false);
  });
});

describe("Policy", () => {
  const resolver = (map: Record<string, string[]>) => async (host: string) => map[host] ?? [];

  test("an empty allow list allows every public destination", async () => {
    const policy = new Policy([], rules("*.evil.com"));
    expect(await policy.resolve("example.com", 443, resolver({ "example.com": ["93.184.216.34"] }))).toEqual({
      ip: "93.184.216.34",
    });
    expect(policy.precheck("x.evil.com", 443)).toContain("denied");
  });

  test("denies non-public addresses unless explicitly allowed", async () => {
    const dns = resolver({ "rebind.example.com": ["127.0.0.1"], "registry.corp": ["10.0.0.5"] });
    expect(await new Policy([], []).resolve("rebind.example.com", 443, dns)).toMatchObject({
      reason: expect.stringContaining("not a public address"),
    });
    expect(await new Policy(rules("*.example.com"), []).resolve("rebind.example.com", 443, dns)).toMatchObject({
      reason: expect.stringContaining("not a public address"),
    });
    expect(await new Policy(rules("registry.corp"), []).resolve("registry.corp", 443, dns)).toEqual({ ip: "10.0.0.5" });
    expect(await new Policy(rules("10.0.0.0/8"), []).resolve("registry.corp", 443, dns)).toEqual({ ip: "10.0.0.5" });
    expect(new Policy([], []).precheck("169.254.169.254", 80)).toContain("not a public address");
  });

  test("deny wins, also against resolved addresses", async () => {
    const policy = new Policy(rules("example.com"), rules("93.184.216.0/24"));
    expect(await policy.resolve("example.com", 443, resolver({ "example.com": ["93.184.216.34"] }))).toMatchObject({
      reason: expect.stringContaining("denied"),
    });
    expect(new Policy(rules("example.com"), []).precheck("other.com", 443)).toContain("not in the allow list");
  });

  test("picks the first allowed address of several", async () => {
    const policy = new Policy([], []);
    const dns = resolver({ "multi.example.com": ["10.0.0.1", "93.184.216.34"] });
    expect(await policy.resolve("multi.example.com", 443, dns)).toEqual({ ip: "93.184.216.34" });
  });
});
