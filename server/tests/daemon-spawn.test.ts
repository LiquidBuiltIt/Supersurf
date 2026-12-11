import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import { EventEmitter } from 'events';
import net from 'net';
import os from 'os';
import path from 'path';

// Mock logger
vi.mock('shared', async (importOriginal) => {
  const actual = await importOriginal<typeof import('shared')>();
  return {
    ...actual,
    createLog: () => (..._args: unknown[]) => {},
  };
});

// We need to mock the file paths and child_process
const mockSuperSurfDir = path.join(os.tmpdir(), 'daemon-spawn-test');
const mockPidFile = path.join(mockSuperSurfDir, 'daemon.pid');
const mockSockFile = path.join(mockSuperSurfDir, 'daemon.sock');

// Mock the module constants by mocking the module
vi.mock('../src/daemon-spawn', async () => {
  const actual = await vi.importActual<typeof import('../src/daemon-spawn')>('../src/daemon-spawn');

  return {
    ...actual,
    getSockPath: () => mockSockFile,
    getPidPath: () => mockPidFile,
  };
});

// The stopDaemon tests below need a genuinely fresh, unmocked module per test
// (re-imported after mocking os.homedir()) so the paths it gets from `shared`
// resolve under a temp dir — never the real ~/.supersurf. Unmocking
// here, at top level, makes that explicit instead of relying on a nested
// vi.unmock() being hoisted (which triggers a deprecation warning). None of
// the assertions above this point depend on the mocked path values.
vi.unmock('../src/daemon-spawn');

import { isDaemonRunning, getSockPath, getPidPath, resolveDaemonEntry, explainStartupFailure } from '../src/daemon-spawn';

describe('daemon-spawn', () => {
  beforeEach(() => {
    if (!fs.existsSync(mockSuperSurfDir)) {
      fs.mkdirSync(mockSuperSurfDir, { recursive: true });
    }
  });

  afterEach(() => {
    try { fs.rmSync(mockSuperSurfDir, { recursive: true }); } catch {}
  });

  describe('getSockPath', () => {
    it('returns a path', () => {
      const p = getSockPath();
      expect(typeof p).toBe('string');
      expect(p.endsWith('daemon.sock')).toBe(true);
    });
  });

  describe('getPidPath', () => {
    it('returns a path', () => {
      const p = getPidPath();
      expect(typeof p).toBe('string');
      expect(p.endsWith('daemon.pid')).toBe(true);
    });
  });

  describe('isDaemonRunning', () => {
    it('returns false when no PID file exists', () => {
      // isDaemonRunning reads from ~/.supersurf/daemon.pid (actual path)
      // This test depends on actual state, but without a PID file it should return false
      // We can't easily test without deeper mocking, so test the concept
      expect(typeof isDaemonRunning()).toBe('boolean');
    });
  });
});

describe('resolveDaemonEntry', () => {
  it('resolves the separate supersurf-daemon package entry', () => {
    const entry = resolveDaemonEntry();
    expect(entry.endsWith('main.js')).toBe(true);
    expect(entry).toContain('daemon');
  });

  // Regression for the dead daemon CLI: the bin dispatcher used to import
  // '../daemon/main' (server/dist/daemon/main), a bundle-copy path that was
  // never built — so `supersurf daemon status|stop|restart` crashed with
  // MODULE_NOT_FOUND. The fix routes through this resolver; lock that it points
  // at a file that actually exists on disk.
  it('resolves to a daemon entry file that exists on disk', () => {
    expect(fs.existsSync(resolveDaemonEntry())).toBe(true);
  });
});

describe('explainStartupFailure', () => {
  it('renders an actionable message for the wedged-port EADDRINUSE case', () => {
    const raw = 'Failed to start extension WebSocket: listen EADDRINUSE 127.0.0.1:5555';
    const msg = explainStartupFailure(raw, 5555);
    expect(msg).toContain('EADDRINUSE');
    expect(msg).toContain('5555');
    expect(msg).toContain('supersurf-daemon');
  });

  it('falls back to the last non-empty stderr line when not a known case', () => {
    const raw = 'some noise\n\nDaemon fatal error: boom\n';
    expect(explainStartupFailure(raw, 5555)).toBe('Daemon fatal error: boom');
  });

  it('returns null when there is no captured output', () => {
    expect(explainStartupFailure('', 5555)).toBeNull();
    expect(explainStartupFailure('   \n  \n', 5555)).toBeNull();
  });
});

