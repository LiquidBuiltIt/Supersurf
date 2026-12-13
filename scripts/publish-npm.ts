/**
 * The npm half of `publish.ts`, split out so tests can import it (publish.ts runs
 * its pipeline at module top level). Nothing here touches the network on its own:
 * every command goes through an injected function.
 */
import { resolve } from 'path';
import { execSync } from 'child_process';
import { buildShimAll, checkShimBinaries, shimVersion, type GoRun } from './shim-build';
import { findGo } from './find-go';
import { TARGETS, npmPackage } from '../shared/platform/targets';
import type { StagedPackage } from './platform-packages';

/** Publish order is dependency order: the server pins the daemon. The shim binaries ship in the platform packages, which publish before the server. */
export const NPM_PACKAGES = [
  { dir: 'daemon', name: 'supersurf-daemon' },
  { dir: 'server', name: 'supersurf-mcp' },
];

/** The per-platform shim packages (optional dependencies of supersurf-mcp), staged from the built binaries by `platform-packages.ts`. */
export const PLATFORM_PACKAGES = TARGETS.map(npmPackage);

/** Publish each staged platform package unless it is already on npm at `version`. A failed publish throws and stops. */
export function publishPlatformPackages(
  staged: StagedPackage[],
  version: string,
  exec: (cmd: string, cwd: string) => void = (cmd, cwd) => void execSync(cmd, { cwd, stdio: 'inherit' }),
  state: (name: string, version: string) => 'published' | 'unpublished' = npmPublishState,
): [string, 'published' | 'skipped'][] {
  return staged.map((s) => {
    if (state(s.name, version) === 'published') return [s.name, 'skipped'];
    exec('npm publish', s.dir);
    return [s.name, 'published'];
  });
}

/** `npm publish` one package unless `name@version` is already on npm (a re-run resumes). A failed publish throws. */
export function publishNpmPackage(
  root: string,
  pkg: (typeof NPM_PACKAGES)[number],
  version: string,
  exec: (cmd: string, cwd: string) => void = (cmd, cwd) => void execSync(cmd, { cwd, stdio: 'inherit' }),
  state: (name: string, version: string) => 'published' | 'unpublished' = npmPublishState,
): 'published' | 'skipped' {
  if (state(pkg.name, version) === 'published') return 'skipped';
  exec('npm publish', resolve(root, pkg.dir));
  return 'published';
}

/**
 * Is `name@version` on the registry? Only a genuine 404 counts as unpublished: no network,
 * a registry outage or an auth error also exit non-zero and must not read as "not published".
 */
export function npmPublishState(
  name: string,
  version: string,
  view: (cmd: string) => void = (cmd) => void execSync(cmd, { stdio: ['ignore', 'pipe', 'pipe'] }),
): 'published' | 'unpublished' {
  try {
    view(`npm view ${name}@${version} version`);
    return 'published';
  } catch (err: any) {
    const out = String(err?.stderr ?? '') + String(err?.stdout ?? '');
    if (/E404|No match found for version/.test(out)) return 'unpublished';
    throw new Error(out.trim() || String(err?.message ?? err));
  }
}

/** Build and check the four shim binaries (the platform packages carry them). Always runs: there is no legacy-only skip. */
export function prepareShimBinaries(o: { go?: string | null; version?: string; serverDir?: string; run?: GoRun } = {}): string[] {
  const go = 'go' in o ? o.go : findGo();
  if (!go) throw new Error('no go toolchain found (set GO, or install Go): the release always builds the shim binaries');
  const outs = buildShimAll({ go, version: o.version ?? shimVersion(o.serverDir), serverDir: o.serverDir, run: o.run });
  checkShimBinaries(o.serverDir);
  return outs;
}
