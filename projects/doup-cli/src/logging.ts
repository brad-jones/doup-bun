/**
 * Sets up LogTape so the logs of doup (& its packages) are written to stderr, leaving stdout to the report.
 *
 * When stderr is a terminal & logs are human readable, repos having their branches inspected with git are also shown
 * as progress indicators, see `BranchProgress`.
 */
import { CrustError, defineExtension } from "@crustjs/core";
import { progressGroup } from "@crustjs/progress";
import { errorChain } from "@doup/core";
import {
  configure,
  getAnsiColorFormatter,
  getLogger,
  getTextFormatter,
  jsonLinesFormatter,
  type LoggerConfig,
  type LogLevel,
  type LogRecord,
  parseLogLevel,
  reset,
  sanitizeControlSequences,
  type TextFormatter,
  type TextFormatterOptions,
} from "@logtape/logtape";
import { inspect } from "node:util";
import { BranchProgress } from "./progress.ts";

/** Overrides the log levels entirely, eg: `doup.core=trace,info`, see `parseDirectives`. */
export const LOG_ENV = "DOUP_LOG";

export type LogFormat = "human" | "json";

/** The level of a category & its children, `null` logs nothing. An empty category is the default for every one. */
export interface Directive {
  category: string[];
  level: LogLevel | null;
}

/** The level of doup's logs for the verbosity flags: `-v` debug, `-vv` trace, `-q` warning & `-qq` error. */
export function verbosityLevel(verbose: number, quiet: number): LogLevel {
  if (verbose >= 2) return "trace";
  if (verbose === 1) return "debug";
  if (quiet >= 2) return "error";
  if (quiet === 1) return "warning";
  return "info";
}

/** Only doup's logs are shown at the chosen level, everything else only logs warnings & errors. */
export function defaultDirectives(level: LogLevel): Directive[] {
  return [{ category: [], level: "warning" }, { category: ["doup"], level }];
}

/**
 * Parses comma separated directives, each a level (`info`) that is the default for every category, or a category &
 * its level (`doup.core=trace`). Levels are `trace`, `debug`, `info`, `warn(ing)`, `error`, `fatal` & `off`. Without
 * a default, categories not named log nothing. Throws on an invalid directive.
 */
export function parseDirectives(text: string): Directive[] {
  const directives: Directive[] = [];
  for (const part of text.split(",").map((part) => part.trim()).filter((part) => part !== "")) {
    const [category, level] = part.includes("=") ? part.split("=", 2) as [string, string] : ["", part];
    const segments = category.trim() === "" ? [] : category.trim().split(".");
    if (segments.some((segment) => !/^[\w-]+$/.test(segment))) {
      throw new Error(`invalid category '${category}' in '${part}'`);
    }
    directives.push({ category: segments, level: parseLevel(level.trim(), part) });
  }
  if (directives.length === 0) throw new Error("no directives");
  return directives;
}

function parseLevel(level: string, directive: string): LogLevel | null {
  const normalised = level.toLowerCase();
  if (normalised === "off") return null;
  if (normalised === "warn") return "warning";
  try {
    return parseLogLevel(normalised);
  } catch {
    throw new Error(`invalid level '${level}' in '${directive}'`);
  }
}

/**
 * The loggers for `directives`, writing to `sink`. Only the root logger has the sink, every other directive forwards
 * to it at its own level, so the most specific directive for a category decides its level & nothing is logged twice.
 */
export function loggerConfigs<S extends string>(directives: Directive[], sink: S): LoggerConfig<S, never>[] {
  const byCategory = new Map(directives.map(({ category, level }) => [category.join("."), { category, level }]));
  const root = byCategory.get("")?.level ?? null;
  byCategory.delete("");
  const meta = byCategory.has("logtape.meta") ? [] : [{ category: ["logtape", "meta"], level: "warning" as const }];
  return [
    { category: [], sinks: [sink], lowestLevel: root },
    ...[...byCategory.values(), ...meta].map(({ category, level }) => ({
      category,
      lowestLevel: level,
      parentSinks: "forward" as const,
    })),
  ];
}

/** Human readable lines, followed by the record's properties not already in its message, like `tracing` fields. */
export function humanFormatter(color: boolean): TextFormatter {
  const options: TextFormatterOptions = {
    timestamp: color ? "time" : "date-time-tz",
    value: renderValue,
    format: ({ timestamp, level, message, record }) => {
      const fields = Object.entries(record.properties)
        .filter(([key]) => !placeholders(record).has(key))
        .map(([key, value]) => ` ${key}=${sanitizeControlSequences(renderValue(value))}`)
        .join("");
      return `${timestamp === null ? "" : `${timestamp} `}${level} ${message}${fields}`;
    },
  };
  return color ? getAnsiColorFormatter(options) : getTextFormatter(options);
}

function renderValue(value: unknown): string {
  if (typeof value === "string") return value;
  if (value instanceof Error) return errorChain(value);
  return inspect(value, { breakLength: Infinity, depth: 4 });
}

function placeholders(record: LogRecord): Set<string> {
  if (typeof record.rawMessage !== "string") return new Set();
  return new Set([...record.rawMessage.matchAll(/\{([^{}]+)\}/g)].map(([, name]) => name!.trim().split(/[.[]/)[0]!));
}

export const logging = defineExtension("doup:logging")
  .flags({
    verbose: {
      type: "count",
      short: "v",
      description: `Log more: -v for debug & -vv for trace logs. Ignored when ${LOG_ENV} is set`,
    },
    quiet: {
      type: "count",
      short: "q",
      description: `Log less: -q for only warnings & -qq for only errors. Ignored when ${LOG_ENV} is set`,
    },
    "log-format": {
      type: "string",
      choices: ["human", "json"],
      default: "human",
      valueName: "FORMAT",
      description: "How logs are written to stderr",
    },
  })
  .preRun(async ({ flags, stderr }) => {
    const verbose = flags.verbose ?? 0;
    const quiet = flags.quiet ?? 0;
    if (verbose > 0 && quiet > 0) throw new CrustError("VALIDATION", "--verbose can't be used with --quiet");

    let directives = defaultDirectives(verbosityLevel(verbose, quiet));
    let invalidEnv: unknown;
    const env = process.env[LOG_ENV];
    if (env !== undefined && env.trim() !== "") {
      try {
        directives = parseDirectives(env);
      } catch (error) {
        invalidEnv = error;
      }
    }

    const format: LogFormat = flags["log-format"] === "json" ? "json" : "human";
    const formatter = format === "json" ? jsonLinesFormatter : humanFormatter(stderr.isTTY);
    const progress = format === "human" && stderr.isTTY ? new BranchProgress(() => progressGroup()) : undefined;
    activeProgress = progress;

    await configure({
      reset: true,
      sinks: {
        stderr: (record: LogRecord) => {
          if (progress?.handle(record)) return;
          stderr.write(formatter(record));
        },
      },
      loggers: loggerConfigs(directives, "stderr"),
    });
    if (invalidEnv !== undefined) {
      getLogger(["doup", "cli"]).warn("ignoring the invalid filter in {env}", { env: LOG_ENV, error: invalidEnv });
    }
  })
  .postRun(async () => {
    activeProgress?.finish();
    activeProgress = undefined;
    await reset();
  });

let activeProgress: BranchProgress | undefined;
