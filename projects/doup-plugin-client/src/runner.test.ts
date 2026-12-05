import { HostErrorCode, type RunRequest } from "@doup/plugin-ecosystem";
import { expect, mock, test } from "bun:test";
import { PassThrough } from "node:stream";
import { ContainerRunner, withTag } from "./runner.ts";

test("untagged images get the latest tag, so docker doesn't pull every tag", () => {
  expect(withTag("rust")).toBe("rust:latest");
  expect(withTag("rust:slim")).toBe("rust:slim");
  expect(withTag("localhost:5000/rust")).toBe("localhost:5000/rust:latest");
  expect(withTag("localhost:5000/rust:slim")).toBe("localhost:5000/rust:slim");
  expect(withTag("rust@sha256:abc")).toBe("rust@sha256:abc");
});

test("rejects invalid requests before touching docker", async () => {
  const runner = new ContainerRunner({ docker: {} as never, mounts: [], network: "none", caCertPem: null });
  const request: RunRequest = { image: "alpine", entrypoint: null, command: ["true"], env: [], workingDir: null };
  for (
    const invalid of [
      { command: [] },
      { image: " " },
      { entrypoint: "" },
      { workingDir: "relative" },
      { env: [["A=B", "c"]] as [string, string][] },
    ]
  ) {
    await expect(runner.run({ ...request, ...invalid })).rejects.toMatchObject({ code: HostErrorCode.InvalidRequest });
  }
  await runner.dispose();
  await expect(runner.run(request)).rejects.toMatchObject({ code: HostErrorCode.Runtime });
});

test("mounts a given cache volume & leaves it be when disposed", async () => {
  const calls: string[] = [];
  const createContainer = mock(async (_options: { HostConfig: { Mounts: unknown[] } }) => {
    const stream = new PassThrough();
    return {
      modem: { demuxStream: () => {} },
      putArchive: async () => {},
      attach: async () => stream,
      start: async () => void stream.resume().end(),
      wait: async () => ({ StatusCode: 0 }),
      remove: async () => {},
    };
  });
  const docker = {
    getImage: () => ({ inspect: async () => ({}) }),
    createContainer,
    createVolume: async () => void calls.push("createVolume"),
    getVolume: () => ({ remove: async () => void calls.push("removeVolume") }),
  };
  const runner = new ContainerRunner({
    docker: docker as never,
    mounts: [],
    network: "none",
    caCertPem: null,
    cacheVolume: "shared-cache",
  });
  await runner.run({ image: "alpine", entrypoint: null, command: ["true"], env: [], workingDir: null });
  expect(createContainer.mock.calls[0]![0].HostConfig.Mounts).toContainEqual({
    Type: "volume",
    Source: "shared-cache",
    Target: "/container-cache",
    ReadOnly: false,
  });
  await runner.dispose();
  expect(calls).toEqual([]);
});
