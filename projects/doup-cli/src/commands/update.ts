import { defineCommand } from "@crustjs/core";
import { DoupBotConfigFile } from "@doup/config";
import { Updater } from "@doup/core";
import { render } from "../render.ts";

export const update = defineCommand(
  "update",
  {
    description: "Runs the doup update process",
    sections: [{
      title: "Local mode",
      body: [
        "With --local, the repo's doup config & lock file are read from the checkout as they are, uncommitted changes",
        "included, while its dependencies are updated from a fresh clone of its origin's default branch. The bot config",
        "is optional. Without --dry-run pull requests really are opened, so the platform plugin needs credentials, eg:",
        "DOUP_REPO_PLATFORM__WITH__GITHUB_TOKEN.",
      ].join("\n"),
    }],
  },
  (command) =>
    command
      .flags({
        "dry-run": {
          type: "boolean",
          description: "Does not make any changes or create any PRs, only reports what actions would be taken",
        },
        local: {
          type: "boolean",
          description:
            "Updates only the git repo checked out at --dir (default: the current dir), instead of the bot " +
            "config's repos",
        },
        dir: {
          type: "path",
          valueName: "DIR",
          requires: ["local"],
          description: "The dir of the git repo --local updates, defaults to the current dir",
        },
        "allow-unlocked": {
          type: "boolean",
          description: "Runs a plugin with an exact tag missing from doup.lock by its tag rather than failing, eg: " +
            "images only built locally",
        },
      })
      .action(async ({ flags, signal, stdout }) => {
        // The bot config controls settings that affect the overall operation of doup, eg: concurrency & secrets.
        const updater = flags.local
          ? await Updater.fromConfig((await DoupBotConfigFile.loadOrDefault()).merged).local(flags.dir ?? ".")
          : Updater.fromConfig((await DoupBotConfigFile.load()).merged);

        // Aborted on the first SIGINT or SIGTERM, so every container & the proxy are cleaned up before exiting.
        const report = await updater
          .dryRun(flags["dry-run"] ?? false)
          .allowUnlockedTags(flags["allow-unlocked"] ?? false)
          .run({ signal });
        stdout.write(render(report));

        const failed = report.failedRepos().length;
        if (failed > 0) throw new Error(`${failed} repo(s) failed to update`);
      }),
);
