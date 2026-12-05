import { AwsClient } from "aws4fetch";
import type { OidcCredential } from "../index.ts";

/** Fetches an OIDC ID token for `audience`, from wherever the host gets them from, eg: GitHub Actions. */
export type IdTokenSource = (audience: string) => Promise<string>;

export interface AccessToken {
  token: string;
  /** Milliseconds since the epoch. */
  expiresAt: number;
}

const MINUTE = 60_000;
const USER_AGENT = "doup-proxy/1.0";

/** The audience of the ID token each provider expects, matching Dependabot's defaults. */
export function audienceFor(cred: OidcCredential): string {
  switch (cred.provider) {
    case "azure":
      return "api://AzureADTokenExchange";
    case "jfrog":
      return cred.audience ?? "";
    case "aws":
      return cred.audience ?? "sts.amazonaws.com";
    case "cloudsmith":
      return cred.audience;
    case "gcp":
      return cred.audience ?? `//iam.googleapis.com/${cred.workloadIdentityProvider}`;
  }
}

async function post(fetchFn: typeof fetch, url: string, init: RequestInit, what: string): Promise<Response> {
  const res = await fetchFn(url, { method: "POST", ...init, headers: { "User-Agent": USER_AGENT, ...init.headers } });
  if (!res.ok) throw new Error(`${what} returned status ${res.status}: ${(await res.text()).slice(0, 500)}`);
  return res;
}

function required(value: string | undefined | null, what: string): string {
  if (!value) throw new Error(`${what} is missing from the response`);
  return value;
}

