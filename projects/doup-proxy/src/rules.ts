import { isIP } from "node:net";

/**
 * A network address as written in an allow/deny list or the hosts of a secret, one of:
 *
 * - `example.com` - exactly that host
 * - `*.example.com` - any subdomain of example.com, but not example.com itself
 * - `1.2.3.4`, `::1` - exactly that IP address
 * - `10.0.0.0/8`, `fd00::/8` - any IP address in that range
 *
 * A host or a single IP address may also be limited to one port, eg: `example.com:8443`,
 * `1.2.3.4:80` or `[::1]:8080`.
 */
export type Rule =
  | { kind: "host"; source: string; host: string; wildcard: boolean; port: number | null }
  | { kind: "cidr"; source: string; prefix: Prefix; port: number | null };

export interface Prefix {
  version: 4 | 6;
  bits: bigint;
  length: number;
}

/** Where a request is going: the host it was addressed to & once resolved, the IP address it is sent to. */
export interface Destination {
  host: string;
  port: number;
  ip?: string;
}

const HOST_LABEL = /^(?!-)[a-z0-9_-]{1,63}(?<!-)$/;

/** Parses an entry of an allow/deny list, throwing when it is not valid. */
export function parseRule(entry: string): Rule {
  const source = entry;
  let text = entry.trim().toLowerCase();
  if (text === "") throw new Error("must not be empty");

  let port: number | null = null;
  const bracketed = /^\[([^\]]+)\](?::(\d+))?$/.exec(text);
  if (bracketed) {
    text = bracketed[1]!;
    if (bracketed[2] !== undefined) port = parsePort(bracketed[2]);
    if (isIP(text) !== 6) throw new Error(`${source}: [${text}] is not an IPv6 address`);
  } else if (text.includes("/")) {
    const [ip, length] = text.split("/") as [string, string];
    return { kind: "cidr", source, prefix: parsePrefix(ip, length, source), port: null };
  } else if (isIP(text) === 0) {
    const colon = text.lastIndexOf(":");
    if (colon !== -1) {
      port = parsePort(text.slice(colon + 1));
      text = text.slice(0, colon);
    }
  }

  if (isIP(text) !== 0) {
    const version = isIP(text) as 4 | 6;
    return { kind: "cidr", source, prefix: parsePrefix(text, String(version === 4 ? 32 : 128), source), port };
  }

  const wildcard = text.startsWith("*.");
  const host = wildcard ? text.slice(2) : text.replace(/\.$/, "");
  if (!host.split(".").every((label) => HOST_LABEL.test(label))) {
    throw new Error(`${source}: is not a host, IP address or CIDR range`);
  }
  return { kind: "host", source, host, wildcard, port };
}

/** Parses every entry, returning the reason each invalid one was rejected. */
export function parseRules(entries: string[]): { rules: Rule[]; errors: string[] } {
  const rules: Rule[] = [];
  const errors: string[] = [];
  for (const entry of entries) {
    try {
      rules.push(parseRule(entry));
    } catch (e) {
      errors.push((e as Error).message);
    }
  }
  return { rules, errors };
}

function parsePort(text: string): number {
  const port = Number(text);
  if (!/^\d+$/.test(text) || port < 1 || port > 65535) throw new Error(`${text} is not a port`);
  return port;
}

function parsePrefix(ip: string, lengthText: string, source: string): Prefix {
  const version = isIP(ip);
  if (version === 0) throw new Error(`${source}: ${ip} is not an IP address`);
  const max = version === 4 ? 32 : 128;
  const length = Number(lengthText);
  if (!/^\d+$/.test(lengthText) || length > max) throw new Error(`${source}: /${lengthText} is not a prefix length`);
  const bits = ipToBits(ip)!.bits;
  const mask = maskOf(length, max);
  return { version: version as 4 | 6, bits: bits & mask, length };
}

function maskOf(length: number, max: number): bigint {
  return length === 0 ? 0n : ((1n << BigInt(length)) - 1n) << BigInt(max - length);
}

