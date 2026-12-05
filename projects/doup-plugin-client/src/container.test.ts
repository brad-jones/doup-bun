import { describe, expect, mock, test } from "bun:test";
import { PassThrough } from "node:stream";
import { ErrorCode } from "./errors.ts";
import { MountPermission, spawnPluginContainer } from "./container.ts";

function fakeDocker(inspect: () => Promise<unknown>) {
  const calls: string[] = [];
  const stream = new PassThrough();
  const container = {
    modem: { demuxStream: (s: PassThrough, out: PassThrough) => void s.pipe(out) },
    attach: async () => stream,
    start: async () => void calls.push("start"),
    stop: async () => void calls.push("stop"),
    remove: async () => void calls.push("remove"),
    putArchive: mock(async (_archive: Buffer, _options: unknown) => void calls.push("putArchive")),
  };
  const createContainer = mock(async (_options: Record<string, unknown>) => container);
  const docker = {
    getImage: () => ({ inspect }),
    pull: async () => {
      calls.push("pull");
      return {};
    },
    modem: { followProgress: (_s: unknown, done: (e: Error | null) => void) => done(null) },
    createContainer,
  };
  return { docker: docker as never, calls, createContainer, container };
}

describe("spawnPluginContainer", () => {
  test("pulls a missing image, mounts the directories & cleans up", async () => {
    const { docker, calls, createContainer } = fakeDocker(() => Promise.reject({ statusCode: 404 }));
    const transport = await spawnPluginContainer({
      image: "ghcr.io/acme/plugin:1",
      mounts: [
        { hostPath: "/tmp/ws", containerPath: "/workspace", permissions: MountPermission.ReadWrite },
        { hostPath: "/tmp/init", containerPath: "/container-init", permissions: MountPermission.ReadOnly },
      ],
      workingDir: "/workspace",
      env: { GITHUB_TOKEN: "secret", EMPTY: "" },
      docker,
    });
    expect(createContainer.mock.calls[0]![0]).toMatchObject({
      Image: "ghcr.io/acme/plugin:1",
      Labels: { "dev.doup.managed": "true" },
      OpenStdin: true,
      StdinOnce: true,
      Tty: false,
      WorkingDir: "/workspace",
      Env: ["GITHUB_TOKEN=secret", "EMPTY="],
      HostConfig: {
        NetworkMode: "none",
        Mounts: [
          { Type: "bind", Source: "/tmp/ws", Target: "/workspace", ReadOnly: false },
          { Type: "bind", Source: "/tmp/init", Target: "/container-init", ReadOnly: true },
        ],
      },
    });
    await transport.dispose!();
    expect(calls).toEqual(["pull", "start", "stop", "remove"]);
  });

  test("rejects invalid mounts before touching docker", async () => {
    const { docker, calls } = fakeDocker(() => Promise.resolve({}));
    const rw = MountPermission.ReadWrite;
    const error = await spawnPluginContainer({
      image: "plugin",
      mounts: [
        { hostPath: "relative", containerPath: "/a", permissions: rw },
        { hostPath: "/x", containerPath: "b", permissions: rw },
        { hostPath: "/y", containerPath: "/a/", permissions: rw },
      ],
      env: { "BAD=NAME": "x" },
      docker,
    }).catch((e) => e);
    expect(error).toMatchObject({ code: ErrorCode.InvalidInput });
    expect(error.causes).toHaveLength(4);
    expect(calls).toEqual([]);
  });

  test("does not pull an image that is present", async () => {
    const { docker, calls } = fakeDocker(() => Promise.resolve({}));
    const transport = await spawnPluginContainer({ image: "plugin", docker });
    await transport.dispose!();
    expect(calls).not.toContain("pull");
  });
});

