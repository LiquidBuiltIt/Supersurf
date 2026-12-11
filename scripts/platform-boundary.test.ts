import { describe, it, expect } from 'vitest';
import { execFileSync } from 'child_process';
import { existsSync, readFileSync, readdirSync } from 'fs';
import { resolve } from 'path';

/**
 * OS-specific code lives in shared/platform/ (TS) and in *_unix.go / *_windows.go (Go shim).
 * This test fails on any new OS-specific site outside them, and on any moved site whose
 * BASELINE row was not deleted. Plan: docs/superpowers/plans/2026-12-11-platform-seams.md.
 * It guards against drift, not against a determined dodge (`process['kill']`); review catches that.
 */
const ROOT = resolve(__dirname, '..');

const TS_RULES: Record<string, RegExp> = {
  platform: /\bprocess\.platform\b|\bos\.platform\(\)/g,
  kill: /\bprocess\.kill\((?![^)]*,\s*0\s*\))/g,
  net: /^import\s+(?!type\b)[^\n]*\bfrom\s+'(?:node:)?net'|require\('(?:node:)?net'\)/gm,
  proc: /['"`]\/proc\//g,
};
const GO_RULE = /syscall\.Flock|Setsid|"unix"/g;

/** Files that may name the platform: a per-OS table lives there by design. */
const PLATFORM_ALLOWED = new Set(['daemon/src/profiles/chrome.ts', 'shared/keychain/index.ts']);

/** Sites not yet behind a seam: rule -> file -> count. Each seam PR deletes its rows. Empty when done. */
const BASELINE: Record<string, Record<string, number>> = {
  platform: { 'shared/dev-source.ts': 1, 'shared/relay.ts': 3 },
  kill: {
    'daemon/src/cli-commands.ts': 2, 'daemon/src/handoff.ts': 3, 'daemon/src/ipc.ts': 1, 'daemon/src/main.ts': 4,
    'daemon/src/profiles/chrome.ts': 1, 'daemon/src/profiles/registry.ts': 1, 'server/src/daemon-spawn.ts': 2,
  },
  net: {
    'daemon/src/cli-commands.ts': 1, 'daemon/src/handoff.ts': 1, 'daemon/src/ipc.ts': 1,
    'server/src/daemon-spawn.ts': 1, 'shared/daemon-ipc/client.ts': 1, 'shared/daemon-paths.ts': 1,
  },
  proc: { 'daemon/src/handoff.ts': 1, 'daemon/src/resume.ts': 2 },
  go: { 'server/shim/ensure.go': 3, 'server/shim/relay.go': 2 },
};

function tsFiles(): string[] {
  const out = execFileSync('git', ['ls-files', '--cached', '--others', '--exclude-standard', '--',
    'shared', 'daemon/src', 'engine/src', 'server/src', 'cli/src'], { cwd: ROOT, encoding: 'utf8' });
  return [...new Set(out.split('\n'))]
    .filter((f) => f.endsWith('.ts') && existsSync(resolve(ROOT, f)))
    .filter((f) => !f.startsWith('shared/tests/') && !f.startsWith('shared/platform/') && f !== 'shared/vitest.config.ts')
    .filter((f) => !f.includes('/dist/') && !/\.old\.ts$|\.old\//.test(f));
}

function hits(): Record<string, Record<string, number>> {
  const found: Record<string, Record<string, number>> = {};
  const add = (rule: string, file: string, n: number) => { if (n) (found[rule] ??= {})[file] = n; };
  for (const f of tsFiles()) {
    const src = readFileSync(resolve(ROOT, f), 'utf8');
    for (const [rule, re] of Object.entries(TS_RULES)) {
      if (rule === 'platform' && PLATFORM_ALLOWED.has(f)) continue;
      add(rule, f, src.match(re)?.length ?? 0);
    }
  }
  const shim = resolve(ROOT, 'server/shim');
  for (const name of readdirSync(shim).filter((n) => n.endsWith('.go') && !/_(test|unix|windows)\.go$/.test(n))) {
    add('go', `server/shim/${name}`, readFileSync(resolve(shim, name), 'utf8').match(GO_RULE)?.length ?? 0);
  }
  return found;
}

describe('platform boundary', () => {
  it('OS-specific sites outside shared/platform/ and *_unix.go equal the baseline exactly', () => {
    expect(hits()).toEqual(BASELINE);
  });

  it('every _unix.go file is kept out of Windows builds', () => {
    const shim = resolve(ROOT, 'server/shim');
    for (const name of readdirSync(shim).filter((n) => n.endsWith('_unix.go'))) {
      expect(readFileSync(resolve(shim, name), 'utf8').startsWith('//go:build !windows\n'), name).toBe(true);
    }
  });
});
