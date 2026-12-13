/**
 * Chromium process management — binary discovery, spawning, and PID tracking.
 *
 * @module profiles/chrome
 */

import fs from 'fs';
import path from 'path';
import os from 'os';
import { execSync, spawn, type ChildProcess } from 'child_process';
import type { FileLogger } from 'shared';
import { daemonCommand, stopProcess, pidRunsImage, hasGracefulSignal } from 'shared';
import type { PidLogEntry } from './types';

const SUPERSURF_DIR = path.join(os.homedir(), '.supersurf');
const PID_LOG_FILE = path.join(SUPERSURF_DIR, 'daemon', 'managed-pids.jsonl');

const debugLog = (...args: unknown[]) => {
  const logger = (global as any).DAEMON_LOGGER as FileLogger | undefined;
  if (logger) logger.log('[Chrome]', ...args);
  else if ((global as any).DAEMON_DEBUG) console.error('[Chrome]', ...args);
};

/** How to find Chromium on one OS: fixed paths first, then a PATH lookup per binary name. */
export interface ChromiumLookup {
  /** Fixed install paths in priority order. A function so an OS can build them from env (%LOCALAPPDATA%). */
  paths: (env: NodeJS.ProcessEnv) => string[];
  /** PATH lookup command (`which <name>`). */
  lookupCmd: string;
  names: string[];
  /** Put before each name in the lookup (`where $PATH:<name>` searches only PATH, never the cwd). */
  lookupPrefix?: string;
  /** Which output lines may be a candidate. Default: any. */
  accept?: (line: string) => boolean;
}

/** Known Chromium-family binary paths to check (macOS/Linux). */
const POSIX_PATHS = [
  // macOS (Homebrew)
  '/opt/homebrew/bin/chromium',
  '/opt/homebrew/bin/google-chrome',
  '/usr/local/bin/chromium',
  '/usr/local/bin/google-chrome',
  // macOS (.app bundles — not normally on PATH)
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  '/Applications/Chromium.app/Contents/MacOS/Chromium',
  // Linux (deb / system)
  '/usr/bin/chromium',
  '/usr/bin/chromium-browser',
  '/usr/bin/google-chrome',
  '/usr/bin/google-chrome-stable',
  '/opt/google/chrome/google-chrome',
];

const POSIX_LOOKUP: ChromiumLookup = {
  paths: () => POSIX_PATHS,
  lookupCmd: 'which',
  names: ['chromium', 'chromium-browser', 'google-chrome', 'google-chrome-stable'],
};

// Chromium first, then Chrome, as on POSIX. Edge is deliberately absent.
const WIN32_LOOKUP: ChromiumLookup = {
  paths: (env) => [
    ...(env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, 'Chromium', 'Application', 'chrome.exe')] : []),
    ...[env.PROGRAMFILES, env['PROGRAMFILES(X86)'], env.LOCALAPPDATA]
      .filter((d): d is string => !!d)
      .map((d) => path.join(d, 'Google', 'Chrome', 'Application', 'chrome.exe')),
  ],
  lookupCmd: 'where',
  names: ['chromium', 'chrome'],
  lookupPrefix: '$PATH:',
  // `where` also matches PATHEXT names such as chromium.cmd; only an .exe is the browser.
  accept: (line) => /\.exe$/i.test(line),
};

/** Chromium lookup per OS. An OS with no row uses the POSIX row, as every OS did before this table. */
export const CHROMIUM_LOOKUP: Partial<Record<NodeJS.Platform, ChromiumLookup>> = { linux: POSIX_LOOKUP, darwin: POSIX_LOOKUP, win32: WIN32_LOOKUP };

/**
 * Return true if the binary resolves to a path under /snap/.
 * Snap confinement blocks access to ~/.supersurf/ via AppArmor's home interface
 * (which excludes hidden directories), so Snap-packaged Chromium cannot run
 * managed profiles even though the binary itself launches fine.
 */
export function isSnapBinary(binPath: string): boolean {
  try {
    return fs.realpathSync(binPath).startsWith('/snap/');
  } catch {
    return false;
  }
}

