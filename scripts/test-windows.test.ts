import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import path from 'path';
import { planRuns } from './test-windows';

const root = path.resolve(__dirname, '..');

describe('planRuns', () => {
  it('runs nothing for an empty allow-list', () => {
    expect(planRuns({}, root)).toEqual([]);
  });

  it('runs package files in the package dir and scripts files at the repo root', () => {
    expect(planRuns({ shared: ['tests/daemon-paths.test.ts'], scripts: ['scripts/test-windows.test.ts'] }, root)).toEqual([
      { cwd: path.join(root, 'shared'), files: ['tests/daemon-paths.test.ts'] },
      { cwd: root, files: ['scripts/test-windows.test.ts'] },
    ]);
  });

  it('skips a package with an empty list', () => {
    expect(planRuns({ shared: [] }, root)).toEqual([]);
  });

  it('refuses an unknown package', () => {
    expect(() => planRuns({ shim: ['x'] }, root)).toThrow(/unknown package "shim"/);
  });

  it('refuses a file that does not exist', () => {
    expect(() => planRuns({ shared: ['tests/nope.test.ts'] }, root)).toThrow(/shared\/tests\/nope\.test\.ts does not exist/);
  });

  it('refuses a list that is not a list of strings', () => {
    expect(() => planRuns({ shared: 'tests/x.test.ts' }, root)).toThrow(/must be a list/);
    expect(() => planRuns({ shared: [1] }, root)).toThrow(/must be a list/);
  });

  it('refuses a file that is not an object', () => {
    expect(() => planRuns([], root)).toThrow(/must be an object/);
    expect(() => planRuns(null, root)).toThrow(/must be an object/);
  });

  it('the committed allow-list is valid', () => {
    const allow = JSON.parse(readFileSync(path.join(root, 'scripts', 'windows-allowlist.json'), 'utf8'));
    expect(() => planRuns(allow, root)).not.toThrow();
  });
});
