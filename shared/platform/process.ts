/**
 * Process control and inspection. POSIX bodies; the Windows epic (BACKLOG #107) adds win32 ones.
 *
 * @module platform/process
 */
import fs from 'fs';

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
 * The whole environment of a sandboxed playbook child. POSIX: empty. win32: only `SystemRoot`,
 * which Node needs for socket and crypto init [F4]. No credential or config variable, ever.
 */
export function childEnv(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return platform === 'win32' && env.SystemRoot ? { SystemRoot: env.SystemRoot } : {};
}