/** Collect every Chromium-family binary on the system (Snap or otherwise). */
function collectCandidates(): string[] {
  const lookup = CHROMIUM_LOOKUP[process.platform] ?? POSIX_LOOKUP;
  const candidates: string[] = [];
  for (const p of lookup.paths(process.env)) {
    if (fs.existsSync(p) && !candidates.includes(p)) candidates.push(p);
  }
  for (const name of lookup.names) {
    try {
      // `where` prints every match, one per line; take the first acceptable one.
      const out = execSync(`${lookup.lookupCmd} ${lookup.lookupPrefix ?? ''}${name}`, { stdio: 'pipe', encoding: 'utf8', windowsHide: true });
      const result = out.split(/\r?\n/).map((l) => l.trim()).find((l) => l && (lookup.accept?.(l) ?? true));
      if (result && !candidates.includes(result)) candidates.push(result);
    } catch {}
  }
  return candidates;
}

/**
 * Find a usable Chromium-family binary on the system.
 * Prefers non-Snap binaries — Snap-confined Chromium cannot access ~/.supersurf/.
 */
export function findChromiumBinary(): string | null {
  for (const c of collectCandidates()) {
    if (!isSnapBinary(c)) return c;
  }
  return null;
}

/** True when the only Chromium-family binaries on the system are Snap-confined. */
export function isSnapOnlySystem(): boolean {
  const candidates = collectCandidates();
  return candidates.length > 0 && candidates.every(isSnapBinary);
}

/** Build a platform-aware error message for when no usable Chromium is found. */
function buildChromiumNotFoundError(): string {
  if (isSnapOnlySystem()) {
    return [
      'Only Snap Chromium found — Snap confinement blocks access to ~/.supersurf/.',
      'Fix on Mint:    sudo snap remove chromium && sudo apt install chromium',
      'Fix on Ubuntu:  sudo snap remove chromium, then install google-chrome-stable from Google\'s apt repo',
    ].join('\n');
  }
  if (os.platform() === 'darwin') {
    return 'Chromium not found — install via: brew install chromium';
  }
  if (process.platform === 'win32') {
    return 'Chromium not found. Install Chromium or Google Chrome for Windows, or set profiles.chrome_path.';
  }
  return [
    'Chromium not found on PATH.',
    'Install on Mint:    sudo apt install chromium',
    'Install on Ubuntu:  install google-chrome-stable from Google\'s apt repo',
  ].join('\n');
}

/** Optional Chromium spawn flags resolved from ConfigService. */
export interface StartupOpts {
  disableGpu?: boolean;
  /** Absolute path from `profiles.chrome_path`; when set, skips auto-detect. */
  chromePath?: string | null;
}

/** Per-profile file holding Chromium's stderr from its latest spawn. */
export function chromiumLogPath(profileName: string): string {
  return path.join(SUPERSURF_DIR, 'profiles', profileName, 'chromium.log');
}

/**
 * Display variables to add for a daemon that was started with no display
 * (Linux only). Fills missing values only: a set DISPLAY or WAYLAND_DISPLAY
 * means nothing is added, and a set XAUTHORITY is never replaced.
 * Search order: the Wayland socket, then the lowest X socket. No headless fallback.
 */
export function discoverDisplayEnv(
  env: NodeJS.ProcessEnv,
  io: {
    existsSync(p: string): boolean;
    readdirSync(p: string): string[];
  } = { existsSync: (p) => fs.existsSync(p), readdirSync: (p) => fs.readdirSync(p) },
  platform: string = os.platform(),
  home: string = os.homedir(),
): Record<string, string> {
  if (platform !== 'linux' || env.DISPLAY || env.WAYLAND_DISPLAY) return {};

  const runtime = env.XDG_RUNTIME_DIR;
  if (runtime && io.existsSync(path.join(runtime, 'wayland-0'))) {
    return { WAYLAND_DISPLAY: 'wayland-0' };
  }

  let sockets: number[] = [];
  try {
    sockets = io.readdirSync('/tmp/.X11-unix')
      .map((n) => /^X(\d+)$/.exec(n))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => Number(m[1]));
  } catch {}
  if (sockets.length === 0) return {};

  const found: Record<string, string> = { DISPLAY: `:${Math.min(...sockets)}` };
  if (!env.XAUTHORITY) {
    const xauth = path.join(home, '.Xauthority');
    if (io.existsSync(xauth)) {
      found.XAUTHORITY = xauth;
    } else if (runtime) {
      // GDM Wayland: Xwayland is started with a per-session auth file here.
      try {
        const mutter = io.readdirSync(runtime).find((n) => n.startsWith('.mutter-Xwaylandauth.'));
        if (mutter) found.XAUTHORITY = path.join(runtime, mutter);
      } catch {}
    }
  }
  return found;
}