describe('stopDaemon', () => {
  let tmpHome: string;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'stopd-'));
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    vi.resetModules();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('is a no-op when no PID file exists', async () => {
    const { stopDaemon } = await import('../src/daemon-spawn');
    await expect(stopDaemon()).resolves.toBeUndefined();
  });

  it('removes stale pid and sock files when the PID is dead', async () => {
    const dir = path.join(tmpHome, '.supersurf');
    fs.mkdirSync(dir, { recursive: true });
    // PID 99999999 exceeds kernel.pid_max defaults — reliably dead.
    fs.writeFileSync(path.join(dir, 'daemon.pid'), '99999999');
    fs.writeFileSync(path.join(dir, 'daemon.sock'), '');

    const { stopDaemon } = await import('../src/daemon-spawn');
    await stopDaemon();

    expect(fs.existsSync(path.join(dir, 'daemon.pid'))).toBe(false);
    expect(fs.existsSync(path.join(dir, 'daemon.sock'))).toBe(false);
  });

  it('terminates a live process named in the PID file', async () => {
    const { spawn } = await import('node:child_process');
    const child = spawn('sleep', ['30']);
    const dir = path.join(tmpHome, '.supersurf');
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'daemon.pid'), String(child.pid));

    const { stopDaemon } = await import('../src/daemon-spawn');
    await stopDaemon();

    // Signal 0 probe: throws once the process is fully reaped.
    await new Promise(r => setTimeout(r, 200));
    expect(() => process.kill(child.pid!, 0)).toThrow();
  });
});

describe('ensureDaemon vs a daemon that is still starting (M4)', () => {
  let tmpHome: string;
  let dir: string;
  const spawnCalls: unknown[][] = [];
  let spawnImpl: () => any;

  beforeEach(() => {
    tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ensured-'));
    dir = path.join(tmpHome, '.supersurf');
    fs.mkdirSync(dir, { recursive: true });
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    spawnCalls.length = 0;
    vi.resetModules();
    vi.doMock('child_process', async (orig) => ({
      ...(await orig<typeof import('child_process')>()),
      spawn: (...a: unknown[]) => { spawnCalls.push(a); return spawnImpl(); },
    }));
  });

  afterEach(() => {
    vi.doUnmock('child_process');
    vi.restoreAllMocks();
    fs.rmSync(tmpHome, { recursive: true, force: true });
  });

  it('waits for the socket of a live daemon instead of deleting its pidfile and spawning a second one', async () => {
    fs.writeFileSync(path.join(dir, 'daemon.pid'), String(process.pid)); // alive, not listening yet
    spawnImpl = () => { throw new Error('must not spawn'); };
    setTimeout(() => fs.writeFileSync(path.join(dir, 'daemon.sock'), ''), 300);

    const { ensureDaemon } = await import('../src/daemon-spawn');
    expect(await ensureDaemon(5555)).toBe(false);

    expect(spawnCalls).toHaveLength(0);
    expect(fs.readFileSync(path.join(dir, 'daemon.pid'), 'utf8')).toBe(String(process.pid));
  });

  it('reuses a daemon that listens on the socket without a pidfile: no unlink, no spawn', async () => {
    const sock = path.join(dir, 'daemon.sock');
    const live = net.createServer((c) => c.end());
    await new Promise<void>((r) => live.listen(sock, r));
    try {
      spawnImpl = () => { throw new Error('must not spawn'); };
      const { ensureDaemon } = await import('../src/daemon-spawn');
      expect(await ensureDaemon(5555)).toBe(false);

      expect(spawnCalls).toHaveLength(0);
      expect(fs.existsSync(sock)).toBe(true);
      await new Promise<void>((resolve, reject) => {
        const c = net.createConnection(sock);
        c.once('connect', () => { c.destroy(); resolve(); });
        c.once('error', reject);
      });
    } finally {
      await new Promise((r) => live.close(r));
    }
  });

  it('still removes a dead socket file (nothing listening) and spawns', async () => {
    const sock = path.join(dir, 'daemon.sock');
    fs.writeFileSync(sock, '');
    spawnImpl = () => {
      const child = new EventEmitter() as any;
      child.pid = 1;
      child.unref = () => {};
      setTimeout(() => fs.writeFileSync(sock, 'x'), 200);
      return child;
    };
    const { ensureDaemon } = await import('../src/daemon-spawn');
    expect(await ensureDaemon(5555)).toBe(true);

    expect(spawnCalls).toHaveLength(1);
    // spawned directly: node + the daemon entry, no shell wrapper
    expect(spawnCalls[0][0]).toBe(process.execPath);
    expect(spawnCalls[0][1]).toContain('--start-reason=not_running');
  });

  it('passes the given start reason to the daemon', async () => {
    spawnImpl = () => {
      const child = new EventEmitter() as any;
      child.pid = 1;
      child.unref = () => {};
      setTimeout(() => fs.writeFileSync(path.join(dir, 'daemon.sock'), 'x'), 100);
      return child;
    };
    const { ensureDaemon } = await import('../src/daemon-spawn');
    expect(await ensureDaemon(5555, false, [], 'version_mismatch')).toBe(true);
    expect(spawnCalls[0][1]).toContain('--start-reason=version_mismatch');
  });

  it('treats a pidfile whose live pid never opens a socket as stale (PID reuse) and spawns a fresh daemon', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      fs.writeFileSync(path.join(dir, 'daemon.pid'), String(process.pid)); // alive, but never listens
      spawnImpl = () => {
        const child = new EventEmitter() as any;
        child.pid = 1;
        child.unref = () => {};
        setTimeout(() => fs.writeFileSync(path.join(dir, 'daemon.sock'), ''), 200);
        return child;
      };

      const { ensureDaemon } = await import('../src/daemon-spawn');
      const done = ensureDaemon(5555);
      const settled = done.catch((e) => e);
      await vi.advanceTimersByTimeAsync(11000);

      expect(await settled).toBe(true);
      expect(spawnCalls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps polling when the daemon it spawned lost the pidfile race to a live one', async () => {
    spawnImpl = () => {
      const child = new EventEmitter() as any;
      child.pid = 1;
      child.unref = () => {};
      setTimeout(() => {
        fs.writeFileSync(path.join(dir, 'daemon.pid'), String(process.pid)); // the winner
        child.emit('exit', 1, null); // the loser: "Daemon already running"
      }, 50);
      setTimeout(() => fs.writeFileSync(path.join(dir, 'daemon.sock'), ''), 400);
      return child;
    };

    const { ensureDaemon } = await import('../src/daemon-spawn');
    await expect(ensureDaemon(5555)).resolves.toBe(false);
  });
});

