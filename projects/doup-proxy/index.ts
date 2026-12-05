import * as rpc from "vscode-jsonrpc/node";
import { z } from "zod";
import pkg from "./package.json" with { type: "json" };
import { parseRule } from "./src/rules.ts";

export {
  type Destination,
  isNonPublicIp,
  normalizeIp,
  parseRule,
  parseRules,
  type Rule,
  ruleMatches,
} from "./src/rules.ts";

export const VERSION: string = pkg.version;

/** The port the proxy listens on, in every network it is attached to. */
export const PROXY_PORT = 3128;

/** The name a plugin container reaches the proxy by, on its network. */
export const PROXY_ALIAS = "doup-proxy";

/** Where the proxy keeps its response cache, a docker volume is mounted here. */
export const CACHE_DIR = "/cache";

/** The names of the methods & notifications of the proxy's control interface, see `./openrpc.json`. */
export const Method = {
  initialize: "initialize",
  openSession: "sessions.open",
  closeSession: "sessions.close",
  cacheStats: "cache.stats",
  cacheClear: "cache.clear",
  /** Notification from the proxy, one per request a plugin made. */
  log: "log",
  /** Request from the proxy to the host, for an OIDC ID token to exchange. */
  idToken: "host.idToken",
} as const;

const NetworkRule = z.string().superRefine((value, ctx) => {
  try {
    parseRule(value);
  } catch (e) {
    ctx.addIssue({ code: "custom", message: (e as Error).message });
  }
});

export const CacheOptions = z.strictObject({
  /** The most the cache may hold, in bytes. */
  maxSize: z.number().int().positive(),
  /** Responses larger than this are not cached, in bytes. */
  maxEntrySize: z.number().int().positive(),
});

export const InitializeParams = z.strictObject({
  /** Null turns the response cache off. */
  cache: CacheOptions.nullable(),
});

export const InitializeResult = z.strictObject({
  version: z.string(),
  /** The proxy's throwaway CA, which plugins must trust. Its private key never leaves the proxy. */
  caCertPem: z.string(),
});

/** Exchanges an OIDC ID token for an Azure DevOps access token, via Entra ID workload identity federation. */
export const AzureOidc = z.strictObject({
  provider: z.literal("azure"),
  tenantId: z.string().min(1),
  clientId: z.string().min(1),
});

/** Exchanges an OIDC ID token for a JFrog Platform access token. */
export const JFrogOidc = z.strictObject({
  provider: z.literal("jfrog"),
  /** The JFrog Platform, eg: `https://acme.jfrog.io`. */
  url: z.url({ protocol: /^https$/ }),
  providerName: z.string().min(1),
  audience: z.string().optional(),
  identityMappingName: z.string().optional(),
});

/** Exchanges an OIDC ID token for an AWS CodeArtifact authorization token, via `AssumeRoleWithWebIdentity`. */
export const AwsOidc = z.strictObject({
  provider: z.literal("aws"),
  region: z.string().regex(/^[a-z0-9-]+$/),
  accountId: z.string().regex(/^\d{12}$/),
  roleName: z.string().min(1),
  domain: z.string().min(1),
  domainOwner: z.string().regex(/^\d{12}$/),
  /** Defaults to `sts.amazonaws.com`. */
  audience: z.string().optional(),
});

/** Exchanges an OIDC ID token for a Cloudsmith API token. */
export const CloudsmithOidc = z.strictObject({
  provider: z.literal("cloudsmith"),
  namespace: z.string().min(1),
  serviceSlug: z.string().min(1),
  audience: z.string().min(1),
  /** Defaults to `api.cloudsmith.io`. */
  apiHost: z.string().optional(),
});

/** Exchanges an OIDC ID token for a Google Cloud access token, via workload identity federation. */
export const GcpOidc = z.strictObject({
  provider: z.literal("gcp"),
  /** eg: `projects/123/locations/global/workloadIdentityPools/my-pool/providers/my-provider`. */
  workloadIdentityProvider: z.string().min(1),
  /** The service account to impersonate, omit to use the federated token directly. */
  serviceAccount: z.string().optional(),
  /** Defaults to `//iam.googleapis.com/<workloadIdentityProvider>`. */
  audience: z.string().optional(),
});

