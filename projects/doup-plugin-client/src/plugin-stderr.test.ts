import { afterEach, describe, expect, test } from "bun:test";
import { configure, type LogRecord, reset } from "@logtape/logtape";
import { pluginStderr } from "./plugin-stderr.ts";

async function capture(lines: string[]) {
  const records: LogRecord[] = [];
  const passed: string[] = [];
  await configure({
    reset: true,
    sinks: { memory: (record) => void records.push(record) },
    loggers: [{ category: ["doup"], lowestLevel: "debug", sinks: ["memory"] }],
  });
  const handle = pluginStderr("ghcr.io/acme/plugin:1", (line) => void passed.push(line));
  for (const line of lines) handle(line);
  return { records, passed };
}

describe("pluginStderr", () => {
  afterEach(() => reset());

  test("logs the connection closing at debug", async () => {
    const { records, passed } = await capture(["doup plugin: connection closed"]);
    expect(passed).toEqual([]);
    expect(records.map((r) => [r.level, r.category, r.properties.image])).toEqual([
      ["debug", ["doup", "plugin"], "ghcr.io/acme/plugin:1"],
    ]);
  });

  test("logs protocol errors at error", async () => {
    const { records, passed } = await capture(["doup plugin: protocol error: bad frame (while handling {})"]);
    expect(passed).toEqual([]);
    expect(records.map((r) => [r.level, r.properties.message])).toEqual([["error", "bad frame (while handling {})"]]);
  });

  test("passes anything else through", async () => {
    const { records, passed } = await capture(["something else"]);
    expect(records).toEqual([]);
    expect(passed).toEqual(["something else"]);
  });
});
