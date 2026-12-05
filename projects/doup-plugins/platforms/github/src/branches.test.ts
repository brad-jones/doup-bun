import { describe, expect, test } from "bun:test";
import { ErrorCode } from "@doup/plugin-platform";
import {
  compareQuery,
  Comparing,
  HEADS_QUERY,
  isGoneBranch,
  Listing,
  type Outcome,
  parseCompares,
  parseHeads,
} from "./branches.ts";
import type { GraphqlError } from "./errors.ts";

const notFound = (alias: string): GraphqlError => ({
  message: `Could not resolve head ref '${alias}'.`,
  type: "NOT_FOUND",
  path: ["repository", "defaultBranchRef", alias],
});

const comparison = (behindBy: number, emails: (string | null)[], total: number, next: string | null) => ({
  behindBy,
  headTarget: { oid: "tip" },
  commits: {
    totalCount: total,
    pageInfo: { hasNextPage: next !== null, endCursor: next },
    nodes: emails.map((email) => ({ author: { email } })),
  },
});

const compared = (value: ReturnType<typeof comparison>) => new Comparing(value);

function codeOf(fn: () => unknown) {
  try {
    fn();
  } catch (e) {
    return (e as { code: number }).code;
  }
}

describe("listing", () => {
  test("branches are listed from the closest directory", () => {
    let listing = new Listing("doup/");
    expect(listing.refPrefix).toBe("refs/heads/doup/");
    expect(listing.fullName("cargo/x")).toBe("doup/cargo/x");

    listing = new Listing("doup/cargo-");
    expect(listing.refPrefix).toBe("refs/heads/doup/");
    expect(listing.fullName("cargo-x")).toBe("doup/cargo-x");
    expect(listing.fullName("npm-x")).toBeNull();

    listing = new Listing("doup");
    expect(listing.refPrefix).toBe("refs/heads/");
    expect(listing.fullName("doup/x")).toBe("doup/x");
    expect(listing.fullName("main")).toBeNull();
  });

  test("heads are parsed with full names", () => {
    expect(HEADS_QUERY).toContain("refs(refPrefix: $refPrefix");
    const data = {
      repository: {
        defaultBranchRef: { name: "main", target: { oid: "d" } },
        refs: {
          pageInfo: { hasNextPage: true, endCursor: "next" },
          nodes: [{ name: "cargo/a", target: { oid: "1" } }, { name: "cargo/b", target: { oid: "2" } }],
        },
      },
    };
    expect(parseHeads(data, new Listing("doup/"))).toEqual({
      defaultBranch: "main",
      defaultTip: "d",
      branches: [["doup/cargo/a", "1"], ["doup/cargo/b", "2"]],
      nextCursor: "next",
    });
  });

  test("an empty or missing repository is not found", () => {
    const refs = { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [] };
    const listing = new Listing("doup/");
    expect(codeOf(() => parseHeads({ repository: { defaultBranchRef: null, refs } }, listing))).toBe(
      ErrorCode.NotFound,
    );
    expect(codeOf(() => parseHeads({ repository: null }, listing))).toBe(ErrorCode.NotFound);
  });
});

describe("comparing", () => {
  test("the query has an alias per branch, which is never interpolated", () => {
    const { query, variables } = compareQuery("acme", "foo", ['doup/a"b', "doup/c"]);
    expect(query).toContain("$b0: String!, $b1: String!");
    expect(query).toContain("b0: compare(headRef: $b0)");
    expect(query).toContain("b1: compare(headRef: $b1)");
    expect(query).not.toContain("doup/");
    expect(variables.b0).toBe('doup/a"b');
  });

  test("only a missing compared branch is tolerated", () => {
    expect(isGoneBranch(notFound("b3"))).toBe(true);
    expect(isGoneBranch(notFound("compare"))).toBe(true);
    expect(isGoneBranch({ ...notFound("compare"), path: ["x", "repository", "defaultBranchRef", "compare"] })).toBe(
      false,
    );
    expect(isGoneBranch({ ...notFound("b3"), type: "FORBIDDEN" })).toBe(false);
    expect(isGoneBranch(notFound("bx"))).toBe(false);
    expect(isGoneBranch({ message: "x" })).toBe(false);
  });

  test("comparisons are parsed in branch order", () => {
    const data = {
      repository: {
        defaultBranchRef: {
          target: { oid: "d" },
          b0: comparison(0, ["z@x", "a@x", "z@x"], 3, null),
          b1: null,
          b2: null,
          b3: comparison(2, [], 0, null),
        },
      },
    };
    const { defaultTip, outcomes } = parseCompares(data, [notFound("b1")], 4);
    expect(defaultTip).toBe("d");
    expect(outcomes.map((o) => o.kind)).toEqual(["compared", "gone", "incomparable", "compared"]);
    const [b0, , , b3] = outcomes as Extract<Outcome, { kind: "compared" }>[];
    expect([b0!.comparing.tip, b0!.comparing.behind]).toEqual(["tip", false]);
    expect(b0!.comparing.authors()).toEqual(["a@x", "z@x"]);
    expect(b3!.comparing.behind).toBe(true);
    expect(b3!.comparing.authors()).toEqual([]);
  });

  test("authors are only known once every commit is seen", () => {
    const comparing = compared(comparison(0, ["a@x"], 2, "c1"));
    expect(comparing.nextCursor).toBe("c1");
    expect(comparing.authors()).toBeNull();

    const page = {
      repository: {
        defaultBranchRef: {
          compare: {
            commits: {
              totalCount: 2,
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [{ author: { email: "b@x" } }],
            },
          },
        },
      },
    };
    expect(comparing.addPage(page)).toBe(true);
    expect(comparing.authors()).toEqual(["a@x", "b@x"]);

    // GitHub stopped listing before every counted commit was seen.
    expect(compared(comparison(0, ["a@x"], 300, null)).authors()).toBeNull();
    // A commit without an author email could be anyone's.
    expect(compared(comparison(0, ["a@x", null], 2, null)).authors()).toBeNull();
  });

  test("a branch gone while paging is reported", () => {
    const comparing = compared(comparison(0, ["a@x"], 2, "c1"));
    expect(comparing.addPage({ repository: { defaultBranchRef: { compare: null } } })).toBe(false);
  });
});
