/**
 * Build targets: Go names (shim binaries), Node names (host detection) and release asset names.
 * Zero imports so scripts/ can load it with tsx. Reads `process` at call time (tests redefine it).
 *
 * @module platform/targets
 */
export interface Target { goos: string; goarch: string; nodePlatform: string; nodeArch: string; asset: string }

/** The shipped targets, in release order. Windows (`windows-amd64`) joins with the Windows epic. */
export const TARGETS: readonly Target[] = [
  { goos: 'linux', goarch: 'amd64', nodePlatform: 'linux', nodeArch: 'x64', asset: 'linux-x64' },
  { goos: 'linux', goarch: 'arm64', nodePlatform: 'linux', nodeArch: 'arm64', asset: 'linux-arm64' },
  { goos: 'darwin', goarch: 'amd64', nodePlatform: 'darwin', nodeArch: 'x64', asset: 'darwin-x64' },
  { goos: 'darwin', goarch: 'arm64', nodePlatform: 'darwin', nodeArch: 'arm64', asset: 'darwin-arm64' },
];

/** The npm package that holds this target's `supersurf-server` binary (an optional dependency of supersurf-mcp). */
export const npmPackage = (t: Target): string => `supersurf-mcp-${t.nodePlatform}-${t.nodeArch}`;

export function hostTarget(platform: string = process.platform, arch: string = process.arch): Target | null {
  return TARGETS.find((t) => t.nodePlatform === platform && t.nodeArch === arch) ?? null;
}

/** `<goos>-<goarch>` of the shim binary for this host (linux/darwin x amd64/arm64); null on any other platform or arch. */
export function shimTarget(): string | null {
  const t = hostTarget();
  return t ? `${t.goos}-${t.goarch}` : null;
}

/** The `server/bin/<dir>` name for this host: the shim target, else the Node names (a dir that never exists). */
export function shimDirName(): string {
  return shimTarget() ?? `${process.platform}-${process.arch}`;
}
