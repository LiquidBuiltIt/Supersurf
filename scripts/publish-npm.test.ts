import { describe, it, expect } from 'vitest';
import { readFileSync, mkdirSync, writeFileSync, mkdtempSync, rmSync } from 'fs';
import { join, resolve } from 'path';
import { tmpdir } from 'os';
import { NPM_PACKAGES, npmPublishState, publishNpmPackage, prepareShimBinaries } from './publish-npm';
import type { GoRun } from './shim-build';

describe('NPM_PACKAGES', () => {
  it('publishes the daemon before the server, and no shim package', () => {
    expect(NPM_PACKAGES.map((p) => [p.dir, p.name])).toEqual([
      ['daemon', 'supersurf-daemon'],
      ['server', 'supersurf-mcp'],
    ]);
  });
});

describe('publishNpmPackage', () => {
  const [daemon] = NPM_PACKAGES;
  it('runs npm publish in the package directory when the version is not on npm', () => {
    const calls: [string, string][] = [];
    expect(publishNpmPackage('/r', daemon, '4.3.0', (cmd, cwd) => calls.push([cmd, cwd]), () => 'unpublished')).toBe('published');
    expect(calls).toEqual([['npm publish', resolve('/r', 'daemon')]]);
  });

  it('skips a package already on npm at that version, so a re-run resumes', () => {
    const calls: string[] = [];
    expect(publishNpmPackage('/r', daemon, '4.3.0', (_c, cwd) => calls.push(cwd), (n, v) => (n === 'supersurf-daemon' && v === '4.3.0' ? 'published' : 'unpublished'))).toBe('skipped');
    expect(calls).toEqual([]);
  });

  it('lets a failed publish and an unverifiable registry state throw', () => {
    expect(() => publishNpmPackage('/r', daemon, '4.3.0', () => { throw new Error('403'); }, () => 'unpublished')).toThrow('403');
    expect(() => publishNpmPackage('/r', daemon, '4.3.0', () => {}, () => { throw new Error('ENOTFOUND'); })).toThrow('ENOTFOUND');
  });
});

describe('npmPublishState', () => {
  const failWith = (stderr: string) => () => {
    throw Object.assign(new Error('x'), { stderr, stdout: '' });
  };
  it('is published when npm view finds the version', () => {
    const cmds: string[] = [];
    expect(npmPublishState('supersurf-daemon', '4.2.0', (c) => void cmds.push(c))).toBe('published');
    expect(cmds).toEqual(['npm view supersurf-daemon@4.2.0 version']);
  });
  it('is unpublished on a genuine 404, for a version or for a package never published', () => {
    expect(npmPublishState('p', '1.0.0', failWith('npm error code E404'))).toBe('unpublished');
    expect(npmPublishState('p', '1.0.0', failWith('No match found for version 1.0.0'))).toBe('unpublished');
  });
  it('throws on any other failure: it must not fail open', () => {
    expect(() => npmPublishState('p', '1.0.0', failWith('ENOTFOUND registry.npmjs.org'))).toThrow(/ENOTFOUND/);
  });
});

describe('prepareShimBinaries', () => {
  const tmp = () => mkdtempSync(join(tmpdir(), 'prep-'));
  const writeOk: GoRun = (_go, args) => {
    const out = args[args.indexOf('-o') + 1];
    mkdirSync(join(out, '..'), { recursive: true });
    writeFileSync(out, Buffer.alloc(4096, 1));
    return 0;
  };

  it('always builds the four binaries, with the supersurf-mcp version, then checks them', () => {
    const dir = tmp();
    const seen: string[] = [];
    const out = prepareShimBinaries({ go: 'go', version: '7.7.7', serverDir: dir, run: (g, a, o) => (seen.push(a[a.indexOf('-ldflags') + 1]), writeOk(g, a, o)) });
    expect(out).toHaveLength(4);
    expect(new Set(seen)).toEqual(new Set(['-s -w -X main.version=7.7.7']));
    rmSync(dir, { recursive: true, force: true });
  });

  it('fails when there is no Go toolchain: there is no legacy-only skip', () => {
    expect(() => prepareShimBinaries({ go: null, version: '1.0.0', serverDir: tmp() })).toThrow(/go toolchain/);
  });

  it('fails when a build leaves a binary the check rejects', () => {
    const dir = tmp();
    const empty: GoRun = (_g, a) => {
      const out = a[a.indexOf('-o') + 1];
      mkdirSync(join(out, '..'), { recursive: true });
      writeFileSync(out, '');
      return 0;
    };
    expect(() => prepareShimBinaries({ go: 'go', version: '1.0.0', serverDir: dir, run: empty })).toThrow(/not ready/);
    rmSync(dir, { recursive: true, force: true });
  });
});

describe('publish.ts wiring', () => {
  const src = readFileSync(join(__dirname, 'publish.ts'), 'utf8');
  const main = src.slice(src.indexOf('async function main()'));
  const at = (s: string) => main.indexOf(s);

  it('builds the shim binaries after pre-flight and before --dry exits, any push or any npm publish', () => {
    const prep = at('prepareShimBinaries(');
    expect(prep).toBeGreaterThan(at('await preflight()'));
    expect(prep).toBeLessThan(at('if (isDry)'));
    expect(prep).toBeLessThan(at('const handlers'));
  });

  it('publishes through publishNpmPackage, not an inline package list', () => {
    expect(src).toContain('publishNpmPackage(root');
    expect(src).not.toContain("['daemon', 'server']");
  });

  it('pre-flight checks the registry for every package and no shim package or pin', () => {
    expect(src).not.toMatch(/shim\/package\.json|supersurf-(server|shim)/);
    expect(src).toContain('npmPublishState(');
    expect(src).toContain('NPM_PACKAGES');
  });
});
