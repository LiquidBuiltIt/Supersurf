import type { Config } from './types';

export const HARDCODED_DEFAULTS: Config = {
  experiments: {
    page_diffing: false,
    smart_waiting: false,
    mouse_humanization: false,
    fingerprinting: false,
  },
  security: {
    secure_eval: true,
    playbook_eval: true,
    domain_whitelist: {
      enabled: false,
      mode: 'tranco',
      custom: [],
    },
  },
  daemon: {
    port: 5555,
    idle_timeout_ms: 10 * 60 * 1000,
  },
  agents: { idle_timeout_ms: 600_000, multi_agent: false },
  server: { legacy: true },
  logging: {
    debug: false,
    usage_metrics: false,
  },
  profiles: {
    chrome_path: null,
    throwaway_default: false,
    startup_opts: {
      disable_gpu: false,
    },
  },
  screenshot: {
    omit_path: 'inline',
  },
  tips: true,
};

export const SCAFFOLD_DEFAULTS: Config = {
  ...HARDCODED_DEFAULTS,
  experiments: { ...HARDCODED_DEFAULTS.experiments },
  security: {
    ...HARDCODED_DEFAULTS.security,
    domain_whitelist: { ...HARDCODED_DEFAULTS.security.domain_whitelist, custom: [] },
  },
  daemon: { ...HARDCODED_DEFAULTS.daemon },
  agents: { ...HARDCODED_DEFAULTS.agents },
  server: { ...HARDCODED_DEFAULTS.server },
  logging: { ...HARDCODED_DEFAULTS.logging, usage_metrics: true },
  profiles: {
    chrome_path: HARDCODED_DEFAULTS.profiles.chrome_path,
    throwaway_default: HARDCODED_DEFAULTS.profiles.throwaway_default,
    startup_opts: { ...HARDCODED_DEFAULTS.profiles.startup_opts },
  },
  screenshot: { ...HARDCODED_DEFAULTS.screenshot },
};
