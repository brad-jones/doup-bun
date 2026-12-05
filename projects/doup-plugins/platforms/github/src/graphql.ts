/** Builds the GraphQL queries for listing pull requests and parses their responses. */

import { ErrorCode, type PullRequest } from "@doup/plugin-platform";
import { z } from "zod";
import { fail, parseResponse } from "./errors.ts";
import * as marker from "./marker.ts";

/** GitHub caps `first` at 100. */
export const PAGE_SIZE = 100;

/** How many branches are looked up per closed PR query, keeping each query well within GitHub's limits. */
export const BRANCHES_PER_QUERY = 25;

export const REPOSITORY_NOT_FOUND = "repository not found, or the GITHUB_TOKEN can not access it";

const PR_FIELDS = "number url headRefName baseRefName body isCrossRepository";

/** A query for one page of the open pull requests of `$owner/$name`, newest first. */
export const OPEN_PRS_QUERY = `query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: ${PAGE_SIZE}, after: $cursor, orderBy: {field: CREATED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes { ${PR_FIELDS} }
    }
  }
}`;

/**
 * Builds a query with a field aliased `b0`, `b1`, ... per branch, each given its branch as a variable of the same name
 * so that it is never interpolated into the query.
 */
export function aliasedQuery(
  owner: string,
  name: string,
  branches: string[],
  build: (fields: string, params: string) => string,
  field: (alias: string) => string,
): { query: string; variables: Record<string, string> } {
  const aliases = branches.map((_, i) => `b${i}`);
  const params = aliases.map((alias) => `, $${alias}: String!`).join("");
  const fields = aliases.map((alias) => `\n    ${alias}: ${field(alias)}`).join("");
  const variables: Record<string, string> = { owner, name };
  aliases.forEach((alias, i) => variables[alias] = branches[i]!);
  return { query: build(fields, params), variables };
}

/**
 * A query for the closed (not merged) pull requests of `owner/name` whose head branch is one of `branches`. Only the
 * newest 100 PRs per branch are returned.
 */
export function closedPrsQuery(owner: string, name: string, branches: string[]) {
  return aliasedQuery(
    owner,
    name,
    branches,
    (fields, params) =>
      `query($owner: String!, $name: String!${params}) {\n  repository(owner: $owner, name: $name) {${fields}\n  }\n}`,
    (alias) =>
      `pullRequests(headRefName: $${alias}, states: CLOSED, first: ${PAGE_SIZE}, orderBy: {field: CREATED_AT, direction: DESC}) { nodes { ${PR_FIELDS} } }`,
  );
}

const PrNode = z.object({
  number: z.number().int(),
  url: z.string(),
  headRefName: z.string(),
  baseRefName: z.string(),
  body: z.string().nullish(),
  isCrossRepository: z.boolean(),
});
type PrNode = z.infer<typeof PrNode>;

export const PageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullish() });

const toPullRequest = (pr: PrNode): PullRequest => ({
  number: pr.number,
  url: pr.url,
  headBranch: pr.headRefName,
  baseBranch: pr.baseRefName,
  version: marker.parse(pr.body, marker.VERSION),
  fingerprint: marker.parse(pr.body, marker.FINGERPRINT),
});

/** The cursor of the next page, if there is one. */
export const nextCursor = (page: z.infer<typeof PageInfo>): string | null =>
  page.hasNextPage ? page.endCursor ?? null : null;

/** `data.repository`, failing with `notFound` when GitHub couldn't find it. */
export function repositoryOf<S extends z.ZodType>(schema: S, data: unknown, what: string): z.output<S> {
  const { repository } = parseResponse(z.object({ repository: schema.nullable() }), data, what) as {
    repository: z.output<S> | null;
  };
  return repository ?? fail(ErrorCode.NotFound, REPOSITORY_NOT_FOUND);
}

const OpenRepository = z.object({
  pullRequests: z.object({ pageInfo: PageInfo, nodes: z.array(PrNode) }),
});

/** Parses the `data` of an `OPEN_PRS_QUERY`, keeping PRs whose head branch starts with `headBranchPrefix`. */
export function parseOpenPrs(
  data: unknown,
  headBranchPrefix: string,
): { pullRequests: PullRequest[]; nextCursor: string | null } {
  const { pullRequests } = repositoryOf(OpenRepository, data, "open pull requests");
  return {
    pullRequests: pullRequests.nodes
      .filter((pr) => !pr.isCrossRepository && pr.headRefName.startsWith(headBranchPrefix))
      .map(toPullRequest),
    nextCursor: nextCursor(pullRequests.pageInfo),
  };
}

/** Parses the `data` of a `closedPrsQuery`, in the order the branches were asked for. */
export function parseClosedPrs(data: unknown): PullRequest[] {
  const connections = repositoryOf(
    z.record(z.string(), z.object({ nodes: z.array(PrNode) })),
    data,
    "closed pull requests",
  );
  const index = (alias: string) => {
    const i = Number(alias.slice(1));
    return Number.isInteger(i) ? i : Number.MAX_SAFE_INTEGER;
  };
  return Object.entries(connections)
    .sort(([a], [b]) => index(a) - index(b))
    .flatMap(([, connection]) => connection.nodes)
    .filter((pr) => !pr.isCrossRepository)
    .map(toPullRequest);
}
