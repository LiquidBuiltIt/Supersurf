import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import {
  appendPidLog,
  replayPidLog,
  findOrphanPids,
  truncatePidLog,
  isSnapBinary,
  isSnapOnlySystem,
  findChromiumBinary,
  spawnChromium,
  discoverDisplayEnv,
  chromiumExitMessage,
  CHROMIUM_LOOKUP,
  pidNotChromium,
  setConfiguredChromePath,
} from '../../src/profiles/chrome';
import type { PidLogEntry } from '../../src/profiles/types';

const spawnMock = vi.fn((..._args: unknown[]) => ({ pid: 12345, unref: vi.fn(), on: vi.fn() }));
// null = real execSync; a test sets a fake to script the PATH lookup.
let execSyncFake: ((cmd: string, opts: unknown) => string) | null = null;
vi.mock('child_process', async () => {
  const actual = await vi.importActual<typeof import('child_process')>('child_process');
  return {
    ...actual,
    spawn: (...args: unknown[]) => spawnMock(...args as Parameters<typeof spawnMock>),
    execSync: (cmd: string, opts: unknown) => (execSyncFake ? execSyncFake(cmd, opts) : (actual.execSync as any)(cmd, opts)),
  };
});

describe('Chrome PID log', () => {
  let tmpDir: string;
  let originalPidLogFile: string;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'supersurf-test-chrome-'));
    // We need to test the PID log functions — they use a hardcoded path
    // so we'll test the pure logic functions directly
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  describe('findOrphanPids', () => {
    it('finds spawned but not killed PIDs', () => {
      const entries = [
        { action: 'spawn' as const, profile: 'a', pid: 100, ts: '2026-01-01T00:00:00Z' },
        { action: 'spawn' as const, profile: 'b', pid: 200, ts: '2026-01-01T00:00:01Z' },
        { action: 'kill' as const, profile: 'a', pid: 100, ts: '2026-01-01T00:00:02Z' },
      ];
      expect(findOrphanPids(entries)).toEqual([200]);
    });

    it('returns empty when all are killed', () => {
      const entries = [
        { action: 'spawn' as const, profile: 'a', pid: 100, ts: '2026-01-01T00:00:00Z' },
        { action: 'kill' as const, profile: 'a', pid: 100, ts: '2026-01-01T00:00:01Z' },
      ];
      expect(findOrphanPids(entries)).toEqual([]);
    });

    it('handles empty log', () => {
      expect(findOrphanPids([])).toEqual([]);
    });

    it('handles multiple spawns of the same PID', () => {
      const entries = [
        { action: 'spawn' as const, profile: 'a', pid: 100, ts: '2026-01-01T00:00:00Z' },
        { action: 'kill' as const, profile: 'a', pid: 100, ts: '2026-01-01T00:00:01Z' },
        { action: 'spawn' as const, profile: 'a', pid: 100, ts: '2026-01-01T00:00:02Z' },
      ];
      expect(findOrphanPids(entries)).toEqual([100]);
    });
  });
});

describe('findOrphanPids owner filtering', () => {
  it('excludes user-owned spawns from orphan detection', () => {
    const entries: PidLogEntry[] = [
      { action: 'spawn', profile: 'a', pid: 101, ts: '2026-06-28T00:00:00Z' },
      { action: 'spawn', profile: 'b', pid: 102, owner: 'user', ts: '2026-06-28T00:00:01Z' },
      { action: 'spawn', profile: 'c', pid: 103, owner: 'daemon', ts: '2026-06-28T00:00:02Z' },
    ];
    expect(findOrphanPids(entries)).toEqual([101, 103]);
  });

  it('still removes killed pids regardless of owner', () => {
    const entries: PidLogEntry[] = [
      { action: 'spawn', profile: 'a', pid: 201, owner: 'daemon', ts: '2026-06-28T00:00:00Z' },
      { action: 'kill', profile: 'a', pid: 201, ts: '2026-06-28T00:00:01Z' },
    ];
    expect(findOrphanPids(entries)).toEqual([]);
  });
});

