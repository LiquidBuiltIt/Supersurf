/**
 * Release-commit helpers for `version.bump.ts`, split out because that file
 * runs its CLI at module top level (same pattern as `changelog-cut.ts`).
 */

import { execFileSync } from 'child_process';
import { TARGETS, npmPackage } from '../shared/platform/targets';

export const VERSION_TARGETS = [
  'package.json',
  'server/package.json',
  'extension/package.json',
  'extension/manifest.json',
  'daemon/package.json',
  'shared/package.json',
  'engine/package.json',
  'cli/package.json',
  'plugin/.claude-plugin/plugin.json',
];

/** Workspace dependencies pinned to the release version (exact, never a range). */
export const PINNED_DEPENDENCIES = ['supersurf-daemon', ...TARGETS.map(npmPackage)];

/** Set every pinned name that is present (by key, not truthiness) in `dependencies` or `optionalDependencies` to `next`. */
export function bumpPins(m: { dependencies?: Record<string, string>; optionalDependencies?: Record<string, string> }, next: string): void {
  for (const dep of PINNED_DEPENDENCIES) for (const sec of [m.dependencies, m.optionalDependencies]) if (sec?.[dep] !== undefined) sec[dep] = next;
}

export const EXTENSION_CHANGELOG_JSON = 'extension/dist/pages/changelog.json';

/** Move the plugin's bundled `npx supersurf-mcp@<v>` pin to `next`; the directory refuses `@latest`. */
export function bumpMcpPins(manifest: { mcpServers?: Record<string, { args?: string[] }> }, next: string): void {
  for (const server of Object.values(manifest.mcpServers ?? {})) {
    server.args = server.args?.map((a) => (a.startsWith('supersurf-mcp@') ? `supersurf-mcp@${next}` : a));
  }
}

const git = (cwd: string, args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

/** A release must start from a clean tree on `main`. `force` skips only the branch check. */
export function assertCleanMain(cwd: string, opts: { force?: boolean } = {}): void {
  const branch = git(cwd, ['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!opts.force && branch !== 'main') {
    throw new Error(`Release bumps run on main, but the current branch is "${branch}". Pass --force to skip the branch check.`);
  }
  const dirty = git(cwd, ['status', '--porcelain']);
  if (dirty) {
    throw new Error(`Working tree is not clean — commit or stash first:\n${dirty}`);
  }
}

/** Move the lock's root, workspace and pinned-dependency versions to `next` (npm's own 2-space format). */
export function bumpLockfile(lockText: string, next: string): string {
  const lock = JSON.parse(lockText);
  lock.version = next;
  lock.packages[''].version = next;
  for (const dir of VERSION_TARGETS.filter((t) => t.endsWith('/package.json')).map((t) => t.slice(0, -'/package.json'.length))) {
    const entry = lock.packages[dir];
    if (!entry) throw new Error(`package-lock.json has no entry for workspace "${dir}" — run npm install to refresh it.`);
    entry.version = next;
    bumpPins(entry, next);
  }
  return JSON.stringify(lock, null, 2) + '\n';
}

/** Exactly the files a release commit may contain. Never `.`. */
export function stagedPaths(blogPath: string | null): string[] {
  return [...VERSION_TARGETS, 'package-lock.json', 'CHANGELOG.md', EXTENSION_CHANGELOG_JSON, ...(blogPath ? [blogPath] : [])];
}

/** Stage `paths` and commit with `message` passed as one argv entry (no shell). */
export function commitRelease(cwd: string, paths: string[], message: string, stdio: 'inherit' | 'pipe' = 'inherit'): void {
  execFileSync('git', ['add', '--', ...paths], { cwd });
  execFileSync('git', ['commit', '-m', message], { cwd, stdio });
}
