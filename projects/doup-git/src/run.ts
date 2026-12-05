import { GitError } from "./errors.ts";

/** One run of the `git` executable. */
export interface Invocation {
  args: string[];
  /** Added to this process's environment; secrets only ever go here, never in `args` that `ps` can show. */
  env?: Record<string, string>;
  cwd?: string;
  stdin?: Uint8Array;
}

/** Reads a failed run's stderr for a specific `GitError`, or `undefined` to fail with `commandFailed`. */
export type Classify = (stderr: string) => GitError | undefined;

/** Runs git and returns its stdout, turning a failure into the error `classify` reads from stderr. */
export async function run(invocation: Invocation, classify: Classify = () => undefined): Promise<Uint8Array> {
  let child;
  try {
    child = Bun.spawn(["git", ...invocation.args], {
      cwd: invocation.cwd,
      env: { ...process.env, ...invocation.env },
      // Fed while stdout is read, so neither pipe can fill up and block git.
      stdin: invocation.stdin ?? "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
  } catch (error) {
    if (Bun.which("git") === null) throw new GitError({ kind: "gitNotInstalled" }, { cause: error });
    throw GitError.from(error);
  }

  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(child.stdout).bytes(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (exitCode === 0) return stdout;
  throw classify(stderr) ?? new GitError({ kind: "commandFailed", exitCode: child.exitCode, stderr: stderr.trim() });
}

/** Runs git like `run`, returning its stdout as text without the trailing newline. */
export async function runText(invocation: Invocation, classify?: Classify): Promise<string> {
  return new TextDecoder().decode(await run(invocation, classify)).replace(/[\r\n]+$/, "");
}

/** Whether `error` is git exiting with `code`, without `classify` having recognised why. */
export function exitedWith(error: unknown, code: number): boolean {
  return error instanceof GitError && error.is("commandFailed") && error.detail.exitCode === code;
}
