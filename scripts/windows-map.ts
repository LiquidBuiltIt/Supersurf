/**
 * The `windows-map` CI job: read one Vitest JSON report per package from <dir>/<pkg>.json and write
 * <dir>/allowlist-candidate.json (passed files) and <dir>/failing.txt. Advisory: it gates nothing.
 */
import { existsSync, readFileSync, writeFileSync } from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import { PACKAGES } from './test-windows';

export type VitestReport = { testResults?: { name: string; status: string; assertionResults?: { status: string }[] }[] } | null;

export function candidates(reports: Record<string, VitestReport>, root: string): { allow: Record<string, string[]>; failing: string[] } {
  const allow: Record<string, string[]> = {};
  const failing: string[] = [];
  for (const [pkg, rep] of Object.entries(reports)) {
    if (rep === null) { failing.push(`${pkg}/* (no report)`); continue; }
    if (!Array.isArray(rep.testResults)) throw new Error(`${pkg}.json has no testResults: the Vitest JSON shape changed`);
    const base = pkg === 'scripts' ? root : path.join(root, pkg);
    for (const r of rep.testResults) {
      const rel = path.relative(base, r.name).split(path.sep).join('/');
      // Vitest marks a file 'passed' even when every test in it was skipped: that proves nothing.
      const allSkipped = r.assertionResults?.every((a) => ['skipped', 'pending', 'todo'].includes(a.status));
      if (r.status === 'passed' && allSkipped) failing.push(`${pkg}/${rel} (all skipped)`);
      else if (r.status === 'passed') (allow[pkg] ??= []).push(rel);
      else failing.push(`${pkg}/${rel}`);
    }
    allow[pkg]?.sort();
  }
  failing.sort();
  return { allow, failing };
}

if (path.resolve(process.argv[1] ?? '') === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (!dir) throw new Error('usage: windows-map.ts <report dir>');
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const reports: Record<string, VitestReport> = {};
  for (const pkg of PACKAGES) {
    const f = path.join(dir, `${pkg}.json`);
    reports[pkg] = existsSync(f) ? JSON.parse(readFileSync(f, 'utf8')) : null;
  }
  const { allow, failing } = candidates(reports, root);
  writeFileSync(path.join(dir, 'allowlist-candidate.json'), JSON.stringify(allow, null, 2) + '\n');
  writeFileSync(path.join(dir, 'failing.txt'), failing.join('\n') + '\n');
  const passed = Object.values(allow).reduce((n, l) => n + l.length, 0);
  console.log(`windows-map: ${passed} file(s) passed, ${failing.length} failing`);
}
