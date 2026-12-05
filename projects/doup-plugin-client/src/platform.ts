import {
  type PullRequest,
  PullRequest as PullRequestSchema,
  type PullRequestContent,
  PullRequestContent as PullRequestContentSchema,
  PullRequestNumber,
  type RemoteBranches,
  RemoteBranches as RemoteBranchesSchema,
} from "@doup/plugin-platform";
import { z } from "zod";
import { PluginClient } from "./client.ts";
import { type ConnectOptions, openTransport } from "./container.ts";

/** Calls a platform plugin, the host side of `PlatformPlugin`, see `@doup/plugin-platform`. */
export class PlatformPluginClient extends PluginClient {
  /**
   * Runs the plugin's image in a container, or uses the reader & writer if they
   * are given. The container has no network access unless `network` is given,
   * in which case it only reaches the network through the proxy, which enforces
   * `network.allow` & `network.deny` & injects `secrets` the plugin never sees.
   */
  static async connect(options: ConnectOptions): Promise<PlatformPluginClient> {
    const { reader, writer, dispose } = await openTransport(options);
    return new PlatformPluginClient(reader, writer, dispose);
  }

  /** Opens a new pull request from `headBranch`, which has already been pushed. */
  async createPr(headBranch: string, content: PullRequestContent): Promise<PullRequest> {
    return this.call(
      "createPr",
      { headBranch: this.input(z.string(), headBranch), content: this.input(PullRequestContentSchema, content) },
      PullRequestSchema,
    );
  }

  /** Replaces the content of the open pull request `number`. */
  async updatePr(number: number, content: PullRequestContent): Promise<PullRequest> {
    return this.call(
      "updatePr",
      { number: this.input(PullRequestNumber, number), content: this.input(PullRequestContentSchema, content) },
      PullRequestSchema,
    );
  }

  /**
   * Closes the pull request `number` without merging it, posting `comment`
   * first when it is not blank.
   */
  async closePr(number: number, comment: string | null = null): Promise<PullRequest> {
    return this.call(
      "closePr",
      { number: this.input(PullRequestNumber, number), comment: this.input(z.string().nullable(), comment) },
      PullRequestSchema,
    );
  }

  /** Lists every open pull request whose head branch starts with `headBranchPrefix`. */
  async listOpenPrs(headBranchPrefix: string): Promise<PullRequest[]> {
    return this.call(
      "listOpenPrs",
      { headBranchPrefix: this.input(z.string(), headBranchPrefix) },
      z.array(PullRequestSchema),
    );
  }

  /** Lists every closed pull request whose head branch is exactly one of `headBranches`. */
  async listClosedPrs(headBranches: string[]): Promise<PullRequest[]> {
    return this.call(
      "listClosedPrs",
      { headBranches: this.input(z.array(z.string()), headBranches) },
      z.array(PullRequestSchema),
    );
  }

  /**
   * Lists the branches starting with `headBranchPrefix` & how they differ from
   * the default branch. Plugins that don't support this fail with
   * `ErrorCode.Unsupported`, inspect the branches with git instead.
   */
  async inspectBranches(headBranchPrefix: string): Promise<RemoteBranches> {
    return this.call(
      "inspectBranches",
      { headBranchPrefix: this.input(z.string(), headBranchPrefix) },
      RemoteBranchesSchema,
    );
  }
}
