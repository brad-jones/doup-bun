/** Reads the SSH wire encoding (RFC 4251 §5): big-endian `uint32`s, length-prefixed `string`s & `mpint`s. */
export class WireReader {
  #bytes: Uint8Array;
  #offset = 0;

  constructor(bytes: Uint8Array) {
    this.#bytes = bytes;
  }

  get remaining(): number {
    return this.#bytes.length - this.#offset;
  }

  byte(): number {
    return this.#take(1)[0]!;
  }

  uint32(): number {
    const bytes = this.#take(4);
    return new DataView(bytes.buffer, bytes.byteOffset, 4).getUint32(0);
  }

  string(): Uint8Array {
    return this.#take(this.uint32());
  }

  text(): string {
    return new TextDecoder().decode(this.string());
  }

  /** A non-negative `mpint` as its unsigned big-endian magnitude, without leading zeros. */
  mpint(): Uint8Array {
    const bytes = this.string();
    if (bytes.length > 0 && bytes[0]! & 0x80) throw new RangeError("negative mpint");
    return stripLeadingZeros(bytes);
  }

  #take(length: number): Uint8Array {
    if (length > this.remaining) throw new RangeError("unexpected end of data");
    const bytes = this.#bytes.subarray(this.#offset, this.#offset + length);
    this.#offset += length;
    return bytes;
  }
}

/** Writes the SSH wire encoding, see `WireReader`. */
export class WireWriter {
  #parts: Uint8Array[] = [];

  byte(value: number): this {
    this.#parts.push(Uint8Array.of(value));
    return this;
  }

  uint32(value: number): this {
    const bytes = new Uint8Array(4);
    new DataView(bytes.buffer).setUint32(0, value);
    this.#parts.push(bytes);
    return this;
  }

  string(value: Uint8Array | string): this {
    const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
    this.uint32(bytes.length);
    this.#parts.push(bytes);
    return this;
  }

  /** A non-negative `mpint` from its unsigned big-endian magnitude. */
  mpint(magnitude: Uint8Array): this {
    const stripped = stripLeadingZeros(magnitude);
    return this.string(stripped.length > 0 && stripped[0]! & 0x80 ? concat([Uint8Array.of(0), stripped]) : stripped);
  }

  bytes(): Uint8Array {
    return concat(this.#parts);
  }
}

export function stripLeadingZeros(bytes: Uint8Array): Uint8Array {
  let start = 0;
  while (start < bytes.length && bytes[start] === 0) start++;
  return bytes.subarray(start);
}

export function concat(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}
