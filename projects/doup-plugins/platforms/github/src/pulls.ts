/** Builds the REST requests for creating, updating & closing pull requests and parses their responses. */

import { ErrorCode, type PullRequest, type PullRequestContent } from "@doup/plugin-platform";
import { z } from "zod";
import { fail, parseResponse } from "./errors.ts";
import * as marker from "./marker.ts";

/** GitHub rejects a pull request body or comment longer than this many characters. */
export const MAX_BODY_CHARS = 65_536;

/** Appended to a body that had to be truncated to fit within `MAX_BODY_CHARS`. */
export const TRUNCATED_NOTICE = "\n\n---\n\n_This description was truncated to fit within GitHub's size limit._";

const blank = (value: string) => value.trim() === "";

/** Fails with `invalidInput` unless `number` can be a pull request's number. */
export function checkNumber(number: number): void {
  if (number <= 0) fail(ErrorCode.InvalidInput, `invalid pull request number ${number}`);
}

/**
 * The fields that open a pull request from `headBranch`.
 * See https://docs.github.com/en/rest/pulls/pulls#create-a-pull-request.
 */
export function createPrRequest(headBranch: string, content: PullRequestContent) {
  if (blank(headBranch)) fail(ErrorCode.InvalidInput, "head branch must not be empty");
  return { ...updatePrRequest(content), head: headBranch };
}

/**
 * The fields that replace the base branch, title & body of a pull request.
 * See https://docs.github.com/en/rest/pulls/pulls#update-a-pull-request.
 */
export function updatePrRequest(content: PullRequestContent) {
  if (blank(content.baseBranch)) fail(ErrorCode.InvalidInput, "base branch must not be empty");
  if (blank(content.title)) fail(ErrorCode.InvalidInput, "title must not be empty");
  return { title: content.title, body: prBody(content), base: content.baseBranch };
}

/**
 * The comment to post on a pull request, truncated to fit GitHub's limit, or `null` when `comment` is blank as there
 * is nothing worth posting. See https://docs.github.com/en/rest/issues/comments#create-an-issue-comment.
 */
export function commentBody(comment: string | null): string | null {
  return comment === null || blank(comment) ? null : truncate(comment);
}

const invalidMarker = (what: string, value: string) =>
  fail(
    ErrorCode.InvalidInput,
    `invalid ${what} ${JSON.stringify(value)}, it must be non-empty without whitespace or -->`,
  );

/**
 * The pull request body: the version & fingerprint markers followed by `content.body`, truncated to fit GitHub's limit.
 *
 * The markers come first so that they are never truncated, & so that `marker.parse`, which takes the first marker it
 * finds, is never fooled by marker-like text in the body (eg: quoted release notes).
 */
function prBody(content: PullRequestContent): string {
  if (!marker.isValid(content.version)) invalidMarker("version", content.version);
  if (!marker.isValid(content.fingerprint)) invalidMarker("fingerprint", content.fingerprint);

  let body = `${marker.marker(marker.VERSION, content.version)}\n${
    marker.marker(marker.FINGERPRINT, content.fingerprint)
  }`;
  if (!blank(content.body)) body += `\n\n${content.body}`;
  return truncate(body);
}

/** Truncates `body` (on a code point boundary) to at most `MAX_BODY_CHARS`, appending `TRUNCATED_NOTICE` when it was. */
export function truncate(body: string): string {
  // Cheap check first, a string can't have more code points than UTF-16 code units.
  if (body.length <= MAX_BODY_CHARS) return body;
  const chars = Array.from(body);
  if (chars.length <= MAX_BODY_CHARS) return body;
  return chars.slice(0, MAX_BODY_CHARS - Array.from(TRUNCATED_NOTICE).length).join("") + TRUNCATED_NOTICE;
}

const RestPr = z.object({
  number: z.number().int(),
  html_url: z.string(),
  head: z.object({ ref: z.string() }),
  base: z.object({ ref: z.string() }),
  body: z.string().nullish(),
});

/** Parses a pull request, as returned by the create & update endpoints. */
export function parsePr(response: unknown): PullRequest {
  const pr = parseResponse(RestPr, response, "pull request");
  return {
    number: pr.number,
    url: pr.html_url,
    headBranch: pr.head.ref,
    baseBranch: pr.base.ref,
    version: marker.parse(pr.body, marker.VERSION),
    fingerprint: marker.parse(pr.body, marker.FINGERPRINT),
  };
}
