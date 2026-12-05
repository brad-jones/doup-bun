import * as rpc from "vscode-jsonrpc/node";
import type { z } from "zod";
import pkg from "../package.json" with { type: "json" };
import { ErrorCode, issues, PluginError } from "./errors.ts";

/**
 * The connection to a single plugin, shared by both kinds of client.
 *
 * It serves only the `host.*` methods common to every plugin, ie: `host.version`.
 * A client that exposes more, eg: `host.run`, registers them itself with `handle`.
 */
export abstract class PluginClient implements AsyncDisposable {
  readonly #connection: rpc.MessageConnection;
  readonly #onDispose: (() => Promise<void>) | undefined;
  #disposed: Promise<void> | undefined;

  constructor(reader: rpc.MessageReader, writer: rpc.MessageWriter, onDispose?: () => Promise<void>) {
    this.#onDispose = onDispose;
    this.#connection = rpc.createMessageConnection(reader, writer);

    this.#connection.onRequest("host.version", () => pkg.version);

    // Fail any pending calls rather than leave them hanging when the plugin goes away.
    this.#connection.onClose(() => void this.dispose());
    this.#connection.onError(([error]) => {
      process.stderr.write(`doup: protocol error talking to plugin: ${error.message}\n`);
    });
    this.#connection.listen();
  }

  /**
   * Serves a method that the plugin may call on the host. Must be called from
   * the subclass constructor, before any message from the plugin is read.
   */
  protected handle(method: string, handler: (params: unknown) => unknown): void {
    this.#connection.onRequest(method, (params: unknown) => handler(params));
  }

  /** Validates `value` against `schema`, failing with `InvalidInput` before anything is sent. */
  protected input<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
    const parsed = schema.safeParse(value);
    if (!parsed.success) throw new PluginError(ErrorCode.InvalidInput, issues(parsed.error));
    return parsed.data;
  }

  /** Calls `method` with by-name `params` & validates the result against `schema`. */
  protected async call<S extends z.ZodType>(
    method: string,
    params: object | undefined,
    schema: S,
  ): Promise<z.output<S>> {
    let result: unknown;
    try {
      result = params === undefined
        ? await this.#connection.sendRequest(method)
        : await this.#connection.sendRequest(method, params);
    } catch (e) {
      throw PluginError.from(e);
    }

    const parsed = schema.safeParse(result);
    if (!parsed.success) {
      throw new PluginError(ErrorCode.InvalidResponse, [
        `${method} returned an invalid result`,
        ...issues(parsed.error),
      ]);
    }
    return parsed.data;
  }

  /** Closes the connection & stops the plugin, safe to call more than once. */
  dispose(): Promise<void> {
    this.#disposed ??= (async () => {
      this.#connection.dispose();
      await this.#onDispose?.();
    })();
    return this.#disposed;
  }

  [Symbol.asyncDispose](): Promise<void> {
    return this.dispose();
  }
}