/** Converts an IP address to a number, unwrapping IPv4-mapped IPv6 addresses into IPv4. */
export function ipToBits(ip: string): { version: 4 | 6; bits: bigint } | null {
  const text = ip.replace(/^\[|\]$/g, "").replace(/%.*$/, "");
  const version = isIP(text);
  if (version === 4) {
    return { version: 4, bits: text.split(".").reduce((acc, part) => (acc << 8n) | BigInt(Number(part)), 0n) };
  }
  if (version !== 6) return null;

  let body = text;
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(body);
  if (v4) {
    const embedded = ipToBits(v4[1]!)!.bits;
    body = `${body.slice(0, -v4[1]!.length)}${(embedded >> 16n).toString(16)}:${(embedded & 0xffffn).toString(16)}`;
  }
  let groups = body.split(":");
  if (body.includes("::")) {
    const [head, rest] = body.split("::") as [string, string];
    const h = head === "" ? [] : head.split(":");
    const r = rest === "" ? [] : rest.split(":");
    groups = [...h, ...Array<string>(8 - h.length - r.length).fill("0"), ...r];
  }
  const bits = groups.reduce((acc, g) => (acc << 16n) | BigInt(parseInt(g || "0", 16)), 0n);
  if (bits >> 32n === 0xffffn) return { version: 4, bits: bits & 0xffffffffn };
  return { version: 6, bits };
}

/** Normalises an IP address, eg: `::ffff:10.0.0.1` to `10.0.0.1`. */
export function normalizeIp(ip: string): string {
  const parsed = ipToBits(ip);
  if (parsed?.version !== 4) return ip.toLowerCase();
  return [24n, 16n, 8n, 0n].map((shift) => String((parsed.bits >> shift) & 0xffn)).join(".");
}

export function prefixContains(prefix: Prefix, ip: string): boolean {
  const parsed = ipToBits(ip);
  if (!parsed || parsed.version !== prefix.version) return false;
  return (parsed.bits & maskOf(prefix.length, prefix.version === 4 ? 32 : 128)) === prefix.bits;
}

/**
 * Whether `rule` matches `dest`. A host rule matches the host the request was
 * addressed to, a CIDR rule matches the IP address it is sent to (or the host
 * when it was addressed to an IP address).
 */
export function ruleMatches(rule: Rule, dest: Destination): boolean {
  if (rule.port !== null && rule.port !== dest.port) return false;
  const host = dest.host.toLowerCase().replace(/^\[|\]$/g, "").replace(/\.$/, "");
  if (rule.kind === "host") {
    return rule.wildcard ? host.endsWith(`.${rule.host}`) : host === rule.host;
  }
  if (isIP(host) !== 0 && prefixContains(rule.prefix, host)) return true;
  return dest.ip !== undefined && prefixContains(rule.prefix, dest.ip);
}

const NON_PUBLIC = [
  "0.0.0.0/8",
  "10.0.0.0/8",
  "100.64.0.0/10",
  "127.0.0.0/8",
  "169.254.0.0/16",
  "172.16.0.0/12",
  "192.0.0.0/24",
  "192.0.2.0/24",
  "192.168.0.0/16",
  "198.18.0.0/15",
  "198.51.100.0/24",
  "203.0.113.0/24",
  "224.0.0.0/4",
  "240.0.0.0/4",
  "::/128",
  "::1/128",
  "64:ff9b::/96",
  "64:ff9b:1::/48",
  "100::/64",
  "2001:db8::/32",
  "fc00::/7",
  "fe80::/10",
  "ff00::/8",
].map((cidr) => parseRule(cidr) as Extract<Rule, { kind: "cidr" }>);

/** Whether `ip` is loopback, private, link-local (eg: cloud metadata), reserved or otherwise not on the internet. */
export function isNonPublicIp(ip: string): boolean {
  return NON_PUBLIC.some((rule) => prefixContains(rule.prefix, ip));
}