/**
 * Error text for a managed Chromium that exited before its extension connected.
 * A "Missing X server" line in the profile's log means the daemon had no display.
 */
export function chromiumExitMessage(
  profile: string,
  readLog: (p: string) => string = (p) => fs.readFileSync(p, 'utf8'),
): string {
  const log = chromiumLogPath(profile);
  let missingDisplay = false;
  try {
    missingDisplay = /Missing X server/i.test(readLog(log));
  } catch {}
  if (missingDisplay) {
    return (
      `Chromium for profile '${profile}' exited before the extension connected: no display found ` +
      `(the daemon has no DISPLAY or WAYLAND_DISPLAY and none could be discovered). ` +
      `Start the daemon from a desktop session, or set DISPLAY and restart it. See ${log}.`
    );
  }
  return (
    `Chromium for profile '${profile}' exited before the extension connected. ` +
    `Check ${log} and ~/.supersurf/logs/daemon.log; if the GPU driver is the cause, set ` +
    '`profiles.startup_opts.disable_gpu: true` in ~/.supersurf/config.json.'
  );
}

/**
 * Spawn a Chromium instance for a managed profile.
 *
 * @param profileName - Profile name (used for user-data-dir path)
 * @param extensionDir - Path to the cached extension directory
 * @param port - Daemon port (for registration URL)
 * @param openRegistration - If true, opens the profile registration URL as the
 *   startup page. This re-arms the profile binding in the extension's
 *   chrome.storage.local on every spawn — not just the first — so an
 *   already-initialized profile whose storage lost `supersurf_profile`
 *   (force-kill, rsync'd profile, Chrome corruption) can still recover.
 * @param startupOpts - Optional Chromium flags from config (e.g. disableGpu for stability)
 * @returns The spawned ChildProcess
 */
export function spawnChromium(
  profileName: string,
  extensionDir: string,
  port: number,
  openRegistration: boolean,
  startupOpts: StartupOpts = {},
): ChildProcess {
  const configured = startupOpts.chromePath?.trim() || null;
  let binary: string | null;
  if (configured) {
    if (!fs.existsSync(configured)) {
      throw new Error(
        `Chrome binary not found at profiles.chrome_path: ${configured}`,
      );
    }
    if (isSnapBinary(configured)) {
      throw new Error(
        `profiles.chrome_path points to a Snap-confined binary (${configured}), ` +
        `which cannot access ~/.supersurf/. Use a deb/Homebrew Chrome or Google Chrome.app.`,
      );
    }
    binary = configured;
  } else {
    binary = findChromiumBinary();
  }
  if (!binary) {
    throw new Error(buildChromiumNotFoundError());
  }

  // Validate extension dir is populated. If ensureExtension() failed on
  // daemon startup (network down, GitHub unreachable), --load-extension
  // silently launches Chrome without the extension and the matchmaker waits
  // forever. Fail loud here instead.
  if (!fs.existsSync(path.join(extensionDir, 'manifest.json'))) {
    throw new Error(
      `Extension not found at ${extensionDir}/manifest.json. ` +
      `Daemon failed to download the extension from GitHub on startup. ` +
      `Check ~/.supersurf/logs/daemon.log for the original error, ` +
      `then restart the daemon: ${daemonCommand('restart')}`,
    );
  }

  const userDataDir = path.join(SUPERSURF_DIR, 'profiles', profileName, 'chrome-data');
  fs.mkdirSync(userDataDir, { recursive: true });

  const args = [
    `--user-data-dir=${userDataDir}`,
    `--load-extension=${extensionDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--use-mock-keychain',
  ];

  if (startupOpts.disableGpu) {
    args.push('--disable-gpu');
  }

  if (openRegistration) {
    args.push(`http://127.0.0.1:${port}/register/${profileName}`);
  }

  debugLog(`Spawning: ${binary} ${args.join(' ')}`);

  // Chromium's stderr goes to a per-profile log, truncated on each spawn, so an
  // early exit can be explained (e.g. "Missing X server"). Not capped within one run.
  let logFd: number | null = null;
  try {
    logFd = fs.openSync(chromiumLogPath(profileName), 'w', 0o600);
  } catch (err) {
    debugLog(`Cannot open Chromium log for "${profileName}": ${err}`);
  }

  const child = spawn(binary, args, {
    detached: true,
    windowsHide: true,
    stdio: logFd === null ? 'ignore' : ['ignore', logFd, logFd],
    env: { ...process.env, ...discoverDisplayEnv(process.env) },
  });
  if (logFd !== null) fs.closeSync(logFd);

  child.unref();

  debugLog(`Chromium spawned for profile "${profileName}" (pid ${child.pid})`);
  return child;
}

