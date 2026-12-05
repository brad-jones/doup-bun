export type {
  Dependency,
  Occurrence,
  ReleaseNote,
  RunExit,
  RunOutput,
  RunRequest,
  Versions,
} from "@doup/plugin-ecosystem";
export type {
  BranchComparison,
  PullRequest,
  PullRequestContent,
  RemoteBranch,
  RemoteBranches,
} from "@doup/plugin-platform";
export type { CacheStats, OidcCredential, SessionSecret } from "@doup/proxy";
export { PluginClient } from "./src/client.ts";
export {
  type ConnectOptions,
  type Mount,
  MountPermission,
  type NetworkOptions,
  type PluginContainerOptions,
  type PluginTransport,
  type Secret,
} from "./src/container.ts";
export { EcosystemPluginClient } from "./src/ecosystem.ts";
export { ErrorCode, PluginError } from "./src/errors.ts";
export { PlatformPluginClient } from "./src/platform.ts";
export {
  CA_CERT_PATH,
  DEFAULT_PROXY_IMAGE,
  DoupProxy,
  type DoupProxyOptions,
  githubActionsIdToken,
  type ProxyAttachment,
  type ProxyCacheOptions,
  type ProxyLogEntry,
} from "./src/proxy.ts";
