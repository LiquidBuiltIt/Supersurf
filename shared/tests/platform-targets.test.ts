import { describe, it, expect } from 'vitest';
import { TARGETS, npmPackage, hostTarget, shimTarget, shimDirName } from '../platform/targets';

function withPlatform<T>(platform: string, arch: string, fn: () => T): T {
  const p = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const a = Object.getOwnPropertyDescriptor(process, 'arch')!;
  Object.defineProperty(process, 'platform', { value: platform });
  Object.defineProperty(process, 'arch', { value: arch });
  try { return fn(); } finally { Object.defineProperty(process, 'platform', p); Object.defineProperty(process, 'arch', a); }
}

describe('TARGETS', () => {
  it('lists the four shipped targets in release order', () => {
    expect(TARGETS.map((t) => `${t.goos}-${t.goarch}`)).toEqual(['linux-amd64', 'linux-arm64', 'darwin-amd64', 'darwin-arm64']);
    expect(TARGETS.map((t) => `${t.nodePlatform}-${t.nodeArch}`)).toEqual(['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64']);
    expect(TARGETS.map((t) => t.asset)).toEqual(['linux-x64', 'linux-arm64', 'darwin-x64', 'darwin-arm64']);
  });
});

describe('npmPackage', () => {
  it('names the per-platform shim package by Node platform and arch', () => {
    expect(TARGETS.map(npmPackage)).toEqual(['supersurf-mcp-linux-x64', 'supersurf-mcp-linux-arm64', 'supersurf-mcp-darwin-x64', 'supersurf-mcp-darwin-arm64']);
  });
});

describe('hostTarget', () => {
  it('maps a Node platform and arch to its row', () => {
    expect(hostTarget('linux', 'x64')?.goarch).toBe('amd64');
    expect(hostTarget('darwin', 'arm64')?.asset).toBe('darwin-arm64');
  });
  it('is null off the list', () => {
    expect(hostTarget('win32', 'x64')).toBeNull();
    expect(hostTarget('linux', 'ia32')).toBeNull();
  });
});

describe('shimTarget and shimDirName read process at call time', () => {
  it('names the shim dir for a supported host', () => {
    expect(withPlatform('linux', 'x64', shimTarget)).toBe('linux-amd64');
    expect(withPlatform('darwin', 'arm64', shimDirName)).toBe('darwin-arm64');
  });
  it('falls back to the Node names off the list', () => {
    expect(withPlatform('win32', 'x64', shimTarget)).toBeNull();
    expect(withPlatform('win32', 'x64', shimDirName)).toBe('win32-x64');
  });
});
