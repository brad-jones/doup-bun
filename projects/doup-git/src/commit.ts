import { GitError } from "./errors.ts";

const decoder = new TextDecoder();

/**
 * A commit read from a clone, as returned by `ClonedRepo.branchCommits`.
 *
 * It is parsed from the raw commit object, so `isMerge` reflects the parents the commit really has,
 * even when it sits on a shallow boundary and its parents were never fetched.
 */
export class GitCommit {
  /** The commit's full hex object id. */
  readonly id: string;
  /** The author's name, like `git show -s --format=%an`. */
  readonly authorName: string;
  /** The author's email address, like `git show -s --format=%ae`. */
  readonly authorEmail: string;
  /** The full commit message (subject and body) exactly as stored, like `git show -s --format=%B`. */
  readonly message: string;
  /**
   * The full hex ids of the commit's parents, in order, like `git show -s --format=%P`.
   *
   * Read from the commit object itself, so they are listed even when they were never fetched.
   */
  readonly parents: readonly string[];

  private constructor(id: string, authorName: string, authorEmail: string, message: string, parents: string[]) {
    this.id = id;
    this.authorName = authorName;
    this.authorEmail = authorEmail;
    this.message = message;
    this.parents = parents;
  }

  /** Whether the commit has more than one parent. */
  get isMerge(): boolean {
    return this.parents.length > 1;
  }

  /**
   * Parses the raw bytes of commit object `id`: its headers, a blank line, then its message.
   *
   * Non UTF-8 text (e.g. a commit with an `encoding` header) is converted lossily.
   */
  static parse(id: string, raw: Uint8Array): GitCommit {
    const end = indexOfBlankLine(raw);
    const headers = end === -1 ? raw : raw.subarray(0, end);
    const message = end === -1 ? "" : decoder.decode(raw.subarray(end + 2));

    const parents: string[] = [];
    let author: string | undefined;
    // Continuation lines of multi-line headers (e.g. `gpgsig`) start with a space, so never match.
    for (const line of decoder.decode(headers).split("\n")) {
      if (line.startsWith("parent ")) parents.push(line.slice("parent ".length).trim());
      else if (line.startsWith("author ")) author ??= line.slice("author ".length);
    }

    const ident = author === undefined ? undefined : splitIdent(author);
    if (ident === undefined) throw new GitError({ kind: "invalidCommit", id });
    return new GitCommit(id, ident.name, ident.email, message, parents);
  }
}

function indexOfBlankLine(raw: Uint8Array): number {
  for (let i = 0; i + 1 < raw.length; i++) {
    if (raw[i] === 0x0a && raw[i + 1] === 0x0a) return i;
  }
  return -1;
}

/**
 * Splits an ident, `Name <email> <timestamp> <tz>`, into its name and email the way git does: the
 * email runs from the first `<` to the next `>`.
 */
function splitIdent(ident: string): { name: string; email: string } | undefined {
  const open = ident.indexOf("<");
  if (open === -1) return undefined;
  const close = ident.indexOf(">", open);
  if (close === -1) return undefined;
  return { name: ident.slice(0, open).trim(), email: ident.slice(open + 1, close) };
}

/** Reads `git cat-file --batch` output: per object, `<id> <type> <size>\n<content>\n`. */
export function parseCatFileBatch(stdout: Uint8Array): GitCommit[] {
  const commits: GitCommit[] = [];
  let rest = stdout;
  while (rest.length > 0) {
    let headerEnd = rest.indexOf(0x0a);
    if (headerEnd === -1) headerEnd = rest.length;
    const [id = "", kind, size] = decoder.decode(rest.subarray(0, headerEnd)).split(" ");
    const invalid = () => new GitError({ kind: "invalidCommit", id });
    const length = size !== undefined && /^\d+$/.test(size) ? Number(size) : Number.NaN;
    if (kind !== "commit" || !Number.isSafeInteger(length)) throw invalid();
    const start = headerEnd + 1;
    if (start + length > rest.length) throw invalid();
    commits.push(GitCommit.parse(id, rest.subarray(start, start + length)));
    rest = rest.subarray(Math.min(start + length + 1, rest.length));
  }
  return commits;
}
