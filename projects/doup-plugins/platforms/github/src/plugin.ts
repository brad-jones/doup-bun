import {
  ErrorCode,
  PlatformPlugin,
  type PullRequest,
  type PullRequestContent,
  type RemoteBranches,
} from "@doup/plugin-platform";
import type { Octokit } from "octokit";
import * as branches from "./branches.ts";
import { type Config, parseConfig } from "./config.ts";
import { fail, graphql, type GraphqlFn, toGuestError } from "./errors.ts";
import * as gql from "./graphql.ts";
import * as pulls from "./pulls.ts";

interface Github {
  owner: string;
  repo: string;
  octokit: Octokit;
}

/**
 * Opens, updates, closes & lists doup's pull requests on GitHub, see `@doup/plugin-platform`.
 *
 * Its config comes from `env`, see `parseConfig`. An invalid config doesn't stop the plugin from serving the host, so
 * that every call can fail with `invalidConfig` & say what is wrong, rather than the plugin just going away.
 */
export class GithubPlatformPlugin extends PlatformPlugin {
  readonly #github: Github | { causes: string[] };

  constructor(env: Record<string, string | undefined>, createOctokit: (config: Config) => Octokit) {
    super();
    const parsed = parseConfig(env);
    this.#github = "causes" in parsed ? parsed : {
      owner: parsed.config.owner,
      repo: parsed.config.repo,
      octokit: createOctokit(parsed.config),
    };
  }

  #configured(): Github {
    const github = this.#github;
    return "causes" in github ? fail(ErrorCode.InvalidConfig, ...github.causes) : github;
  }

  #graphql(): GraphqlFn {
    const { octokit } = this.#configured();
    return (query, variables) => octokit.graphql(query, variables);
  }

  async createPr(headBranch: string, content: PullRequestContent): Promise<PullRequest> {
    const { owner, repo, octokit } = this.#configured();
    const request = pulls.createPrRequest(headBranch, content);
    const response = await octokit.rest.pulls.create({ owner, repo, ...request }).catch(rethrow);
    return pulls.parsePr(response.data);
  }

  async updatePr(number: number, content: PullRequestContent): Promise<PullRequest> {
    const { owner, repo, octokit } = this.#configured();
    pulls.checkNumber(number);
    const request = pulls.updatePrRequest(content);
    const response = await octokit.rest.pulls.update({ owner, repo, pull_number: number, ...request }).catch(rethrow);
    return pulls.parsePr(response.data);
  }

  async closePr(number: number, comment: string | null): Promise<PullRequest> {
    const { owner, repo, octokit } = this.#configured();
    pulls.checkNumber(number);
    const body = pulls.commentBody(comment);
    // A pull request is an issue as far as comments go. If commenting fails, the pull request is left open.
    if (body !== null) {
      await octokit.rest.issues.createComment({ owner, repo, issue_number: number, body }).catch(rethrow);
    }
    const response = await octokit.rest.pulls.update({ owner, repo, pull_number: number, state: "closed" })
      .catch(rethrow);
    return pulls.parsePr(response.data);
  }

  async listOpenPrs(headBranchPrefix: string): Promise<PullRequest[]> {
    const { owner, repo } = this.#configured();
    const call = this.#graphql();
    const pullRequests: PullRequest[] = [];
    let cursor: string | null = null;
    do {
      const { data } = await graphql(call, gql.OPEN_PRS_QUERY, { owner, name: repo, cursor });
      const page = gql.parseOpenPrs(data, headBranchPrefix);
      pullRequests.push(...page.pullRequests);
      cursor = page.nextCursor;
    } while (cursor !== null);
    return pullRequests;
  }

  async listClosedPrs(headBranches: string[]): Promise<PullRequest[]> {
    const { owner, repo } = this.#configured();
    const call = this.#graphql();
    const unique = [...new Set(headBranches)].sort();
    const pullRequests: PullRequest[] = [];
    for (let start = 0; start < unique.length; start += gql.BRANCHES_PER_QUERY) {
      const { query, variables } = gql.closedPrsQuery(owner, repo, unique.slice(start, start + gql.BRANCHES_PER_QUERY));
      const { data } = await graphql(call, query, variables);
      pullRequests.push(...gql.parseClosedPrs(data));
    }
    return pullRequests;
  }

  override async inspectBranches(headBranchPrefix: string): Promise<RemoteBranches> {
    const { owner, repo } = this.#configured();
    return branches.inspectBranches(this.#graphql(), owner, repo, headBranchPrefix);
  }
}

function rethrow(error: unknown): never {
  throw toGuestError(error);
}
