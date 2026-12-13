export { FileLogger, LOG_ROOT, sanitizeFilename, truncateString, replacer } from './logger/logger';
export type { DebugMode } from './logger/logger';

export {
  ConfigService,
  HARDCODED_DEFAULTS,
  SCAFFOLD_DEFAULTS,
  loadJsonConfig,
  loadEnvConfig,
  ensureConfigFile,
} from './config/index';
export type {
  Config,
  PartialConfig,
  ConfigSource,
  ConfigInputs,
  LoadResult,
  ScaffoldResult,
  ScreenshotOmitPathMode,
} from './config/index';

export { QUERY_DEEP_SOURCE, QUERY_ALL_DEEP_SOURCE } from './dom/shadow-walker';

export { daemonCommand } from './commands/index';

export { redactForLog } from './daemon-ipc/redact';

export {
  shouldShowUpgradeNotice,
  checkAndTouchVersionState,
  defaultVersionStatePath,
  UPGRADE_NOTICE_MESSAGE,
} from './version-state/index';
export type { VersionCheckResult, VersionState } from './version-state/index';

export {
  getKeychainBackend,
  InMemoryKeychainBackend,
  MacosKeychainBackend,
  LinuxKeychainBackend,
  KeychainError,
  KeychainNotAvailableError,
  SUPERSURF_SERVICE,
} from './keychain/index';
export type { KeychainBackend, CredentialEntry } from './keychain/index';

export { DaemonClient } from './daemon-ipc/client';
export type { IExtensionTransport, DialogEvent } from './daemon-ipc/types';
export { takePiggyback } from './daemon-ipc/piggyback';
export { versionMismatch, isVersionMismatch } from './daemon-ipc/link';
export type { DaemonLink, OpenLinkOptions, DaemonStatusReply, VersionMismatchError } from './daemon-ipc/link';
export { LoggerRegistry, getLogger, getRegistry, createLog } from './logger/registry';

export { devSource } from './dev-source';
export type { DevComponent } from './dev-source';

export {
  supersurfDir,
  sockPath,
  pidPath,
  readDaemonPid,
  isProcessAlive,
  isDaemonRunning,
  isSocketLive,
} from './daemon-paths';

export { validPort, shimTarget, findShimBinary, probeShim, shimArgs, execReplace, readRelaySwitch } from './relay';
export type { ExecDeps } from './relay';
export { stopProcess, isZombie, processArgv, canInspectProcesses, npxCommand, hasGracefulSignal, pidRunsImage } from './platform/process';
export { sendDaemonStop } from './daemon-ipc/stop';
export type { StopOptions } from './platform/process';
export { connectEndpoint, listenEndpoint, isEndpointLive, endpointId, sameEndpoint, endpointNode, readEndpointFile, connectTcpEndpoint, listenTcpEndpoint, isTcpEndpointLive } from './platform/endpoint';
export type { EndpointId, EndpointFile } from './platform/endpoint';
export { replaceFile, replaceFileWith } from './platform/fs';
export { extractTarGz, zipFiles, zipTool } from './platform/archive';
