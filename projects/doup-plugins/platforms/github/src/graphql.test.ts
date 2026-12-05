import { describe, expect, test } from "bun:test";
import { ErrorCode } from "@doup/plugin-platform";
import { closedPrsQuery, OPEN_PRS_QUERY, parseClosedPrs, parseOpenPrs } from "./graphql.ts";

const node = (number: number, branch: string, body: string | null, fork: boolean) => ({
  number,
  url: `https://github.com/acme/foo/pull/${number}`,
  headRefName: branch,
  baseRefName: "main",
  body,
  isCrossRepository: fork,
});

describe("open pull requests", () => {
  test("the query is paged by a cursor variable", () => {
    expect(OPEN_PRS_QUERY).toContain("states: OPEN");
    expect(OPEN_PRS_QUERY).toContain("after: $cursor");
  });

  test("are filtered by prefix & forks", () => {
    const data = {
      repository: {
        pullRequests: {
          pageInfo: { hasNextPage: true, endCursor: "next" },
          nodes: [
            node(1, "doup/cargo/serde", "<!-- doup:version=1.2.3 -->\n<!-- doup:fingerprint=host=1 -->", false),
            node(2, "feature/thing", null, false),
            node(3, "doup/cargo/evil", null, true),
            node(4, "doup/cargo/tokio", null, false),
          ],
        },
      },
    };
    const page = parseOpenPrs(data, "doup/");
    expect(page.pullRequests.map((pr) => [pr.number, pr.headBranch, pr.version, pr.fingerprint])).toEqual([
      [1, "doup/cargo/serde", "1.2.3", "host=1"],
      [4, "doup/cargo/tokio", "", ""],
    ]);
    expect(page.pullRequests[0]).toMatchObject({ url: "https://github.com/acme/foo/pull/1", baseBranch: "main" });
    expect(page.nextCursor).toBe("next");
  });

  test("the last page has no cursor", () => {
    const data = { repository: { pullRequests: { pageInfo: { hasNextPage: false, endCursor: "x" }, nodes: [] } } };
    expect(parseOpenPrs(data, "doup/").nextCursor).toBeNull();
  });
});

describe("closed pull requests", () => {
  test("the query has an alias per branch, which is never interpolated", () => {
    const { query, variables } = closedPrsQuery("acme", "foo", ['doup/a"b', "doup/c"]);
    expect(query).toContain("$b0: String!, $b1: String!");
    expect(query).toContain("b0: pullRequests(headRefName: $b0, states: CLOSED");
    expect(query).toContain("b1: pullRequests(headRefName: $b1, states: CLOSED");
    expect(query).not.toContain("doup/");
    expect(variables).toEqual({ owner: "acme", name: "foo", b0: 'doup/a"b', b1: "doup/c" });
  });

  test("are collected in branch order, without forks", () => {
    const connections: Record<string, unknown> = {};
    for (const i of [10, 9, 8, 7, 6, 5, 4, 3, 2, 1, 0]) {
      connections[`b${i}`] = {
        nodes: [i === 1 ? node(99, "doup/fork", null, true) : node(i, `doup/${i}`, null, false)],
      };
    }
    expect(parseClosedPrs({ repository: connections }).map((pr) => pr.number)).toEqual([0, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });
});

test("a missing repository is not found, garbage is an invalid response", () => {
  const code = (fn: () => unknown) => {
    try {
      fn();
    } catch (e) {
      return (e as { code: number }).code;
    }
  };
  expect(code(() => parseOpenPrs({ repository: null }, "doup/"))).toBe(ErrorCode.NotFound);
  expect(code(() => parseClosedPrs({ repository: null }))).toBe(ErrorCode.NotFound);
  expect(code(() => parseClosedPrs("nope"))).toBe(ErrorCode.InvalidResponse);
});
