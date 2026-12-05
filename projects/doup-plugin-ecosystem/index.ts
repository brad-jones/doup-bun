import * as rpc from "vscode-jsonrpc/node";
import { z } from "zod";

export const Occurrence = z.strictObject({
  manifestPath: z.string(),
  lockPath: z.string().nullable(),
  currentVersion: z.string(),
  lockedVersion: z.string().nullable(),
});

export const Dependency = z.strictObject({
  name: z.string(),
  registry: z.string().nullable(),
  occurrences: z.array(Occurrence),
  currentVersion: z.string(),
});

export const Versions = z.strictObject({
  next: z.string(),
  latest: z.string().nullable(),
});

export const ReleaseNote = z.strictObject({
  version: z.string(),
  url: z.string(),
  body: z.string(),
});

export type Occurrence = z.infer<typeof Occurrence>;
export type Dependency = z.infer<typeof Dependency>;
export type Versions = z.infer<typeof Versions>;
export type ReleaseNote = z.infer<typeof ReleaseNote>;

export const RunRequest = z.strictObject({
  image: z.string(),
  entrypoint: z.string().nullable(),
  command: z.array(z.string()),
  env: z.array(z.tuple([z.string(), z.string()])),
  workingDir: z.string().nullable(),
});

export const RunOutput = z.strictObject({
  stdout: z.string(),
  stderr: z.string(),
});

export const RunExit = z.strictObject({
  code: z.number().int().nullable(),
  stdout: z.string(),
  stderr: z.string(),
});

export type RunRequest = z.infer<typeof RunRequest>;
export type RunOutput = z.infer<typeof RunOutput>;
export type RunExit = z.infer<typeof RunExit>;

/** The errors that `host.run` fails with, see `RunExit` for the data of `Exited`. */
export const HostErrorCode = {
  NotPermitted: -32020,
  InvalidRequest: -32021,
  Runtime: -32022,
  Exited: -32023,
} as const;

export const ErrorCode = {
  Other: -32000,
  InvalidConfig: -32001,
  InvalidInput: -32002,
  InvalidWorkspace: -32003,
  NotFound: -32004,
  Http: -32005,
  InvalidResponse: -32006,
  Io: -32007,
  Container: -32008,
} as const;

export const ErrorMessage: Record<number, string> = {
  [ErrorCode.Other]: "other",
  [ErrorCode.InvalidConfig]: "invalidConfig",
  [ErrorCode.InvalidInput]: "invalidInput",
  [ErrorCode.InvalidWorkspace]: "invalidWorkspace",
  [ErrorCode.NotFound]: "notFound",
  [ErrorCode.Http]: "http",
  [ErrorCode.InvalidResponse]: "invalidResponse",
  [ErrorCode.Io]: "io",
  [ErrorCode.Container]: "container",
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
 * The JSON-RPC interface of an ecosystem plugin, see `../openrpc.json`.
 *
 * A plugin author only needs to extend this class, implement the four abstract
 * methods & call `listen()`. All input is validated with zod before it reaches
 * a method & every result is validated before it is sent back to the host.
 * Throw `guestError(...)` to fail a call with one of the documented errors, any
 * other thrown error is reported as `other`.
 */
export abstract class EcosystemPlugin {
  /** Discovers the dependencies in the current workspace. */
  abstract discoverDeps(): MaybePromise<Dependency[]>;

  /** Looks up the newer versions of a dependency, null when it is up to date. */
  abstract lookupVersions(dependency: Dependency): MaybePromise<Versions | null>;

  /** Downloads the release notes of every version up to & including `to`. */
  abstract fetchReleaseNotes(dependency: Dependency, to: string): MaybePromise<ReleaseNote[]>;

  /** Updates every occurrence of the dependency in the workspace to `to`. */
  abstract applyUpdates(dependency: Dependency, to: string): MaybePromise<void>;

  /** Set by `listen()`, the connection that host calls are sent over. */
  #connection: rpc.MessageConnection | undefined;

  /** Asks the host for its version. */
  protected async hostVersion(): Promise<string> {
    const version = await this.#hostCall("host.version");
    return parseHostResult("host.version", z.string(), version);
  }

  /**
   * Runs a short lived container, managed by the host, to completion & returns
   * its output.
   *
   * Only `applyUpdates` is permitted to call this, every other method gets a
   * `HostErrorCode.NotPermitted` error.
   *
   * The container is on the plugin's network, so it reaches no further than the
   * plugin can, through the same proxy. Pass on the placeholders of the secrets
   * it needs & any tool specific variables, eg: `CARGO_HTTP_CAINFO` pointing at
   * `/etc/doup/ca.pem`, in `request.env`.
   *
   * The request is validated before it is sent. The host's errors are thrown as
   * `rpc.ResponseError`s with one of the `HostErrorCode` codes, for
   * `HostErrorCode.Exited` the `data` is a `RunExit`. Let them propagate to fail
   * the plugin's own call with that error, or catch them to handle them.
   */
  protected async hostRun(request: RunRequest): Promise<RunOutput> {
    const params = RunRequest.safeParse(request);
    if (!params.success) {
      throw guestError(ErrorCode.InvalidInput, issues(params.error));
    }
    const output = await this.#hostCall("host.run", { request: params.data });
    return parseHostResult("host.run", RunOutput, output);
  }

  #hostCall(method: string, params?: object): Promise<unknown> {
    if (!this.#connection) {
      throw new Error(`${method} can only be called once listen() has been called`);
    }
    return params === undefined ? this.#connection.sendRequest(method) : this.#connection.sendRequest(method, params);
  }

  /** Starts serving the host's requests, over stdio unless told otherwise. */
  listen(
    reader: rpc.MessageReader = new rpc.StreamMessageReader(process.stdin),
    writer: rpc.MessageWriter = new rpc.StreamMessageWriter(process.stdout),
  ): rpc.MessageConnection {
    // stdout is the protocol channel, so the banner goes to stderr.
    if (process.stdin.isTTY) {
      process.stderr.write(
        "doup ecosystem plugin: this is a JSON-RPC 2.0 server, not an interactive program.\n" +
          "It is meant to be spawned by the doup host & speaks Content-Length framed messages over stdin/stdout.\n" +
          "Input that is not a valid message is silently ignored. Press Ctrl+C to exit.\n",
      );
    }

    const connection = rpc.createMessageConnection(reader, writer);

    const NoParams = z.strictObject({});
    const DependencyParams = z.strictObject({ dependency: Dependency });
    const TargetParams = z.strictObject({ dependency: Dependency, to: z.string() });

    this.#register(connection, "discoverDeps", NoParams, z.array(Dependency), () => this.discoverDeps());
    this.#register(
      connection,
      "lookupVersions",
      DependencyParams,
      Versions.nullable(),
      ({ dependency }) => this.lookupVersions(dependency),
    );
    this.#register(
      connection,
      "fetchReleaseNotes",
      TargetParams,
      z.array(ReleaseNote),
      ({ dependency, to }) => this.fetchReleaseNotes(dependency, to),
    );
    this.#register(
      connection,
      "applyUpdates",
      TargetParams,
      z.null(),
      async ({ dependency, to }) => {
        await this.applyUpdates(dependency, to);
        return null;
      },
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