describe("network access", () => {
  function fakeProxy(calls: string[]) {
    const attach = mock(async (_spec: Record<string, unknown>) => ({
      network: "doup-abc123",
      caCertPem: "-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----\n",
      dispose: async () => void calls.push("detach"),
    }));
    return { proxy: { attach } as never, attach };
  }

  test("attaches the plugin to its own network behind the proxy, with placeholders for secrets", async () => {
    const { docker, calls, createContainer, container } = fakeDocker(() => Promise.resolve({}));
    const { proxy, attach } = fakeProxy(calls);
    const transport = await spawnPluginContainer({
      image: "plugin",
      docker,
      network: { proxy, allow: ["api.github.com"], deny: ["10.0.0.0/8"] },
      secrets: {
        GITHUB_TOKEN: "ghp_real",
        NPM_TOKEN: { value: "npm_real", hosts: ["registry.npmjs.org"] },
      },
    });

    const spec = attach.mock.calls[0]![0] as { secrets: { name: string; placeholder: string; value: string }[] };
    expect(spec).toMatchObject({
      allow: ["api.github.com"],
      deny: ["10.0.0.0/8"],
      cache: true,
      secrets: [
        { name: "GITHUB_TOKEN", hosts: ["api.github.com"], value: "ghp_real" },
        { name: "NPM_TOKEN", hosts: ["registry.npmjs.org"], value: "npm_real" },
      ],
    });
    const options = createContainer.mock.calls[0]![0] as { Env: string[]; HostConfig: { NetworkMode: string } };
    expect(options.HostConfig.NetworkMode).toBe("doup-abc123");
    expect(options.Env).toContain("HTTPS_PROXY=http://doup-proxy:3128");
    expect(options.Env).toContain("SSL_CERT_FILE=/etc/doup/ca.pem");
    for (const { name, placeholder } of spec.secrets) {
      expect(placeholder).toMatch(/^doup_[0-9a-f]{40}$/);
      expect(options.Env).toContain(`${name}=${placeholder}`);
    }
    expect(options.Env.join("\n")).not.toContain("_real");

    const [archive, archiveOptions] = container.putArchive.mock.calls[0]!;
    expect(archiveOptions).toEqual({ path: "/" });
    expect(archive.toString("latin1")).toContain("etc/doup/ca.pem");
    expect(archive.toString("latin1")).toContain("CA\n-----END CERTIFICATE-----");

    await transport.dispose!();
    expect(calls).toEqual(["putArchive", "start", "stop", "remove", "detach"]);
  });

  test("rejects secrets the plugin can't be given", async () => {
    const { docker, calls } = fakeDocker(() => Promise.resolve({}));
    const { proxy } = fakeProxy(calls);
    const noNetwork = await spawnPluginContainer({ image: "plugin", docker, secrets: { TOKEN: "x" } }).catch((e) => e);
    expect(noNetwork.causes).toEqual(["secrets.TOKEN: secrets require network access, see network"]);

    const error = await spawnPluginContainer({
      image: "plugin",
      docker,
      env: { TOKEN: "x", HTTPS_PROXY: "http://elsewhere" },
      network: { proxy, deny: ["not a host"] },
      secrets: { TOKEN: "x", OTHER: { value: "y", hosts: [] } },
    }).catch((e) => e);
    expect(error).toMatchObject({ code: ErrorCode.InvalidInput });
    expect(error.causes).toEqual([
      "env.HTTPS_PROXY: is set by doup when network access is given",
      "network.deny: not a host: is not a host, IP address or CIDR range",
      "secrets.TOKEN: TOKEN is also set in env",
      "secrets.TOKEN: is only sent to the hosts in network.allow, which is empty, give it hosts of its own",
      "secrets.OTHER.hosts: must not be empty",
    ]);
    expect(calls).toEqual([]);
  });

  test("passes secrets with placeholders minted by the caller to the proxy, without adding them to env", async () => {
    const { docker, calls, createContainer } = fakeDocker(() => Promise.resolve({}));
    const { proxy, attach } = fakeProxy(calls);
    const placeholder = `doup_${"a".repeat(40)}`;
    const transport = await spawnPluginContainer({
      image: "plugin",
      docker,
      env: { AUTH_HEADER: `Bearer ${placeholder}` },
      network: { proxy, allow: ["api.github.com"] },
      secrets: { NPM_TOKEN: { value: "npm_real", hosts: ["registry.npmjs.org"] } },
      sessionSecrets: [{ name: "githubToken", placeholder, hosts: ["api.github.com"], value: "ghp_real" }],
    });
    const spec = attach.mock.calls[0]![0] as { secrets: Record<string, unknown>[] };
    expect(spec.secrets.map((s) => s.name)).toEqual(["NPM_TOKEN", "githubToken"]);
    expect(spec.secrets[1]).toEqual({ name: "githubToken", placeholder, hosts: ["api.github.com"], value: "ghp_real" });
    const { Env } = createContainer.mock.calls[0]![0] as { Env: string[] };
    expect(Env).toContain(`AUTH_HEADER=Bearer ${placeholder}`);
    expect(Env.some((e) => e.startsWith("githubToken="))).toBe(false);
    await transport.dispose!();
  });

  test("rejects session secrets the plugin can't be given", async () => {
    const { docker, calls } = fakeDocker(() => Promise.resolve({}));
    const { proxy } = fakeProxy(calls);
    const placeholder = `doup_${"b".repeat(40)}`;
    const secret = { name: "token", placeholder, hosts: ["example.com"], value: "x" };
    const noNetwork = await spawnPluginContainer({ image: "plugin", docker, sessionSecrets: [secret] })
      .catch((e) => e);
    expect(noNetwork.causes).toEqual(["sessionSecrets.0: secrets require network access, see network"]);

    const error = await spawnPluginContainer({
      image: "plugin",
      docker,
      network: { proxy },
      secrets: { token: { value: "y", hosts: ["example.com"] } },
      sessionSecrets: [secret, { ...secret, name: "other", hosts: [] }],
    }).catch((e) => e);
    expect(error).toMatchObject({ code: ErrorCode.InvalidInput });
    expect(error.causes).toEqual([
      "sessionSecrets.0.name: token is also in secrets",
      "sessionSecrets.1.placeholder: is used by more than one secret",
      "sessionSecrets.1.hosts: Too small: expected array to have >=1 items",
    ]);
    expect(calls).toEqual([]);
  });
});
