import { ErrorCode as EcosystemErrorCode, ErrorMessage as EcosystemErrorMessage } from "@doup/plugin-ecosystem";
import { ErrorCode as PlatformErrorCode, ErrorMessage as PlatformErrorMessage } from "@doup/plugin-platform";
import { ErrorCode as ProxyErrorCode, ErrorMessage as ProxyErrorMessage } from "@doup/proxy";
import * as rpc from "vscode-jsonrpc/node";
import type { z } from "zod";

/** Every error code a plugin, or the proxy plugins reach the network through, may fail a call with. */
export const ErrorCode = { ...EcosystemErrorCode, ...PlatformErrorCode, ...ProxyErrorCode } as const;

const ErrorKind: Record<number, string> = { ...EcosystemErrorMessage, ...PlatformErrorMessage, ...ProxyErrorMessage };

/**
 * The error thrown by every client method when a call fails.
 *
 * `code` is one of the `ErrorCode`s & `kind` its name from the specs (eg:
 * `notFound`), `causes` are the underlying causes reported by the plugin,
 * outermost first.
 */
export class PluginError extends Error {
  readonly code: number;
  readonly kind: string;
  readonly causes: string[];

  constructor(code: number, causes: string[] = [], options?: ErrorOptions) {
    const kind = ErrorKind[code] ?? "unknown";
    super([kind, ...causes].join(": "), options);
    this.name = "PluginError";
    this.code = code;
    this.kind = kind;
    this.causes = causes;
  }

  /** Normalises anything thrown while making a call into a `PluginError`. */
  static from(error: unknown): PluginError {
    if (error instanceof PluginError) return error;
    if (error instanceof rpc.ResponseError) {
      const data = error.data as { causes?: unknown } | null | undefined;
      const causes = Array.isArray(data?.causes) ? data.causes.map(String) : [];
      return new PluginError(error.code, causes.length > 0 ? causes : [error.message], { cause: error });
    }
    return new PluginError(ErrorCode.Other, [error instanceof Error ? error.message : String(error)], {
      cause: error,
    });
  }
}

export function issues(error: z.ZodError) {
  return error.issues.map((i) => `${i.path.join(".") || "<params>"}: ${i.message}`);
}
