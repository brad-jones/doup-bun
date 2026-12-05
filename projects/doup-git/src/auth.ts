/** Credentials used to reach a remote; mirrors the shape of doup's bot config. */
export type Auth =
  | {
    kind: "https";
    /** The username to use with a HTTPS origin. */
    user: string;
    /** The password (usually a token) to use with a HTTPS origin. */
    pass: string;
  }
  | {
    kind: "ssh";
    /** An OpenSSH private key, not protected by a passphrase. */
    key: string;
  };

/** `auth` with its secrets replaced, so it is safe to display. */
export function redactAuth(auth: Auth | undefined): unknown {
  if (auth === undefined) return undefined;
  return auth.kind === "https"
    ? { kind: "https", user: auth.user, pass: "<redacted>" }
    : { kind: "ssh", key: "<redacted>" };
}

/** The `Authorization` header value Git sends for HTTPS basic auth. */
export function basicAuthHeader(user: string, pass: string): string {
  return `Authorization: Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;
}
