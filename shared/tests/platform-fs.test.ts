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

// F1: real Windows runtime. A child holds dst open for 200 ms.
describe.skipIf(process.platform !== 'win32')('replaceFile on Windows (real runtime)', () => {
  it('overwrites an existing dst', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-fs-'));
    const src = path.join(dir, 'a.tmp'); const dst = path.join(dir, 'a');
    fs.writeFileSync(src, 'new'); fs.writeFileSync(dst, 'old');
    replaceFile(src, dst);
    expect(fs.readFileSync(dst, 'utf8')).toBe('new');
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('survives a short sharing violation', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-fs-'));
    const src = path.join(dir, 'a.tmp'); const dst = path.join(dir, 'a');
    fs.writeFileSync(src, 'new'); fs.writeFileSync(dst, 'old');
    const child = spawn(process.execPath, ['-e',
      `const fs=require('fs');const fd=fs.openSync(${JSON.stringify(dst)},'r');process.stdout.write('open\\n');setTimeout(()=>{fs.closeSync(fd)},200);`]);
    await new Promise<void>((res) => child.stdout.once('data', () => res()));
    let firstCode: unknown;
    try { fs.renameSync(src, dst); } catch (e) { firstCode = (e as NodeJS.ErrnoException).code; }
    console.log(`F1 first-try error code while dst is held open: ${firstCode ?? 'none (rename succeeded)'}`);
    if (firstCode === undefined) fs.writeFileSync(src, 'new'); // rename already won; redo for the retry path
    const exited = new Promise((res) => child.once('exit', res));
    replaceFile(src, dst);
    await exited;
    expect(fs.readFileSync(dst, 'utf8')).toBe('new');
    fs.rmSync(dir, { recursive: true, force: true });
  });
});
