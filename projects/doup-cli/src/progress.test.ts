import type { LogLevel, LogRecord } from "@logtape/logtape";
import { expect, test } from "bun:test";
import { BranchProgress, type Indicator } from "./progress.ts";

function record(category: string, level: LogLevel, rawMessage: string, properties: Record<string, unknown>): LogRecord {
  return { category: category.split("."), level, rawMessage, message: [rawMessage], properties, timestamp: 0 };
}

function progress() {
  const calls: string[] = [];
  const tracker = new BranchProgress(() => ({
    add: ({ total, message }) => {
      calls.push(`add ${total} ${message}`);
      return {
        start: () => calls.push("start"),
        advance: (amount) => calls.push(`advance ${amount}`),
        stop: (outcome, message) => calls.push(`stop ${outcome ?? "success"} ${message ?? ""}`.trim()),
      } satisfies Indicator;
    },
  }));
  return { calls, tracker };
}

const origin = "https://example.com/repo.git";
const inspecting = record("doup.core.repo", "info", "inspecting {count} branches with git", { origin, count: 2 });
const inspected = (branch: string) =>
  record("doup.core.repo.branch", "info", "inspected branch {progress}: {headStatus}", { origin, branch });

test("a repo's branches being inspected with git are shown by one indicator, rather than logged", () => {
  const { calls, tracker } = progress();
  expect(tracker.handle(inspecting)).toBe(true);
  expect(tracker.handle(inspected("doup/a"))).toBe(true);
  expect(tracker.handle(inspected("doup/b"))).toBe(true);
  expect(tracker.handle(record("doup.core.repo", "info", "planned {action}", { origin }))).toBe(false);
  expect(calls).toEqual([
    `add 2 inspecting branches of ${origin}`,
    "start",
    "advance 1",
    "advance 1",
    `stop success inspected 2 branches of ${origin}`,
  ]);
});

test("an error in the repo stops its indicator, & is still logged", () => {
  const { calls, tracker } = progress();
  tracker.handle(inspecting);
  expect(tracker.handle(record("doup.core.repo", "error", "failed to update the repo", { origin }))).toBe(false);
  tracker.finish();
  expect(calls.at(-1)).toBe("stop error");
});

test("finish stops the indicators still running", () => {
  const { calls, tracker } = progress();
  tracker.handle(inspecting);
  tracker.handle(inspected("doup/a"));
  tracker.finish();
  expect(calls.at(-1)).toBe("stop success");
});
