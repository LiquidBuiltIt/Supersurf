/**
 * `npm run test.windows`: run only the test files listed in scripts/windows-allowlist.json, one
 * Vitest run per package. The required `unit (windows)` CI job runs this. The list grows as the
 * Windows epic (BACKLOG #107) gives each platform seam a Windows body.
 */
import { spawnSync } from 'child_process';
import { existsSync, readFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

/** Allow-list keys. `scripts` runs at the repo root (root vitest.config.ts); the rest run in their package dir. */
export const PACKAGES = ['shared', 'engine', 'daemon', 'server', 'cli', 'extension', 'scripts'] as const;

export function planRuns(allow: unknown, root: string): { cwd: string; files: string[] }[] {
  if (typeof allow !== 'object' || allow === null || Array.isArray(allow)) {
    throw new Error('windows-allowlist.json must be an object of package -> list of test files');
  }
  const runs: { cwd: string; files: string[] }[] = [];
  for (const [pkg, files] of Object.entries(allow)) {
    if (!(PACKAGES as readonly string[]).includes(pkg)) throw new Error(`windows-allowlist.json: unknown package "${pkg}"`);
    if (!Array.isArray(files) || files.some((f) => typeof f !== 'string')) {
      throw new Error(`windows-allowlist.json: "${pkg}" must be a list of test file paths`);
    }
    const cwd = pkg === 'scripts' ? root : path.join(root, pkg);
    for (const f of files) {
      if (!existsSync(path.join(cwd, f))) throw new Error(`windows-allowlist.json: ${pkg}/${f} does not exist`);
    }
    if (files.length) runs.push({ cwd, files });
  }
  return runs;
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const runs = planRuns(JSON.parse(readFileSync(path.join(root, 'scripts', 'windows-allowlist.json'), 'utf8')), root);
  if (runs.length === 0) {
    console.log('test.windows: allow-list empty');
    process.exit(0);
  }
  let failed = 0;
  for (const r of runs) {
    console.log(`test.windows: ${path.relative(root, r.cwd) || '.'}: ${r.files.length} file(s)`);
    const res = spawnSync('npx', ['vitest', 'run', ...r.files], { cwd: r.cwd, stdio: 'inherit', shell: true });
    if (res.status !== 0) failed++;
  }
  process.exit(failed ? 1 : 0);
}
