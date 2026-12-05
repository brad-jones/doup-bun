import { describe, expect, test } from "bun:test";
import { ErrorCode, type PullRequestContent } from "@doup/plugin-platform";
import { restErrorMessage } from "./errors.ts";
import * as marker from "./marker.ts";
import { commentBody, createPrRequest, MAX_BODY_CHARS, parsePr, TRUNCATED_NOTICE, updatePrRequest } from "./pulls.ts";

const FINGERPRINT = "host=1,platform=aa";

/** The markers every body starts with, for `content`. */
const markers = (version: string) => `<!-- doup:version=${version} -->\n<!-- doup:fingerprint=${FINGERPRINT} -->`;

const content = (body: string, version: string, overrides: Partial<PullRequestContent> = {}): PullRequestContent => ({
  baseBranch: "main",
  title: "chore(doup): update serde",
  body,
  version,
  fingerprint: FINGERPRINT,
  ...overrides,
});

function errorOf(fn: () => unknown) {
  try {
    fn();
  } catch (e) {
    return e as { code: number; data: { causes: string[] } };
  }
  throw new Error("did not throw");
}

describe("pull request requests", () => {
  test("the create request includes the head branch", () => {
    expect(createPrRequest("doup/cargo/serde", content("Bumps serde.", "1.2.3"))).toEqual({
      title: "chore(doup): update serde",
      body: `${markers("1.2.3")}\n\nBumps serde.`,
      base: "main",
      head: "doup/cargo/serde",
    });
  });

  test("the update request never includes a head branch", () => {
    expect(updatePrRequest(content("", "1.2.3"))).toEqual({
      title: "chore(doup): update serde",
      body: markers("1.2.3"),
      base: "main",
    });
  });

  test("the markers round trip even when the body contains them", () => {
    const body = "<!-- doup:version=9.9.9 -->\n<!-- doup:fingerprint=spoofed -->";
    const request = updatePrRequest(content(body, "1.2.3"));
    expect(marker.parse(request.body, marker.VERSION)).toBe("1.2.3");
    expect(marker.parse(request.body, marker.FINGERPRINT)).toBe(FINGERPRINT);
  });

  test("invalid content is rejected", () => {
    const invalid = [
      ...["", "1 2", "1-->2"].map((version) => () => updatePrRequest(content("", version))),
      ...["", "a-->b"].map((fingerprint) => () => updatePrRequest(content("", "1.2.3", { fingerprint }))),
      () => updatePrRequest(content("", "1.2.3", { title: " " })),
      () => updatePrRequest(content("", "1.2.3", { baseBranch: "" })),
      () => createPrRequest(" ", content("", "1.2.3")),
    ];
    for (const fn of invalid) expect(errorOf(fn).code).toBe(ErrorCode.InvalidInput);
    expect(errorOf(() => updatePrRequest(content("", "1.2.3", { fingerprint: "a-->b" }))).data.causes[0])
      .toStartWith("invalid fingerprint");
  });

  test("a long body is truncated on a code point boundary", () => {
    const body = updatePrRequest(content("é".repeat(MAX_BODY_CHARS), "1.2.3")).body;
    expect(Array.from(body)).toHaveLength(MAX_BODY_CHARS);
    expect(body).toEndWith(TRUNCATED_NOTICE);
    expect(marker.parse(body, marker.VERSION)).toBe("1.2.3");
    expect(marker.parse(body, marker.FINGERPRINT)).toBe(FINGERPRINT);

    const emoji = updatePrRequest(content("😀".repeat(MAX_BODY_CHARS), "1.2.3")).body;
    expect(Array.from(emoji)).toHaveLength(MAX_BODY_CHARS);
    expect(emoji.isWellFormed()).toBe(true);
  });

  test("a body at the limit is left alone", () => {
    const markerLen = markers("1.2.3").length + 2;
    const body = updatePrRequest(content("a".repeat(MAX_BODY_CHARS - markerLen), "1.2.3")).body;
    expect(body).toHaveLength(MAX_BODY_CHARS);
    expect(body).not.toEndWith(TRUNCATED_NOTICE);
  });

  test("blank comments are not posted, long ones are truncated", () => {
    for (const comment of [null, "", " ", "\n\t"]) expect(commentBody(comment)).toBeNull();
    expect(commentBody("Superseded.")).toBe("Superseded.");
    const long = commentBody("é".repeat(MAX_BODY_CHARS + 1))!;
    expect(Array.from(long)).toHaveLength(MAX_BODY_CHARS);
    expect(long).toEndWith(TRUNCATED_NOTICE);
  });
});

describe("parsePr", () => {
  test("a pull request response is parsed", () => {
    expect(parsePr({
      number: 42,
      html_url: "https://github.com/acme/foo/pull/42",
      head: { ref: "doup/cargo/serde", sha: "abc" },
      base: { ref: "main", sha: "def" },
      body: `${markers("1.2.3")}\n\nBumps serde.`,
      state: "open",
    })).toEqual({
      number: 42,
      url: "https://github.com/acme/foo/pull/42",
      headBranch: "doup/cargo/serde",
      baseBranch: "main",
      version: "1.2.3",
      fingerprint: FINGERPRINT,
    });
  });

  test("a garbage response is an error", () => {
    expect(errorOf(() => parsePr({ number: 1 })).code).toBe(ErrorCode.InvalidResponse);
  });
});

describe("restErrorMessage", () => {
  test("includes the details", () => {
    const body = {
      message: "Validation Failed",
      errors: [
        { resource: "PullRequest", code: "custom", message: "A pull request already exists for acme:doup/x." },
        { resource: "PullRequest", field: "base", code: "invalid" },
        { code: "missing" },
        {},
        "plain",
      ],
    };
    expect(restErrorMessage(body)).toBe(
      "Validation Failed: A pull request already exists for acme:doup/x.; PullRequest.base invalid; missing; plain",
    );
    expect(restErrorMessage({ message: "Not Found" })).toBe("Not Found");
  });

  test("unparseable bodies are shortened", () => {
    expect(restErrorMessage("")).toBe("no error message");
    expect(restErrorMessage(undefined)).toBe("no error message");
    expect(restErrorMessage(" <html> ")).toBe("<html>");
    expect(restErrorMessage("x".repeat(300))).toBe(`${"x".repeat(200)}...`);
  });
});