// ─── PID Log (crash recovery) ────────────────────────────────

/** Append a single entry to the PID log file. */
export function appendPidLog(entry: PidLogEntry): void {
  fs.mkdirSync(path.dirname(PID_LOG_FILE), { recursive: true });
  fs.appendFileSync(PID_LOG_FILE, JSON.stringify(entry) + '\n', 'utf8');
}

/** Read and parse all entries from the PID log file. */
export function replayPidLog(): PidLogEntry[] {
  if (!fs.existsSync(PID_LOG_FILE)) return [];

  const entries: PidLogEntry[] = [];
  const lines = fs.readFileSync(PID_LOG_FILE, 'utf8').split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      entries.push(JSON.parse(trimmed));
    } catch {}
  }
  return entries;
}

/**
 * Replay spawn/kill events to find orphan PIDs (spawned but never killed).
 * User-owned spawns (`owner: 'user'`) are excluded — the daemon never reaps
 * a browser the human opened; they close it themselves.
 */
export function findOrphanPids(entries: PidLogEntry[]): number[] {
  const alive = new Map<number, PidLogEntry>();
  for (const entry of entries) {
    if (entry.action === 'spawn') {
      alive.set(entry.pid, entry);
    } else if (entry.action === 'kill') {
      alive.delete(entry.pid);
    }
  }
  return [...alive.values()].filter((e) => e.owner !== 'user').map((e) => e.pid);
}

let configuredChromePath: string | null = null;

/** Records `profiles.chrome_path` so `pidNotChromium` compares against the binary the daemon actually spawns. */
export function setConfiguredChromePath(p: string | null | undefined): void {
  configuredChromePath = p?.trim() || null;
}

/** True when `pid` is known not to run a Chromium binary (a reused pid on Windows). False when unknown (POSIX, no binary found, tool failure). */
export function pidNotChromium(pid: number): boolean {
  if (hasGracefulSignal()) return false; // POSIX: pidRunsImage is always null, so skip the binary lookup
  const bin = configuredChromePath ?? findChromiumBinary();
  return bin !== null && pidRunsImage(pid, bin) === false;
}

/** Kill orphan Chromium processes and log kill events. */
export function killOrphanPids(pids: number[]): void {
  for (const pid of pids) {
    if (pidNotChromium(pid)) { debugLog(`Orphan pid ${pid} is not Chromium (reused), not killed`); continue; }
    try {
      stopProcess(pid, { tree: true });
      debugLog(`Killed orphan Chromium process: ${pid}`);
      appendPidLog({ action: 'kill', profile: 'orphan', pid, ts: new Date().toISOString() });
    } catch {
      debugLog(`Orphan process ${pid} already dead`);
    }
  }
}

/** Truncate the PID log file after cleanup. */
export function truncatePidLog(): void {
  try {
    fs.writeFileSync(PID_LOG_FILE, '', 'utf8');
  } catch {}
}
