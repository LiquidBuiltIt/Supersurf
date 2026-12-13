import { readFileSync } from 'fs';
import { resolve } from 'path';
import { describe, it, expect } from 'vitest';
import { STEPS, UNIT_SUITES, GATED_RUNS, ciVerdict, waitForCi, nonBumpFiles } from './publish-ci';

const read = (p: string) => readFileSync(resolve(__dirname, '..', p), 'utf8');

type Run = { name: string; status: string; conclusion: string | null; id?: number };
const done = (name: string, conclusion = 'success'): Run => ({ name, status: 'completed', conclusion });
const units = (conclusion = 'success') => GATED_RUNS.map((n) => done(n, conclusion));
const body = (runs: Run[]) => ({ total_count: runs.length, check_runs: runs });

describe('STEPS', () => {
  it('pushes main, waits for CI, publishes the platform packages, then daemon, then server, pushes the tag, then release and CWS', () => {
    const at = (s: string) => (STEPS as readonly string[]).indexOf(s);
    const order = ['push-main', 'wait-ci', 'tag', 'publish-platforms', 'publish-daemon', 'publish-server', 'push-tag', 'github-release', 'cws'];
    expect(order.every((s) => at(s) >= 0), 'a step is missing').toBe(true);
    expect(order.map(at)).toEqual([...order.map(at)].sort((a, b) => a - b));
  });
});

describe('UNIT_SUITES', () => {
  it('matches the unit matrix in ci.yml, so a renamed suite cannot be skipped silently', () => {
    const ci = read('.github/workflows/ci.yml');
    const matrix = ci.match(/suite: \[([^\]]*)\]/)![1].split(',').map((s) => s.trim());
    expect([...UNIT_SUITES].sort()).toEqual([...matrix].sort());
    expect(UNIT_SUITES).toHaveLength(8);
  });
  it('ci.yml has a unit (windows) job, and it is the one gated run outside the matrix', () => {
    expect(read('.github/workflows/ci.yml')).toContain('name: unit (windows)');
    expect(GATED_RUNS).toEqual([...UNIT_SUITES.map((s) => `unit (${s})`), 'unit (windows)']);
  });
  it('a missing unit (windows) run keeps the verdict pending', () => {
    const runs = UNIT_SUITES.map((s) => done(`unit (${s})`));
    expect(ciVerdict(body(runs))).toMatchObject({ state: 'pending', detail: 'unit (windows) (not started)' });
  });
  it('ci.yml runs on a push to main (the publish waits on that run)', () => {
    expect(read('.github/workflows/ci.yml')).toMatch(/push:\s*\n\s*branches: \[main\]/);
  });
});

describe('ciVerdict', () => {
  it('is success when all 9 gated unit runs are green', () => {
    expect(ciVerdict(body(units())).state).toBe('success');
  });
  it('is failure when a unit run failed, even while others are still running', () => {
    const runs = units();
    runs[2] = done('unit (daemon)', 'failure');
    runs[3] = { name: 'unit (server)', status: 'in_progress', conclusion: null };
    const v = ciVerdict(body(runs));
    expect(v.state).toBe('failure');
    expect(v.detail).toContain('unit (daemon)');
  });
  it.each(['cancelled', 'timed_out', 'skipped', 'neutral'])('treats a unit run concluded %s as failure', (c) => {
    const runs = units();
    runs[0] = done('unit (shared)', c);
    expect(ciVerdict(body(runs)).state).toBe('failure');
  });
  it('is pending when a unit run is missing (not created yet)', () => {
    const v = ciVerdict(body(units().slice(1)));
    expect(v.state).toBe('pending');
    expect(v.detail).toContain('unit (shared)');
  });
  it('is pending when there are no check runs at all', () => {
    expect(ciVerdict(body([])).state).toBe('pending');
  });
  it('is pending while a unit run is queued or in progress', () => {
    const runs = units();
    runs[5] = { name: 'unit (scripts)', status: 'in_progress', conclusion: null };
    expect(ciVerdict(body(runs)).state).toBe('pending');
  });
  it('is success when smoke and clients fail: they are advisory, and reported', () => {
    const v = ciVerdict(body([...units(), done('smoke', 'failure'), done('clients', 'failure')]));
    expect(v.state).toBe('success');
    expect(v.advisory.join('\n')).toMatch(/smoke.*failure/);
    expect(v.advisory.join('\n')).toMatch(/clients.*failure/);
  });
  it('uses the newest run when a job was re-run', () => {
    const runs: Run[] = [{ ...done('unit (cli)', 'failure'), id: 1 }, { ...done('unit (cli)'), id: 2 }, ...units().filter((r) => r.name !== 'unit (cli)')];
    expect(ciVerdict(body(runs)).state).toBe('success');
  });
});

