/** The errors `RegistryClient` fails with. Narrow on `kind`, then read the rest from `detail`. */
export type RegistryErrorDetail =
  | { kind: "invalidRepository"; repository: string }
  | { kind: "unauthorized"; registry: string; repository: string }
  /** `reference` is the tag or digest that wasn't found, `null` when it's the repository itself. */
  | { kind: "notFound"; repository: string; reference: string | null }
  | { kind: "http"; url: string; status: number }
  | { kind: "network"; url: string; reason: string }
  | { kind: "invalidResponse"; url: string; reason: string }
  | { kind: "credentials"; registry: string; reason: string };

export type RegistryErrorKind = RegistryErrorDetail["kind"];

function describe(detail: RegistryErrorDetail): string {
  switch (detail.kind) {
    case "invalidRepository":
      return `'${detail.repository}' is not a valid image repository`;
    case "unauthorized":
      return `not authorized to pull '${detail.repository}' from ${detail.registry}`;
    case "notFound":
      if (detail.reference === null) return `'${detail.repository}' was not found`;
      return `'${detail.repository}${detail.reference.includes(":") ? "@" : ":"}${detail.reference}' was not found`;
    case "http":
      return `${detail.url} returned status ${detail.status}`;
    case "network":
      return `failed to reach ${detail.url}: ${detail.reason}`;
    case "invalidResponse":
      return `${detail.url} returned an invalid response: ${detail.reason}`;
    case "credentials":
      return `failed to get the credentials for ${detail.registry}: ${detail.reason}`;
  }
}

export class RegistryError extends Error {
  readonly detail: RegistryErrorDetail;

  constructor(detail: RegistryErrorDetail, options?: ErrorOptions) {
    super(describe(detail), options);
    this.name = "RegistryError";
    this.detail = detail;
  }

  get kind(): RegistryErrorKind {
    return this.detail.kind;
  }

  /** Whether this is a `kind` error, narrowing `detail` to its details. */
  is<K extends RegistryErrorKind>(
    kind: K,
  ): this is RegistryError & { detail: Extract<RegistryErrorDetail, { kind: K }> } {
    return this.detail.kind === kind;
  }
}
