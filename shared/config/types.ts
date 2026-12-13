import type { DebugMode } from '../logger/logger';

/** When `browser_take_screenshot` omits `path`. Explicit `path` always saves to that file. */
export type ScreenshotOmitPathMode = 'inline' | 'path' | 'both';

export interface Config {
  experiments: {
    page_diffing: boolean;
    smart_waiting: boolean;
    mouse_humanization: boolean;
    fingerprinting: boolean;
  };
  security: {
    secure_eval: boolean;
    /** Whether an AGENT may invoke a playbook script that declares the `eval`
     *  permission. Caller-based: `supersurf playbook run` at a terminal ignores
     *  it, because a human can read the file first. `true` means allowed —
     *  same polarity as `secure_eval`. */
    playbook_eval: boolean;
    domain_whitelist: {
      enabled: boolean;
      mode: 'tranco' | 'custom' | 'both';
      custom: string[];
    };
  };
  daemon: {
    port: number;
    idle_timeout_ms: number;
  };
  agents: {
    idle_timeout_ms: number;
    /** Opt-in username-based multi-agent mode. Off (default) = one session per server process, named by `client_id`. */
    multi_agent: boolean;
  };
  server: {
    /** `true` (default): the legacy Node MCP server. `false`: `supersurf-mcp` hands its stdio to `supersurf-server` and the daemon hosts the engine. */
    legacy: boolean;
  };
  logging: {
    debug: DebugMode;
    usage_metrics: boolean;
  };
  profiles: {
    /** Absolute path to Chrome/Chromium binary, or null to auto-detect. */
    chrome_path: string | null;
    /** When true, `connect` uses a throwaway profile (deleted on disconnect) unless told otherwise. */
    throwaway_default: boolean;
    startup_opts: {
      disable_gpu: boolean;
    };
  };
  /**
   * Screenshot tool defaults.
   * `omit_path`: what to return when the agent omits `path` —
   * `inline` (default, current contract), `path` (temp file under OS tmpdir, text only),
   * or `both` (temp file + inline image).
   */
  screenshot: {
    omit_path: ScreenshotOmitPathMode;
  };
  tips: boolean;
}

export type PartialConfig = {
  experiments?: Partial<Config['experiments']>;
  security?: {
    secure_eval?: boolean;
    playbook_eval?: boolean;
    domain_whitelist?: Partial<Config['security']['domain_whitelist']>;
  };
  daemon?: Partial<Config['daemon']>;
  agents?: Partial<Config['agents']>;
  server?: Partial<Config['server']>;
  logging?: Partial<Config['logging']>;
  profiles?: {
    chrome_path?: string | null;
    throwaway_default?: boolean;
    startup_opts?: Partial<Config['profiles']['startup_opts']>;
  };
  screenshot?: Partial<Config['screenshot']>;
  tips?: boolean;
};

export type ConfigSource = 'cli' | 'env' | 'file' | 'default';
