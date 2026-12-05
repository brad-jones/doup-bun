/**
 * Encodes the values doup round-trips through a pull request, ie: its version & fingerprint, in its body.
 *
 * Each value is kept in a hidden HTML comment, eg: `<!-- doup:version=1.2.3 -->`, so it survives a maintainer
 * editing the PR's title.
 */

const PREFIX = "<!--";
const SUFFIX = "-->";

/** The key of the version marker, see `PullRequest.version`. */
export const VERSION = "version";

/** The key of the fingerprint marker, see `PullRequest.fingerprint`. */
export const FINGERPRINT = "fingerprint";

/** Whether `value` can be stored in a marker: non-empty, without whitespace or anything that ends the comment. */
export function isValid(value: string): boolean {
  return value !== "" && !/\s/u.test(value) && !value.includes(SUFFIX);
}

/** The marker to embed in a pull request body for `key`'s `value`. */
export function marker(key: string, value: string): string {
  return `${PREFIX} doup:${key}=${value} ${SUFFIX}`;
}

/**
 * The value of the first `key` marker in `body`, or an empty string if there isn't one or it's invalid.
 *
 * Only the first marker counts, so marker-like text further down the body (eg: quoted release notes) can never stand
 * in for a missing or invalid one.
 *
 * An empty version never equals a real one, so a closed PR without a marker never stops a new PR being created, while
 * an open one is still updated. Likewise an empty fingerprint never equals the host's.
 */
export function parse(body: string | null | undefined, key: string): string {
  let rest = body ?? "";
  for (let start = rest.indexOf(PREFIX); start !== -1; start = rest.indexOf(PREFIX)) {
    rest = rest.slice(start + PREFIX.length);
    const end = rest.indexOf(SUFFIX);
    if (end === -1) break;
    const comment = rest.slice(0, end).trim();
    rest = rest.slice(end + SUFFIX.length);

    const lead = `doup:${key}=`;
    if (comment.startsWith(lead)) {
      const value = comment.slice(lead.length).trim();
      return isValid(value) ? value : "";
    }
  }
  return "";
}
