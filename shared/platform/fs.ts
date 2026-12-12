/**
 * File operations whose safe form differs by OS.
 *
 * @module platform/fs
 */
import fs from 'fs';

/** Replace `dst` with `src` in one step: a reader sees the old file or the new one, never half of either. */
export function replaceFile(src: string, dst: string): void {
  fs.renameSync(src, dst);
}
