/**
 * Builds the GraphQL queries `inspectBranches` makes and parses their responses.
 *
 * Inspecting is two steps: list the branches under a prefix with their tips, then compare each one to the default
 * branch, many per query with aliased fields.
 */

import { ErrorCode, type RemoteBranch, type RemoteBranches } from "@doup/plugin-platform";
import { z } from "zod";
import { fail, graphql, type GraphqlError, type GraphqlFn, parseResponse } from "./errors.ts";
import { aliasedQuery, nextCursor, PAGE_SIZE, PageInfo, repositoryOf } from "./graphql.ts";

/** How many branches are compared per query, keeping each query well within GitHub's limits. */
export const BRANCHES_PER_QUERY = 25;

const NO_DEFAULT_BRANCH = "repository has no default branch, it may be empty";

const COMPARE_COMMITS = "totalCount pageInfo { hasNextPage endCursor } nodes { author { email } }";

/**
 * Where to list branches starting with `headBranchPrefix` from.
 *
 * GitHub only lists refs under a prefix ending in `/`, & returns their names relative to it.
 */
export class Listing {
  /** The `refPrefix` to list, eg: `refs/heads/doup/`. */
  readonly refPrefix: string;
  /** Prepended to every listed name to get the branch's full name, eg: `doup/`. */
  readonly #namePrefix: string;

  constructor(readonly headBranchPrefix: string) {
    // eg: `doup/cargo-` is listed from `doup/`, then filtered.
    this.#namePrefix = headBranchPrefix.slice(0, headBranchPrefix.lastIndexOf("/") + 1);
    this.refPrefix = `refs/heads/${this.#namePrefix}`;
  }

  /** The full name of the listed `name`, if it starts with the requested prefix. */
  fullName(name: string): string | null {
    const full = this.#namePrefix + name;
    return full.startsWith(this.headBranchPrefix) ? full : null;
  }
}

/** A query for the default branch & one page of the branches under `$refPrefix`, with their tips. */
export const HEADS_QUERY = `query($owner: String!, $name: String!, $refPrefix: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef { name target { oid } }
    refs(refPrefix: $refPrefix, first: ${PAGE_SIZE}, after: $cursor) {
      pageInfo { hasNextPage endCursor }
      nodes { name target { oid } }
    }
  }
}`;

const Target = z.object({ oid: z.string() });
const NamedRef = z.object({ name: z.string(), target: Target });

const HeadsRepository = z.object({
  defaultBranchRef: NamedRef.nullable(),
  refs: z.object({ pageInfo: PageInfo, nodes: z.array(NamedRef) }),
});

export interface HeadsPage {
  defaultBranch: string;
  defaultTip: string;
  /** The full name & tip of each branch on the page that starts with the requested prefix. */
  branches: [name: string, tip: string][];
  nextCursor: string | null;
}

/** Parses the `data` of a `HEADS_QUERY`. */
export function parseHeads(data: unknown, listing: Listing): HeadsPage {
  const repository = repositoryOf(HeadsRepository, data, "branches");
  const defaultRef = repository.defaultBranchRef ?? fail(ErrorCode.NotFound, NO_DEFAULT_BRANCH);
  return {
    defaultBranch: defaultRef.name,
    defaultTip: defaultRef.target.oid,
    branches: repository.refs.nodes.flatMap((node): [string, string][] => {
      const name = listing.fullName(node.name);
      return name === null ? [] : [[name, node.target.oid]];
    }),
    nextCursor: nextCursor(repository.refs.pageInfo),
  };
}

/** A query comparing each of `branches` to the default branch, see `parseCompares`. */
export function compareQuery(owner: string, name: string, branches: string[]) {
  return aliasedQuery(
    owner,
    name,
    branches,
    (fields, params) =>
      `query($owner: String!, $name: String!${params}) {\n  repository(owner: $owner, name: $name) {\n    defaultBranchRef { target { oid }${fields}\n    }\n  }\n}`,
    (alias) =>
      `compare(headRef: $${alias}) { behindBy headTarget { oid } commits(first: ${PAGE_SIZE}) { ${COMPARE_COMMITS} } }`,
  );
}

