/**
 * The CI half of `publish.ts`, split out so tests can import it (publish.ts runs its pipeline at
 * module top level). Pure verdict logic plus a poll loop with every effect injected.
 */
import { VERSION_TARGETS, EXTENSION_CHANGELOG_JSON } from './bump-helpers';

/** Release pipeline order. `publish.ts` runs its handlers in exactly this order; a re-run resumes at the first incomplete one. */
export const STEPS = ['push-main', 'wait-ci', 'tag', 'publish-platforms', 'publish-daemon', 'publish-server', 'push-tag', 'github-release', 'cws'] as const;
export type StepName = (typeof STEPS)[number];

/** The `unit` matrix in `.github/workflows/ci.yml` (a test keeps the two in sync). */
export const UNIT_SUITES = ['shared', 'engine', 'daemon', 'server', 'cli', 'extension', 'scripts', 'shim'];
/** Every run that gates a release: the 8 Linux unit runs plus `unit (windows)` (the allow-listed Windows tests). */
export const GATED_RUNS = [...UNIT_SUITES.map((s) => `unit (${s})`), 'unit (windows)'];
const ADVISORY = ['smoke', 'clients', 'windows-map'];

const CHECK_RUNS = (repo: string, sha: string) => `https://api.github.com/repos/${repo}/commits/${sha}/check-runs?per_page=100`;

type CheckRun = { id?: number; name: string; status: string; conclusion: string | null };
export type Verdict = { state: 'pending' | 'success' | 'failure'; detail: string; advisory: string[] };

/** Gate on the 9 gated unit runs only. A failed run wins over a pending one; a missing run is pending (not created yet). */
export function ciVerdict(body: { check_runs?: CheckRun[] }): Verdict {
  // A re-run adds a second run with the same name: the newest (highest id) counts.
  const latest = new Map<string, CheckRun>();
  for (const r of body.check_runs ?? []) {
    const prev = latest.get(r.name);
    if (!prev || (r.id ?? 0) >= (prev.id ?? 0)) latest.set(r.name, r);
  }
  const advisory = ADVISORY.map((n) => latest.get(n)).filter((r): r is CheckRun => !!r)
    .map((r) => `${r.name}: ${r.status === 'completed' ? r.conclusion : r.status} (advisory)`);
  const failed: string[] = [];
  const waiting: string[] = [];
  for (const name of GATED_RUNS) {
    const r = latest.get(name);
    if (!r) waiting.push(`${name} (not started)`);
    else if (r.status !== 'completed') waiting.push(`${name} (${r.status})`);
    else if (r.conclusion !== 'success') failed.push(`${name}: ${r.conclusion}`);
  }
  if (failed.length) return { state: 'failure', detail: failed.join(', '), advisory };
  if (waiting.length) return { state: 'pending', detail: waiting.join(', '), advisory };
  return { state: 'success', detail: `all ${GATED_RUNS.length} unit runs green`, advisory };
}

export type WaitOpts = {
  sha: string;
  token?: string;
  repo?: string;
  intervalMs?: number;
  timeoutMs?: number;
  fetchFn?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  log?: (msg: string) => void;
};

/** Poll the check runs of `sha` until the unit runs are green; throws on a failed unit run, a 401/404 or timeout. Other HTTP errors retry. */
export async function waitForCi(o: WaitOpts): Promise<Verdict> {
  const { sha, token, repo = 'LiquidBuiltIt/Supersurf', intervalMs = 30_000, timeoutMs = 60 * 60_000, fetchFn = fetch,
    sleep = (ms) => new Promise((r) => setTimeout(r, ms)), now = Date.now, log = () => {} } = o;
  const start = now();
  let last = '';
  for (;;) {
    let v: Verdict | null = null;
    try {
      const res = await fetchFn(CHECK_RUNS(repo, sha), {
        headers: { Accept: 'application/vnd.github+json', ...(token ? { Authorization: `Bearer ${token}` } : {}) },
      });
      if (res.status === 401 || res.status === 404) throw Object.assign(new Error(`check-runs for ${sha}: HTTP ${res.status} (token or repo wrong?)`), { fatal: true });
      if (res.ok) v = ciVerdict((await res.json()) as { check_runs?: CheckRun[] });
      else log(`check-runs: HTTP ${res.status}, retrying`);
    } catch (err) {
      if ((err as { fatal?: boolean }).fatal) throw err;
      log(`check-runs: ${(err as Error).message}, retrying`);
    }
    if (v) {
      if (v.state === 'failure') throw new Error(`CI failed on ${sha.slice(0, 8)}: ${v.detail}`);
      if (v.state === 'success') { for (const a of v.advisory) log(a); return v; }
      if (v.detail !== last) log(`waiting for CI: ${v.detail}`);
      last = v.detail;
    }
    if (now() - start >= timeoutMs) throw new Error(`timed out waiting for CI on ${sha.slice(0, 8)} after ${Math.round(timeoutMs / 60_000)} min`);
    await sleep(intervalMs);
  }
}

/** Files in a bump commit's diff that a bump commit may not touch. Empty means the commit is a bump and nothing else. */
export function nonBumpFiles(files: string[]): string[] {
  const allowed = new Set([...VERSION_TARGETS, 'package-lock.json', 'CHANGELOG.md', EXTENSION_CHANGELOG_JSON]);
  return files.filter((f) => !allowed.has(f) && !f.startsWith('blog/'));
}
