import { describe, it, expect } from 'vitest';
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, statSync, readdirSync, rmSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { TARGETS, npmPackage } from '../shared/platform/targets';
import { platformPackageJson, stagePlatformPackages } from './platform-packages';

const tmp = () => mkdtempSync(join(tmpdir(), 'pp-'));
function serverDirWithBinaries(skip?: string): string {
  const dir = tmp();
  for (const t of TARGETS) {
    if (`${t.goos}-${t.goarch}` === skip) continue;
    mkdirSync(join(dir, 'bin', `${t.goos}-${t.goarch}`), { recursive: true });
    writeFileSync(join(dir, 'bin', `${t.goos}-${t.goarch}`, 'supersurf-server'), `bin ${t.goos}-${t.goarch}`, { mode: 0o644 });
  }
  return dir;
}

describe('platformPackageJson', () => {
  it('names, versions and restricts each package to its own os and cpu, and ships only bin', () => {
    for (const t of TARGETS) {
      const pkg = platformPackageJson(t, '9.9.9');
      expect(pkg).toMatchObject({ name: npmPackage(t), version: '9.9.9', os: [t.nodePlatform], cpu: [t.nodeArch], files: ['bin'] });
      expect(pkg.license).toBeTruthy();
      expect(pkg.repository).toBeTruthy();
      expect(pkg.description).toContain(`${t.nodePlatform}-${t.nodeArch}`);
      expect(pkg.publishConfig).toEqual({ access: 'public' });
    }
  });
});

describe('stagePlatformPackages', () => {
  it('stages one dir per target holding package.json and exactly one binary at mode 0755', () => {
    const serverDir = serverDirWithBinaries();
    const out = tmp();
    const staged = stagePlatformPackages({ version: '1.2.3', serverDir, outDir: out });
    expect(staged.map((s) => s.name)).toEqual(TARGETS.map(npmPackage));
    for (const [i, s] of staged.entries()) {
      const t = TARGETS[i];
      expect(JSON.parse(readFileSync(join(s.dir, 'package.json'), 'utf8')).version).toBe('1.2.3');
      expect(readdirSync(join(s.dir, 'bin'))).toEqual(['supersurf-server']);
      expect(readFileSync(join(s.dir, 'bin', 'supersurf-server'), 'utf8')).toBe(`bin ${t.goos}-${t.goarch}`);
      expect(statSync(join(s.dir, 'bin', 'supersurf-server')).mode & 0o777).toBe(0o755);
    }
    rmSync(serverDir, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  });

  it('names a missing binary and fails', () => {
    const serverDir = serverDirWithBinaries('darwin-arm64');
    expect(() => stagePlatformPackages({ version: '1.2.3', serverDir, outDir: tmp() })).toThrow(/darwin-arm64/);
    rmSync(serverDir, { recursive: true, force: true });
  });
});
