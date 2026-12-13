import { describe, it, expect } from 'vitest';
import { loadEnvConfig } from '../config/loaders';

describe('loadEnvConfig', () => {
  it('returns empty when no SUPERSURF_* vars set', () => {
    const { config, warnings } = loadEnvConfig({});
    expect(config).toEqual({});
    expect(warnings).toEqual([]);
  });

  it('maps SUPERSURF_PORT to daemon.port', () => {
    const { config } = loadEnvConfig({ SUPERSURF_PORT: '8080' });
    expect(config.daemon?.port).toBe(8080);
  });

  it('warns + skips when SUPERSURF_PORT is not numeric', () => {
    const { config, warnings } = loadEnvConfig({ SUPERSURF_PORT: 'abc' });
    expect(config.daemon?.port).toBeUndefined();
    expect(warnings[0]).toMatch(/SUPERSURF_PORT/);
  });

  it('maps SUPERSURF_DISABLE_SECURE_EVAL=1 to security.secure_eval=false', () => {
    const { config } = loadEnvConfig({ SUPERSURF_DISABLE_SECURE_EVAL: '1' });
    expect(config.security?.secure_eval).toBe(false);
  });

  it('maps SUPERSURF_DEBUG=1 to logging.debug=truncate', () => {
    const { config } = loadEnvConfig({ SUPERSURF_DEBUG: '1' });
    expect(config.logging?.debug).toBe('truncate');
  });

  it('maps SUPERSURF_DEBUG=no_truncate to logging.debug=no_truncate', () => {
    const { config } = loadEnvConfig({ SUPERSURF_DEBUG: 'no_truncate' });
    expect(config.logging?.debug).toBe('no_truncate');
  });

  it('SUPERSURF_DEBUG=0 leaves config.logging undefined', () => {
    const { config } = loadEnvConfig({ SUPERSURF_DEBUG: '0' });
    expect(config.logging).toBeUndefined();
  });

  it('parses SUPERSURF_EXPERIMENTS comma list', () => {
    const { config } = loadEnvConfig({
      SUPERSURF_EXPERIMENTS: 'page_diffing,smart_waiting',
    });
    expect(config.experiments?.page_diffing).toBe(true);
    expect(config.experiments?.smart_waiting).toBe(true);
    expect(config.experiments?.mouse_humanization).toBeUndefined();
  });

  it('warns on unknown experiment names but accepts known ones', () => {
    const { config, warnings } = loadEnvConfig({
      SUPERSURF_EXPERIMENTS: 'page_diffing,bogus,smart_waiting',
    });
    expect(config.experiments?.page_diffing).toBe(true);
    expect(config.experiments?.smart_waiting).toBe(true);
    expect(warnings[0]).toMatch(/bogus/);
  });

  it('regression lock: profiles is no longer a known experiment (graduated)', () => {
    const { config, warnings } = loadEnvConfig({
      SUPERSURF_EXPERIMENTS: 'profiles',
    });
    expect((config.experiments as any)?.profiles).toBeUndefined();
    expect(warnings.some((w) => w.includes('profiles'))).toBe(true);
  });

  it('warns and drops graduated experiment names', () => {
    const { config, warnings } = loadEnvConfig({ SUPERSURF_EXPERIMENTS: 'storage_inspection' });
    expect('storage_inspection' in (config.experiments ?? {})).toBe(false);
    expect(warnings.some(w => /storage_inspection.*graduated/.test(w))).toBe(true);
  });

  it('maps SUPERSURF_SCREENSHOT_OMIT_PATH to screenshot.omit_path', () => {
    const { config } = loadEnvConfig({ SUPERSURF_SCREENSHOT_OMIT_PATH: 'path' });
    expect(config.screenshot?.omit_path).toBe('path');
  });

  it('warns on invalid SUPERSURF_SCREENSHOT_OMIT_PATH', () => {
    const { config, warnings } = loadEnvConfig({ SUPERSURF_SCREENSHOT_OMIT_PATH: 'disk' });
    expect(config.screenshot?.omit_path).toBeUndefined();
    expect(warnings[0]).toMatch(/SUPERSURF_SCREENSHOT_OMIT_PATH/);
  });

  it('SUPERSURF_DISABLE_PLAYBOOK_EVAL=1 turns playbook_eval off', () => {
    const { config } = loadEnvConfig({ SUPERSURF_DISABLE_PLAYBOOK_EVAL: '1' });
    expect(config.security?.playbook_eval).toBe(false);
  });

  it('leaves playbook_eval untouched when the env var is absent or falsy', () => {
    expect(loadEnvConfig({}).config.security?.playbook_eval).toBeUndefined();
    expect(loadEnvConfig({ SUPERSURF_DISABLE_PLAYBOOK_EVAL: '0' }).config.security?.playbook_eval).toBeUndefined();
  });

  it('can disable both eval gates at once without clobbering either', () => {
    const { config } = loadEnvConfig({
      SUPERSURF_DISABLE_SECURE_EVAL: '1',
      SUPERSURF_DISABLE_PLAYBOOK_EVAL: '1',
    });
    expect(config.security?.secure_eval).toBe(false);
    expect(config.security?.playbook_eval).toBe(false);
  });

  it('SUPERSURF_MULTI_AGENT=1 turns agents.multi_agent on; absent or falsy leaves it untouched', () => {
    expect(loadEnvConfig({ SUPERSURF_MULTI_AGENT: '1' }).config.agents?.multi_agent).toBe(true);
    expect(loadEnvConfig({ SUPERSURF_MULTI_AGENT: 'true' }).config.agents?.multi_agent).toBe(true);
    expect(loadEnvConfig({}).config.agents?.multi_agent).toBeUndefined();
    expect(loadEnvConfig({ SUPERSURF_MULTI_AGENT: '0' }).config.agents?.multi_agent).toBeUndefined();
  });

  it('SUPERSURF_THROWAWAY_DEFAULT=1 turns profiles.throwaway_default on; absent or falsy leaves it untouched', () => {
    expect(loadEnvConfig({ SUPERSURF_THROWAWAY_DEFAULT: '1' }).config.profiles?.throwaway_default).toBe(true);
    expect(loadEnvConfig({ SUPERSURF_THROWAWAY_DEFAULT: 'true' }).config.profiles?.throwaway_default).toBe(true);
    expect(loadEnvConfig({ SUPERSURF_THROWAWAY_DEFAULT: '0' }).config.profiles?.throwaway_default).toBeUndefined();
    expect(loadEnvConfig({}).config.profiles).toBeUndefined();
  });

  it('SUPERSURF_DISABLE_LEGACY_SERVER=1 sets server.legacy to false; absent or falsy leaves it untouched; keeps multi_agent', () => {
    expect(loadEnvConfig({ SUPERSURF_DISABLE_LEGACY_SERVER: '1' }).config.server?.legacy).toBe(false);
    expect(loadEnvConfig({ SUPERSURF_DISABLE_LEGACY_SERVER: 'on' }).config.server?.legacy).toBe(false);
    expect(loadEnvConfig({}).config.server?.legacy).toBeUndefined();
    expect(loadEnvConfig({ SUPERSURF_DISABLE_LEGACY_SERVER: '0' }).config.server?.legacy).toBeUndefined();
    expect(loadEnvConfig({ SUPERSURF_DISABLE_LEGACY_SERVER: '1', SUPERSURF_MULTI_AGENT: '1' }).config).toEqual({ agents: { multi_agent: true }, server: { legacy: false } });
  });
});
