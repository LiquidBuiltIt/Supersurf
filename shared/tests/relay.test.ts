import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { npmPackage, hostTarget } from '../platform/targets';
import { validPort, findShimBinary, shimArgs, execReplace, readRelaySwitch, probeShim } from '../relay';

let dir: string;
const saved: Record<string, string | undefined> = {};
const KEYS = ['SUPERSURF_SERVER_BIN', 'SUPERSURF_CONFIG_FILE', 'SUPERSURF_DISABLE_LEGACY_SERVER', 'SUPERSURF_PORT'];

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-'));
  for (const k of KEYS) { saved[k] = process.env[k]; delete process.env[k]; }
});
afterEach(() => {
  for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
  fs.rmSync(dir, { recursive: true, force: true });
});

function script(name: string, body = 'exit 0', mode = 0o755): string {
  const p = path.join(dir, name);
  fs.writeFileSync(p, `#!/bin/sh\n${body}\n`, { mode });
  fs.chmodSync(p, mode);
  return p;
}

describe('findShimBinary', () => {
  const goarch = ({ x64: 'amd64', arm64: 'arm64' } as Record<string, string>)[process.arch];
  const supported = (process.platform === 'linux' || process.platform === 'darwin') && !!goarch;
  const target = `${process.platform}-${goarch}`;

  // <root>/bin/<goos>-<goarch>/supersurf-server: the supersurf-mcp package layout.
  function rootBin(root: string, mode = 0o755): string {
    fs.mkdirSync(path.join(root, 'bin', target), { recursive: true });
    const b = path.join(root, 'bin', target, 'supersurf-server');
    fs.writeFileSync(b, '', { mode });
    fs.chmodSync(b, mode);
    return b;
  }
  function withPlatform<T>(platform: string, arch: string, fn: () => T): T {
    const p = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const a = Object.getOwnPropertyDescriptor(process, 'arch')!;
    Object.defineProperty(process, 'platform', { value: platform });
    Object.defineProperty(process, 'arch', { value: arch });
    try { return fn(); } finally { Object.defineProperty(process, 'platform', p); Object.defineProperty(process, 'arch', a); }
  }

  // <root>/node_modules/supersurf-mcp-<platform>-<arch>/bin/supersurf-server: the per-platform optional package.
  function platformBin(root: string, mode = 0o755): string {
    const pkg = path.join(root, 'node_modules', npmPackage(hostTarget()!));
    fs.mkdirSync(path.join(pkg, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name: npmPackage(hostTarget()!), version: '1.0.0' }));
    const b = path.join(pkg, 'bin', 'supersurf-server');
    fs.writeFileSync(b, '', { mode });
    fs.chmodSync(b, mode);
    return b;
  }

  it('returns null with no env and no root', () => {
    expect(findShimBinary()).toBeNull();
  });

  it.skipIf(!supported)('finds <root>/bin/<goos>-<goarch>/supersurf-server', () => {
    const bin = rootBin(dir);
    expect(findShimBinary(dir)).toBe(bin);
  });

  it.skipIf(!supported)('finds the per-platform package under <root>/node_modules', () => {
    expect(findShimBinary(dir)).toBeNull();
    const bin = platformBin(dir);
    expect(findShimBinary(dir)).toBe(bin);
  });

  it.skipIf(!supported)('finds the per-platform package hoisted above <root>', () => {
    const bin = platformBin(dir);
    const root = path.join(dir, 'node_modules', 'supersurf-mcp');
    fs.mkdirSync(root, { recursive: true });
    expect(findShimBinary(root)).toBe(bin);
  });

  it.skipIf(!supported)('prefers the platform package over <root>/bin/<goos>-<goarch>', () => {
    rootBin(dir);
    const bin = platformBin(dir);
    expect(findShimBinary(dir)).toBe(bin);
  });

  it.skipIf(!supported)('falls to <root>/bin/<goos>-<goarch> when the platform package holds no executable', () => {
    platformBin(dir, 0o644);
    const bin = rootBin(dir);
    expect(findShimBinary(dir)).toBe(bin);
  });

  it.skipIf(!supported)('prefers an absolute SUPERSURF_SERVER_BIN over the root binary', () => {
    const env = script('env-shim');
    rootBin(path.join(dir, 'pkg'));
    process.env.SUPERSURF_SERVER_BIN = env;
    expect(findShimBinary(path.join(dir, 'pkg'))).toBe(env);
  });

  it.skipIf(!supported)('ignores a bare <root>/bin/supersurf-server path (no <goos>-<goarch> dir) and a supersurf-server package', () => {
    fs.mkdirSync(path.join(dir, 'bin'));
    fs.writeFileSync(path.join(dir, 'bin', 'supersurf-server'), '', { mode: 0o755 });
    const pkg = path.join(dir, 'node_modules', 'supersurf-server');
    fs.mkdirSync(path.join(pkg, 'bin', target), { recursive: true });
    fs.writeFileSync(path.join(pkg, 'package.json'), '{"name":"supersurf-server","version":"1.0.0"}');
    fs.writeFileSync(path.join(pkg, 'bin', target, 'supersurf-server'), '', { mode: 0o755 });
    expect(findShimBinary(dir)).toBeNull();
  });

  it('ignores a relative SUPERSURF_SERVER_BIN', () => {
    script('rel');
    process.env.SUPERSURF_SERVER_BIN = 'rel';
    expect(findShimBinary()).toBeNull();
  });

  it('skips a file that is not executable', () => {
    process.env.SUPERSURF_SERVER_BIN = script('noexec', 'exit 0', 0o644);
    expect(findShimBinary()).toBeNull();
  });

  it('skips a directory', () => {
    fs.mkdirSync(path.join(dir, 'd'));
    process.env.SUPERSURF_SERVER_BIN = path.join(dir, 'd');
    expect(findShimBinary()).toBeNull();
  });

  it.skipIf(!supported)('falls through a non-executable env file to an executable root file', () => {
    process.env.SUPERSURF_SERVER_BIN = script('noexec', 'exit 0', 0o644);
    const bin = rootBin(dir);
    expect(findShimBinary(dir)).toBe(bin);
  });

  it.skipIf(!supported)('an unsupported platform or arch has no root candidate', () => {
    rootBin(dir);
    platformBin(dir);
    expect(withPlatform('win32', 'x64', () => findShimBinary(dir))).toBeNull();
    expect(withPlatform('linux', 'ia32', () => findShimBinary(dir))).toBeNull();
  });
});

