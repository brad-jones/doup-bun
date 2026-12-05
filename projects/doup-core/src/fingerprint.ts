/**
 * Records what built a pull request, so doup can rebuild it when that changes.
 *
 * A pull request is built by the host, the platform plugin & the ecosystem plugin that applies the update, each plugin
 * with its own `with` config. Any of those may change how the pull request turns out (eg: a fix to how an update is
 * applied, or a new body template), even when the version it proposes hasn't. So every pull request records a
 * `Fingerprint` of them (see `PullRequest.fingerprint` in `@doup/plugin-platform`) & is rebuilt when it no longer
 * matches, see the `doupChanged` `UpdateReason`.
 *
 * It is rendered as `host=<rev>,platform=<hash>,platform-with=<hash>,ecosystem=<hash>,ecosystem-with=<hash>`, where:
 *
 * - `host` is `HOST_REVISION`, bumped by hand.
 * - `platform` & `ecosystem` are the start of the plugin image's digest, so they change with the image itself rather
 *   than its tag.
 * - `platform-with` & `ecosystem-with` are a short hash of the plugin's `with`, as written in the config file (the
 *   top-level `with` merged in, `${env:...}` & `${secret:...}` references left unresolved & env overrides ignored). So a
 *   rotated secret never rebuilds every pull request.
 */
import type { JsonObject } from "@doup/config";
import { createHash } from "node:crypto";
import type { DoupChange } from "./reason.ts";

/**
 * The revision of the host. **Bump it whenever a change to the host should rebuild every open pull request**, eg: a
 * change to the pull request body or commit message, or a fix to how updates are applied.
 */
export const HOST_REVISION = 1;

/** Hex chars each hash is cut down to. Plenty to tell one build from the next, while keeping the fingerprint short. */
const HASH_LEN = 8;

/** What identifies one plugin in a `Fingerprint`: its image & its config. */
export class PluginFingerprint {
  readonly image: string;
  readonly config: string;

  /**
   * The fingerprint of a plugin whose image has `digest` (eg: `sha256:<hex>`) & whose literal `with` config is `with`.
   * No `with` is the same as an empty one.
   */
  constructor(digest: string, with_: JsonObject | null = null) {
    this.image = shortDigest(digest);
    this.config = configHash(with_);
  }
}

/** What built a pull request, see the module docs. */
export class Fingerprint {
  constructor(
    readonly platform: PluginFingerprint,
    readonly ecosystem: PluginFingerprint,
    readonly host: number = HOST_REVISION,
  ) {}

  /**
   * What changed since a pull request recorded `recorded` (a rendered fingerprint), empty when nothing did.
   *
   * It's lenient, so that a fingerprint from another doup can still be compared: unknown parts are ignored & a missing
   * part counts as changed. A fingerprint with none of the known parts (eg: an empty one) is `unrecorded`.
   */
  changesSince(recorded: string): DoupChange[] {
    const parts = new Map<string, string>();
    for (const part of recorded.split(",")) {
      const eq = part.indexOf("=");
      if (eq !== -1 && !parts.has(part.slice(0, eq))) parts.set(part.slice(0, eq), part.slice(eq + 1));
    }
    const current: [string, string, DoupChange][] = [
      ["host", String(this.host), "host"],
      ["platform", this.platform.image, "platformPlugin"],
      ["platform-with", this.platform.config, "platformConfig"],
      ["ecosystem", this.ecosystem.image, "ecosystemPlugin"],
      ["ecosystem-with", this.ecosystem.config, "ecosystemConfig"],
    ];
    if (current.every(([key]) => !parts.has(key))) return ["unrecorded"];
    return current.filter(([key, value]) => parts.get(key) !== value).map(([, , change]) => change);
  }

  toString(): string {
    const { host, platform, ecosystem } = this;
    return `host=${host},platform=${platform.image},platform-with=${platform.config},` +
      `ecosystem=${ecosystem.image},ecosystem-with=${ecosystem.config}`;
  }
}

/** The start of the hex of a `<algorithm>:<hex>` digest, or a hash of `digest` should it be anything else. */
export function shortDigest(digest: string): string {
  const colon = digest.indexOf(":");
  const hex = colon === -1 ? "" : digest.slice(colon + 1);
  if (hex.length >= HASH_LEN && /^[0-9a-fA-F]+$/.test(hex)) return hex.slice(0, HASH_LEN).toLowerCase();
  return shortHash(digest);
}

/** A short hash of `with` as canonical JSON (keys sorted), so only its keys & values matter, never their order. */
export function configHash(with_: JsonObject | null): string {
  return shortHash(JSON.stringify(canonical(with_ ?? {})));
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object") {
    const entries = Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    return Object.fromEntries(entries.map(([key, value]) => [key, canonical(value)]));
  }
  return value;
}

function shortHash(content: string): string {
  return createHash("sha256").update(content).digest("hex").slice(0, HASH_LEN);
}
