import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { type Destination, isNonPublicIp, normalizeIp, type Rule, ruleMatches } from "./rules.ts";

/** Resolves a host to every IP address it has. */
export type Resolver = (host: string) => Promise<string[]>;

export const systemResolver: Resolver = async (host) =>
  (await lookup(host, { all: true, verbatim: true })).map((a) => a.address);

/**
 * Decides where a session's requests may go. `deny` always wins. An empty
 * `allow` allows every destination, a non-empty one only those it matches.
 *
 * Addresses that are not on the internet (loopback, private, link-local, ...)
 * are denied even when allowed, unless they are explicitly allowed by an IP/CIDR
 * rule or by a non-wildcard host rule. This keeps a plugin from reaching the
 * docker host, other containers & cloud metadata endpoints, including through
 * DNS that it controls.
 */
export class Policy {
  constructor(readonly allow: Rule[], readonly deny: Rule[]) {}

  /** Checks a destination whose IP address is known, returning why it is denied or null when it is allowed. */
  check(dest: Destination): string | null {
    const denied = this.deny.find((rule) => ruleMatches(rule, dest));
    if (denied) return `${describe(dest)} is denied by "${denied.source}"`;
    const allowed = this.allow.filter((rule) => ruleMatches(rule, dest));
    if (this.allow.length > 0 && allowed.length === 0) return `${describe(dest)} is not in the allow list`;
    if (dest.ip !== undefined && isNonPublicIp(dest.ip)) {
      const explicit = allowed.some((rule) => rule.kind === "cidr" || !rule.wildcard);
      if (!explicit) return `${describe(dest)} is not a public address & is not explicitly allowed`;
    }
    return null;
  }

  /** Checks what can be checked before resolving the host, so obviously denied requests fail early. */
  precheck(host: string, port: number): string | null {
    if (isIP(host) !== 0) return this.check({ host, port, ip: normalizeIp(host) });
    const dest = { host, port };
    const denied = this.deny.find((rule) => rule.kind === "host" && ruleMatches(rule, dest));
    if (denied) return `${describe(dest)} is denied by "${denied.source}"`;
    const undecided = this.allow.length === 0 || this.allow.some((rule) => rule.kind === "cidr");
    if (!undecided && !this.allow.some((rule) => ruleMatches(rule, dest))) {
      return `${describe(dest)} is not in the allow list`;
    }
    return null;
  }

  /**
   * Resolves `host` & picks the first of its addresses that is allowed. The
   * request must then be sent to exactly that address, so a second DNS lookup
   * can't send it somewhere else.
   */
  async resolve(host: string, port: number, resolver: Resolver): Promise<{ ip: string } | { reason: string }> {
    let ips: string[];
    if (isIP(host) !== 0) {
      ips = [host];
    } else {
      try {
        ips = await resolver(host);
      } catch (e) {
        return { reason: `could not resolve ${host}: ${(e as Error).message}` };
      }
      if (ips.length === 0) return { reason: `could not resolve ${host}` };
    }
    let first: string | null = null;
    for (const raw of ips) {
      const ip = normalizeIp(raw);
      const reason = this.check({ host, port, ip });
      if (reason === null) return { ip };
      first ??= reason;
    }
    return { reason: first! };
  }
}

function describe({ host, port, ip }: Destination): string {
  const authority = `${host.includes(":") ? `[${host}]` : host}:${port}`;
  return ip === undefined || ip === host ? authority : `${authority} (${ip})`;
}
