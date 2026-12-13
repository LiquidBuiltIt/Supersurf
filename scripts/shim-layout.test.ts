import { describe, it, expect } from 'vitest';
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { spawnSync } from 'child_process';
import { TARGETS, npmPackage } from '../shared/platform/targets';

const root = join(__dirname, '..');
const text = (rel: string) => readFileSync(join(root, rel), 'utf8');
const read = (rel: string) => JSON.parse(text(rel));

describe('shim layout: the Go shim lives in server/ and ships as per-platform packages', () => {
  it('has no root shim/ dir; the Go module is server/shim', () => {
    expect(existsSync(join(root, 'shim'))).toBe(false);
    expect(existsSync(join(root, 'server/shim/go.mod'))).toBe(true);
  });

  it('no package named supersurf-server or supersurf-shim: not a workspace, dependency or lockfile entry', () => {
    expect(read('package.json').workspaces).not.toContain('shim');
    for (const p of ['package.json', 'shared', 'engine', 'daemon', 'server', 'cli', 'extension'].map((d) => (d.endsWith('.json') ? d : `${d}/package.json`))) {
      const pkg = read(p);
      for (const n of ['supersurf-server', 'supersurf-shim']) {
        expect(pkg.name).not.toBe(n);
        for (const k of ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies']) expect(pkg[k]?.[n]).toBeUndefined();
      }
    }
    expect(existsSync(join(root, 'server/shim/package.json'))).toBe(false);
    expect(text('package-lock.json')).not.toMatch(/supersurf-(server|shim)"/);
  });

  it('server/package.json ships no bin: each target is its own optional package, pinned to the server version', () => {
    const server = read('server/package.json');
    expect(server.files).not.toContain('bin');
    expect(server.files).not.toContain('shim');
    expect(server.scripts.prepublishOnly).not.toContain('shim-build');
    expect(server.optionalDependencies).toEqual(Object.fromEntries(TARGETS.map((t) => [npmPackage(t), server.version])));
  });

  it('no platform package is a workspace or a committed directory', () => {
    const names = TARGETS.map(npmPackage);
    const lock = read('package-lock.json');
    for (const n of names) {
      expect(read('package.json').workspaces).not.toContain(n);
      expect(existsSync(join(root, n))).toBe(false);
      expect(lock.packages[n]).toBeUndefined();
      expect(lock.packages[`node_modules/${n}`]?.link).toBeUndefined();
    }
  });

  it('build output is ignored under server/bin', () => {
    expect(spawnSync('git', ['check-ignore', '-q', 'server/bin/linux-amd64/supersurf-server'], { cwd: root }).status).toBe(0);
  });

  it('build.shim and build.shim.all write under server/bin; npm run build stays free of Go', () => {
    const s = read('package.json').scripts;
    expect(s['build.shim']).toContain('cd server/shim');
    expect(s['build.shim']).toContain('../bin/');
    expect(s['build.shim']).not.toContain('daemon/bin');
    expect(s['build.shim.all']).toBe('npx tsx scripts/shim-build.ts');
    expect(text('scripts/shim-build.ts')).toContain("'server'");
    expect(s.build).not.toMatch(/shim/);
  });
});
