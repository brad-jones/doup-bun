import {
  type Dependency,
  EcosystemPlugin,
  guestError as ecosystemError,
  HostErrorCode,
  type RunOutput,
  type RunRequest,
} from "@doup/plugin-ecosystem";
import {
  guestError as platformError,
  PlatformPlugin,
  type PullRequest,
  type PullRequestContent,
} from "@doup/plugin-platform";
import { describe, expect, mock, test } from "bun:test";
import { PassThrough } from "node:stream";
import * as rpc from "vscode-jsonrpc/node";
import pkg from "../package.json" with { type: "json" };
import { EcosystemPluginClient, ErrorCode, PlatformPluginClient, PluginError } from "../index.ts";

const dependency: Dependency = {
  name: "serde",
  registry: null,
  occurrences: [{ manifestPath: "Cargo.toml", lockPath: null, currentVersion: "1.0.100", lockedVersion: null }],
  currentVersion: "1.0.100",
};

const content: PullRequestContent = {
  baseBranch: "main",
  title: "Update serde",
  body: "body",
  version: "1.0.228",
  fingerprint: "rev-1",
};

const pullRequest = (number: number): PullRequest => ({
  number,
  url: `https://example.com/pull/${number}`,
  headBranch: "doup/serde",
  baseBranch: "main",
  version: "1.0.228",
  fingerprint: "rev-1",
});

/** Two pairs of streams, cross wired so that a server & a client can talk to each other. */
function pipes() {
  const toServer = new PassThrough();
  const toClient = new PassThrough();
  return {
    server: [new rpc.StreamMessageReader(toServer), new rpc.StreamMessageWriter(toClient)] as const,
    client: { reader: new rpc.StreamMessageReader(toClient), writer: new rpc.StreamMessageWriter(toServer) },
  };
}

const runRequest = {
  image: "alpine",
  entrypoint: null,
  command: ["true"],
  env: [["TOKEN", "doup_placeholder"]] as [string, string][],
  workingDir: null,
};

class TestEcosystem extends EcosystemPlugin {
  hostVersions: string[] = [];
  hostRunOutput: unknown;
  hostRunError: unknown;

  discoverDeps() {
    return [dependency];
  }
  lookupVersions(dep: Dependency) {
    if (dep.name === "missing") throw ecosystemError(ErrorCode.NotFound, ["no such crate", "registry said 404"]);
    return dep.name === "current" ? null : { next: "1.0.228", latest: null };
  }
  fetchReleaseNotes(_dep: Dependency, to: string) {
    return [{ version: to, url: "https://example.com", body: "notes" }];
  }
  async applyUpdates(_dep: Dependency, _to: string) {
    this.hostVersions.push(await this.hostVersion());
    try {
      this.hostRunOutput = await this.hostRun(runRequest);
    } catch (e) {
      this.hostRunError = e;
    }
  }
}

class TestPlatform extends PlatformPlugin {
  hostVersions: string[] = [];
  closed: Array<[number, string | null]> = [];

  createPr(_headBranch: string, _content: PullRequestContent) {
    return pullRequest(1);
  }
  updatePr(number: number, _content: PullRequestContent) {
    return pullRequest(number);
  }
  async closePr(number: number, comment: string | null) {
    this.hostVersions.push(await this.hostVersion());
    this.closed.push([number, comment]);
    return pullRequest(number);
  }
  listOpenPrs(prefix: string) {
    return prefix === "none" ? [] : [pullRequest(1), pullRequest(2)];
  }
  listClosedPrs(branches: string[]) {
    return branches.map((_, i) => pullRequest(i));
  }
}

async function connectEcosystem(run?: (request: RunRequest) => Promise<RunOutput>) {
  const { server, client } = pipes();
  const plugin = new TestEcosystem();
  plugin.listen(...server);
  return { plugin, client: await EcosystemPluginClient.connect({ ...client, run }) };
}

async function connectPlatform() {
  const { server, client } = pipes();
  const plugin = new TestPlatform();
  plugin.listen(...server);
  return { plugin, client: await PlatformPluginClient.connect(client) };
}

