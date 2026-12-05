import { Crust, CrustError, defineExtension } from "@crustjs/core";
import { help, version } from "@crustjs/extensions";
import { errorChain } from "@doup/core";
import pkg from "../package.json" with { type: "json" };
import { lock } from "./commands/lock.ts";
import { update } from "./commands/update.ts";
import { logging } from "./logging.ts";

/**
 * doup's errors only describe their own context, the underlying error is their `cause`, so print the whole chain.
 * Usage errors & cancellations (eg: Ctrl+C, or stdout closing) are left to Crust.
 */
const errors = defineExtension("doup:errors").onError((error, { stderr }) => {
  if (!(error instanceof Error) || error instanceof CrustError || error.name === "AbortError") return;
  if (error.cause === undefined) return;
  return () => stderr(`Error: ${errorChain(error)}`);
});

export const app = new Crust("doup", { description: "A dependency updater bot", version: pkg.version })
  .extend(help(), version(undefined, { short: "V" }), logging, errors)
  .add(update, lock);