describe('shimArgs', () => {
  const cases: [string, string[], string[]][] = [
    ['empty argv gives only the port', [], ['--port', '5555']],
    ['drops --port N and --port=N, emits the resolved port', ['--port', '1234', '--port=99'], ['--port', '5555']],
    ['bare --debug', ['--debug'], ['--port', '5555', '--debug']],
    ['--debug=no_truncate', ['--debug=no_truncate'], ['--port', '5555', '--debug']],
    ['--debug <mode> skips the mode token', ['--debug', 'no_truncate', '--multi-agent'], ['--port', '5555', '--debug', '--multi-agent']],
    ['--debug followed by a flag keeps the flag', ['--debug', '--multi-agent'], ['--port', '5555', '--debug', '--multi-agent']],
    ['security flags pass through in the order given', ['--disable-playbook-eval', '--disable-secure-eval'], ['--port', '5555', '--disable-playbook-eval', '--disable-secure-eval']],
    ['drops --disable-legacy-server, --child, --log-file <p> and positionals', ['--disable-legacy-server', '--child', '--log-file', '/x/y.log', 'stray'], ['--port', '5555']],
  ];
  for (const [name, argv, want] of cases) {
    it(name, () => expect(shimArgs(argv, 5555)).toEqual(want));
  }
});

describe('probeShim', () => {
  // process.execve ABORTS the process when the exec fails (ENOEXEC, wrong architecture): there is no
  // throw to catch, so the binary is proven runnable first.
  it('passes when `<bin> --version` exits 0', () => {
    expect(() => probeShim(script('ok', 'exit 0'))).not.toThrow();
  });

  it('throws when the binary exits non-zero', () => {
    expect(() => probeShim(script('bad', 'exit 3'))).toThrow(/exited 3/);
  });

  it('throws when the file cannot be executed (no shebang, not a binary)', () => {
    const p = path.join(dir, 'junk');
    fs.writeFileSync(p, 'not a program\n', { mode: 0o755 });
    expect(() => probeShim(p)).toThrow(/ENOEXEC|exited 127/);
  });

  it('throws when it hangs past the timeout', () => {
    expect(() => probeShim(script('slow', 'sleep 5'), 200)).toThrow(/ETIMEDOUT|timed out/);
  });
});