describe('waitForCi', () => {
  const opts = (replies: Array<{ ok: boolean; status?: number; json?: unknown }>) => {
    const urls: string[] = [];
    let t = 0;
    return {
      urls,
      o: {
        sha: 'abc123', token: 'tok', intervalMs: 10, timeoutMs: 100,
        sleep: async (ms: number) => void (t += ms), now: () => t, log: () => {},
        fetchFn: (async (url: string) => { urls.push(url); const r = replies.shift() ?? replies[0]; return { ok: r.ok, status: r.status ?? 200, json: async () => r.json } as Response; }) as unknown as typeof fetch,
      },
    };
  };
  it('polls the check-runs endpoint of the sha until the units are green', async () => {
    const { o, urls } = opts([{ ok: true, json: body([]) }, { ok: true, json: body(units()) }]);
    await expect(waitForCi(o)).resolves.toBeDefined();
    expect(urls).toHaveLength(2);
    expect(urls[0]).toContain('/repos/LiquidBuiltIt/Supersurf/commits/abc123/check-runs');
  });
  it('rejects naming the run when a unit run fails', async () => {
    const runs = units(); runs[1] = done('unit (engine)', 'failure');
    await expect(waitForCi(opts([{ ok: true, json: body(runs) }]).o)).rejects.toThrow(/unit \(engine\)/);
  });
  it('rejects on timeout while still pending', async () => {
    await expect(waitForCi(opts([{ ok: true, json: body([]) }]).o)).rejects.toThrow(/timed out/i);
  });
  it('rejects at once on a 404 or 401 and retries other HTTP errors', async () => {
    await expect(waitForCi(opts([{ ok: false, status: 404 }]).o)).rejects.toThrow(/404/);
    const { o, urls } = opts([{ ok: false, status: 502 }, { ok: true, json: body(units()) }]);
    await expect(waitForCi(o)).resolves.toBeDefined();
    expect(urls).toHaveLength(2);
  });
});

describe('nonBumpFiles', () => {
  it('allows the version files, lock, changelog, extension changelog json and blog posts', () => {
    expect(nonBumpFiles(['package.json', 'daemon/package.json', 'extension/manifest.json', 'package-lock.json', 'CHANGELOG.md',
      'extension/dist/pages/changelog.json', 'blog/src/content/blog/v4-3-0.md'])).toEqual([]);
  });
  it('returns anything else', () => {
    expect(nonBumpFiles(['package.json', 'scripts/publish.ts', 'daemon/src/main.ts'])).toEqual(['scripts/publish.ts', 'daemon/src/main.ts']);
  });
});

describe('publish.ts source', () => {
  const publish = read('scripts/publish.ts');
  it('never pushes every tag', () => {
    const code = publish.split('\n').filter((l) => !/^\s*(\/\/|\*|\/\*)/.test(l)).join('\n');
    expect(code).not.toMatch(/--tags|--follow-tags/);
  });
  it('pushes the one tag ref and asks CI through check-runs', () => {
    expect(publish).toContain('refs/tags/');
    expect(read('scripts/publish-ci.ts')).toContain('check-runs');
  });
  it('drives its pipeline from STEPS', () => {
    expect(publish).toContain("from './publish-ci'");
    expect(publish).toMatch(/for \(const step of STEPS\)/);
  });
});
