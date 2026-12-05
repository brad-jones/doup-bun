/** The text doup writes: commit messages, pull request titles & bodies, and the comments it posts. */
import type { PullRequestContent, ReleaseNote } from "@doup/plugin-client";
import type { PlannedUpdate } from "./action.ts";
import { type CloseReason, describeReason, type UpdateReason } from "./reason.ts";
import { notesForTarget } from "./release-notes.ts";

/**
 * The most a pull request body may grow to, in UTF-8 bytes. Release notes are cut down to fit.
 *
 * Comfortably below GitHub's limit of 65,536 characters, leaving room for anything the platform plugin adds (eg: a
 * version marker).
 */
export const MAX_BODY_LEN = 60_000;

const DOUP_LINK = "[doup](https://github.com/brad-jones/doup-bun)";

/** Room kept free for the line saying how many releases were left out. */
const OMITTED_RESERVE = 64;

const bytes = (text: string) => Buffer.byteLength(text);

/** The commit message of an update, also its pull request's title, eg: `chore(doup): update serde from 1.0.0 to 1.1.0`. */
export function commitMessage(update: PlannedUpdate): string {
  const { name, currentVersion } = update.dependency;
  return `chore(doup): update ${name} from ${currentVersion} to ${update.target.version}`;
}

/** Everything doup sets on the pull request of `update`, see `prBody`. */
export function prContent(
  baseBranch: string,
  update: PlannedUpdate,
  notes: readonly ReleaseNote[] | null,
  reason: UpdateReason | null,
): PullRequestContent {
  return {
    baseBranch,
    title: commitMessage(update),
    body: prBody(update, notes, reason),
    version: update.target.version,
    fingerprint: update.fingerprint.toString(),
  };
}

/**
 * The markdown body of the pull request of `update`, at most `MAX_BODY_LEN` bytes long.
 *
 * - `notes` are the dependency's release notes, `null` when they could not be fetched. Notes for versions newer than
 *   the update's target are left out, then the rest are ordered newest first.
 * - `reason` is why an existing pull request is being updated, if it is.
 */
export function prBody(
  update: PlannedUpdate,
  notes: readonly ReleaseNote[] | null,
  reason: UpdateReason | null,
  maxLen = MAX_BODY_LEN,
): string {
  const head = summary(update) + detailsTable(update) + occurrences(update);
  const tail = (reason === null ? "" : `_${describeReason(reason)}_\n\n`) + footer();
  const section = notes === null
    ? "### Release notes\n\n_doup couldn't fetch the release notes for this update._\n\n"
    : releaseNotes(notesForTarget(notes, update.target.version), Math.max(0, maxLen - bytes(head) - bytes(tail)));
  return `${head}${section}${tail}`;
}

/** The comment posted to a pull request as doup closes it. */
export function closeComment(reason: CloseReason): string {
  return `${describeReason(reason)}\n\n<sub>Closed automatically by ${DOUP_LINK}.</sub>\n`;
}

/** What the update does, with a warning when it may contain breaking changes. */
function summary(update: PlannedUpdate): string {
  const { dependency, target, companion } = update;
  let out = `Updates ${code(dependency.name)} from ${code(dependency.currentVersion)} to ${code(target.version)}.\n\n`;

  if (target.kind === "latest") {
    out += `> [!WARNING]\n> ${code(target.version)} is the latest release of ${code(dependency.name)}, but it's ` +
      "outside the version constraints in your manifests, so it may contain breaking changes. Review the release " +
      "notes below & update your code as needed before merging.\n\n";
  }

  if (companion !== null) {
    const version = code(companion.version);
    out += companion.kind === "latest"
      ? `> [!NOTE]\n> ${version}, the latest release, is outside your version constraints & may contain breaking ` +
        "changes. doup proposes it in a separate pull request.\n\n"
      : `> [!NOTE]\n> ${version}, the newest version within your version constraints, is proposed in a separate ` +
        "pull request. Merge that one instead if you're not ready for breaking changes.\n\n";
  }
  return out;
}

