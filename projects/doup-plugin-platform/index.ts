import * as rpc from "vscode-jsonrpc/node";
import { z } from "zod";

export const PullRequestNumber = z.number().int();

export const PullRequest = z.strictObject({
  number: PullRequestNumber,
  url: z.string(),
  headBranch: z.string(),
  baseBranch: z.string(),
  version: z.string(),
  fingerprint: z.string(),
});

export const PullRequestContent = z.strictObject({
  baseBranch: z.string(),
  title: z.string(),
  body: z.string(),
  version: z.string(),
  fingerprint: z.string().min(1).regex(/^\S+$/),
});

export const BranchComparison = z.strictObject({
  authors: z.array(z.string()),
  behind: z.boolean(),
});

export const RemoteBranch = z.strictObject({
  name: z.string(),
  tip: z.string(),
  comparison: BranchComparison.nullable(),
});

export const RemoteBranches = z.strictObject({
  defaultBranch: z.string(),
  defaultTip: z.string(),
  branches: z.array(RemoteBranch),
});

export type PullRequest = z.infer<typeof PullRequest>;
export type PullRequestContent = z.infer<typeof PullRequestContent>;
export type BranchComparison = z.infer<typeof BranchComparison>;
export type RemoteBranch = z.infer<typeof RemoteBranch>;
export type RemoteBranches = z.infer<typeof RemoteBranches>;

export const ErrorCode = {
  Other: -32000,
  InvalidConfig: -32001,
  InvalidInput: -32002,
  NotFound: -32004,
  Http: -32005,
  InvalidResponse: -32006,
  Unsupported: -32009,
} as const;

export const ErrorMessage: Record<number, string> = {
  [ErrorCode.Other]: "other",
  [ErrorCode.InvalidConfig]: "invalidConfig",
  [ErrorCode.InvalidInput]: "invalidInput",
  [ErrorCode.NotFound]: "notFound",
  [ErrorCode.Http]: "http",
  [ErrorCode.InvalidResponse]: "invalidResponse",
  [ErrorCode.Unsupported]: "unsupported",
};

/**
 * Builds an error to throw from a plugin method. `causes` are the underlying
 * causes, outermost first.
 */
export function guestError(code: (typeof ErrorCode)[keyof typeof ErrorCode], causes: string[] = []) {
  return new rpc.ResponseError(code, ErrorMessage[code]!, { causes });
}

type MaybePromise<T> = T | Promise<T>;

/**
 * The JSON-RPC interface of a platform plugin, see `./openrpc.json`.
 *
 * A plugin author only needs to extend this class, implement the five abstract
 * methods (& optionally `inspectBranches`) & call `listen()`. All input is
 * validated with zod before it reaches a method & every result is validated
 * before it is sent back to the host. Throw `guestError(...)` to fail a call
 * with one of the documented errors, any other thrown error is reported as
 * `other`.
 */
export abstract class PlatformPlugin {
  /** Opens a new pull request from `headBranch`, which has already been pushed. */
  abstract createPr(headBranch: string, content: PullRequestContent): MaybePromise<PullRequest>;

  /** Replaces the content of the open pull request `number`. */
  abstract updatePr(number: number, content: PullRequestContent): MaybePromise<PullRequest>;

  /**
   * Closes the pull request `number` without merging it. Closing a pull request
   * that is already closed is not an error. A non-blank `comment` is posted
   * first & if that fails the pull request must be left open.
   */
  abstract closePr(number: number, comment: string | null): MaybePromise<PullRequest>;

  /** Lists every open pull request whose head branch starts with `headBranchPrefix`. */
  abstract listOpenPrs(headBranchPrefix: string): MaybePromise<PullRequest[]>;

  /** Lists every closed pull request whose head branch is exactly one of `headBranches`. */
  abstract listClosedPrs(headBranches: string[]): MaybePromise<PullRequest[]>;

  /**
   * OPTIONAL: lists the branches starting with `headBranchPrefix` & how they
   * differ from the default branch. Unsupported unless overridden, in which case
   * the host inspects the branches with git instead.
   */
  inspectBranches(_headBranchPrefix: string): MaybePromise<RemoteBranches> {
    throw guestError(ErrorCode.Unsupported);
  }

  /** Set by `listen()`, the connection that host calls are sent over. */
  #connection: rpc.MessageConnection | undefined;

  /** Asks the host for its version. */
  protected async hostVersion(): Promise<string> {
    const version = await this.#hostCall("host.version");
    return parseHostResult("host.version", z.string(), version);
  }

