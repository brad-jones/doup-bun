import { describe, expect, test } from "bun:test";
import { ErrorCode, type PullRequestContent } from "@doup/plugin-platform";
import { createOctokit } from "./octokit.ts";
import { GithubPlatformPlugin } from "./plugin.ts";

const TOKEN = "doup_0123456789abcdef0123456789abcdef01234567";
const ENV = { GITHUB_REPOSITORY: "acme/foo", GITHUB_TOKEN: TOKEN };

interface Sent {
  method: string;
  url: string;
  headers: Headers;
  body: any;
}

type Reply = { status?: number; body: unknown };

/** A plugin whose octokit sends every request to `reply` rather than GitHub. */
function plugin(reply: (request: Sent) => Reply, env: Record<string, string> = ENV) {
  const sent: Sent[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const request = new Request(input, init);
    const text = await request.text();
    const entry = {
      method: request.method,
      url: request.url,
      headers: request.headers,
      body: text && JSON.parse(text),
    };
    sent.push(entry);
    const { status = 200, body } = reply(entry);
    return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  };
  const github = new GithubPlatformPlugin(
    env,
    (config) => createOctokit(config, { request: { fetch }, retry: { enabled: false }, throttle: { enabled: false } }),
  );
  return { github, sent };
}

const restPr = (number: number, state = "open") => ({
  number,
  html_url: `https://github.com/acme/foo/pull/${number}`,
  head: { ref: "doup/cargo/serde" },
  base: { ref: "main" },
  body: "<!-- doup:version=1.2.3 -->\n<!-- doup:fingerprint=fp -->",
  state,
});

const content: PullRequestContent = {
  baseBranch: "main",
  title: "chore(doup): update serde",
  body: "Bumps serde.",
  version: "1.2.3",
  fingerprint: "fp",
};

async function rejection(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (e) {
    return e as { code: number; data: { causes: string[] } };
  }
  throw new Error("did not reject");
}

