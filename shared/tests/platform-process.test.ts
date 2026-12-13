import { describe, it, expect } from 'vitest';
import { spawn, type ChildProcess } from 'child_process';
import { existsSync } from 'fs';
import { stopProcess, isZombie, processArgv, canInspectProcesses, npxCommand, hasGracefulSignal, pidRunsImage } from '../platform/process';

const WIN = process.platform === 'win32';

const HAS_PROC = existsSync('/proc/self');
const NO_SUCH_PID = 0x7ffffffe;
const exitSignal = (c: ChildProcess) => new Promise<NodeJS.Signals | null>((r) => c.once('exit', (_code, sig) => r(sig)));

describe('stopProcess', () => {
  it.skipIf(WIN)('sends SIGTERM by default', async () => {
    const c = spawn('sleep', ['30']);
    const done = exitSignal(c);
    stopProcess(c.pid!);
    expect(await done).toBe('SIGTERM');
  });

  it.skipIf(WIN)('sends SIGKILL with force', async () => {
    const c = spawn('sleep', ['30']);
    const done = exitSignal(c);
    stopProcess(c.pid!, { force: true });
    expect(await done).toBe('SIGKILL');
  });

  it.skipIf(WIN)('sends SIGTERM with tree: tree has no effect on POSIX', async () => {
    const c = spawn('sleep', ['30']);
    const done = exitSignal(c);
    stopProcess(c.pid!, { tree: true });
    expect(await done).toBe('SIGTERM');
  });

  it('throws ESRCH for a pid that does not exist, as process.kill does', () => {
    expect(() => stopProcess(NO_SUCH_PID)).toThrow(/ESRCH/);
  });
});

describe('isZombie', () => {
  it.runIf(HAS_PROC)('sees an unreaped child as a zombie', async () => {
    // `sleep 0` becomes a child of the exec'd `sleep 5`, which never reaps it.
    const c = spawn('sh', ['-c', 'sleep 0 & echo $!; exec sleep 5']);
    const pid = await new Promise<number>((r) => c.stdout!.once('data', (d) => r(parseInt(String(d), 10))));
    await new Promise((r) => setTimeout(r, 300));
    try { expect(isZombie(pid)).toBe(true); } finally { c.kill('SIGKILL'); }
  });

  it('is false for a live process and for a pid that does not exist', () => {
    expect(isZombie(process.pid)).toBe(false);
    expect(isZombie(NO_SUCH_PID)).toBe(false);
  });
});

describe('processArgv', () => {
  it.runIf(HAS_PROC)('reads the argv, with the trailing empty string /proc gives', async () => {
    const c = spawn('sleep', ['30']);
    try { expect(processArgv(c.pid!)).toEqual(['sleep', '30', '']); } finally { c.kill('SIGKILL'); }
  });

  it('is null for a pid that does not exist', () => {
    expect(processArgv(NO_SUCH_PID)).toBeNull();
  });

  it.skipIf(HAS_PROC)('is null without /proc', () => {
    expect(processArgv(process.pid)).toBeNull();
  });
});

it('canInspectProcesses is true exactly when /proc exists', () => {
  expect(canInspectProcesses()).toBe(HAS_PROC);
});

describe('hasGracefulSignal and pidRunsImage', () => {
  it.skipIf(WIN)('POSIX: a graceful signal exists and the image is unknown', () => {
    expect(hasGracefulSignal()).toBe(true);
    expect(pidRunsImage(process.pid, process.execPath)).toBeNull();
  });

  it.runIf(WIN)('Windows: no graceful signal, no inspection, image check by name', () => {
    expect(hasGracefulSignal()).toBe(false);
    expect(canInspectProcesses()).toBe(false);
    expect(isZombie(process.pid)).toBe(false);
    expect(processArgv(process.pid)).toBeNull();
    expect(pidRunsImage(process.pid, process.execPath)).toBe(true);
    expect(pidRunsImage(process.pid, 'chrome.exe')).toBe(false);
    expect(pidRunsImage(NO_SUCH_PID, process.execPath)).toBe(false);
  });
});

describe.runIf(WIN)('stopProcess on Windows', () => {
  const nodeChild = () => spawn(process.execPath, ['-e', 'setInterval(()=>{},1e3)'], { stdio: 'ignore' });
  for (const [name, opts] of [['default', {}], ['force', { force: true }], ['tree without force', { tree: true }]] as const) {
    it(`${name} ends a node child`, async () => {
      const c = nodeChild();
      const done = new Promise((r) => c.once('exit', r));
      stopProcess(c.pid!, opts);
      await done;
    });
  }

  it('tree plus force kills the child and its grandchild; a dead pid throws ESRCH', async () => {
    const script = "const g=require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1e3)'],{stdio:'ignore'});console.log(g.pid);setInterval(()=>{},1e3)";
    const c = spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'pipe', 'ignore'] });
    const gpid = await new Promise<number>((r) => c.stdout!.once('data', (d) => r(parseInt(String(d), 10))));
    const done = new Promise((r) => c.once('exit', r));
    stopProcess(c.pid!, { force: true, tree: true });
    await done;
    await new Promise((r) => setTimeout(r, 300));
    expect(() => process.kill(gpid, 0)).toThrow();
    expect(() => stopProcess(NO_SUCH_PID, { force: true, tree: true })).toThrow(expect.objectContaining({ code: 'ESRCH' }));
  });
});

describe('npxCommand', () => {
  it.skipIf(process.platform === 'win32')('is plain npx on POSIX', () => {
    expect(npxCommand()).toEqual({ cmd: 'npx', pre: [] });
  });

  it.skipIf(process.platform !== 'win32')('runs npx-cli.js under node.exe on Windows', () => {
    const { cmd, pre } = npxCommand();
    expect(existsSync(cmd)).toBe(true);
    expect(pre).toHaveLength(1);
    expect(existsSync(pre[0])).toBe(true);
    console.log(`[F9] npx-cli.js at ${pre[0]}`);
  });
});
