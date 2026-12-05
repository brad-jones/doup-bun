import { describe, expect, mock, setSystemTime, test } from "bun:test";
import type { OidcCredential } from "../index.ts";
import { audienceFor, exchange, OidcToken } from "./oidc.ts";

type Call = { url: string; init: RequestInit };

function fakeFetch(responses: Array<(call: Call) => Response>) {
  const calls: Call[] = [];
  const fn = mock(async (url: string | URL | Request, init?: RequestInit) => {
    const call = { url: String(url), init: init ?? {} };
    calls.push(call);
    return responses[calls.length - 1]!(call);
  });
  return { fetchFn: fn as unknown as typeof fetch, calls };
}

const json = (body: unknown, status = 200) => () => Response.json(body, { status });

describe("exchange", () => {
  test("azure uses the client credentials flow with the ID token as assertion", async () => {
    const { fetchFn, calls } = fakeFetch([json({ access_token: "az", expires_in: 3600 })]);
    const cred: OidcCredential = { provider: "azure", tenantId: "t", clientId: "c" };
    const token = await exchange(cred, "id", fetchFn);
    expect(token.token).toBe("az");
    expect(calls[0]!.url).toBe("https://login.microsoftonline.com/t/oauth2/v2.0/token");
    const form = new URLSearchParams(String(calls[0]!.init.body));
    expect(form.get("client_assertion")).toBe("id");
    expect(form.get("grant_type")).toBe("client_credentials");
    expect(audienceFor(cred)).toBe("api://AzureADTokenExchange");
  });

  test("aws assumes the role then fetches a signed CodeArtifact token", async () => {
    const sts = `<AssumeRoleWithWebIdentityResponse><AssumeRoleWithWebIdentityResult><Credentials>
      <AccessKeyId>AKIA</AccessKeyId><SecretAccessKey>s3cr3t</SecretAccessKey><SessionToken>sess</SessionToken>
      <Expiration>2030-01-01T00:00:00Z</Expiration></Credentials></AssumeRoleWithWebIdentityResult>
      </AssumeRoleWithWebIdentityResponse>`;
    const expiration = Math.floor(Date.now() / 1000) + 3600;
    const { fetchFn, calls } = fakeFetch([
      () => new Response(sts),
      json({ authorizationToken: "ca-token", expiration }),
    ]);
    const token = await exchange(
      {
        provider: "aws",
        region: "us-east-1",
        accountId: "123456789012",
        roleName: "doup",
        domain: "acme",
        domainOwner: "123456789012",
      },
      "id",
      fetchFn,
    );
    expect(token).toEqual({ token: "ca-token", expiresAt: expiration * 1000 });
    expect(new URLSearchParams(String(calls[0]!.init.body)).get("RoleArn")).toBe(
      "arn:aws:iam::123456789012:role/doup",
    );
    const headers = calls[1]!.init.headers as Record<string, string>;
    expect(calls[1]!.url).toBe("https://codeartifact.us-east-1.amazonaws.com/v1/authorization-token");
    expect(headers["authorization"]).toStartWith("AWS4-HMAC-SHA256 Credential=AKIA/");
    expect(headers["x-amz-security-token"]).toBe("sess");
  });

  test("gcp impersonates the service account with the federated token", async () => {
    const expireTime = new Date(Date.now() + 3600_000).toISOString();
    const { fetchFn, calls } = fakeFetch([
      json({ access_token: "federated", expires_in: 3600 }),
      json({ accessToken: "impersonated", expireTime }),
    ]);
    const token = await exchange(
      { provider: "gcp", workloadIdentityProvider: "projects/1/x", serviceAccount: "sa@p" },
      "id",
      fetchFn,
    );
    expect(token.token).toBe("impersonated");
    expect(JSON.parse(String(calls[0]!.init.body)).audience).toBe("//iam.googleapis.com/projects/1/x");
    expect((calls[1]!.init.headers as Record<string, string>).Authorization).toBe("Bearer federated");
  });

  test("fails with the provider's response when it is not ok", async () => {
    const { fetchFn } = fakeFetch([json({ error: "nope" }, 401)]);
    const cred: OidcCredential = { provider: "cloudsmith", namespace: "n", serviceSlug: "s", audience: "a" };
    await expect(exchange(cred, "id", fetchFn)).rejects.toThrow("Cloudsmith returned status 401");
  });
});

test("OidcToken mints once, shares concurrent calls & refreshes before expiry", async () => {
  const { fetchFn } = fakeFetch([
    json({ access_token: "t1", expires_in: 3600 }),
    json({ access_token: "t2", expires_in: 3600 }),
  ]);
  const idToken = mock(async (_audience: string) => "id");
  const token = new OidcToken(
    { provider: "jfrog", url: "https://acme.jfrog.io", providerName: "gh" },
    idToken,
    fetchFn,
  );
  expect(await Promise.all([token.get(), token.get()])).toEqual(["t1", "t1"]);
  expect(idToken).toHaveBeenCalledTimes(1);
  expect(idToken.mock.calls[0]![0]).toBe("");
  try {
    setSystemTime(new Date(Date.now() + 56 * 60_000));
    expect(await token.get()).toBe("t2");
  } finally {
    setSystemTime();
  }
  expect(idToken).toHaveBeenCalledTimes(2);
});