describe('findChromiumBinary', () => {
  it('is importable', async () => {
    expect(typeof findChromiumBinary).toBe('function');
    // Result depends on the environment — may return path or null
    const result = findChromiumBinary();
    expect(result === null || typeof result === 'string').toBe(true);
  });

  it('does not return a Snap-confined binary even if one exists on PATH', () => {
    // realpath any candidate to a /snap/ path → findChromiumBinary must return null
    const spy = vi.spyOn(fs, 'realpathSync').mockReturnValue('/snap/chromium/3107/usr/lib/chromium-browser/chrome' as any);
    try {
      expect(findChromiumBinary()).toBeNull();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('isSnapBinary', () => {
  let realpathSpy: ReturnType<typeof vi.spyOn> | null = null;

  afterEach(() => {
    if (realpathSpy) {
      realpathSpy.mockRestore();
      realpathSpy = null;
    }
  });

  it('returns true when the binary resolves under /snap/', () => {
    realpathSpy = vi.spyOn(fs, 'realpathSync').mockReturnValue(
      '/snap/chromium/3107/usr/lib/chromium-browser/chrome' as any,
    );
    expect(isSnapBinary('/usr/bin/chromium')).toBe(true);
  });

  it('returns false for a deb-installed binary', () => {
    realpathSpy = vi.spyOn(fs, 'realpathSync').mockReturnValue(
      '/usr/lib/chromium/chromium' as any,
    );
    expect(isSnapBinary('/usr/bin/chromium')).toBe(false);
  });

  it('returns false for google-chrome-stable resolving under /opt/google/', () => {
    realpathSpy = vi.spyOn(fs, 'realpathSync').mockReturnValue(
      '/opt/google/chrome/google-chrome' as any,
    );
    expect(isSnapBinary('/usr/bin/google-chrome-stable')).toBe(false);
  });

  it('returns false when realpathSync throws (e.g. dangling symlink)', () => {
    realpathSpy = vi.spyOn(fs, 'realpathSync').mockImplementation(() => {
      throw new Error('ENOENT');
    });
    expect(isSnapBinary('/nonexistent')).toBe(false);
  });
});

describe('isSnapOnlySystem', () => {
  it('is importable and returns a boolean', () => {
    expect(typeof isSnapOnlySystem).toBe('function');
    expect(typeof isSnapOnlySystem()).toBe('boolean');
  });

  it('returns true when every Chromium candidate resolves under /snap/', () => {
    // Force at least one candidate to exist on PATH so we exercise the "all snap" branch
    const existsSpy = vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const realpathSpy = vi.spyOn(fs, 'realpathSync').mockReturnValue(
      '/snap/chromium/3107/usr/lib/chromium-browser/chrome' as any,
    );
    try {
      expect(isSnapOnlySystem()).toBe(true);
    } finally {
      existsSpy.mockRestore();
      realpathSpy.mockRestore();
    }
  });

  it('returns false when at least one candidate is non-Snap', () => {
    const existsSpy = vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    const realpathSpy = vi.spyOn(fs, 'realpathSync').mockReturnValue(
      '/usr/lib/chromium/chromium' as any,
    );
    try {
      expect(isSnapOnlySystem()).toBe(false);
    } finally {
      existsSpy.mockRestore();
      realpathSpy.mockRestore();
    }
  });
});

describe('spawnChromium extension dir validation', () => {
  it('throws a diagnostic error when extension dir is missing manifest.json', () => {
    // Make findChromiumBinary return a non-Snap path
    const existsSpy = vi.spyOn(fs, 'existsSync').mockImplementation((p: any) => {
      // The chromium binary lookup checks paths under /opt or /usr — return true
      // for the first such candidate so findChromiumBinary returns a binary.
      if (String(p).endsWith('manifest.json')) return false;
      return true;
    });
    const realpathSpy = vi.spyOn(fs, 'realpathSync').mockReturnValue(
      '/usr/lib/chromium/chromium' as any,
    );

    try {
      expect(() => spawnChromium('test-profile', '/nonexistent/extension', 5555, false))
        .toThrow(/Extension not found.*manifest\.json/);
      expect(() => spawnChromium('test-profile', '/nonexistent/extension', 5555, false))
        .toThrow(/npx supersurf-daemon@latest restart/);
    } finally {
      existsSpy.mockRestore();
      realpathSpy.mockRestore();
    }
  });
});

describe('spawnChromium registration URL', () => {
  let existsSpy: ReturnType<typeof vi.spyOn>;
  let realpathSpy: ReturnType<typeof vi.spyOn>;
  let mkdirSpy: ReturnType<typeof vi.spyOn>;
  let openSpy: ReturnType<typeof vi.spyOn>;
  let closeSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    spawnMock.mockClear();
    existsSpy = vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    realpathSpy = vi.spyOn(fs, 'realpathSync').mockReturnValue('/usr/lib/chromium/chromium' as any);
    mkdirSpy = vi.spyOn(fs, 'mkdirSync').mockReturnValue(undefined as any);
    openSpy = vi.spyOn(fs, 'openSync').mockReturnValue(99 as any);
    closeSpy = vi.spyOn(fs, 'closeSync').mockReturnValue(undefined as any);
  });

  afterEach(() => {
    existsSpy.mockRestore();
    realpathSpy.mockRestore();
    mkdirSpy.mockRestore();
    openSpy.mockRestore();
    closeSpy.mockRestore();
  });

  it('appends the registration URL when openRegistration is true', () => {
    spawnChromium('job-search', '/ext', 5555, true);
    const args = spawnMock.mock.calls[0][1] as string[];
    expect(args).toContain('http://127.0.0.1:5555/register/job-search');
  });

  it('omits the registration URL when openRegistration is false', () => {
    spawnChromium('job-search', '/ext', 5555, false);
    const args = spawnMock.mock.calls[0][1] as string[];
    expect(args).not.toContain('http://127.0.0.1:5555/register/job-search');
  });
});

describe('spawnChromium startupOpts', () => {
  let existsSpy: ReturnType<typeof vi.spyOn>;
  let realpathSpy: ReturnType<typeof vi.spyOn>;
  let mkdirSpy: ReturnType<typeof vi.spyOn>;
  let openSpy: ReturnType<typeof vi.spyOn>;
  let closeSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    spawnMock.mockClear();
    existsSpy = vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    realpathSpy = vi.spyOn(fs, 'realpathSync').mockReturnValue('/usr/lib/chromium/chromium' as any);
    mkdirSpy = vi.spyOn(fs, 'mkdirSync').mockReturnValue(undefined as any);
    openSpy = vi.spyOn(fs, 'openSync').mockReturnValue(99 as any);
    closeSpy = vi.spyOn(fs, 'closeSync').mockReturnValue(undefined as any);
  });

  afterEach(() => {
    existsSpy.mockRestore();
    realpathSpy.mockRestore();
    mkdirSpy.mockRestore();
    openSpy.mockRestore();
    closeSpy.mockRestore();
  });

  it('omits --disable-gpu by default', () => {
    spawnChromium('p', '/ext', 5555, false);
    const args = spawnMock.mock.calls[0][1] as string[];
    expect(args).not.toContain('--disable-gpu');
  });

  it('appends --disable-gpu when disableGpu is true', () => {
    spawnChromium('p', '/ext', 5555, false, { disableGpu: true });
    const args = spawnMock.mock.calls[0][1] as string[];
    expect(args).toContain('--disable-gpu');
  });

  it('omits --disable-gpu when disableGpu is false', () => {
    spawnChromium('p', '/ext', 5555, false, { disableGpu: false });
    const args = spawnMock.mock.calls[0][1] as string[];
    expect(args).not.toContain('--disable-gpu');
  });

  it('uses startupOpts.chromePath as the spawn binary when set', () => {
    const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    spawnChromium('p', '/ext', 5555, false, { chromePath });
    expect(spawnMock.mock.calls[0][0]).toBe(chromePath);
  });

  it('throws when chromePath is set but the binary does not exist', () => {
    existsSpy.mockImplementation((p: any) => {
      if (String(p).includes('Google Chrome')) return false;
      return true;
    });
    expect(() =>
      spawnChromium('p', '/ext', 5555, false, {
        chromePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      }),
    ).toThrow(/chrome_path|Chrome binary not found/i);
  });
});

describe('spawnChromium display env and log', () => {
  let existsSpy: ReturnType<typeof vi.spyOn>;
  let realpathSpy: ReturnType<typeof vi.spyOn>;
  let mkdirSpy: ReturnType<typeof vi.spyOn>;
  let openSpy: ReturnType<typeof vi.spyOn>;
  let closeSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    spawnMock.mockClear();
    existsSpy = vi.spyOn(fs, 'existsSync').mockReturnValue(true);
    realpathSpy = vi.spyOn(fs, 'realpathSync').mockReturnValue('/usr/lib/chromium/chromium' as any);
    mkdirSpy = vi.spyOn(fs, 'mkdirSync').mockReturnValue(undefined as any);
    openSpy = vi.spyOn(fs, 'openSync').mockReturnValue(77 as any);
    closeSpy = vi.spyOn(fs, 'closeSync').mockReturnValue(undefined as any);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    existsSpy.mockRestore();
    realpathSpy.mockRestore();
    mkdirSpy.mockRestore();
    openSpy.mockRestore();
    closeSpy.mockRestore();
  });

  it('fills a missing display into the child env (Linux)', () => {
    if (process.platform !== 'linux') return;
    vi.stubEnv('DISPLAY', '');
    vi.stubEnv('WAYLAND_DISPLAY', '');
    vi.stubEnv('XDG_RUNTIME_DIR', '/run/user/1000');
    spawnChromium('p', '/ext', 5555, false);
    const opts = spawnMock.mock.calls[0][2] as { env: NodeJS.ProcessEnv };
    expect(opts.env.WAYLAND_DISPLAY).toBe('wayland-0');
  });

  it('keeps a display that is already set', () => {
    vi.stubEnv('DISPLAY', ':7');
    spawnChromium('p', '/ext', 5555, false);
    const opts = spawnMock.mock.calls[0][2] as { env: NodeJS.ProcessEnv };
    expect(opts.env.DISPLAY).toBe(':7');
  });

  it('writes Chromium stderr to a per-profile log in place of stdio ignore', () => {
    spawnChromium('p', '/ext', 5555, false);
    const opts = spawnMock.mock.calls[0][2] as { stdio: unknown };
    expect(opts.stdio).toEqual(['ignore', 77, 77]);
    expect(String(openSpy.mock.calls[0][0])).toMatch(/profiles[/\\]p[/\\]chromium\.log$/);
    expect(closeSpy).toHaveBeenCalledWith(77);
  });

  it('still spawns with stdio ignore when the log cannot be opened', () => {
    openSpy.mockImplementation(() => { throw new Error('EACCES'); });
    spawnChromium('p', '/ext', 5555, false);
    const opts = spawnMock.mock.calls[0][2] as { stdio: unknown };
    expect(opts.stdio).toBe('ignore');
  });
});

