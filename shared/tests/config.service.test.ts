import { describe, it, expect } from 'vitest';
import { ConfigService } from '../config/service';
import { HARDCODED_DEFAULTS } from '../config/defaults';

describe('ConfigService', () => {
  it('returns hardcoded defaults when no overrides', () => {
    const s = new ConfigService({ cli: {}, env: {}, file: {} });
    expect(s.get()).toEqual(HARDCODED_DEFAULTS);
  });

  it('file overrides default', () => {
    const s = new ConfigService({ cli: {}, env: {}, file: { daemon: { port: 7000 } } });
    expect(s.get().daemon.port).toBe(7000);
    expect(s.get().daemon.idle_timeout_ms).toBe(HARDCODED_DEFAULTS.daemon.idle_timeout_ms);
  });

  it('env overrides file', () => {
    const s = new ConfigService({
      cli: {},
      env: { daemon: { port: 8000 } },
      file: { daemon: { port: 7000 } },
    });
    expect(s.get().daemon.port).toBe(8000);
  });

  it('cli overrides env', () => {
    const s = new ConfigService({
      cli: { daemon: { port: 9000 } },
      env: { daemon: { port: 8000 } },
      file: { daemon: { port: 7000 } },
    });
    expect(s.get().daemon.port).toBe(9000);
  });

  it('partial sections fall through per leaf', () => {
    const s = new ConfigService({
      cli: {},
      env: { logging: { debug: 'truncate' } },
      file: { logging: { usage_metrics: true } },
    });
    expect(s.get().logging.debug).toBe('truncate');
    expect(s.get().logging.usage_metrics).toBe(true);
  });

  it('usage_metrics defaults to false and is source-tracked', () => {
    const s = new ConfigService({ cli: {}, env: {}, file: {} });
    expect(s.get().logging.usage_metrics).toBe(false);
    expect(s.sourceOf('logging.usage_metrics')).toBe('default');
  });

  it('usage_metrics can be enabled via file layer', () => {
    const s = new ConfigService({ cli: {}, env: {}, file: { logging: { usage_metrics: true } } });
    expect(s.get().logging.usage_metrics).toBe(true);
    expect(s.sourceOf('logging.usage_metrics')).toBe('file');
  });

  it('reports source for each leaf', () => {
    const s = new ConfigService({
      cli: { daemon: { port: 9000 } },
      env: { logging: { debug: 'truncate' } },
      file: { security: { secure_eval: false } },
    });
    expect(s.sourceOf('daemon.port')).toBe('cli');
    expect(s.sourceOf('logging.debug')).toBe('env');
    expect(s.sourceOf('security.secure_eval')).toBe('file');
    expect(s.sourceOf('tips')).toBe('default');
  });

  it('warns on unknown top-level key in file', () => {
    const warns: string[] = [];
    const s = new ConfigService({
      cli: {},
      env: {},
      file: { bogus: 1 } as any,
      onWarn: (m) => warns.push(m),
    });
    expect(warns[0]).toMatch(/bogus/);
    expect(s.get()).toEqual(HARDCODED_DEFAULTS);
  });

  it('profiles.chrome_path defaults to null (auto-detect)', () => {
    const s = new ConfigService({ cli: {}, env: {}, file: {} });
    expect(s.get().profiles.chrome_path).toBeNull();
    expect(s.sourceOf('profiles.chrome_path')).toBe('default');
  });

  it('profiles.chrome_path can be set via file', () => {
    const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
    const s = new ConfigService({
      cli: {},
      env: {},
      file: { profiles: { chrome_path: chromePath } },
    });
    expect(s.get().profiles.chrome_path).toBe(chromePath);
    expect(s.sourceOf('profiles.chrome_path')).toBe('file');
  });

  it('profiles.chrome_path rejects non-string with warning', () => {
    const warns: string[] = [];
    const s = new ConfigService({
      cli: {},
      env: {},
      file: { profiles: { chrome_path: 123 as any } },
      onWarn: (m) => warns.push(m),
    });
    expect(s.get().profiles.chrome_path).toBeNull();
    expect(warns.some((w) => w.includes('profiles.chrome_path'))).toBe(true);
  });

  it('screenshot.omit_path defaults to inline', () => {
    const s = new ConfigService({ cli: {}, env: {}, file: {} });
    expect(s.get().screenshot.omit_path).toBe('inline');
    expect(s.sourceOf('screenshot.omit_path')).toBe('default');
  });

  it('screenshot.omit_path accepts path and both via file', () => {
    const pathMode = new ConfigService({
      cli: {},
      env: {},
      file: { screenshot: { omit_path: 'path' } },
    });
    expect(pathMode.get().screenshot.omit_path).toBe('path');
    expect(pathMode.sourceOf('screenshot.omit_path')).toBe('file');

    const bothMode = new ConfigService({
      cli: {},
      env: {},
      file: { screenshot: { omit_path: 'both' } },
    });
    expect(bothMode.get().screenshot.omit_path).toBe('both');
  });

  it('screenshot.omit_path rejects invalid values with warning', () => {
    const warns: string[] = [];
    const s = new ConfigService({
      cli: {},
      env: {},
      file: { screenshot: { omit_path: 'disk' as any } },
      onWarn: (m) => warns.push(m),
    });
    expect(s.get().screenshot.omit_path).toBe('inline');
    expect(warns.some((w) => w.includes('screenshot.omit_path'))).toBe(true);
  });

  it('warns on wrong type and falls back to default', () => {
    const warns: string[] = [];
    const s = new ConfigService({
      cli: {},
      env: {},
      file: { daemon: { port: 'abc' as any } },
      onWarn: (m) => warns.push(m),
    });
    expect(warns[0]).toMatch(/daemon\.port/);
    expect(s.get().daemon.port).toBe(HARDCODED_DEFAULTS.daemon.port);
  });

  it('agents.idle_timeout_ms reads from file and rejects non-positive values', () => {
    const warns: string[] = [];
    const build = (agents: { idle_timeout_ms: number }) =>
      new ConfigService({ cli: {}, env: {}, file: { agents }, onWarn: (m) => warns.push(m) });
    expect(build({ idle_timeout_ms: 1000 }).get().agents.idle_timeout_ms).toBe(1000);
    expect(warns).toEqual([]);
    expect(build({ idle_timeout_ms: 0 }).get().agents.idle_timeout_ms).toBe(600_000);
    expect(build({ idle_timeout_ms: -5 }).get().agents.idle_timeout_ms).toBe(600_000);
    expect(warns).toHaveLength(2);
    expect(warns.every((w) => w.includes('agents.idle_timeout_ms'))).toBe(true);
  });

  it('agents.multi_agent merges CLI over env over file over default, and rejects non-booleans', () => {
    const warns: string[] = [];
    const build = (inp: any) => new ConfigService({ cli: {}, env: {}, file: {}, ...inp, onWarn: (m: string) => warns.push(m) });
    expect(build({}).get().agents.multi_agent).toBe(false);
    expect(build({ file: { agents: { multi_agent: true } } }).get().agents.multi_agent).toBe(true);
    expect(build({ file: { agents: { multi_agent: false } }, env: { agents: { multi_agent: true } } }).get().agents.multi_agent).toBe(true);
    expect(build({ env: { agents: { multi_agent: false } }, cli: { agents: { multi_agent: true } } }).get().agents.multi_agent).toBe(true);
    expect(warns).toEqual([]);
    expect(build({ file: { agents: { multi_agent: 'yes' as any } } }).get().agents.multi_agent).toBe(false);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('agents.multi_agent');
  });

  it('profiles.throwaway_default merges CLI over env over file over default, and rejects non-booleans', () => {
    const warns: string[] = [];
    const build = (inp: any) => new ConfigService({ cli: {}, env: {}, file: {}, ...inp, onWarn: (m: string) => warns.push(m) });
    expect(build({}).get().profiles.throwaway_default).toBe(false);
    expect(build({ file: { profiles: { throwaway_default: true } } }).get().profiles.throwaway_default).toBe(true);
    expect(build({ file: { profiles: { throwaway_default: false } }, env: { profiles: { throwaway_default: true } } }).get().profiles.throwaway_default).toBe(true);
    expect(build({ env: { profiles: { throwaway_default: false } }, cli: { profiles: { throwaway_default: true } } }).get().profiles.throwaway_default).toBe(true);
    expect(warns).toEqual([]);
    expect(build({ file: { profiles: { throwaway_default: 'yes' as any } } }).get().profiles.throwaway_default).toBe(false);
    expect(warns[0]).toContain('profiles.throwaway_default');
  });

  it('server.legacy merges CLI over env over file over default, and rejects non-booleans', () => {
    const warns: string[] = [];
    const build = (inp: any) => new ConfigService({ cli: {}, env: {}, file: {}, ...inp, onWarn: (m: string) => warns.push(m) });
    expect(build({}).get().server.legacy).toBe(true);
    expect(build({ file: { server: { legacy: false } } }).get().server.legacy).toBe(false);
    expect(build({ file: { server: { legacy: false } }, env: { server: { legacy: true } } }).get().server.legacy).toBe(true);
    expect(build({ env: { server: { legacy: true } }, cli: { server: { legacy: false } } }).get().server.legacy).toBe(false);
    expect(warns).toEqual([]);
    expect(build({ file: { server: { legacy: 'no' as any } } }).get().server.legacy).toBe(true);
    expect(warns).toHaveLength(1);
    expect(warns[0]).toContain('server.legacy');
  });
});