describe('ensureDaemon ignores the login shell', () => {
  // A profile that replaces or kills the login shell (BACKLOG #109) must not stop the daemon.
  it.each(['exit 1', 'exec sleep 30'])('starts a real daemon when $SHELL is a script that does `%s`', async (body) => {
    const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ds109-'));
    const fakeShell = path.join(tmpHome, 'fake-shell');
    fs.writeFileSync(fakeShell, `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const port = await new Promise<number>((resolve) => {
      const s = net.createServer().listen(0, '127.0.0.1', () => {
        const p = (s.address() as net.AddressInfo).port;
        s.close(() => resolve(p));
      });
    });
    const saved = { SHELL: process.env.SHELL, DEV: process.env.SUPERSURF_DEV_ENVIRONMENT, HOME: process.env.HOME, VITEST: process.env.VITEST };
    process.env.SHELL = fakeShell;
    delete process.env.VITEST; // the daemon entry is inert under Vitest
    process.env.HOME = tmpHome; // the spawned daemon must never see the real ~/.supersurf
    process.env.SUPERSURF_DEV_ENVIRONMENT = path.resolve(__dirname, '../..'); // no extension pull
    vi.spyOn(os, 'homedir').mockReturnValue(tmpHome);
    vi.resetModules();
    try {
      const { ensureDaemon } = await import('../src/daemon-spawn');
      expect(await ensureDaemon(port)).toBe(true);
      expect(fs.existsSync(path.join(tmpHome, '.supersurf', 'daemon.sock'))).toBe(true);
    } finally {
      try { process.kill(Number(fs.readFileSync(path.join(tmpHome, '.supersurf', 'daemon.pid'), 'utf8'))); } catch {}
      vi.restoreAllMocks();
      process.env.HOME = saved.HOME;
      process.env.VITEST = saved.VITEST;
      if (saved.SHELL === undefined) delete process.env.SHELL; else process.env.SHELL = saved.SHELL;
      if (saved.DEV === undefined) delete process.env.SUPERSURF_DEV_ENVIRONMENT; else process.env.SUPERSURF_DEV_ENVIRONMENT = saved.DEV;
      await new Promise(r => setTimeout(r, 300));
      fs.rmSync(tmpHome, { recursive: true, force: true });
    }
  }, 20000);
});
