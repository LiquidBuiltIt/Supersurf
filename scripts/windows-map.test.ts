import { describe, it, expect } from 'vitest';
import { candidates } from './windows-map';

const root = '/repo';

describe('candidates', () => {
  it('keeps passed files as sorted package-relative forward-slash paths and lists the rest as failing', () => {
    const out = candidates({
      shared: { testResults: [
        { name: '/repo/shared/tests/b.test.ts', status: 'passed' },
        { name: '/repo/shared/tests/a.test.ts', status: 'passed' },
        { name: '/repo/shared/tests/c.test.ts', status: 'failed' },
      ] },
      scripts: { testResults: [{ name: '/repo/scripts/x.test.ts', status: 'passed' }] },
    }, root);
    expect(out.allow).toEqual({ shared: ['tests/a.test.ts', 'tests/b.test.ts'], scripts: ['scripts/x.test.ts'] });
    expect(out.failing).toEqual(['shared/tests/c.test.ts']);
  });

  it('lists a file whose tests all skipped (or that has none) as failing, not passed', () => {
    const out = candidates({
      shared: { testResults: [
        { name: '/repo/shared/tests/s.test.ts', status: 'passed', assertionResults: [{ status: 'skipped' }, { status: 'todo' }] },
        { name: '/repo/shared/tests/e.test.ts', status: 'passed', assertionResults: [] },
        { name: '/repo/shared/tests/m.test.ts', status: 'passed', assertionResults: [{ status: 'skipped' }, { status: 'passed' }] },
      ] },
    }, root);
    expect(out.allow).toEqual({ shared: ['tests/m.test.ts'] });
    expect(out.failing).toEqual(['shared/tests/e.test.ts (all skipped)', 'shared/tests/s.test.ts (all skipped)']);
  });

  it('lists a package with no report as failing as a whole', () => {
    expect(candidates({ daemon: null }, root)).toEqual({ allow: {}, failing: ['daemon/* (no report)'] });
  });

  it('throws when a report has no testResults (the Vitest JSON shape changed)', () => {
    expect(() => candidates({ shared: {} }, root)).toThrow(/shared\.json has no testResults/);
  });
});