describe("GithubPlatformPlugin", () => {
  test("createPr opens a pull request with the markers, authenticated by the token's placeholder", async () => {
    const { github, sent } = plugin(() => ({ status: 201, body: restPr(42) }));
    expect(await github.createPr("doup/cargo/serde", content)).toEqual({
      number: 42,
      url: "https://github.com/acme/foo/pull/42",
      headBranch: "doup/cargo/serde",
      baseBranch: "main",
      version: "1.2.3",
      fingerprint: "fp",
    });
    const [request] = sent;
    expect([request!.method, request!.url]).toEqual(["POST", "https://api.github.com/repos/acme/foo/pulls"]);
    expect(request!.body).toEqual({
      head: "doup/cargo/serde",
      base: "main",
      title: "chore(doup): update serde",
      body: "<!-- doup:version=1.2.3 -->\n<!-- doup:fingerprint=fp -->\n\nBumps serde.",
    });
    expect(request!.headers.get("authorization")).toContain(TOKEN);
    expect(request!.headers.get("x-github-api-version")).toBe("2022-11-28");
    expect(request!.headers.get("user-agent")).toStartWith("doup-platform-github/");
  });

  test("updatePr rejects a number that can't be a pull request's without calling GitHub", async () => {
    const { github, sent } = plugin(() => ({ body: restPr(1) }));
    expect((await rejection(github.updatePr(0, content))).code).toBe(ErrorCode.InvalidInput);
    expect(sent).toEqual([]);
  });

  test("closePr comments first, then closes", async () => {
    const { github, sent } = plugin((r) => ({ body: r.method === "PATCH" ? restPr(7, "closed") : {} }));
    expect((await github.closePr(7, "Superseded.")).number).toBe(7);
    expect(sent.map((r) => [r.method, new URL(r.url).pathname, r.body])).toEqual([
      ["POST", "/repos/acme/foo/issues/7/comments", { body: "Superseded." }],
      ["PATCH", "/repos/acme/foo/pulls/7", { state: "closed" }],
    ]);
  });

  test("closePr leaves the pull request open when commenting fails, & skips a blank comment", async () => {
    let { github, sent } = plugin(() => ({ status: 403, body: { message: "Resource not accessible by integration" } }));
    const error = await rejection(github.closePr(7, "Superseded."));
    expect(error.code).toBe(ErrorCode.Http);
    expect(error.data.causes).toEqual([
      "POST https://api.github.com/repos/acme/foo/issues/7/comments returned 403",
      "Resource not accessible by integration",
    ]);
    expect(sent.map((r) => r.method)).toEqual(["POST"]);

    ({ github, sent } = plugin(() => ({ body: restPr(7, "closed") })));
    await github.closePr(7, "  ");
    expect(sent.map((r) => r.method)).toEqual(["PATCH"]);
  });

  test("a 404 is not found", async () => {
    const { github } = plugin(() => ({ status: 404, body: { message: "Not Found" } }));
    expect((await rejection(github.updatePr(1, content))).code).toBe(ErrorCode.NotFound);
  });

  test("listOpenPrs follows every page", async () => {
    const page = (number: number, endCursor: string | null) => ({
      data: {
        repository: {
          pullRequests: {
            pageInfo: { hasNextPage: endCursor !== null, endCursor },
            nodes: [{
              number,
              url: `u${number}`,
              headRefName: `doup/${number}`,
              baseRefName: "main",
              body: null,
              isCrossRepository: false,
            }],
          },
        },
      },
    });
    const { github, sent } = plugin((r) => ({
      body: r.body.variables.cursor === null ? page(1, "c1") : page(2, null),
    }));
    expect((await github.listOpenPrs("doup/")).map((pr) => pr.number)).toEqual([1, 2]);
    expect(sent.map((r) => [r.url, r.body.variables])).toEqual([
      ["https://api.github.com/graphql", { owner: "acme", name: "foo", cursor: null }],
      ["https://api.github.com/graphql", { owner: "acme", name: "foo", cursor: "c1" }],
    ]);
  });

  test("listClosedPrs looks each branch up once, 25 per query", async () => {
    const { github, sent } = plugin(() => ({ body: { data: { repository: {} } } }));
    const branches = Array.from({ length: 30 }, (_, i) => `doup/${String(i).padStart(2, "0")}`);
    expect(await github.listClosedPrs([...branches, ...branches])).toEqual([]);
    expect(sent.map((r) => Object.keys(r.body.variables).length - 2)).toEqual([25, 5]);
    expect(sent[1]!.body.variables.b0).toBe("doup/25");
  });

  test("a repository GitHub can't find is not found", async () => {
    const { github } = plugin(() => ({
      body: {
        data: { repository: null },
        errors: [{ type: "NOT_FOUND", path: ["repository"], message: "Could not resolve to a Repository." }],
      },
    }));
    const error = await rejection(github.listOpenPrs("doup/"));
    expect(error.code).toBe(ErrorCode.NotFound);
    expect(error.data.causes).toEqual(["Could not resolve to a Repository."]);
  });

  test("inspectBranches compares every branch, tolerating one deleted meanwhile", async () => {
    const { github, sent } = plugin((r) => {
      const { query, variables } = r.body as { query: string; variables: Record<string, unknown> };
      if (query.includes("refs(")) {
        return {
          body: {
            data: {
              repository: {
                defaultBranchRef: { name: "main", target: { oid: "listed-main" } },
                refs: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: ["a", "gone", "b"].map((name) => ({ name, target: { oid: `listed-${name}` } })),
                },
              },
            },
          },
        };
      }
      if (variables.branch === "doup/a") {
        const commits = {
          totalCount: 2,
          pageInfo: { hasNextPage: false, endCursor: null },
          nodes: [{ author: { email: "z@x" } }],
        };
        return { body: { data: { repository: { defaultBranchRef: { compare: { commits } } } } } };
      }
      const compare = (emails: string[], total: number, next: string | null) => ({
        behindBy: 1,
        headTarget: { oid: "compared-tip" },
        commits: {
          totalCount: total,
          pageInfo: { hasNextPage: next !== null, endCursor: next },
          nodes: emails.map((email) => ({ author: { email } })),
        },
      });
      return {
        body: {
          data: {
            repository: {
              defaultBranchRef: { target: { oid: "main-now" }, b0: compare(["a@x"], 2, "c1"), b1: null, b2: null },
            },
          },
          errors: [{ type: "NOT_FOUND", path: ["repository", "defaultBranchRef", "b1"], message: "gone" }],
        },
      };
    });

    expect(await github.inspectBranches("doup/")).toEqual({
      defaultBranch: "main",
      defaultTip: "main-now",
      branches: [
        { name: "doup/a", tip: "compared-tip", comparison: { authors: ["a@x", "z@x"], behind: true } },
        { name: "doup/b", tip: "listed-b", comparison: null },
      ],
    });
    expect(sent).toHaveLength(3);
    expect(sent[0]!.body.variables.refPrefix).toBe("refs/heads/doup/");
  });

  test("an invalid config fails every call with invalidConfig, without calling GitHub", async () => {
    const { github, sent } = plugin(() => ({ body: {} }), { GITHUB_REPOSITORY: "nope" });
    for (
      const call of [
        () => github.createPr("doup/x", content),
        () => github.closePr(1, null),
        () => github.listOpenPrs("doup/"),
        () => github.inspectBranches("doup/"),
      ]
    ) {
      const error = await rejection(call());
      expect(error.code).toBe(ErrorCode.InvalidConfig);
      expect(error.data.causes).toEqual([
        "GITHUB_REPOSITORY: must be owner/name, eg: acme/widgets",
        "GITHUB_TOKEN: must be set",
      ]);
    }
    expect(sent).toEqual([]);
  });

  test("GitHub Enterprise Server's GraphQL API is found from its REST URL", async () => {
    const env = { ...ENV, GITHUB_API_URL: "https://ghe.example.com/api/v3" };
    const { github, sent } = plugin(() => ({ body: { data: { repository: {} } } }), env);
    await github.listClosedPrs(["doup/x"]);
    expect(sent[0]!.url).toBe("https://ghe.example.com/api/graphql");
  });
});
