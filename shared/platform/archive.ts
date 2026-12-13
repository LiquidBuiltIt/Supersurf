/**
 * Archive handling whose tool differs by OS.
 *
 * @module platform/archive
 */
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';

/** Unpack a .tar.gz into intoDir. The archive goes on stdin, so no tar ever parses a drive-letter path. */
export function extractTarGz(tarball: string, intoDir: string): void {
  // Windows: System32 bsdtar. A GNU tar earlier on PATH (Git Bash) is not used.
  const tar = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : 'tar';
  execFileSync(tar, ['xzf', '-'], { cwd: intoDir, input: fs.readFileSync(tarball), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
}
