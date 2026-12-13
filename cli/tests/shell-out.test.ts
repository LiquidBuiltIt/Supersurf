import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { npxCommand } from 'shared';
import { npxTarget, npmTag, shellOut, packageCommand } from '../src/shell-out';
import { VERSION } from '../src/version';

describe('npxTarget', () => {
  it('pins the mcp package to the binary\'s own version', () => {
    expect(npxTarget('supersurf-mcp')).toBe(`supersurf-mcp@${VERSION}`);
  });

  it('pins the daemon package to the binary\'s own version', () => {
    expect(npxTarget('supersurf-daemon')).toBe(`supersurf-daemon@${VERSION}`);
  });

  it('never emits @latest', () => {
    expect(npxTarget('supersurf-mcp')).not.toContain('@latest');
    expect(npxTarget('supersurf-daemon')).not.toContain('@latest');
  });
});

/**
 * shellOut() itself was never invoked in any test before this — the direct
 * reason a hanging-promise regression (Promise<never>) reached a commit.
 * Mocks node:child_process the same way cli/tests/playbook-cli.test.ts does:
 * spread the real module, replace only `spawn`, track invocations in a
 * closure array, and drive the child's exit via a mutable shared object a
 * real child ALWAYS eventually fires so a caller can never hang on it.
 */
const spawned: { cmd: string; args: string[]; opts: any }[] = [];
const childExit: { code: number | null; signal: NodeJS.Signals | null } = { code: 0, signal: null };

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: vi.fn((cmd: string, args: string[], opts: any) => {
      spawned.push({ cmd, args, opts });
      const listeners = new Map<string, (...a: any[]) => void>();
      setImmediate(() => listeners.get('exit')?.(childExit.code, childExit.signal));
      return {
        on: vi.fn((event: string, cb: (...a: any[]) => void) => { listeners.set(event, cb); }),
        kill: vi.fn(),
      } as any;
    }),
  };
});

describe('shellOut', () => {
  beforeEach(() => {
    spawned.length = 0;
    childExit.code = 0;
    childExit.signal = null;
  });

  it('resolves the child\'s exit code, not undefined', async () => {
    childExit.code = 7;
    const code = await shellOut('supersurf-mcp', ['--debug']);
    expect(code).toBe(7);
  });

  it('turns a signal death into 128 + signum instead of hanging or resolving 0', async () => {
    const os = await import('node:os');
    childExit.code = null;
    childExit.signal = 'SIGTERM';
    const code = await shellOut('supersurf-daemon', []);
    expect(code).toBe(128 + os.constants.signals.SIGTERM);
  });

  it('spawns npx with inherited stdio and the pinned target, never @latest', async () => {
    await shellOut('supersurf-mcp', ['run']);
    const npx = npxCommand();
    expect(spawned[0].cmd).toBe(npx.cmd);
    expect(spawned[0].opts).toMatchObject({ stdio: 'inherit' });
    const target = spawned[0].args[npx.pre.length + 1];
    expect(target).toBe(`supersurf-mcp@${VERSION}`);
    expect(target.endsWith(`@${VERSION}`)).toBe(true);
    expect(target).not.toContain('@latest');
  });

  it('forwards the extra args after the pinned target', async () => {
    await shellOut('supersurf-daemon', ['start', '--port', '5555']);
    expect(spawned[0].args).toEqual([...npxCommand().pre, '--yes', `supersurf-daemon@${VERSION}`, 'start', '--port', '5555']);
  });
});

describe('npx through node (Windows shape, injected)', () => {
  const fake = () => ({ cmd: 'C:\\node\\node.exe', pre: ['C:\\node\\node_modules\\npm\\bin\\npx-cli.js'] });

  beforeEach(() => { spawned.length = 0; childExit.code = 0; childExit.signal = null; });

  it('spawns node <npx-cli.js> --yes <pkg>@<v> <args> with no shell option', async () => {
    await shellOut('supersurf-mcp', ['--debug'], fake);
    expect(spawned[0].cmd).toBe('C:\\node\\node.exe');
    expect(spawned[0].args).toEqual(['C:\\node\\node_modules\\npm\\bin\\npx-cli.js', '--yes', `supersurf-mcp@${VERSION}`, '--debug']);
    expect(spawned[0].opts).not.toHaveProperty('shell');
  });

  it('reports a missing Node/npx and resolves 1 without spawning', async () => {
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    const code = await shellOut('supersurf-mcp', [], () => { throw new Error('Node.js and npx must be on PATH (x).'); });
    expect(code).toBe(1);
    expect(spawned).toHaveLength(0);
    expect(err.mock.calls.join('')).toContain('Node.js and npx must be on PATH');
    err.mockRestore();
  });

  it('packageCommand labels the run as npx <pkg>@<v>', () => {
    expect(packageCommand('supersurf-daemon', fake).label).toBe(`npx supersurf-daemon@${VERSION}`);
  });
});

describe('shellOut under SUPERSURF_DEV_ENVIRONMENT', () => {
  let root: string;

  beforeEach(() => {
    spawned.length = 0;
    childExit.code = 0;
    childExit.signal = null;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-out-dev-'));
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'supersurf' }));
    for (const f of ['server/dist/cli.js', 'daemon/dist/main.js']) {
      fs.mkdirSync(path.dirname(path.join(root, f)), { recursive: true });
      fs.writeFileSync(path.join(root, f), '');
    }
    process.env.SUPERSURF_DEV_ENVIRONMENT = root;
  });
  afterEach(() => {
    delete process.env.SUPERSURF_DEV_ENVIRONMENT;
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('runs the clone\'s server under node instead of npx', async () => {
    await shellOut('supersurf-mcp', ['--debug']);
    expect(spawned[0].cmd).toBe('node');
    expect(spawned[0].args).toEqual([path.join(root, 'server/dist/cli.js'), '--debug']);
    expect(spawned[0].opts).toMatchObject({ stdio: 'inherit' });
  });

  it('runs the clone\'s daemon under node instead of npx', async () => {
    await shellOut('supersurf-daemon', ['status']);
    expect(spawned[0].args).toEqual([path.join(root, 'daemon/dist/main.js'), 'status']);
  });

  it('falls back to the pinned npx package when the root is not a SuperSurf repo', async () => {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'nope' }));
    const err = vi.spyOn(console, 'error').mockImplementation(() => {});
    await shellOut('supersurf-mcp', []);
    const npx = npxCommand();
    expect(spawned[0].cmd).toBe(npx.cmd);
    expect(spawned[0].args).toEqual([...npx.pre, '--yes', `supersurf-mcp@${VERSION}`]);
    err.mockRestore();
  });
});

describe('npmTag', () => {
  it('pins a release binary to its own version', () => {
    expect(npmTag('4.0.0')).toBe('4.0.0');
  });

  it('sends a dev build (no published version) to @latest', () => {
    expect(npmTag('0.0.0-dev')).toBe('latest');
  });
});
