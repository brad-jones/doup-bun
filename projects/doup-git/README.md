# @doup/git

The Git operations doup needs, behind one interface. The rest of the workspace depends on this package and never on Git
itself.

It runs the real `git` executable (plus `ssh` for SSH remotes) found on `PATH`, via `Bun.spawn`.
[isomorphic-git](https://isomorphic-git.org/) can't do what's needed: it has no SSH or `file://` transports, no
worktrees, no `--force-with-lease` and no `--filter=blob:none` partial fetches.

This is a port of the Rust `doup-git` crate's `GitCli` backend. There is only one backend, so there is no strategy
pattern.

## Usage

```ts
import { Git } from "@doup/git";

const repo = await new Git().cloneRepo({
  url: "https://github.com/owner/repo.git",
  destination: "repo",
  branch: "main",
  depth: 1,
  auth: { kind: "https", user: "x-access-token", pass: token },
});
const branches = await repo.listRemoteBranches(); // like `git ls-remote --heads origin`
const main = await repo.defaultBranch(); // the branch origin's HEAD points at, e.g. "main"
const commits = await repo.branchCommits("doup/foo"); // like `git log origin/HEAD..origin/doup/foo`
const authors = await repo.branchAuthors("doup/foo"); // their `%ae`, sorted and deduplicated
const behind = await repo.branchIsBehind("doup/foo"); // true when it lacks the default branch's tip
const status = await repo.branchStatus("doup/foo"); // { authors, isBehind } together, fetching only once
const heads = await repo.remoteHeads(); // the default branch & every branch's tip, in one `ls-remote`
await repo.branchStatusAt("doup/foo", heads); // as above, reusing the tips in `heads`
await repo.branchStatusIsolated("doup/foo", heads); // as above, in a throwaway repo, concurrently
await repo.deleteRemoteBranch("doup/old"); // like `git push --force-with-lease origin :doup/old`
await repo.deleteRemoteBranchAt("doup/old", vettedTip); // as above, with the lease given

await using worktree = await repo.worktreeAdd("doup/foo"); // like `git worktree add -B doup/foo <tmp> HEAD`
// or `repo.worktreeAddAt("doup/foo", vettedTip)`, with the lease given
await Bun.write(`${worktree.path}/bun.lock`, lockfile);
const id = await worktree.commit("chore(doup): update foo"); // `git add --all && git commit`
await worktree.push(); // or `pushForce()`, a `--force-with-lease`
await worktree.remove(); // or let `await using` dispose of it
```

Every operation is async and fails with a `GitError`. Narrow it on `kind`, then read the rest from `detail`:

```ts
try {
  await worktree.push();
} catch (error) {
  if (error instanceof GitError && error.is("pushRejected")) console.log(error.detail.reason);
  else throw error;
}
```

`new Git().discoverLocal(dir)` finds a repo that's already checked out instead, like `git -C <dir> rev-parse
--show-toplevel`. It returns a `LocalRepo` with its working tree's `root` and the URL of its `origin` remote, and
changes nothing.

- It works from a subdir or a linked worktree.
- It fails with `notARepo` outside a working tree (bare repos included), and with `noOrigin` when there's no `origin`
  remote.
- A relative local-path origin (e.g. `../origin.git`) is made absolute against the root, so it can be cloned from
  anywhere.

`ClonedRepo` keeps the clone's `Auth` in memory, never on disk, so later operations reach `origin` with the same
credentials. Inspecting a `ClonedRepo` or `LocalRepo` (`console.log`, `Bun.inspect`, `JSON.stringify`) redacts both the
credentials and any password in its URL.

### A branch's own commits

`branchFetch`, `branchCommits`, `branchAuthors`, `branchIsBehind` and `branchStatus` deal with the commits a branch has
on top of `origin`'s default branch. They work whatever state the clone is in: shallow, single-branch, or with the
branch created or force-pushed since cloning.

- `branchFetch` fetches only those commits, without file contents: `git fetch --filter=blob:none
  --shallow-exclude=refs/heads/<default> origin +refs/heads/<branch>:refs/remotes/origin/<branch>`. This makes the clone
  a partial clone (`remote.origin.promisor`).
- `branchCommits` lists them newest first as `GitCommit`s (`id`, `authorName`, `authorEmail`, `message`, `parents`,
  `isMerge`). They are read from the raw commit objects, because `git log` hides the parents of a commit on a shallow
  boundary, which would get `parents` and `isMerge` wrong.
- A branch whose tip is the default branch's tip (including the default branch itself) has no commits: nothing is
  fetched and `branchCommits` is empty.
- A branch strictly behind the default branch (e.g. merged) fails with `noUniqueCommits`. The server refuses a
  shallow-exclude fetch that would send nothing, and over smart HTTP (e.g. GitHub) the refusal is too vague to tell
  apart from other failures, so it is not turned into an empty list.
- **Merges stop the walk.** Shallow boundaries are per commit, so a merge of the default branch into the branch is a
  boundary, and the commits behind it are not fetched or listed. The merge itself is listed with `isMerge` set, so a
  caller can treat any merge as "the list may be incomplete".
- `branchIsBehind` is `false` when the branch's tip is the default branch's tip, or when one of its own commits has the
  default branch's tip as a parent (built on top of it, or merged it in). Otherwise it is `true`, including for a branch
  strictly behind the default branch, rather than failing with `noUniqueCommits`.
- `branchStatus` returns a `BranchStatus` with both `authors` and `isBehind` from a single fetch. Like `branchIsBehind`,
  it never fails with `noUniqueCommits`: such a branch has no authors and is behind.
- Each of these asks `origin` for the branch's tip before fetching. To inspect many branches, list every tip once with
  `remoteHeads` and pass it to `branchStatusAt`, which only fetches. That halves the round trips to `origin`.
- `branchStatusIsolated` is `branchStatusAt`, but it fetches into a throwaway repository instead of the clone. The
  throwaway repo is created with the clone's object format, URL and credentials, then deleted. Because it never touches
  the clone, it can run alongside anything else, including other calls to it, so many branches can be inspected at once.
  It doesn't leave a tracking ref behind to lease a later deletion, so pass the listed tip to `deleteRemoteBranchAt`.

### Worktrees

`worktreeAdd(branch)` checks `branch` out in a linked worktree in its own temp dir. The clone's own working tree is
never touched, and each update starts clean. The branch is created, or reset if the clone already has it, at the clone's
`HEAD` (the default branch for a plain clone). It works from a shallow clone.

- `commit(message)` stages every change (`git add --all`) and commits it, returning the new commit's id. It fails with
  `nothingToCommit` when nothing changed.
- `push()` pushes the branch to the same name on `origin`, creating it if needed. It never overwrites: a
  non-fast-forward fails with `pushRejected`.
- `pushForce()` overwrites the branch with `--force-with-lease`. The lease starts as `origin`'s tip of the branch when
  the worktree was added (or the fact that it didn't exist then), and then becomes whatever this worktree last pushed.
  So a branch someone else pushed to or created in the meantime is never overwritten; that fails with `staleLease`.
- `worktreeAddAt(branch, lease)` takes the lease instead of asking `origin`, e.g. the tip the branch was vetted at, so a
  branch someone pushed to since it was vetted is never overwritten either.
- `remove()` is `git worktree remove --force`. Disposing of a `Worktree` (`await using`) without calling it does the
  same on disk: it deletes the worktree's `.git/worktrees/<id>` admin dir and then the worktree, so the branch can be
  checked out again.

Commits are made as the clone's `Identity` for both author and committer. You set it with the `identity` clone option;
it defaults to `Identity.default`, `doup[bot] <doup[bot]@users.noreply.github.com>`. Commits are never signed, and no
hooks run at any step: `core.hooksPath` points at an empty dir, so neither the user's hooks (e.g. a global hooks path)
nor the clone's run.

### Deleting branches

`deleteRemoteBranch(branch)` deletes `branch` on `origin` with a lease, so a branch someone pushed to since doup last
looked at it is never deleted.

- The lease is the tip last fetched into `refs/remotes/origin/<branch>`, e.g. by `branchAuthors` when vetting the
  branch. A branch that was never fetched is leased at the tip `origin` has just before deleting it.
- A branch that moved since fails with `staleLease` and is left alone.
- A branch that doesn't exist on `origin`, or that someone else deletes meanwhile, is not an error.
- `origin`'s default branch is never deleted; that fails with `deleteDefaultBranch`.
- The clone's `refs/remotes/origin/<branch>` is deleted too, if it has one. Push only prunes it when the fetch refspec
  covers it, and a `depth` (so single-branch) clone's refspec does not. Without one, the clone is not written to.
- `pre-push` hooks never run.

`deleteRemoteBranchAt(branch, lease)` takes the lease instead, e.g. the tip the branch was vetted at, so it only reaches
`origin` to push the deletion. It doesn't look up `origin`'s default branch to refuse it (most remotes refuse to delete
it themselves), but is otherwise the same.

### Update branch names

`updateBranch(plugin, dependency, latest)` names the branch a dependency update is pushed to. It is always a valid
branch name of the form `doup/<plugin>/<next|latest>/<dependency>-<hash>`, and always starts with `DOUP_BRANCH_PREFIX`.

- `plugin` is the plugin's short, version-independent name, e.g. `cargo`.
- `<hash>` is a short SHA-256 of the dependency's identity: the plugin, and the dependency's name and registry. It alone
  keeps distinct dependencies on distinct branches.
- `<plugin>` and `<dependency>` are just for humans. They are sanitised with Git's own rules (ported from
  `gix-validate`), and `/` is replaced. So every branch sits at the same depth, and one can never be the "directory" of
  another, which Git refuses.

```ts
updateBranch("cargo", dependency, false); // e.g. "doup/cargo/next/serde-4ef397e7"
```

## Authentication

`Auth` mirrors the bot config's `DoupBotRepoAuth`:

- `{ kind: "https", user, pass }`: a basic auth `extraheader` is sent through `GIT_CONFIG_*` environment variables,
  never in args, scoped to the remote's own origin.
- `{ kind: "ssh", key }`: the key is held by an ssh-agent served from doup's own process (`src/ssh-agent`, hand-rolled
  on `node:crypto` and `node:net`), so it never touches disk.
  - Only the public key and the agent's socket live in an owner-only temp dir, so a SIGKILL leaves nothing secret
    behind.
  - git runs `SSH_AUTH_SOCK=<socket> ssh -o IdentityAgent=SSH_AUTH_SOCK -o IdentitiesOnly=yes -i <key>.pub -o
    BatchMode=yes -o StrictHostKeyChecking=accept-new`, so only this key is ever offered.
  - On Windows the agent listens on a randomly named pipe, and the command runs Windows' own OpenSSH
    (`%SystemRoot%\System32\OpenSSH\ssh.exe`), because the MSYS ssh bundled with Git for Windows cannot reach named
    pipes. The pipe is named in a small `ssh_config` beside the public key and passed with `-F`, because the MSYS shell
    that runs `GIT_SSH_COMMAND` mangles a `\\.\pipe\...` path given via the environment or arguments.
  - Ed25519, ECDSA (P-256/384/521) and RSA (`rsa-sha2-256`/`rsa-sha2-512`, not SHA-1) keys are supported. Keys must be
    unencrypted.

Without `auth`, the user's existing Git and SSH setup is used.

## Testing

```sh
bun test projects/doup-git    # unit & contract tests; needs `git` and `ssh-keygen`, no network
task test:e2e                 # every e2e test, including `src/clone.e2e.test.ts`, which clones from GitHub
```

The contract tests (`src/contract.test.ts`) drive real git against a local bare `file://` repository.

The SSH e2e test needs a repo and a read-only deploy key for it. It is skipped unless both are set, and fails in CI
(when `CI` is set) if they are missing. Set them in the repo root's git-ignored `.env`, which both `task` and `bun`
load:

```sh
DOUP_TEST_SSH_URL=git@github.com:owner/repo.git
DOUP_TEST_SSH_KEY="-----BEGIN OPENSSH PRIVATE KEY-----..."
```

The tests also run natively on Windows, which is what validates the named pipe agent:

- On Windows they use Windows' own OpenSSH `ssh-keygen`, as the MSYS one bundled with Git for Windows can't reach the
  pipe.
- `ssh-keygen -Y sign` signs through the pipe.
- `GIT_SSH_COMMAND` is run through git's own MSYS shell with `ssh -G`, which proves `ssh.exe` reads the pipe back out of
  the `ssh_config`.
- The SSH e2e test clones from GitHub through it.

Checked out files are read with `\r\n` normalised, as Git for Windows (and so GitHub's Windows runners) defaults to
`core.autocrlf`.
