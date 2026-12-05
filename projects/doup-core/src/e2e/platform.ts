/**
 * A platform plugin for the e2e tests, that keeps pull requests in memory & reports what it was given in the URL of
 * each one it opens.
 */
import { PlatformPlugin, type PullRequest, type PullRequestContent } from "@doup/plugin-platform";

class E2ePlatform extends PlatformPlugin {
  readonly #prs: PullRequest[] = [];

  createPr(headBranch: string, content: PullRequestContent): PullRequest {
    const seen = { headBranch, greeting: process.env.GREETING, body: content.body };
    const pr = {
      number: this.#prs.length + 1,
      url: `https://example.com/pull/${this.#prs.length + 1}#${encodeURIComponent(JSON.stringify(seen))}`,
      headBranch,
      baseBranch: content.baseBranch,
      version: content.version,
      fingerprint: content.fingerprint,
    };
    this.#prs.push(pr);
    return pr;
  }

  updatePr(number: number): PullRequest {
    return this.#prs[number - 1]!;
  }

  closePr(number: number): PullRequest {
    return this.#prs[number - 1]!;
  }

  listOpenPrs(): PullRequest[] {
    return this.#prs;
  }

  listClosedPrs(): PullRequest[] {
    return [];
  }
}

new E2ePlatform().listen();
