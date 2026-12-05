import { GitError } from "./errors.ts";

/** Checks `branch` is a name a branch can have, before it is handed to git. */
export function validateBranch(branch: string): void {
  if (branch.trim() === "") throw new GitError({ kind: "emptyBranch" });
  if (!isValidBranchName(branch)) throw new GitError({ kind: "invalidBranch", branch });
}

/**
 * Whether `branch` is a name a branch can have, by git's own rules (`git check-ref-format --branch`):
 * `refs/heads/<branch>` must be a valid ref name, & the branch can not be `HEAD` or start with `-`.
 */
export function isValidBranchName(branch: string): boolean {
  if (branch.startsWith("-") || branch === "HEAD") return false;
  return isValidRefName(`refs/heads/${branch}`);
}

/** git's `check_refname_format`, without its options for patterns or one-level names. */
function isValidRefName(name: string): boolean {
  if (name === "@" || name.endsWith(".") || name.includes("@{") || name.includes("..")) return false;
  if (/[\x00-\x20\x7f~^:?*[\\]/.test(name)) return false;
  return name.split("/").every((component) =>
    component !== "" && !component.startsWith(".") && !component.endsWith(".lock")
  );
}

/**
 * Sanitises `value` into a nonempty partial ref name, like gix-validate 0.13's `name_partial_or_sanitize`:
 * invalid characters become `-`, repeated `.`s & `/`s collapse, & `.lock` suffixes are dropped.
 */
export function sanitizeRefName(value: string): string {
  const out = sanitize(value);
  return out === "" || out === "@" ? "-" : out;
}

function sanitize(input: string): string {
  let out = "";
  const stripLockSuffixes = () => {
    while (out.endsWith(".lock")) out = out.slice(0, -".lock".length);
  };
  let previous = "";
  let componentStart = 0;
  let componentEnd = 0;
  const last = input.length - 1;
  for (let position = 0; position < input.length; position++) {
    const char = input[position]!;
    if (/[\\^:[? ~*\x00-\x1f\x7f]/.test(char)) {
      out += "-";
    } else if (char === "." && previous === ".") {
      // Repeated dots collapse into one.
    } else if ((char === "." && previous === "/") || (char === "{" && previous === "@")) {
      out += "-";
    } else if (char === "/" && previous === "/") {
      // Repeated slashes collapse into one.
    } else {
      if (char === "/") {
        componentStart = componentEnd;
        componentEnd = position;
        if (input.slice(componentStart, componentEnd).endsWith(".lock")) stripLockSuffixes();
      }
      // Like Git, the leading dot is replaced before stripping lock suffixes, preserving the component.
      out += position === 0 && char === "." ? "-" : char;
      if (position === last && input.slice(componentEnd + 1).endsWith(".lock")) stripLockSuffixes();
    }
    previous = char;
  }
  while (out.endsWith("/")) out = out.slice(0, -1);
  while (out.startsWith("/")) out = out.slice(1);
  if (out.startsWith(".")) out = `-${out.slice(1)}`;
  if (out.endsWith(".")) out = `${out.slice(0, -1)}-`;
  return out;
}
