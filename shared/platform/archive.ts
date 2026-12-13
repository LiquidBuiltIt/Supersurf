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

/** The CLI `zipFiles` runs, and how to get it, for "not found" messages. */
export function zipTool(): { name: string; hint: string } {
  return process.platform === 'win32'
    ? { name: 'tar.exe', hint: 'It ships with Windows 10 and later in %SystemRoot%\\System32.' }
    : { name: 'zip', hint: "Install it (e.g. 'sudo apt install zip' or 'brew install zip')." };
}

/**
 * bsdtar picks the zip format from the extension (-a); `-C dir` junks the paths.
 * `-C` is emitted only when the directory changes, so the command line stays short
 * for a flat directory of thousands of logs (Windows caps it at 32,767 characters).
 */
export function tarZipArgs(outPath: string, files: string[]): string[] {
  const args = ['-a', '-c', '-f', outPath];
  let dir = '';
  for (const f of files) {
    const d = path.dirname(f);
    if (d !== dir) { args.push('-C', d); dir = d; }
    args.push(path.basename(f));
  }
  return args;
}

/**
 * Write a zip of `files` to `outPath`, entries named by basename (no directories).
 * Throws an Error with `.code` 'ENOENT' when the CLI is missing.
 */
export function zipFiles(outPath: string, files: string[]): void {
  if (process.platform !== 'win32') {
    execFileSync('zip', ['-j', '-q', outPath, ...files], { stdio: ['ignore', 'ignore', 'pipe'] });
    return;
  }
  const tar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  execFileSync(tar, tarZipArgs(outPath, files), { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
}
