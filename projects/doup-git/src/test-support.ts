import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

/** Makes a temp dir, removed when disposed of. */
export async function tempDir(prefix = "doup-git-test-"): Promise<AsyncDisposable & { path: string }> {
  const path = await mkdtemp(join(tmpdir(), prefix));
  return { path, [Symbol.asyncDispose]: () => rm(path, { recursive: true, force: true }) };
}

/** Runs `command`, failing with its output unless it succeeds, & returns its stdout. */
export async function exec(
  command: string[],
  options: { cwd?: string; env?: Record<string, string | undefined>; stdin?: Uint8Array } = {},
): Promise<string> {
  const child = Bun.spawn(command, {
    cwd: options.cwd,
    env: options.env === undefined ? undefined : { ...process.env, ...options.env },
    stdin: options.stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  if (code !== 0) throw new Error(`${command.join(" ")} exited ${code}: ${stderr}${stdout}`);
  return stdout;
}

/**
 * The `ssh-keygen` to test with. On Windows that is Windows' own OpenSSH, which doup runs `ssh` from, as the MSYS
 * build bundled with Git for Windows cannot reach the agent's named pipe.
 */
export const sshKeygen = process.platform === "win32"
  ? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "OpenSSH", "ssh-keygen.exe")
  : "ssh-keygen";

/** A fresh OpenSSH private key of `kind` (an `ssh-keygen -t` value), encrypted if `passphrase` is set. */
export async function generateSshKey(kind: string, passphrase = ""): Promise<string> {
  await using dir = await tempDir();
  const path = join(dir.path, "key");
  await exec([sshKeygen, "-q", "-t", kind, "-N", passphrase, "-C", "doup-test", "-f", path]);
  return await readFile(path, "utf8");
}

/** Runs `command` like `exec`, but returns its exit code & stdout rather than failing. */
export async function tryExec(
  command: string[],
  options: { cwd?: string; env?: Record<string, string | undefined> } = {},
): Promise<{ code: number; stdout: string }> {
  const child = Bun.spawn(command, {
    cwd: options.cwd,
    env: options.env === undefined ? undefined : { ...process.env, ...options.env },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "ignore",
  });
  const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
  return { code, stdout };
}

/**
 * A bare repository on disk to clone from, served over `file://` so `--depth` is honored.
 *
 * `main` has two commits (README is "two"); `feature` adds `feature.txt` on top.
 */
export class Fixture implements AsyncDisposable {
  readonly url: string;
  readonly #dir: string;

  private constructor(dir: string) {
    this.#dir = dir;
    this.url = fileUrl(join(dir, "origin.git"));
  }

  static async create(): Promise<Fixture> {
    const { path: root } = await tempDir("doup-git-fixture-");
    const fixture = new Fixture(root);
    try {
      await fixture.#populate();
    } catch (error) {
      await fixture[Symbol.asyncDispose]();
      throw error;
    }
    return fixture;
  }

  async #populate(): Promise<void> {
    const root = this.#dir;
    await writeFile(join(root, "gitconfig"), "");
    const src = join(root, "src");
    await mkdir(src);
    const git = (cwd: string, args: string[]) => this.#git(cwd, args);
    await git(src, ["init", "-q", "-b", "main"]);
    await writeFile(join(src, "README"), "one\n");
    await git(src, ["add", "."]);
    await git(src, ["commit", "-q", "-m", "one"]);
    await writeFile(join(src, "README"), "two\n");
    await git(src, ["commit", "-q", "-am", "two"]);
    await git(src, ["checkout", "-q", "-b", "feature"]);
    await writeFile(join(src, "feature.txt"), "feature\n");
    await git(src, ["add", "."]);
    await git(src, ["commit", "-q", "-m", "feature"]);
    await git(src, ["checkout", "-q", "main"]);
    await git(root, ["clone", "-q", "--bare", "src", "origin.git"]);
    await git(root, ["--git-dir=origin.git", "config", "uploadpack.allowFilter", "true"]);
  }

  path(name: string): string {
    return join(this.#dir, name);
  }

  /** Creates `branch` on the remote, pointing at `main`. */
  async addBranch(branch: string): Promise<void> {
    await this.#git(this.#dir, [`--git-dir=${this.path("origin.git")}`, "branch", branch, "main"]);
  }

  /** Commits on top of `branch` on the remote as `author`, creating `branch` from `main` if needed. */
  async commit(branch: string, author: string, message: string): Promise<void> {
    await this.#inSrc(branch, author, ["commit", "-q", "--allow-empty", "-m", message]);
  }

  /** Merges `main` into `branch` on the remote as `author`. */
  async mergeMainInto(branch: string, author: string): Promise<void> {
    await this.#inSrc(branch, author, ["merge", "-q", "--no-ff", "--no-edit", "main"]);
  }

  /** The full id `branch` points at on the remote, `null` when it does not exist. */
  async tip(branch: string): Promise<string | null> {
    const { code, stdout } = await tryExec(
      ["git", `--git-dir=${this.path("origin.git")}`, "rev-parse", "-q", "--verify", `refs/heads/${branch}`],
      { env: this.#env() },
    );
    return code === 0 ? stdout.trim() : null;
  }

  /** `git show -s --format=<format> <rev>` on the remote. */
  async show(rev: string, format: string): Promise<string> {
    return await this.#remoteGit(["show", "-s", `--format=${format}`, rev]);
  }

  /** Every file in `rev`'s tree on the remote, with its contents. */
  async files(rev: string): Promise<[string, string][]> {
    const names = (await this.#remoteGit(["ls-tree", "-r", "--name-only", rev])).split("\n").filter(Boolean);
    return await Promise.all(
      names.map(async (name) =>
        [name, await this.#remoteGit(["cat-file", "blob", `${rev}:${name}`])] as [string, string]
      ),
    );
  }

  async [Symbol.asyncDispose](): Promise<void> {
    await rm(this.#dir, { recursive: true, force: true });
  }

  /** Isolates git from the developer's config (e.g. commit signing). */
  #env(email = "doup@example.com"): Record<string, string> {
    return {
      GIT_CONFIG_GLOBAL: this.path("gitconfig"),
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "doup",
      GIT_AUTHOR_EMAIL: email,
      GIT_COMMITTER_NAME: "doup",
      GIT_COMMITTER_EMAIL: "doup@example.com",
    };
  }

  async #git(cwd: string, args: string[], email?: string): Promise<string> {
    return await exec(["git", ...args], { cwd, env: this.#env(email) });
  }

  async #remoteGit(args: string[]): Promise<string> {
    return await this.#git(this.#dir, [`--git-dir=${this.path("origin.git")}`, ...args]);
  }

  /** Runs `args` in the source repo on `branch`, then pushes it to the remote. */
  async #inSrc(branch: string, author: string, args: string[]): Promise<void> {
    const src = this.path("src");
    const origin = this.path("origin.git");
    const start = `refs/heads/${branch}`;
    await this.#git(src, ["checkout", "-q", "--detach"]);
    await this.#git(src, ["fetch", "-q", "--prune", origin, "+refs/heads/*:refs/heads/*"]);
    const exists = (await tryExec(["git", "rev-parse", "-q", "--verify", start], { cwd: src, env: this.#env() }))
      .code === 0;
    await this.#git(src, ["checkout", "-q", "-B", branch, exists ? start : "refs/heads/main"]);
    await this.#git(src, args, author);
    await this.#git(src, ["push", "-q", origin, `+${branch}:${branch}`]);
  }
}

export function fileUrl(path: string): string {
  return pathToFileURL(path).href;
}

/** The branch a clone has checked out, read straight from `.git/HEAD`. */
export async function headBranch(repo: string): Promise<string> {
  return (await readFile(join(repo, ".git", "HEAD"), "utf8")).trim().replace(/^ref: refs\/heads\//, "");
}

export async function commitCount(repo: string): Promise<number> {
  return Number((await exec(["git", "rev-list", "--count", "HEAD"], { cwd: repo })).trim());
}

/** The worktrees registered in the clone at `repo`, its own included. */
export async function worktreeCount(repo: string): Promise<number> {
  const stdout = await exec(["git", "worktree", "list", "--porcelain"], { cwd: repo });
  return stdout.split("\n").filter((line) => line.startsWith("worktree ")).length;
}

/** The branch checked out in a working tree, which may be a linked worktree. */
export async function checkedOut(path: string): Promise<string> {
  return (await exec(["git", "symbolic-ref", "--short", "HEAD"], { cwd: path })).trim();
}
