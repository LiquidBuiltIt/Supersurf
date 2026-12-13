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
 * Write a zip of `files` to `outPath`, entries named by basename (no directories).
 * Throws an Error with `.code` 'ENOENT' when the CLI is missing.
 */
export function zipFiles(outPath: string, files: string[]): void {
  if (process.platform !== 'win32') {
    execFileSync('zip', ['-j', '-q', outPath, ...files], { stdio: ['ignore', 'ignore', 'pipe'] });
    return;
  }
  // bsdtar picks the zip format from the extension (-a); -C per file junks the paths.
  const tar = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe');
  const args = ['-a', '-c', '-f', outPath];
  for (const f of files) args.push('-C', path.dirname(f), path.basename(f));
  execFileSync(tar, args, { stdio: ['ignore', 'ignore', 'pipe'], windowsHide: true });
}
