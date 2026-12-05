/** An ecosystem plugin for the e2e tests, that reports what it was given in the files it writes. */
import { type Dependency, EcosystemPlugin } from "@doup/plugin-ecosystem";
import { readFileSync, writeFileSync } from "node:fs";

class E2eEcosystem extends EcosystemPlugin {
  discoverDeps(): Dependency[] {
    let workspace = "rw";
    try {
      writeFileSync("/workspace/probe.txt", "x");
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "EROFS") workspace = "ro";
    }
    const names = JSON.parse(readFileSync("/workspace/deps.json", "utf8")) as string[];
    return names.map((name) => ({
      name,
      registry: null,
      occurrences: [{ manifestPath: "deps.json", lockPath: null, currentVersion: workspace, lockedVersion: null }],
      currentVersion: "1.0.0",
    }));
  }

  lookupVersions() {
    return { next: "1.1.0", latest: null };
  }

  fetchReleaseNotes() {
    return [{ version: "1.1.0", url: "", body: "Notes for 1.1.0" }];
  }

  async applyUpdates(dependency: Dependency, to: string) {
    if (process.env.APPLY_DELAY_MS) await Bun.sleep(Number(process.env.APPLY_DELAY_MS));
    writeFileSync(`/workspace/${dependency.name}.version`, to);
    const { GREETING, COUNT, AUTH, RUN_IMAGE } = process.env;
    writeFileSync("/workspace/env.json", JSON.stringify({ GREETING, COUNT, AUTH }));

    writeFileSync("/container-init/run.js", 'require("fs").writeFileSync("/workspace/run.txt", process.env.WHO);');
    await this.hostRun({
      image: RUN_IMAGE!,
      entrypoint: null,
      command: ["run", "/container-init/run.js"],
      env: [["WHO", "a container"]],
      workingDir: null,
    });

    const echoed = await fetch("https://postman-echo.com/headers", { headers: { Authorization: AUTH! } });
    const { headers } = await echoed.json() as { headers: Record<string, string> };
    writeFileSync("/workspace/echo.txt", headers.authorization ?? "");
  }
}

new E2eEcosystem().listen();