/** A query for the page of `$branch`'s compared commits after `$cursor`, see `Comparing.addPage`. */
export const COMMITS_QUERY = `query($owner: String!, $name: String!, $branch: String!, $cursor: String!) {
  repository(owner: $owner, name: $name) {
    defaultBranchRef {
      compare(headRef: $branch) { commits(first: ${PAGE_SIZE}, after: $cursor) { ${COMPARE_COMMITS} } }
    }
  }
}`;

/** Whether `error` (from a `compareQuery` or `COMMITS_QUERY`) only says a compared branch no longer exists. */
export function isGoneBranch(error: GraphqlError): boolean {
  const [repository, defaultRef, field, ...rest] = error.path ?? [];
  return error.type === "NOT_FOUND" &&
    rest.length === 0 &&
    repository === "repository" &&
    defaultRef === "defaultBranchRef" &&
    typeof field === "string" &&
    (field === "compare" || /^b\d+$/.test(field));
}

const CommitConnection = z.object({
  totalCount: z.number().int(),
  pageInfo: PageInfo,
  nodes: z.array(z.object({ author: z.object({ email: z.string().nullish() }).nullish() })),
});
type CommitConnection = z.infer<typeof CommitConnection>;

const Comparison = z.object({
  behindBy: z.number().int(),
  headTarget: Target.nullish(),
  commits: CommitConnection,
});

/** A comparison, whose authors may need more pages of commits, see `Comparing.addPage`. */
export class Comparing {
  /** The branch's tip when it was compared. */
  readonly tip: string | null;
  readonly behind: boolean;
  /** Every author seen so far, `null` once a commit without an author email is seen. */
  #authors: Set<string> | null = new Set();
  #seen = 0;
  readonly #total: number;
  /** The cursor for the next page of commits, if there is one. */
  nextCursor: string | null = null;

  constructor(comparison: z.infer<typeof Comparison>) {
    this.tip = comparison.headTarget?.oid ?? null;
    this.behind = comparison.behindBy > 0;
    this.#total = comparison.commits.totalCount;
    this.#add(comparison.commits);
  }

  #add(commits: CommitConnection) {
    this.#seen += commits.nodes.length;
    for (const node of commits.nodes) {
      const email = node.author?.email;
      // An unknown author could be anyone, so nobody can vouch for the branch.
      if (!email) this.#authors = null;
      else this.#authors?.add(email);
    }
    this.nextCursor = nextCursor(commits.pageInfo);
  }

  /** Adds the page of commits from the `data` of a `COMMITS_QUERY`, `false` when the branch is gone. */
  addPage(data: unknown): boolean {
    const repository = repositoryOf(
      z.object({
        defaultBranchRef: z.object({ compare: z.object({ commits: CommitConnection }).nullable() }).nullable(),
      }),
      data,
      "comparison",
    );
    const defaultRef = repository.defaultBranchRef ?? fail(ErrorCode.NotFound, NO_DEFAULT_BRANCH);
    if (defaultRef.compare === null) return false;
    this.#add(defaultRef.compare.commits);
    return true;
  }

  /**
   * Every author, sorted & free of duplicates, or `null` when they can't all be known: a commit had no author email,
   * or GitHub listed fewer commits than it counted.
   */
  authors(): string[] | null {
    const complete = this.nextCursor === null && this.#seen >= this.#total;
    return complete && this.#authors ? [...this.#authors].sort() : null;
  }
}

/** What comparing a branch to the default branch found. */
export type Outcome =
  /** The branch was deleted since it was listed. */
  | { kind: "gone" }
  /** GitHub could not compare it, eg: its history is unrelated to the default branch's. */
  | { kind: "incomparable" }
  | { kind: "compared"; comparing: Comparing };

