import { isAbsolute, resolve } from "node:path";
import { isRelativeLocalPath, redactUrl } from "./remote-url.ts";

/**
 * A repository already checked out on this machine, found by `Git.discoverLocal`.
 *
 * Only its location & `origin` are read; doup never changes it.
 */
export class LocalRepo {
  /** The top of the working tree, like `git rev-parse --show-toplevel`. */
  readonly root: string;
  /** The URL of the `origin` remote, as configured (`insteadOf` rewrites are not applied). */
  readonly origin: string;

  /**
   * `origin` is the raw `remote.origin.url`. A relative local path is made absolute against `root`, as that is what
   * git resolves it against, so the URL still works from anywhere else.
   *
   * @internal
   */
  constructor(root: string, origin: string) {
    this.root = root;
    this.origin = isRelativeLocalPath(origin, isAbsolute) ? resolve(root, origin) : origin;
  }

  [Symbol.for("nodejs.util.inspect.custom")]() {
    return this.toJSON();
  }

  toJSON() {
    return { root: this.root, origin: redactUrl(this.origin) };
  }
}
