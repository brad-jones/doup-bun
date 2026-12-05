import type { ClonedRepo } from "@doup/git";
import { Mutex } from "./sync.ts";

/**
 * A `ClonedRepo` whose git operations that write to it are run one at a time.
 *
 * Git isn't built for concurrent writes to one clone: fetches (especially shallow ones), commits (which may trigger
 * `gc --auto`) & worktree bookkeeping take locks that fail, rather than wait, when contended. So everything that writes
 * to the clone goes through `locked`, while plugin calls & operations that only read it run concurrently outside it.
 * Those include pushes & deleting remote branches with a known lease (neither writes to a single-branch clone), and
 * inspecting branches, which fetches them into throwaway repos rather than the clone.
 */
export class SharedRepo {
  readonly #mutex = new Mutex();

  constructor(readonly repo: ClonedRepo) {}

  /** Runs `operation` once no other git operation on this clone is running. */
  locked<T>(operation: () => Promise<T>): Promise<T> {
    return this.#mutex.run(operation);
  }
}
