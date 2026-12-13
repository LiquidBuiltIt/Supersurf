/**
 * File operations whose safe form differs by OS.
 *
 * @module platform/fs
 */
import fs from 'fs';

const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const RETRY_DELAYS_MS = [10, 20, 40, 80, 160, 320, 640];

const sleepSync = (ms: number): void => { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); };

/**
 * Run `rename(src, dst)`, retrying a sharing violation (`EPERM`, `EBUSY`, `EACCES`) with a growing
 * delay: Windows refuses to replace a file another process holds open, usually for a few ms.
 * Any other error, or the error after the last try, is thrown.
 */
export function replaceFileWith(
  rename: (src: string, dst: string) => void,
  src: string,
  dst: string,
  sleep: (ms: number) => void = sleepSync,
): void {
  for (let i = 0; ; i++) {
    try {
      rename(src, dst);
      return;
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (i >= RETRY_DELAYS_MS.length || !code || !RETRY_CODES.has(code)) throw e;
      sleep(RETRY_DELAYS_MS[i]);
    }
  }
}

/** Replace `dst` with `src` in one step: a reader sees the old file or the new one, never half of either. */
export function replaceFile(src: string, dst: string): void {
  if (process.platform === 'win32') replaceFileWith(fs.renameSync, src, dst);
  else fs.renameSync(src, dst);
}