describe('discoverDisplayEnv', () => {
  const home = '/home/u';
  const base = { XDG_RUNTIME_DIR: '/run/user/1000' } as NodeJS.ProcessEnv;
  // discoverDisplayEnv builds paths with path.join; on Windows they use backslashes, so compare and report in POSIX form.
  const posix = (p: string) => p.replace(/\\/g, '/');
  const discover = (...args: Parameters<typeof discoverDisplayEnv>) =>
    Object.fromEntries(Object.entries(discoverDisplayEnv(...args)).map(([k, v]) => [k, posix(v)]));
  const io = (files: string[], x11: string[] = []) => ({
    existsSync: (p: string) => files.includes(posix(p)),
    readdirSync: (p: string) => {
      p = posix(p);
      if (p === '/tmp/.X11-unix') return x11;
      if (p === '/run/user/1000') return files.filter((f) => f.startsWith('/run/user/1000/')).map((f) => path.basename(f));
      throw new Error('ENOENT');
    },
  });

  it('does nothing off Linux', () => {
    expect(discover(base, io(['/run/user/1000/wayland-0']), 'darwin', home)).toEqual({});
  });

  it('does nothing when DISPLAY or WAYLAND_DISPLAY is set', () => {
    const i = io(['/run/user/1000/wayland-0'], ['X0']);
    expect(discover({ ...base, DISPLAY: ':3' }, i, 'linux', home)).toEqual({});
    expect(discover({ ...base, WAYLAND_DISPLAY: 'wayland-1' }, i, 'linux', home)).toEqual({});
  });

  it('treats an empty DISPLAY as unset', () => {
    expect(discover({ ...base, DISPLAY: '' }, io([], ['X0']), 'linux', home)).toMatchObject({ DISPLAY: ':0' });
  });

  it('prefers the Wayland socket', () => {
    expect(discover(base, io(['/run/user/1000/wayland-0'], ['X0']), 'linux', home))
      .toEqual({ WAYLAND_DISPLAY: 'wayland-0' });
  });

  it('picks the lowest X socket numerically and adds ~/.Xauthority when it exists', () => {
    expect(discover(base, io(['/home/u/.Xauthority'], ['X10', 'X2', 'junk', 'X1']), 'linux', home))
      .toEqual({ DISPLAY: ':1', XAUTHORITY: '/home/u/.Xauthority' });
  });

  it('adds no XAUTHORITY when none exists, and never replaces a set one', () => {
    expect(discover(base, io([], ['X0']), 'linux', home)).toEqual({ DISPLAY: ':0' });
    expect(discover({ ...base, XAUTHORITY: '/x/auth' }, io(['/home/u/.Xauthority'], ['X0']), 'linux', home))
      .toEqual({ DISPLAY: ':0' });
  });

  it('falls back to the GDM Xwayland auth file under XDG_RUNTIME_DIR', () => {
    const f = '/run/user/1000/.mutter-Xwaylandauth.ABC123';
    expect(discover(base, io([f], ['X0']), 'linux', home))
      .toEqual({ DISPLAY: ':0', XAUTHORITY: f });
  });

  it('finds nothing without a socket', () => {
    expect(discover(base, io([]), 'linux', home)).toEqual({});
  });
});

