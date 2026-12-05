import { defineCommand } from "@crustjs/core";
import { lock as lockPlugins } from "@doup/core";

export const lock = defineCommand(
  "lock",
  {
    description: "Locks the plugins of the repo's doup config into doup.lock, which should be committed",
    sections: [{
      title: "Details",
      body: [
        "Plugins already locked keep their digest, new ones are resolved to the highest published version matching",
        "their requirement & entries no plugin uses anymore are removed. `doup update` only ever runs the exact plugin",
        "digests in doup.lock.",
      ].join("\n"),
    }],
  },
  (command) =>
    command
      .flags({
        dir: {
          type: "path",
          valueName: "DIR",
          description: "Look for the doup config in this dir (& its parents) instead of the current dir",
        },
      })
      .action(async ({ flags, stdout }) => {
        const report = await lockPlugins({ startDir: flags.dir });
        for (const plugin of report.plugins) {
          stdout(`${(plugin.status === "added" ? "added" : "locked").padEnd(8)} ${plugin.plugin} = ${plugin.tag}`);
        }
        for (const removed of report.removed) stdout(`${"removed".padEnd(8)} ${removed}`);
        if (report.written) stdout(`wrote ${report.lockFile}`);
        else if (report.plugins.length === 0) stdout("no plugins to lock");
        else stdout(`${report.lockFile} is up to date`);
      }),
);