describe('execReplace', () => {
  it('calls execve(file, [file, ...args], process.env) when it exists', async () => {
    const calls: any[] = [];
    const execve = ((...a: any[]) => { calls.push(a); throw new Error('stop'); }) as any;
    await expect(execReplace('/bin/x', ['--port', '1'], { execve })).rejects.toThrow('stop');
    expect(calls).toEqual([['/bin/x', ['/bin/x', '--port', '1'], process.env]]);
  });

  it('rejects when execve throws (the caller falls back)', async () => {
    const execve = (() => { throw new Error('ENOEXEC'); }) as any;
    await expect(execReplace('/bin/x', [], { execve })).rejects.toThrow('ENOEXEC');
  });

  it('spawns with inherited stdio when execve is absent and resolves the exit code', async () => {
    const out = path.join(dir, 'argv');
    const sh = script('rec', `printf '%s\\n' "$@" > "${out}"; exit 7`);
    expect(await execReplace(sh, ['a', 'b'], { execve: undefined })).toBe(7);
    expect(fs.readFileSync(out, 'utf8')).toBe('a\nb\n');
  });

  it('resolves 128 + signum on a signal death', async () => {
    const sh = script('sig', 'kill -TERM $$');
    expect(await execReplace(sh, [], { execve: undefined })).toBe(128 + 15);
  });

  it('rejects when the spawn itself fails', async () => {
    await expect(execReplace(path.join(dir, 'missing'), [], { execve: undefined })).rejects.toThrow();
  });

  it('forwards SIGTERM to the child and removes its handlers afterwards', async () => {
    const sh = script('wait', 'trap "exit 9" TERM; while :; do sleep 0.05; done');
    const before = process.listenerCount('SIGTERM');
    const p = execReplace(sh, [], { execve: undefined });
    await new Promise((r) => setTimeout(r, 300));
    process.emit('SIGTERM' as any);
    expect(await p).toBe(9);
    expect(process.listenerCount('SIGTERM')).toBe(before);
  });
});

describe('validPort', () => {
  it('accepts integers 1..65535 only', () => {
    for (const p of [1, 5555, 65535]) expect(validPort(p)).toBe(true);
    for (const p of [0, -1, 1.5, 65536, 70000, NaN, Infinity]) expect(validPort(p)).toBe(false);
  });
});

describe('readRelaySwitch', () => {
  it('is off with no config, no env, no flag', () => {
    process.env.SUPERSURF_CONFIG_FILE = path.join(dir, 'none.json');
    expect(readRelaySwitch([])).toEqual({ relay: false, port: 5555 });
  });

  it('reads --disable-legacy-server and --port N from argv', () => {
    process.env.SUPERSURF_CONFIG_FILE = path.join(dir, 'none.json');
    expect(readRelaySwitch(['--disable-legacy-server', '--port', '6001'])).toEqual({ relay: true, port: 6001 });
    expect(readRelaySwitch(['--port=6002'])).toEqual({ relay: false, port: 6002 });
  });

  it('does not take a following flag as the --port value', () => {
    process.env.SUPERSURF_CONFIG_FILE = path.join(dir, 'none.json');
    expect(readRelaySwitch(['--port', '--disable-legacy-server'])).toEqual({ relay: true, port: 5555 });
  });

  it('reads SUPERSURF_DISABLE_LEGACY_SERVER from the env', () => {
    process.env.SUPERSURF_CONFIG_FILE = path.join(dir, 'none.json');
    process.env.SUPERSURF_DISABLE_LEGACY_SERVER = '1';
    expect(readRelaySwitch([]).relay).toBe(true);
  });

  it('reads server.legacy and daemon.port from SUPERSURF_CONFIG_FILE', () => {
    const f = path.join(dir, 'c.json');
    fs.writeFileSync(f, JSON.stringify({ server: { legacy: false }, daemon: { port: 6100 } }));
    process.env.SUPERSURF_CONFIG_FILE = f;
    expect(readRelaySwitch([])).toEqual({ relay: true, port: 6100 });
  });

  it('a flag beats the file; a malformed file is silent and means off', () => {
    const f = path.join(dir, 'c.json');
    fs.writeFileSync(f, JSON.stringify({ daemon: { port: 6100 } }));
    process.env.SUPERSURF_CONFIG_FILE = f;
    expect(readRelaySwitch(['--port', '6200']).port).toBe(6200);
    fs.writeFileSync(f, '{nope');
    expect(readRelaySwitch([])).toEqual({ relay: false, port: 5555 });
  });

  it('creates no config file', () => {
    const f = path.join(dir, 'new.json');
    process.env.SUPERSURF_CONFIG_FILE = f;
    readRelaySwitch([]);
    expect(fs.existsSync(f)).toBe(false);
  });
});
