import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { replaceFile } from '../platform/fs';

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