/**
 * Parses the `data` of a `compareQuery` for `count` branches, returning the default branch's tip they were compared to
 * & what was found for each branch, in the order they were asked for.
 *
 * `gone` are the tolerated errors of the response, see `isGoneBranch`.
 */
export function parseCompares(
  data: unknown,
  gone: GraphqlError[],
  count: number,
): { defaultTip: string; outcomes: Outcome[] } {
  const what = "comparisons";
  const repository = repositoryOf(z.object({ defaultBranchRef: z.unknown() }), data, what);
  const defaultRef = repository.defaultBranchRef;
  if (typeof defaultRef !== "object" || defaultRef === null || Array.isArray(defaultRef)) {
    return fail(ErrorCode.NotFound, NO_DEFAULT_BRANCH);
  }
  const fields = defaultRef as Record<string, unknown>;
  const { oid } = parseResponse(Target, fields.target, what);

  const isGone = (alias: string) => gone.some((error) => error.path?.at(-1) === alias);
  const outcomes = Array.from({ length: count }, (_, i): Outcome => {
    const alias = `b${i}`;
    const value = fields[alias];
    if (value === null || value === undefined) return { kind: isGone(alias) ? "gone" : "incomparable" };
    return { kind: "compared", comparing: new Comparing(parseResponse(Comparison, value, what)) };
  });
  return { defaultTip: oid, outcomes };
}

/** Fetches the rest of `branch`'s compared commits, `null` when the branch was deleted meanwhile. */
async function allCommits(
  call: GraphqlFn,
  owner: string,
  name: string,
  branch: string,
  comparing: Comparing,
): Promise<Comparing | null> {
  while (comparing.nextCursor !== null) {
    const variables = { owner, name, branch, cursor: comparing.nextCursor };
    const { data } = await graphql(call, COMMITS_QUERY, variables, isGoneBranch);
    if (!comparing.addPage(data)) return null;
  }
  return comparing;
}

/** Lists the branches starting with `headBranchPrefix` of `owner/name` & how they differ from the default branch. */
export async function inspectBranches(
  call: GraphqlFn,
  owner: string,
  name: string,
  headBranchPrefix: string,
): Promise<RemoteBranches> {
  const listing = new Listing(headBranchPrefix);
  const listed: [string, string][] = [];
  let cursor: string | null = null;
  let page: HeadsPage;
  do {
    const { data } = await graphql(call, HEADS_QUERY, { owner, name, refPrefix: listing.refPrefix, cursor });
    page = parseHeads(data, listing);
    listed.push(...page.branches);
    cursor = page.nextCursor;
  } while (cursor !== null);

  let defaultTip: string | null = null;
  const branches: RemoteBranch[] = [];
  for (let start = 0; start < listed.length; start += BRANCHES_PER_QUERY) {
    const chunk = listed.slice(start, start + BRANCHES_PER_QUERY);
    const { query, variables } = compareQuery(owner, name, chunk.map(([branch]) => branch));
    const { data, tolerated } = await graphql(call, query, variables, isGoneBranch);
    const compared = parseCompares(data, tolerated, chunk.length);
    // The branches were compared to this tip, which may be newer than the listed one.
    defaultTip ??= compared.defaultTip;
    for (const [i, outcome] of compared.outcomes.entries()) {
      const [branch, listedTip] = chunk[i]!;
      if (outcome.kind === "gone") continue;
      if (outcome.kind === "incomparable") {
        branches.push({ name: branch, tip: listedTip, comparison: null });
        continue;
      }
      const comparing = await allCommits(call, owner, name, branch, outcome.comparing);
      if (comparing === null) continue;
      const authors = comparing.authors();
      branches.push({
        name: branch,
        tip: comparing.tip ?? listedTip,
        comparison: authors === null ? null : { authors, behind: comparing.behind },
      });
    }
  }
  return { defaultBranch: page.defaultBranch, defaultTip: defaultTip ?? page.defaultTip, branches };
}
