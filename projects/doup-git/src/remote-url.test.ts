import { describe, expect, test } from "bun:test";
import { basicAuthHeader } from "./auth.ts";
import { GitError } from "./errors.ts";
import { extraHeaderKey, parseRemoteUrl, redactUrl } from "./remote-url.ts";

describe("parseRemoteUrl", () => {
  test("classifies http urls", () => {
    for (const url of ["https://github.com/a/b.git", "http://example.com:8080/a/b", "HTTPS://github.com/a/b"]) {
      expect(parseRemoteUrl(url).kind, url).toBe("http");
    }
  });

  test("classifies ssh urls", () => {
    for (
      const url of [
        "ssh://git@github.com/a/b.git",
        "git+ssh://git@github.com/a/b.git",
        "git@github.com:a/b.git",
        "github.com:a/b.git",
      ]
    ) {
      expect(parseRemoteUrl(url).kind, url).toBe("ssh");
    }
  });

  test("classifies other urls", () => {
    for (
      const url of [
        "file:///srv/repo.git",
        "git://example.com/repo.git",
        "/srv/repo.git",
        "./repo",
        "C:\\repos\\repo",
        "C:/repos/repo",
      ]
    ) {
      expect(parseRemoteUrl(url).kind, url).toBe("other");
    }
  });

  test("rejects invalid urls without leaking secrets", () => {
    for (const url of ["", "   ", "ftp://example.com/repo", "https://", "ftp://user:secret@example.com/a"]) {
      let error: unknown;
      try {
        parseRemoteUrl(url);
      } catch (e) {
        error = e;
      }
      expect(error, url).toBeInstanceOf(GitError);
      expect((error as GitError).kind).toBe("invalidUrl");
      expect((error as GitError).message).not.toContain("secret");
    }
  });
});

test("extraHeaderKey uses the origin", () => {
  const key = (url: string) => extraHeaderKey(parseRemoteUrl(url));
  expect(key("https://github.com/a/b.git")).toBe("http.https://github.com/.extraheader");
  expect(key("https://user@example.com:8443/a/b")).toBe("http.https://example.com:8443/.extraheader");
  expect(key("https://example.com:443/a")).toBe("http.https://example.com/.extraheader");
  expect(key("git@github.com:a/b.git")).toBeUndefined();
});

test("redactUrl removes passwords only", () => {
  expect(redactUrl("https://user:secret@example.com/a.git")).toBe("https://user@example.com/a.git");
  expect(redactUrl("https://example.com/a.git")).toBe("https://example.com/a.git");
  expect(redactUrl("git@github.com:a/b.git")).toBe("git@github.com:a/b.git");
});

test("basicAuthHeader is base64 user colon pass", () => {
  expect(basicAuthHeader("user", "pass")).toBe("Authorization: Basic dXNlcjpwYXNz");
});
