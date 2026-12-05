import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { ConfigError } from "./errors.ts";

/** A temp dir, removed again when disposed. */
export async function tempDir(): Promise<
  AsyncDisposable & { path: string; write(name: string, text: string): Promise<string> }
> {
  const path = await mkdtemp(join(tmpdir(), "doup-config-test-"));
  return {
    path,
    async write(name, text) {
      const file = join(path, name);
      await mkdir(dirname(file), { recursive: true });
      await writeFile(file, text);
      return file;
    },
    [Symbol.asyncDispose]: () => rm(path, { recursive: true, force: true }),
  };
}

/** The `ConfigError` that `f` fails with. */
export async function caught(f: () => unknown): Promise<ConfigError> {
  try {
    await f();
  } catch (e) {
    if (e instanceof ConfigError) return e;
    throw e;
  }
  throw new Error("did not throw");
}

/** The cause of a `file` error. */
export function fileCause(error: ConfigError): ConfigError {
  if (!error.is("file") || !(error.cause instanceof ConfigError)) throw error;
  return error.cause;
}

export const noVars = { lookup: () => undefined, allow: () => true };

export const varsOf = (values: Record<string, string>) => ({
  lookup: (name: string) => values[name],
  allow: () => true,
});

export const json = (value: unknown) => JSON.stringify(value);
