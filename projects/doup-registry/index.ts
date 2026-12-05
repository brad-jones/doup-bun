export { RegistryClient, type RegistryClientOptions } from "./src/client.ts";
export {
  type Credentials,
  type CredentialsProvider,
  dockerConfigCredentials,
  type DockerConfigOptions,
} from "./src/credentials.ts";
export { RegistryError, type RegistryErrorDetail, type RegistryErrorKind } from "./src/errors.ts";
export { apiHost, DOCKER_HUB, isLoopback, parseRepository, type Repository } from "./src/repository.ts";
