/**
 * Stage the per-platform shim packages (`supersurf-mcp-<platform>-<arch>`): one generated `package.json` plus the one
 * `supersurf-server` binary of that target. They are not workspaces and nothing generated is committed.
 * `supersurf-mcp` lists them as optionalDependencies, so npm installs only the one that matches the machine.
 */
import path from 'path';
import { chmodSync, copyFileSync, existsSync, mkdirSync, writeFileSync } from 'fs';
import { fileURLToPath } from 'url';
import { TARGETS, npmPackage, type Target } from '../shared/platform/targets';

const here = path.dirname(fileURLToPath(import.meta.url));
const defaultServerDir = path.resolve(here, '..', 'server');

export interface StagedPackage { name: string; dir: string; target: Target }

export function platformPackageJson(t: Target, version: string) {
  return {
    name: npmPackage(t),
    version,
    description: `The supersurf-server binary of supersurf-mcp for ${t.nodePlatform}-${t.nodeArch}. Installed by supersurf-mcp; not meant to be installed directly.`,
    os: [t.nodePlatform],
    cpu: [t.nodeArch],
    files: ['bin'],
    license: 'SEE LICENSE IN LICENSE',
    repository: { type: 'git', url: 'https://github.com/liquidbuiltit/Supersurf.git' },
    publishConfig: { access: 'public' },
  };
}

/** Stage every target under `outDir/<package name>/`. Throws naming each target whose built binary is missing. */
export function stagePlatformPackages(o: { version: string; outDir: string; serverDir?: string }): StagedPackage[] {
  const serverDir = o.serverDir ?? defaultServerDir;
  const src = (t: Target) => path.join(serverDir, 'bin', `${t.goos}-${t.goarch}`, 'supersurf-server');
  const missing = TARGETS.filter((t) => !existsSync(src(t))).map((t) => `${t.goos}-${t.goarch}`);
  if (missing.length) throw new Error(`cannot stage platform packages, binary missing for: ${missing.join(', ')}`);
  return TARGETS.map((t) => {
    const dir = path.join(o.outDir, npmPackage(t));
    mkdirSync(path.join(dir, 'bin'), { recursive: true });
    writeFileSync(path.join(dir, 'package.json'), JSON.stringify(platformPackageJson(t, o.version), null, 2) + '\n');
    copyFileSync(path.resolve(here, '..', 'LICENSE'), path.join(dir, 'LICENSE'));
    const out = path.join(dir, 'bin', 'supersurf-server');
    copyFileSync(src(t), out);
    chmodSync(out, 0o755);
    return { name: npmPackage(t), dir, target: t };
  });
}