  #hostCall(method: string): Promise<unknown> {
    if (!this.#connection) {
      throw new Error(`${method} can only be called once listen() has been called`);
    }
    return this.#connection.sendRequest(method);
  }

  /** Starts serving the host's requests, over stdio unless told otherwise. */
  listen(
    reader: rpc.MessageReader = new rpc.StreamMessageReader(process.stdin),
    writer: rpc.MessageWriter = new rpc.StreamMessageWriter(process.stdout),
  ): rpc.MessageConnection {
    // stdout is the protocol channel, so the banner goes to stderr.
    if (process.stdin.isTTY) {
      process.stderr.write(
        "doup platform plugin: this is a JSON-RPC 2.0 server, not an interactive program.\n" +
          "It is meant to be spawned by the doup host & speaks Content-Length framed messages over stdin/stdout.\n" +
          "Input that is not a valid message is silently ignored. Press Ctrl+C to exit.\n",
      );
    }

    const connection = rpc.createMessageConnection(reader, writer);

    const CreateParams = z.strictObject({ headBranch: z.string(), content: PullRequestContent });
    const UpdateParams = z.strictObject({ number: PullRequestNumber, content: PullRequestContent });
    const CloseParams = z.strictObject({ number: PullRequestNumber, comment: z.string().nullish() });
    const OpenParams = z.strictObject({ headBranchPrefix: z.string() });
    const ClosedParams = z.strictObject({ headBranches: z.array(z.string()) });

    this.#register(
      connection,
      "createPr",
      CreateParams,
      PullRequest,
      ({ headBranch, content }) => this.createPr(headBranch, content),
    );
    this.#register(
      connection,
      "updatePr",
      UpdateParams,
      PullRequest,
      ({ number, content }) => this.updatePr(number, content),
    );
    this.#register(
      connection,
      "closePr",
      CloseParams,
      PullRequest,
      ({ number, comment }) => this.closePr(number, comment ?? null),
    );
    this.#register(
      connection,
      "listOpenPrs",
      OpenParams,
      z.array(PullRequest),
      ({ headBranchPrefix }) => this.listOpenPrs(headBranchPrefix),
    );
    this.#register(
      connection,
      "listClosedPrs",
      ClosedParams,
      z.array(PullRequest),
      ({ headBranches }) => this.listClosedPrs(headBranches),
    );
    this.#register(
      connection,
      "inspectBranches",
      OpenParams,
      RemoteBranches,
      ({ headBranchPrefix }) => this.inspectBranches(headBranchPrefix),
    );

    // Malformed frames can't be answered over RPC, so report them on stderr.
    connection.onError(([error, message]) => {
      process.stderr.write(
        `doup plugin: protocol error: ${error.message}${
          message ? ` (while handling ${JSON.stringify(message)})` : ""
        }\n`,
      );
    });
    connection.onClose(() => {
      process.stderr.write("doup plugin: connection closed\n");
    });

    connection.listen();
    this.#connection = connection;
    return connection;
  }

  // Params are by-name, so the handler receives either no params (just the
  // cancellation token) or a single params object followed by the token.
  #register<P extends z.ZodType, R extends z.ZodType>(
    connection: rpc.MessageConnection,
    method: string,
    paramsSchema: P,
    resultSchema: R,
    fn: (params: z.infer<P>) => MaybePromise<z.input<R>>,
  ) {
    connection.onRequest(method, async (...args: unknown[]) => {
      const given = args.slice(0, -1);
      const raw = given.length === 0 ? {} : given.length === 1 ? given[0] : given;

      const params = paramsSchema.safeParse(raw);
      if (!params.success) {
        throw guestError(ErrorCode.InvalidInput, issues(params.error));
      }

      let result: unknown;
      try {
        result = await fn(params.data);
      } catch (e) {
        if (e instanceof rpc.ResponseError) throw e;
        throw guestError(ErrorCode.Other, [e instanceof Error ? e.message : String(e)]);
      }

      const parsed = resultSchema.safeParse(result);
      if (!parsed.success) {
        throw guestError(ErrorCode.Other, [`${method} returned an invalid result`, ...issues(parsed.error)]);
      }
      return parsed.data;
    });
  }
}

function issues(error: z.ZodError) {
  return error.issues.map((i) => `${i.path.join(".") || "<params>"}: ${i.message}`);
}

function parseHostResult<R extends z.ZodType>(method: string, schema: R, result: unknown): z.infer<R> {
  const parsed = schema.safeParse(result);
  if (!parsed.success) {
    throw guestError(ErrorCode.InvalidResponse, [`${method} returned an invalid result`, ...issues(parsed.error)]);
  }
  return parsed.data;
}