describe("EcosystemPluginClient", () => {
  test("round trips every method", async () => {
    const { client } = await connectEcosystem();
    expect(await client.discoverDeps()).toEqual([dependency]);
    expect(await client.lookupVersions(dependency)).toEqual({ next: "1.0.228", latest: null });
    expect(await client.lookupVersions({ ...dependency, name: "current" })).toBeNull();
    expect(await client.fetchReleaseNotes(dependency, "1.0.228")).toEqual([
      { version: "1.0.228", url: "https://example.com", body: "notes" },
    ]);
    expect(await client.applyUpdates(dependency, "1.0.228")).toBeUndefined();
    await client.dispose();
  });

  test("maps plugin errors to PluginError", async () => {
    const { client } = await connectEcosystem();
    const error = await client.lookupVersions({ ...dependency, name: "missing" }).catch((e) => e);
    expect(error).toBeInstanceOf(PluginError);
    expect(error).toMatchObject({
      code: ErrorCode.NotFound,
      kind: "notFound",
      causes: ["no such crate", "registry said 404"],
    });
    await client.dispose();
  });

  test("rejects invalid input before sending it", async () => {
    const { client } = await connectEcosystem();
    const error = await client.lookupVersions({ name: 1 } as never).catch((e) => e);
    expect(error).toMatchObject({ code: ErrorCode.InvalidInput, kind: "invalidInput" });
    await client.dispose();
  });

  test("serves host.version from package.json & host.run only when the plugin was started by doup", async () => {
    const { plugin, client } = await connectEcosystem();
    await client.applyUpdates(dependency, "1.0.228");
    expect(plugin.hostVersions).toEqual([pkg.version]);
    expect(plugin.hostRunError).toMatchObject({
      code: HostErrorCode.Runtime,
      message: expect.stringContaining("unavailable"),
    });
    await client.dispose();
  });

  test("runs containers for the plugin with host.run", async () => {
    const run = mock(async (_request: RunRequest): Promise<RunOutput> => ({ stdout: "updated", stderr: "" }));
    const { plugin, client } = await connectEcosystem(run);
    await client.applyUpdates(dependency, "1.0.228");
    expect(run.mock.calls).toEqual([[runRequest]]);
    expect(plugin.hostRunOutput).toEqual({ stdout: "updated", stderr: "" });
    await client.dispose();
  });

  test("passes host.run failures on to the plugin", async () => {
    const exit = { code: 3, stdout: "", stderr: "oops" };
    const { plugin, client } = await connectEcosystem(async () => {
      throw new rpc.ResponseError(HostErrorCode.Exited, "`true` in alpine exited with code 3", exit);
    });
    await client.applyUpdates(dependency, "1.0.228");
    expect(plugin.hostRunError).toMatchObject({ code: HostErrorCode.Exited, data: exit });
    await client.dispose();
  });

  test("rejects an invalid host.run request, even when the plugin skips its own validation", async () => {
    const { server, client: transport } = pipes();
    let error: unknown;
    const plugin = new (class extends TestEcosystem {
      override async applyUpdates() {
        error = await connection.sendRequest("host.run", { request: { image: "alpine" } }).catch((e) => e);
      }
    })();
    const connection = plugin.listen(...server);
    const run = mock(async () => ({ stdout: "", stderr: "" }));
    const client = await EcosystemPluginClient.connect({ ...transport, run });
    await client.applyUpdates(dependency, "1.0.228");
    expect(error).toMatchObject({ code: HostErrorCode.InvalidRequest });
    expect(run).not.toHaveBeenCalled();
    await client.dispose();
  });

  test("only permits host.run during applyUpdates", async () => {
    const { server, client: transport } = pipes();
    const connection = new TestEcosystem().listen(...server);
    const client = await EcosystemPluginClient.connect(transport);
    const request = { image: "alpine", entrypoint: null, command: ["true"], env: [], workingDir: null };
    const error = await connection.sendRequest("host.run", { request }).catch((e) => e);
    expect(error).toMatchObject({ code: -32020 });
    await client.applyUpdates(dependency, "1.0.228");
    // The permission ends with the call.
    expect(await connection.sendRequest("host.run", { request }).catch((e) => e)).toMatchObject({ code: -32020 });
    await client.dispose();
  });

  test("fails pending calls when the plugin goes away", async () => {
    const toServer = new PassThrough();
    const toClient = new PassThrough();
    const client = await EcosystemPluginClient.connect({
      reader: new rpc.StreamMessageReader(toClient),
      writer: new rpc.StreamMessageWriter(toServer),
    });
    const pending = client.discoverDeps();
    toClient.end();
    expect(await pending.catch((e) => e)).toBeInstanceOf(PluginError);
  });
});

describe("PlatformPluginClient", () => {
  test("round trips every method", async () => {
    const { plugin, client } = await connectPlatform();
    expect(await client.createPr("doup/serde", content)).toEqual(pullRequest(1));
    expect(await client.updatePr(7, content)).toEqual(pullRequest(7));
    expect(await client.closePr(3, "superseded")).toEqual(pullRequest(3));
    expect(await client.closePr(4)).toEqual(pullRequest(4));
    expect(plugin.closed).toEqual([[3, "superseded"], [4, null]]);
    expect(await client.listOpenPrs("doup/")).toEqual([pullRequest(1), pullRequest(2)]);
    expect(await client.listClosedPrs(["a", "b"])).toEqual([pullRequest(0), pullRequest(1)]);
    expect(plugin.hostVersions).toEqual([pkg.version, pkg.version]);
    await client.dispose();
  });

  test("does not serve host.run to a platform plugin", async () => {
    const { server, client: transport } = pipes();
    const connection = new TestPlatform().listen(...server);
    const client = await PlatformPluginClient.connect(transport);
    const error = await connection.sendRequest("host.run", { request: {} }).catch((e) => e);
    expect((error as rpc.ResponseError).code).toBe(rpc.ErrorCodes.MethodNotFound);
    await client.dispose();
  });

  test("surfaces an unsupported inspectBranches", async () => {
    const { client } = await connectPlatform();
    const error = await client.inspectBranches("doup/").catch((e) => e);
    expect(error).toMatchObject({ code: ErrorCode.Unsupported, kind: "unsupported" });
    await client.dispose();
  });

  test("rejects an invalid pull request content", async () => {
    const { client } = await connectPlatform();
    const error = await client.createPr("b", { ...content, fingerprint: "has space" }).catch((e) => e);
    expect(error).toMatchObject({ code: ErrorCode.InvalidInput });
    await client.dispose();
  });

  test("reports an invalid result from the plugin", async () => {
    const { server, client: transport } = pipes();
    const plugin = new (class extends TestPlatform {
      override listOpenPrs() {
        return [{ nope: true }] as never;
      }
    })();
    plugin.listen(...server);
    const client = await PlatformPluginClient.connect(transport);
    const error = await client.listOpenPrs("x").catch((e) => e);
    expect(error).toBeInstanceOf(PluginError);
    expect(error.code).toBe(platformError(ErrorCode.Other).code);
    await client.dispose();
  });
});
