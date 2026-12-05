import { GitError } from "./errors.ts";

/** A remote URL classified by the transport Git would use to reach it. */
export type RemoteUrl = { kind: "http"; url: URL } | { kind: "ssh" } | { kind: "other" };

/** Classifies `url` the same way Git does: `scheme://`, then scp-like `host:path`, then a path. */
export function parseRemoteUrl(url: string): RemoteUrl {
  const invalid = () => new GitError({ kind: "invalidUrl", url: redactUrl(url) });
  if (url.trim() === "") throw invalid();
  const separator = url.indexOf("://");
  if (separator !== -1) {
    switch (url.slice(0, separator).toLowerCase()) {
      case "http":
      case "https": {
        const parsed = URL.parse(url);
        if (parsed === null || parsed.hostname === "") throw invalid();
        return { kind: "http", url: parsed };
      }
      case "ssh":
      case "git+ssh":
      case "ssh+git":
        return { kind: "ssh" };
      case "git":
      case "file":
        return { kind: "other" };
      default:
        throw invalid();
    }
  }
  return isScpLike(url) ? { kind: "ssh" } : { kind: "other" };
}

/** The config key Git reads an extra HTTP header from for this remote's origin. */
export function extraHeaderKey(remote: RemoteUrl): string | undefined {
  return remote.kind === "http" ? `http.${remote.url.origin}/.extraheader` : undefined;
}

/** Whether `url` is a relative local path, which Git resolves against the dir it runs in. */
export function isRelativeLocalPath(url: string, isAbsolute: (path: string) => boolean): boolean {
  try {
    return parseRemoteUrl(url).kind === "other" && !url.includes("://") && !isAbsolute(url);
  } catch {
    return false;
  }
}

/** Git treats `host:path` as ssh when the colon comes before any slash (and isn't a drive letter). */
function isScpLike(url: string): boolean {
  const colon = url.indexOf(":");
  if (colon === -1) return false;
  const isDriveLetter = colon === 1 && /^[A-Za-z]/.test(url);
  return !isDriveLetter && !url.slice(0, colon).includes("/");
}

/** Strips any password from `url` so it is safe to display. */
export function redactUrl(url: string): string {
  const parsed = URL.parse(url);
  if (parsed === null || parsed.password === "") return url;
  parsed.password = "";
  return parsed.href;
}
