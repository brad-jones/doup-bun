import { describe, expect, test } from "bun:test";
import { FINGERPRINT, isValid, marker, parse, VERSION } from "./marker.ts";

describe("marker", () => {
  test("a marker round trips", () => {
    expect(parse(marker(VERSION, "1.2.3"), VERSION)).toBe("1.2.3");
    expect(parse(marker(FINGERPRINT, "host=1,platform=ab"), FINGERPRINT)).toBe("host=1,platform=ab");
  });

  test("markers are told apart by key", () => {
    const body = `${marker(VERSION, "1.2.3")}\n${marker(FINGERPRINT, "host=1")}`;
    expect(parse(body, VERSION)).toBe("1.2.3");
    expect(parse(body, FINGERPRINT)).toBe("host=1");
    expect(parse(marker(VERSION, "1.2.3"), FINGERPRINT)).toBe("");
    expect(parse("<!-- doup:versions=1.2.3 -->", VERSION)).toBe("");
  });

  test("the marker is found amongst other content", () => {
    const body =
      "Bumps foo.\n\n<!-- some other comment -->\n<!--doup:version=2.0.0-rc.1-->\n<!-- doup:version=9.9.9 -->";
    expect(parse(body, VERSION)).toBe("2.0.0-rc.1");
  });

  test("only the first marker counts", () => {
    expect(parse("<!-- doup:fingerprint= -->\n\n<!-- doup:fingerprint=spoofed -->", FINGERPRINT)).toBe("");
  });

  test("no valid marker is an empty value", () => {
    for (
      const body of [
        null,
        "",
        "Bumps foo to 1.2.3",
        "<!-- doup:version= -->",
        "<!-- doup:version=1 2 -->",
        "<!-- doup:version=1.2.3",
      ]
    ) {
      expect(parse(body, VERSION)).toBe("");
    }
  });

  test("only valid values can be stored", () => {
    expect(isValid("1.2.3")).toBe(true);
    for (const value of ["", "1 2", "1\n2", "1-->2", "1\u00a02"]) expect(isValid(value)).toBe(false);
  });
});
