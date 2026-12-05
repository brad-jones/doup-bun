export {
  type BotNetwork,
  type BotSecret,
  type Concurrency,
  DEFAULT_CONCURRENCY,
  type DoupBotAuth,
  DoupBotConfigFile,
  type DoupBotRepo,
  type DoupBotRepoAuth,
  gitAuth,
  type HttpsAuth,
  type ProxyCacheOptions,
  type ProxyConfig,
  type RepoEnv,
  sharedAuthFor,
  type SshAuth,
} from "./src/bot.ts";
export { envValue, type Json, type JsonObject, layeredVarsToValue, merge, varsToValue } from "./src/env.ts";
export {
  ConfigError,
  type ConfigErrorDetail,
  type ConfigErrorDetailOf,
  type ConfigErrorKind,
  type SchemaViolation,
} from "./src/errors.ts";
export { ConfigFile, type ConfigFileClass, type Loaded, type LoadOptions, type View } from "./src/file.ts";
export {
  highestMatchingTag,
  type ImageRef,
  normalizeRange,
  OFFICIAL_REPOSITORY,
  parseImageRef,
  pluginName,
  type PluginRole,
} from "./src/image-ref.ts";
export { DoupLockFile, LOCK_FILE_NAME, LOCK_FILE_VERSION, type LockedImage, type LockedVersion } from "./src/lock.ts";
export { DoupRepoConfigFile, DoupRepoPlugin, type PluginNetworkConfig } from "./src/repo.ts";
export { type ResolvedNetwork, type ResolvedPlugin, type ResolveOptions, resolvePlugin } from "./src/resolve.ts";
