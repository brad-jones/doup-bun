/**
 * How doup's core reports progress, with [LogTape](https://logtape.org). The library never configures LogTape, that's
 * up to the application, eg: the CLI. Until it does, nothing is logged.
 *
 * Every logger is a child of `["doup", "core"]` & carries the properties of the work it's within, much like a tracing
 * span, see the README for the categories & their properties.
 */
import { getLogger, type Logger } from "@logtape/logtape";

export const LOG_CATEGORY = ["doup", "core"] as const;

/** The root logger of the updater. */
export const log: Logger = getLogger([...LOG_CATEGORY]);
