import { type Destination, type Rule, ruleMatches } from "./rules.ts";

/** A secret of a session, the real value is only resolved once a request needs it. */
export interface SecretSource {
  name: string;
  placeholder: string;
  hosts: Rule[];
  value(): Promise<string>;
}

export type HeaderList = [name: string, value: string][];

export type InjectResult =
  | { ok: true; headers: HeaderList; used: SecretSource[] }
  | { ok: false; reason: string };

// Runs of base64/base64url characters, eg: the credentials of `Basic dXNlcjpwYXNz`.
const BASE64_RUN = /[A-Za-z0-9+/_-]{8,}={0,2}/g;

interface Encoded {
  start: number;
  end: number;
  text: string;
  url: boolean;
  decoded: string;
}

function encodedRuns(value: string): Encoded[] {
  const runs: Encoded[] = [];
  for (const match of value.matchAll(BASE64_RUN)) {
    const text = match[0];
    const body = text.replace(/=+$/, "");
    const url = /[-_]/.test(body);
    if (url && /[+/]/.test(body)) continue;
    const bytes = Buffer.from(body, url ? "base64url" : "base64");
    // Only treat it as base64 when it round-trips, otherwise it is just a word.
    if (bytes.toString(url ? "base64url" : "base64").replace(/=+$/, "") !== body) continue;
    runs.push({ start: match.index, end: match.index + text.length, text, url, decoded: bytes.toString("latin1") });
  }
  return runs;
}

function encode(run: Encoded, decoded: string): string {
  const bytes = Buffer.from(decoded, "latin1");
  const body = bytes.toString(run.url ? "base64url" : "base64").replace(/=+$/, "");
  if (!run.text.endsWith("=")) return body;
  return body + "=".repeat((4 - (body.length % 4)) % 4);
}

/** The secrets whose placeholder is in `value`, as is or within a base64 encoded part of it. */
function placeholdersIn(value: string, secrets: SecretSource[], runs: Encoded[]): SecretSource[] {
  return secrets.filter(({ placeholder }) =>
    value.includes(placeholder) || runs.some((run) => run.decoded.includes(placeholder))
  );
}

function replaceAll(value: string, replacements: Map<string, string>, latin1: boolean): string {
  let out = value;
  for (const [from, to] of replacements) {
    out = out.replaceAll(from, latin1 ? Buffer.from(to, "utf8").toString("latin1") : to);
  }
  return out;
}

/**
 * Replaces the placeholders of `secrets` in the request headers with the real
 * values, including where a header value (or part of it) is base64 encoded.
 * Fails when a placeholder is found in a request to a destination outside the
 * secret's hosts, so a plugin can't send a secret anywhere it wasn't meant for.
 */
export async function injectSecrets(
  headers: HeaderList,
  secrets: SecretSource[],
  dest: Destination,
): Promise<InjectResult> {
  if (secrets.length === 0) return { ok: true, headers, used: [] };

  const scanned = headers.map(([name, value]) => {
    const runs = encodedRuns(value);
    return { name, value, runs, found: placeholdersIn(value, secrets, runs) };
  });
  const used = [...new Set(scanned.flatMap((h) => h.found))];
  for (const secret of used) {
    if (!secret.hosts.some((rule) => ruleMatches(rule, dest))) {
      return { ok: false, reason: `secret ${secret.name} may not be sent to ${dest.host}:${dest.port}` };
    }
  }
  if (used.length === 0) return { ok: true, headers, used };

  const replacements = new Map<string, string>();
  for (const secret of used) replacements.set(secret.placeholder, await secret.value());

  const out: HeaderList = scanned.map(({ name, value, runs, found }) => {
    if (found.length === 0) return [name, value];
    let rewritten = "";
    let last = 0;
    for (const run of runs) {
      if (!found.some(({ placeholder }) => run.decoded.includes(placeholder))) continue;
      rewritten += value.slice(last, run.start) + encode(run, replaceAll(run.decoded, replacements, true));
      last = run.end;
    }
    rewritten += value.slice(last);
    return [name, replaceAll(rewritten, replacements, false)];
  });
  return { ok: true, headers: out, used };
}

/**
 * Replaces real secret values in response headers with their placeholders, eg:
 * when a server echoes a token back, so the plugin never sees it.
 */
export function scrubHeaders(headers: HeaderList, reals: Map<string, string>): HeaderList {
  if (reals.size === 0) return headers;
  return headers.map(([name, value]) => {
    let out = value;
    for (const [real, placeholder] of reals) {
      // Very short values would mangle unrelated headers & can't meaningfully leak anyway.
      if (real.length >= 4) out = out.replaceAll(real, placeholder);
    }
    return [name, out];
  });
}