function detailsTable(update: PlannedUpdate): string {
  const { dependency, ecosystem, target } = update;
  const registry = dependency.registry === null ? "default" : cellCode(dependency.registry);
  return "| Dependency | Ecosystem | Registry | From | To |\n| --- | --- | --- | --- | --- |\n" +
    `| ${cellCode(dependency.name)} | ${cellCode(ecosystem.name())} | ${registry} | ` +
    `${cellCode(dependency.currentVersion)} | ${cellCode(target.version)} |\n\n`;
}

/** Every manifest the dependency was found in, empty when the plugin didn't say. */
function occurrences(update: PlannedUpdate): string {
  const { occurrences } = update.dependency;
  if (occurrences.length === 0) return "";
  const optional = (value: string | null) => value === null ? "-" : cellCode(value);
  let out = "### Where it's used\n\n| Manifest | Declared | Lockfile | Locked |\n| --- | --- | --- | --- |\n";
  for (const occurrence of occurrences) {
    out += `| ${cellCode(occurrence.manifestPath)} | ${cellCode(occurrence.currentVersion)} | ` +
      `${optional(occurrence.lockPath)} | ${optional(occurrence.lockedVersion)} |\n`;
  }
  return `${out}\n`;
}

/**
 * `notes` (newest first) in collapsible sections, within `maxLen` bytes. Once a note no longer fits, it & every older
 * note is listed as a link instead. Any that don't fit even then are counted.
 */
export function releaseNotes(notes: readonly ReleaseNote[], maxLen: number): string {
  let out = "### Release notes\n\n";
  if (notes.length === 0) return `${out}_No release notes were found for this update._\n\n`;

  let len = bytes(out);
  const fits = (more: string) => len + bytes(more) + OMITTED_RESERVE <= maxLen;
  const push = (more: string) => {
    out += more;
    len += bytes(more);
  };
  let linksOnly = false;
  let omitted = 0;
  for (const [index, note] of notes.entries()) {
    if (!linksOnly) {
      const full = fullNote(note, index === 0);
      if (fits(full)) {
        push(full);
        continue;
      }
      linksOnly = true;
      const intro = "Older releases, too long to include here:\n\n";
      if (fits(intro)) push(intro);
    }
    const link = `- ${noteLink(note)}\n`;
    if (omitted === 0 && fits(link)) push(link);
    else omitted++;
  }
  if (linksOnly) push("\n");
  if (omitted > 0) push(`_...and ${omitted} older release(s)._\n\n`);
  return out;
}

function fullNote(note: ReleaseNote, open: boolean): string {
  let out = `<details${open ? " open" : ""}>\n<summary>${html(note.version)}</summary>\n\n`;
  const url = note.url.trim();
  if (url !== "") out += `[Full release notes](${url})\n\n`;
  const body = note.body.trim();
  out += body === "" ? "_No release notes were provided for this version._\n" : `${body}\n`;
  return `${out}\n</details>\n\n`;
}

function noteLink(note: ReleaseNote): string {
  const url = note.url.trim();
  return url === "" ? code(note.version) : `[${note.version.replace(/[[\]]/g, "")}](${url})`;
}

function footer(): string {
  return `---\n\n<sub>This pull request is managed by ${DOUP_LINK}. Close it to ignore this version: doup won't ` +
    "propose it again, but will open a new pull request when a different version is available. doup keeps this " +
    "branch up to date with the default branch until someone else pushes to it.</sub>\n";
}

/** `value` as inline code, even when it contains backticks. */
export function code(value: string): string {
  return value.includes("`") ? `\`\` ${value} \`\`` : `\`${value}\``;
}

/** `code` that is safe inside a table cell. */
export function cellCode(value: string): string {
  return code(value.replaceAll("|", "\\|"));
}

/** `value` escaped for use as HTML text. */
export function html(value: string): string {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}