/** How the proxy mints a short lived credential, the same providers as Dependabot's proxy. */
export const OidcCredential = z.discriminatedUnion("provider", [
  AzureOidc,
  JFrogOidc,
  AwsOidc,
  CloudsmithOidc,
  GcpOidc,
]);

const SecretCommon = {
  /** The name of the environment variable the plugin receives the placeholder in. */
  name: z.string().min(1),
  /** What the plugin sees instead of the secret, replaced by the proxy in the headers of requests to `hosts`. */
  placeholder: z.string().min(16).regex(/^[A-Za-z0-9_-]+$/),
  /** The only destinations the secret is sent to, requests carrying it anywhere else are blocked. */
  hosts: z.array(NetworkRule).min(1),
};

export const SessionSecret = z.union([
  z.strictObject({ ...SecretCommon, value: z.string().min(1) }),
  z.strictObject({ ...SecretCommon, oidc: OidcCredential }),
]);

/** A plugin, as admitted to the proxy. */
export const SessionSpec = z.strictObject({
  id: z.string().min(1),
  /**
   * The proxy's own IP address on the plugin's network. Every connection the
   * proxy accepts on this address belongs to this session.
   */
  localAddress: z.union([z.ipv4(), z.ipv6()]),
  /** Empty allows every public destination. */
  allow: z.array(NetworkRule),
  /** Always wins over `allow`. */
  deny: z.array(NetworkRule),
  /** Whether the session's requests may be answered from & stored in the response cache. */
  cache: z.boolean(),
  secrets: z.array(SessionSecret),
});

export const OpenSessionParams = z.strictObject({ session: SessionSpec });

export const CloseSessionParams = z.strictObject({ id: z.string().min(1) });

export const CacheStats = z.strictObject({
  enabled: z.boolean(),
  entries: z.number().int().nonnegative(),
  /** In bytes. */
  size: z.number().int().nonnegative(),
});

export const LogEntry = z.strictObject({
  sessionId: z.string(),
  requestId: z.string(),
  time: z.iso.datetime(),
  method: z.string(),
  /** The URL that was requested, it never contains a secret. */
  url: z.string(),
  /** The status the plugin received, null if it received none. */
  status: z.number().int().nullable(),
  decision: z.enum(["allowed", "denied", "error"]),
  /** Why the request was denied or failed. */
  reason: z.string().nullable(),
  cache: z.enum(["hit", "revalidated", "miss", "bypass"]),
  durationMs: z.number().nonnegative(),
  /** The names of the secrets that were injected into the request. */
  secretsUsed: z.array(z.string()),
});

export const LogParams = z.strictObject({ entry: LogEntry });

export const IdTokenParams = z.strictObject({
  sessionId: z.string(),
  /** The audience the ID token must be issued for. */
  audience: z.string(),
});

export type CacheOptions = z.infer<typeof CacheOptions>;
export type InitializeParams = z.infer<typeof InitializeParams>;
export type InitializeResult = z.infer<typeof InitializeResult>;
export type OidcCredential = z.infer<typeof OidcCredential>;
export type SessionSecret = z.infer<typeof SessionSecret>;
export type SessionSpec = z.infer<typeof SessionSpec>;
export type OpenSessionParams = z.infer<typeof OpenSessionParams>;
export type CloseSessionParams = z.infer<typeof CloseSessionParams>;
export type CacheStats = z.infer<typeof CacheStats>;
export type LogEntry = z.infer<typeof LogEntry>;
export type LogParams = z.infer<typeof LogParams>;
export type IdTokenParams = z.infer<typeof IdTokenParams>;

export const ErrorCode = {
  Other: -32000,
  InvalidInput: -32002,
  NotInitialized: -32010,
  Conflict: -32011,
} as const;

export const ErrorMessage: Record<number, string> = {
  [ErrorCode.Other]: "other",
  [ErrorCode.InvalidInput]: "invalidInput",
  [ErrorCode.NotInitialized]: "notInitialized",
  [ErrorCode.Conflict]: "conflict",
};

export function proxyError(code: (typeof ErrorCode)[keyof typeof ErrorCode], causes: string[] = []) {
  return new rpc.ResponseError(code, ErrorMessage[code]!, { causes });
}