/** Exchanges an ID token for a short lived access token, the same exchanges as Dependabot's proxy. */
export async function exchange(
  cred: OidcCredential,
  idToken: string,
  fetchFn: typeof fetch = fetch,
): Promise<AccessToken> {
  const now = Date.now();
  switch (cred.provider) {
    case "azure": {
      const res = await post(fetchFn, `https://login.microsoftonline.com/${cred.tenantId}/oauth2/v2.0/token`, {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          client_id: cred.clientId,
          scope: "499b84ac-1321-427f-aa17-267ca6975798/.default",
          client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
          client_assertion: idToken,
          grant_type: "client_credentials",
        }),
      }, "Azure AD");
      const body = await res.json() as { access_token?: string; expires_in?: number };
      return { token: required(body.access_token, "access_token"), expiresAt: now + (body.expires_in ?? 0) * 1000 };
    }
    case "jfrog": {
      const res = await post(fetchFn, `${cred.url.replace(/\/+$/, "")}/access/api/v1/oidc/token`, {
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          grant_type: "urn:ietf:params:oauth:grant-type:token-exchange",
          subject_token_type: "urn:ietf:params:oauth:token-type:id_token",
          subject_token: idToken,
          provider_name: cred.providerName,
          provider_type: "GitHub",
          ...(cred.audience ? { audience: cred.audience } : {}),
          ...(cred.identityMappingName ? { identity_mapping_name: cred.identityMappingName } : {}),
        }),
      }, "JFrog");
      const body = await res.json() as { access_token?: string; expires_in?: number };
      return {
        token: required(body.access_token, "access_token"),
        expiresAt: now + (body.expires_in ?? 24 * 60 * 60) * 1000,
      };
    }
    case "aws": {
      const sts = await post(fetchFn, "https://sts.amazonaws.com", {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          Action: "AssumeRoleWithWebIdentity",
          Version: "2011-06-15",
          RoleArn: `arn:aws:iam::${cred.accountId}:role/${cred.roleName}`,
          RoleSessionName: "doup",
          WebIdentityToken: idToken,
        }),
      }, "AWS STS");
      const xml = await sts.text();
      const tag = (name: string) => required(new RegExp(`<${name}>([^<]+)</${name}>`).exec(xml)?.[1], name);
      const aws = new AwsClient({
        accessKeyId: tag("AccessKeyId"),
        secretAccessKey: tag("SecretAccessKey"),
        sessionToken: tag("SessionToken"),
        service: "codeartifact",
        region: cred.region,
      });
      const signed = await aws.sign(`https://codeartifact.${cred.region}.amazonaws.com/v1/authorization-token`, {
        method: "POST",
        headers: {
          "Content-Type": "application/x-amz-json-1.1",
          "X-Amz-Target": "CodeArtifact_2018_09_22.GetAuthorizationToken",
        },
        body: JSON.stringify({ domain: cred.domain, domainOwner: cred.domainOwner }),
      });
      const res = await post(fetchFn, signed.url, {
        headers: Object.fromEntries(signed.headers),
        body: await signed.text(),
      }, "AWS CodeArtifact");
      const body = await res.json() as { authorizationToken?: string; expiration?: number };
      if (!body.expiration) throw new Error("expiration is missing from the response");
      return { token: required(body.authorizationToken, "authorizationToken"), expiresAt: body.expiration * 1000 };
    }
    case "cloudsmith": {
      const res = await post(fetchFn, `https://${cred.apiHost ?? "api.cloudsmith.io"}/openid/${cred.namespace}/`, {
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({ oidc_token: idToken, service_slug: cred.serviceSlug }),
      }, "Cloudsmith");
      const body = await res.json() as { token?: string };
      // Cloudsmith tokens are valid for 2 hours according to their documentation.
      return { token: required(body.token, "token"), expiresAt: now + 120 * MINUTE };
    }
    case "gcp": {
      const scope = "https://www.googleapis.com/auth/cloud-platform";
      const sts = await post(fetchFn, "https://sts.googleapis.com/v1/token", {
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          audience: audienceFor(cred),
          grantType: "urn:ietf:params:oauth:grant-type:token-exchange",
          requestedTokenType: "urn:ietf:params:oauth:token-type:access_token",
          subjectTokenType: "urn:ietf:params:oauth:token-type:jwt",
          subjectToken: idToken,
          scope,
        }),
      }, "Google STS");
      const federated = await sts.json() as { access_token?: string; expires_in?: number };
      const token = required(federated.access_token, "access_token");
      if (!cred.serviceAccount) return { token, expiresAt: now + (federated.expires_in ?? 0) * 1000 };

      const iam = await post(
        fetchFn,
        `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${cred.serviceAccount}:generateAccessToken`,
        {
          headers: { "Content-Type": "application/json", Accept: "application/json", Authorization: `Bearer ${token}` },
          body: JSON.stringify({ scope: [scope] }),
        },
        "Google IAM",
      );
      const body = await iam.json() as { accessToken?: string; expireTime?: string };
      return {
        token: required(body.accessToken, "accessToken"),
        expiresAt: Date.parse(required(body.expireTime, "expireTime")),
      };
    }
  }
}

/** How long before it expires a token is replaced, GitHub ID tokens & so direct GCP WIF tokens only last 5 minutes. */
function refreshBuffer(cred: OidcCredential): number {
  return cred.provider === "gcp" && !cred.serviceAccount ? 4 * MINUTE : 5 * MINUTE;
}

/** Mints an access token on first use & reuses it until it is about to expire. */
export class OidcToken {
  #current: Promise<AccessToken> | null = null;

  constructor(
    readonly credential: OidcCredential,
    readonly idToken: IdTokenSource,
    readonly fetchFn: typeof fetch = fetch,
  ) {}

  async get(): Promise<string> {
    const buffer = refreshBuffer(this.credential);
    for (;;) {
      const pending = this.#current;
      if (pending) {
        const current = await pending.catch(() => null);
        if (current && current.expiresAt - buffer > Date.now()) return current.token;
        // Someone else already started minting a new one, wait for theirs.
        if (this.#current !== pending) continue;
      }
      this.#current = this.#mint(buffer);
      return (await this.#current).token;
    }
  }

  async #mint(buffer: number): Promise<AccessToken> {
    const id = await this.idToken(audienceFor(this.credential));
    const minted = await exchange(this.credential, id, this.fetchFn);
    if (minted.expiresAt - buffer <= Date.now()) {
      throw new Error(`the ${this.credential.provider} token expires too soon to be used`);
    }
    return minted;
  }
}
