import { GitError } from "./errors.ts";

/**
 * Who commits made by doup are attributed to, as both author and committer.
 *
 * Defaults to `doup[bot] <doup[bot]@users.noreply.github.com>`.
 */
export class Identity {
  static readonly default = new Identity("doup[bot]", "doup[bot]@users.noreply.github.com");

  readonly name: string;
  readonly email: string;

  /**
   * The name and email address to record on commits.
   *
   * Throws a `GitError` of kind `invalidIdentity` when either is blank or holds `<`, `>` or a
   * control character, which git would otherwise silently strip.
   */
  constructor(name: string, email: string) {
    const invalid = (value: string) => value.trim() === "" || /[<>\p{Cc}]/u.test(value);
    if (invalid(name) || invalid(email)) throw new GitError({ kind: "invalidIdentity", name, email });
    this.name = name;
    this.email = email;
  }

  /** The environment variables that make git record this identity. */
  envs(): Record<string, string> {
    return {
      GIT_AUTHOR_NAME: this.name,
      GIT_AUTHOR_EMAIL: this.email,
      GIT_COMMITTER_NAME: this.name,
      GIT_COMMITTER_EMAIL: this.email,
    };
  }
}
