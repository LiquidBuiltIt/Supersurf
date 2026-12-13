import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { spawn } from 'child_process';
import { replaceFile, replaceFileWith } from '../platform/fs';

const err = (code: string) => Object.assign(new Error(code), { code });

describe('replaceFile', () => {
  it('replaces dst with src and removes src', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-fs-'));
    const src = path.join(dir, 'a.tmp'); const dst = path.join(dir, 'a');
    fs.writeFileSync(src, 'new'); fs.writeFileSync(dst, 'old');
    replaceFile(src, dst);
    expect(fs.readFileSync(dst, 'utf8')).toBe('new');
    expect(fs.existsSync(src)).toBe(false);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('throws ENOENT when src is missing', () => {
    expect(() => replaceFile(path.join(os.tmpdir(), 'ss-none-src'), path.join(os.tmpdir(), 'ss-none-dst'))).toThrow(/ENOENT/);
  });
});

describe('replaceFileWith', () => {
  it('retries EPERM twice, then succeeds, sleeping 10 then 20 ms', () => {
    const codes = ['EPERM', 'EPERM']; const sleeps: number[] = []; let calls = 0;
    replaceFileWith(() => { calls++; const c = codes.shift(); if (c) throw err(c); }, 'a', 'b', (ms) => sleeps.push(ms));
    expect(calls).toBe(3);
    expect(sleeps).toEqual([10, 20]);
  });

  it('throws the last error after seven sleeps on a persistent EBUSY', () => {
    const sleeps: number[] = []; let n = 0;
    expect(() => replaceFileWith(() => { throw Object.assign(new Error('busy'), { code: 'EBUSY', n: ++n }); }, 'a', 'b', (ms) => sleeps.push(ms)))
      .toThrow(expect.objectContaining({ n: 8 }));
    expect(sleeps).toEqual([10, 20, 40, 80, 160, 320, 640]);
  });

  it('retries EACCES', () => {
    let calls = 0;
    replaceFileWith(() => { if (calls++ === 0) throw err('EACCES'); }, 'a', 'b', () => {});
    expect(calls).toBe(2);
  });

  it('throws ENOENT at once with no sleep', () => {
    const sleeps: number[] = [];
    expect(() => replaceFileWith(() => { throw err('ENOENT'); }, 'a', 'b', (ms) => sleeps.push(ms))).toThrow('ENOENT');
    expect(sleeps).toEqual([]);
  });
});

// F1: real Windows runtime. A child holds dst open with an exclusive sharing mode for 200 ms.
// 0x10000000 is libuv's UV_FS_O_EXLOCK (share mode 0): the open allows no FILE_SHARE_DELETE, so a rename over it must fail.
const EXLOCK = (fs.constants as Record<string, number>).UV_FS_O_EXLOCK ?? 0x10000000;

describe.skipIf(process.platform !== 'win32')('replaceFile on Windows (real runtime)', () => {
  it('overwrites an existing dst', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-fs-'));
    try {
      const src = path.join(dir, 'a.tmp'); const dst = path.join(dir, 'a');
      fs.writeFileSync(src, 'new'); fs.writeFileSync(dst, 'old');
      replaceFile(src, dst);
      expect(fs.readFileSync(dst, 'utf8')).toBe('new');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('survives a short sharing violation', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-fs-'));
    const src = path.join(dir, 'a.tmp'); const dst = path.join(dir, 'a');
    fs.writeFileSync(src, 'new'); fs.writeFileSync(dst, 'old');
    const child = spawn(process.execPath, ['-e',
      `const fs=require('fs');const fd=fs.openSync(${JSON.stringify(dst)},${EXLOCK}|fs.constants.O_RDONLY);process.stdout.write('open\\n');setTimeout(()=>{fs.closeSync(fd)},200);`]);
    try {
      const exited = new Promise((res) => child.once('exit', res));
      await new Promise<void>((res, rej) => { child.stdout.once('data', () => res()); child.once('exit', () => rej(new Error('child exited before opening dst'))); });
      let firstCode: string | undefined;
      try { fs.renameSync(src, dst); } catch (e) { firstCode = (e as NodeJS.ErrnoException).code; }
      console.log(`F1 first-try error code while dst is held open: ${firstCode}`);
      expect(['EPERM', 'EBUSY', 'EACCES']).toContain(firstCode);
      replaceFile(src, dst);
      await exited;
      expect(fs.readFileSync(dst, 'utf8')).toBe('new');
    } finally {
      child.kill();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
