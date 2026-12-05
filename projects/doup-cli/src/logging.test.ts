import { expect, test } from "bun:test";
import { loggerConfigs, parseDirectives, verbosityLevel } from "./logging.ts";

test("verbosity sets the level of doup's logs", () => {
  expect(verbosityLevel(0, 0)).toBe("info");
  expect(verbosityLevel(1, 0)).toBe("debug");
  expect(verbosityLevel(3, 0)).toBe("trace");
  expect(verbosityLevel(0, 1)).toBe("warning");
  expect(verbosityLevel(0, 3)).toBe("error");
});

test("DOUP_LOG directives set a default level & the levels of categories", () => {
  expect(parseDirectives(" doup.core=TRACE, warn ,logtape.meta=off")).toEqual([
    { category: ["doup", "core"], level: "trace" },
    { category: [], level: "warning" },
    { category: ["logtape", "meta"], level: null },
  ]);
});

test("invalid DOUP_LOG directives are rejected", () => {
  expect(() => parseDirectives("doup=loud")).toThrow("invalid level 'loud' in 'doup=loud'");
  expect(() => parseDirectives("doup core=info")).toThrow("invalid category");
  expect(() => parseDirectives(" , ")).toThrow("no directives");
});

test("only the root logger writes to the sink, every other forwards to it at its own level", () => {
  expect(loggerConfigs(parseDirectives("doup.core=trace"), "stderr")).toEqual([
    { category: [], sinks: ["stderr"], lowestLevel: null },
    { category: ["doup", "core"], lowestLevel: "trace", parentSinks: "forward" },
    { category: ["logtape", "meta"], lowestLevel: "warning", parentSinks: "forward" },
  ]);
});
