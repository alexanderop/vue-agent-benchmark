export { DockerContainer, type ShellExecOptions } from './container.ts'
export {
  type DockerEnvironment,
  type DockerResult,
  docker,
  dockerOrThrow,
  ensureNetwork,
  imageExists,
  removeContainer,
  removeNetwork,
  requireDocker,
  shellQuote,
} from './docker.ts'
export {
  type EgressProxyHandle,
  type EgressProxyOptions,
  startEgressProxy,
  summarizeEgressLog,
} from './egress.ts'
export {
  assertFixtureSha,
  type FixturePaths,
  fixturePaths,
  prepareFixture,
  readHeadSha,
} from './fixture.ts'
export {
  buildPreparedImage,
  type ImagePlan,
  planImage,
  renderDockerfile,
} from './image.ts'
export {
  type AttemptSandbox,
  createAttemptSandbox,
  type IsolationReport,
  type SandboxOptions,
  toDockerName,
  verifyIsolation,
} from './sandbox.ts'
