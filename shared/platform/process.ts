/**
 * Process control and inspection. POSIX bodies; the Windows epic (BACKLOG #107) adds win32 ones.
 *
 * @module platform/process
 */
import fs from 'fs';
import path from 'path';
import { execFileSync } from 'child_process';

export interface StopOptions {
  /** Kill at once (SIGKILL). Default: ask the process to exit (SIGTERM). */
  force?: boolean;
  /** The target owns child processes that must go too (a browser). No effect on POSIX. */
  tree?: boolean;
}

/** Stop `pid`. Throws as `process.kill` does (ESRCH, EPERM); callers that do not care wrap it. */
export function stopProcess(pid: number, opts: StopOptions = {}): void {
  process.kill(pid, opts.force ? 'SIGKILL' : 'SIGTERM');
}

/** True when `pid` is a zombie (state Z in /proc: dead, but its parent has not reaped it). False when unknown. */
export function isZombie(pid: number): boolean {
  try {
    const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
    return stat.slice(stat.lastIndexOf(')') + 2, stat.lastIndexOf(')') + 3) === 'Z';
  } catch { return false; }
}

/** The argv of `pid` (from /proc, so with a trailing ''), or null when it cannot be read. */
export function processArgv(pid: number): string[] | null {
  try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0'); } catch { return null; }
}

/** True when `isZombie` and `processArgv` can see other processes (Linux /proc). */
export function canInspectProcesses(): boolean {
  try { fs.readFileSync('/proc/self/cmdline'); return true; } catch { return false; }
}

/**
 * How to run `npx` without a shell: spawn `cmd` with `[...pre, ...args]`.
 * POSIX: `npx` itself. Windows: `npx` is `npx.cmd`, which Node refuses to spawn without
 * `shell: true` (and a shell would parse user args), so run `npx-cli.js` under `node.exe`.
 * Throws when Node or npx is missing.
 */
export function npxCommand(): { cmd: string; pre: string[] } {
  if (process.platform !== 'win32') return { cmd: 'npx', pre: [] };
  const missing = (why: string) => new Error(`Node.js and npx must be on PATH (${why}).`);
  let node: string;
  try {
    node = execFileSync('where', ['node'], { encoding: 'utf8', windowsHide: true }).split(/\r?\n/)[0].trim();
  } catch { throw missing('`where node` found nothing'); }
  const cli = path.join(path.dirname(node), 'node_modules', 'npm', 'bin', 'npx-cli.js');
  if (!node || !fs.existsSync(node) || !fs.existsSync(cli)) throw missing(`${cli} not found`);
  return { cmd: node, pre: [cli] };
}
