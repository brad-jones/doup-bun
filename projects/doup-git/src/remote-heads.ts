/** What `origin` says about its default branch and, optionally, one other branch. */
export interface RemoteTips {
  /** The short name of the branch `origin`'s `HEAD` points at. */
  readonly defaultBranch: string;
  /** The full hex id of the commit at the tip of the default branch. */
  readonly defaultTip: string;
  /** The full hex id of the commit at the tip of the requested branch, `null` when it does not exist. */
  readonly branchTip: string | null;
}

/** What `origin` says about its default branch and every one of its branches, all from one request. */
export class RemoteHeads {
  /** The short name of the branch `origin`'s `HEAD` points at. */
  readonly defaultBranch: string;
  /** The full hex id of the commit at the tip of the default branch. */
  readonly defaultTip: string;
  /** The full hex id of the commit at the tip of every branch, by short name, sorted, the default branch included. */
  readonly branchTips: ReadonlyMap<string, string>;

  constructor(defaultBranch: string, defaultTip: string, branchTips: Iterable<[string, string]>) {
    this.defaultBranch = defaultBranch;
    this.defaultTip = defaultTip;
    this.branchTips = new Map([...branchTips].sort(([a], [b]) => compare(a, b)));
  }

  /** The short names of every branch on `origin`, sorted. */
  branches(): string[] {
    return [...this.branchTips.keys()];
  }

  /** These heads narrowed down to the default branch & `branch`. */
  tips(branch?: string): RemoteTips {
    return {
      defaultBranch: this.defaultBranch,
      defaultTip: this.defaultTip,
      branchTip: (branch === undefined ? undefined : this.branchTips.get(branch)) ?? null,
    };
  }
}

/** Orders strings by code point, as git (& Rust) order ref names by their bytes. */
export function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Reads branch names from `git ls-remote --heads` lines, `<oid>\trefs/heads/<name>`. */
export function parseLsRemote(stdout: string): string[] {
  return stdout.split("\n").flatMap((line) => {
    const name = line.split("\t")[1]?.trimEnd();
    return name?.startsWith("refs/heads/") ? [name.slice("refs/heads/".length)] : [];
  });
}

/**
 * Reads `git ls-remote --symref origin HEAD <branch patterns>...` output, `undefined` when `HEAD` does
 * not point at a branch with a commit.
 */
export function parseRemoteHeads(stdout: string): RemoteHeads | undefined {
  let defaultBranch: string | undefined;
  let defaultTip: string | undefined;
  const branchTips: [string, string][] = [];
  for (const line of stdout.split("\n")) {
    const tab = line.indexOf("\t");
    if (tab === -1) continue;
    const value = line.slice(0, tab);
    const name = line.slice(tab + 1).trimEnd();
    if (value.startsWith("ref: ")) {
      const target = value.slice("ref: ".length);
      if (name === "HEAD" && target.startsWith("refs/heads/")) defaultBranch = target.slice("refs/heads/".length);
    } else if (name === "HEAD") {
      defaultTip = value;
    } else if (name.startsWith("refs/heads/")) {
      branchTips.push([name.slice("refs/heads/".length), value]);
    }
  }
  if (defaultBranch === undefined || defaultTip === undefined) return undefined;
  return new RemoteHeads(defaultBranch, defaultTip, branchTips);
}
