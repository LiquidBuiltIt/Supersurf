import { describe, it, expect } from 'vitest';
import { readFileSync, readdirSync } from 'fs';
import { resolve } from 'path';

// `npm test` runs smoke tests against built output, so it must build first,
// and `test.cli` must type-check cli (vitest alone does not).
const { scripts } = JSON.parse(readFileSync(resolve(__dirname, '..', 'package.json'), 'utf8'));

describe('root test chain', () => {
  it('builds before npm test via pretest', () => {
    expect(scripts.pretest).toContain('npm run build');
  });

  it('has test.windows for the Windows CI leg, outside npm test', () => {
    expect(scripts['test.windows']).toBe('npx tsx scripts/test-windows.ts');
    expect(scripts.test).not.toContain('test.windows');
  });

  it('runs smoke.restart right after smoke.parallel, at the end of npm test', () => {
    expect(scripts['smoke.restart']).toBe('npx tsx scripts/smoke-restart.ts');
    expect(scripts.test).toMatch(/npm run smoke\.parallel && npm run smoke\.restart$/);
  });

  it('runs test.shim through scripts/test-shim.ts, right after test.scripts', () => {
    expect(scripts['test.shim']).toBe('npx tsx scripts/test-shim.ts');
    expect(scripts.test).toContain('npm run test.scripts && npm run test.shim && npm run smoke.register');
  });

  it('type-checks cli in test.cli', () => {
    expect(scripts['test.cli']).toContain('typecheck');
  });
});

const PKGS = ['shared', 'daemon', 'engine', 'server', 'cli', 'extension'];

describe.each(PKGS)('%s test chain', (pkg) => {
  const read = (f: string) => JSON.parse(readFileSync(resolve(__dirname, '..', pkg, f), 'utf8'));

  it('npm test type-checks the tests before vitest', () => {
    expect(read('package.json').scripts.test).toBe('npm run typecheck.tests && vitest run');
  });

  it('tsconfig.test.json sets its own exclude without "tests"', () => {
    const { exclude } = read('tsconfig.test.json');
    expect(Array.isArray(exclude)).toBe(true);
    expect(exclude).not.toContain('tests');
  });
});

it('no engine test defines its own mock ToolContext without importing helpers/mock-ctx', () => {
  const dir = resolve(__dirname, '..', 'engine', 'tests');
  const offenders = (readdirSync(dir, { recursive: true }) as string[])
    .filter((f) => f.endsWith('.ts') && !f.startsWith('helpers'))
    .filter((f) => {
      const src = readFileSync(resolve(dir, f), 'utf8');
      return /(function|const|let)\s+\w*[mM]ock\w*Ctx\b/.test(src) && !src.includes("from './helpers/mock-ctx'");
    });
  expect(offenders).toEqual([]);
});

it.each(['daemon', 'server'])('%s prepublishOnly builds shared before its own build', (pkg) => {
  const s = JSON.parse(readFileSync(resolve(__dirname, '..', pkg, 'package.json'), 'utf8')).scripts.prepublishOnly;
  expect(s).toContain('run build.shared');
  expect(s.indexOf('run build.shared')).toBeLessThan(s.lastIndexOf('npm run build'));
});

it.each(['daemon', 'server'])('%s prepublishOnly builds the engine after shared and before its own build', (pkg) => {
  const s = JSON.parse(readFileSync(resolve(__dirname, '..', pkg, 'package.json'), 'utf8')).scripts.prepublishOnly;
  expect(s).toContain('run build.engine');
  expect(s.indexOf('run build.shared')).toBeLessThan(s.indexOf('run build.engine'));
  expect(s.indexOf('run build.engine')).toBeLessThan(s.lastIndexOf('npm run build'));
});