describe('chromiumExitMessage', () => {
  it('names the log and says no display was found when Chromium reports a missing X server', () => {
    const msg = chromiumExitMessage('p', () => '[1:1:1] Missing X server or $DISPLAY\n');
    expect(msg).toMatch(/no display found/i);
    expect(msg).toMatch(/profiles[/\\]p[/\\]chromium\.log/);
    expect(msg).not.toMatch(/disable_gpu/);
  });

  it('keeps the GPU hint for any other exit', () => {
    expect(chromiumExitMessage('p', () => 'segfault')).toMatch(/disable_gpu/);
    expect(chromiumExitMessage('p', () => { throw new Error('ENOENT'); })).toMatch(/disable_gpu/);
  });
});

describe('CHROMIUM_LOOKUP', () => {
  it('linux and darwin share one row: the paths and names findChromiumBinary always used, in order', () => {
    expect(CHROMIUM_LOOKUP.linux).toBe(CHROMIUM_LOOKUP.darwin);
    expect(CHROMIUM_LOOKUP.linux!.paths(process.env)).toEqual([
      '/opt/homebrew/bin/chromium',
      '/opt/homebrew/bin/google-chrome',
      '/usr/local/bin/chromium',
      '/usr/local/bin/google-chrome',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/opt/google/chrome/google-chrome',
    ]);
    expect(CHROMIUM_LOOKUP.linux!.lookupCmd).toBe('which');
    expect(CHROMIUM_LOOKUP.linux!.names).toEqual(['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable']);
  });

  it('win32 row: Chromium then Chrome paths, then `where`; no Edge', () => {
    const row = CHROMIUM_LOOKUP.win32!;
    expect(row.paths({ LOCALAPPDATA: 'L', PROGRAMFILES: 'P', 'PROGRAMFILES(X86)': 'X' })).toEqual([
      path.join('L', 'Chromium', 'Application', 'chrome.exe'),
      path.join('P', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join('X', 'Google', 'Chrome', 'Application', 'chrome.exe'),
      path.join('L', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ]);
    expect(row.paths({})).toEqual([]);
    expect(row.lookupCmd).toBe('where');
    expect(row.names).toEqual(['chromium', 'chrome']);
    expect(row.lookupPrefix).toBe('$PATH:');
    expect(JSON.stringify([row.paths({ LOCALAPPDATA: 'L' }), row.names])).not.toMatch(/msedge/i);
  });
});

describe('PATH lookup output', () => {
  const realPlatform = process.platform;
  afterEach(() => {
    execSyncFake = null;
    Object.defineProperty(process, 'platform', { value: realPlatform });
    vi.restoreAllMocks();
  });

  it('uses only the first line of `where` output and hides the console window', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    const calls: Array<[string, any]> = [];
    execSyncFake = (cmd, opts) => {
      calls.push([cmd, opts]);
      return 'C:\\first\\chrome.exe\r\nC:\\second\\chrome.exe\r\n';
    };
    expect(findChromiumBinary()).toBe('C:\\first\\chrome.exe');
    expect(calls[0][0]).toBe('where $PATH:chromium');
    expect(calls[0][1].windowsHide).toBe(true);
    // the second line must not be a candidate: with the first dropped as Snap, nothing is left
    vi.spyOn(fs, 'realpathSync').mockImplementation((p) => (String(p).includes('first') ? '/snap/x' : String(p)) as any);
    expect(findChromiumBinary()).toBeNull();
  });

  it('skips a PATHEXT .cmd match and returns the first .exe', () => {
    Object.defineProperty(process, 'platform', { value: 'win32' });
    vi.spyOn(fs, 'existsSync').mockReturnValue(false);
    execSyncFake = () => 'C:\\bin\\chromium.cmd\r\nC:\\real\\chromium.exe\r\n';
    expect(findChromiumBinary()).toBe('C:\\real\\chromium.exe');
    execSyncFake = () => 'C:\\bin\\chromium.cmd\r\n';
    expect(findChromiumBinary()).toBeNull();
  });
});

describe.skipIf(process.platform !== 'win32')('findChromiumBinary on Windows', () => {
  it('finds Chromium under LOCALAPPDATA', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-chromium-'));
    const exe = path.join(dir, 'Chromium', 'Application', 'chrome.exe');
    fs.mkdirSync(path.dirname(exe), { recursive: true });
    fs.writeFileSync(exe, '');
    const prev = process.env.LOCALAPPDATA;
    process.env.LOCALAPPDATA = dir;
    try {
      expect(findChromiumBinary()).toBe(exe);
    } finally {
      if (prev === undefined) delete process.env.LOCALAPPDATA;
      else process.env.LOCALAPPDATA = prev;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('pidNotChromium', () => {
  it.skipIf(process.platform === 'win32')('is false on POSIX, with or without a configured path', () => {
    expect(pidNotChromium(process.pid)).toBe(false);
    setConfiguredChromePath('/opt/other/chrome');
    expect(pidNotChromium(process.pid)).toBe(false);
    setConfiguredChromePath(null);
  });

  it.runIf(process.platform === 'win32')('compares against the configured path before auto-detect', () => {
    setConfiguredChromePath(process.execPath);
    expect(pidNotChromium(process.pid)).toBe(false);
    setConfiguredChromePath('C:\\x\\chrome.exe');
    expect(pidNotChromium(process.pid)).toBe(true);
    setConfiguredChromePath(null);
  });
});
