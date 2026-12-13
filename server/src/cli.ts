#!/usr/bin/env node
/**
 * SuperSurf MCP Server — CLI entry point.
 *
 * Handles three execution modes:
 *   1. **MCP mode** (default) — stdio transport, full MCP protocol
 *   2. **Debug wrapper mode** — parent process that spawns a child and restarts
 *      it on exit code 42 (hot reload), piping stdin/stdout through PassThrough streams
 *   3. **Script mode** — lightweight JSON-RPC 2.0 over stdio, no MCP overhead
 *
 * In debug mode, the process forks: the wrapper owns stdio streams and the child
 * runs `--child` to handle MCP requests. This keeps hot reload transparent to
 * the MCP client.
 *
 * @module cli
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { Command } from 'commander';
import { spawn } from 'child_process';
import { PassThrough } from 'stream';

import type { AgentSessionManager } from 'engine';
import { loadEngine } from './engine-loader';
import { type DebugMode, getRegistry, getLogger } from 'shared';
import {
  checkAndTouchVersionState,
  UPGRADE_NOTICE_MESSAGE,
} from 'shared';
import { buildConfigService, backendConfigFrom } from './backend-config';
import { createEngineHost } from './engine-host';
import { relayDecision } from './relay';

const { version: VERSION } = require('../package.json');

/** Parse --debug value into a DebugMode. */
function parseDebugMode(value: unknown): DebugMode {
  if (value === 'no_truncate') return 'no_truncate';
  if (value) return 'truncate';
  return false;
}

/**
 * Debug wrapper mode. Spawns the server as a child process and monitors its exit code.
 * Exit code 42 triggers a restart (hot reload); any other code terminates the wrapper.
 * stdin/stdout are piped through PassThrough streams so the MCP client sees a
 * single continuous connection across reloads.
 */
function runAsWrapper(): void {
  console.error('[Wrapper] Starting in wrapper mode with auto-reload enabled');

  const inputBuffer = new PassThrough();
  const outputBuffer = new PassThrough();

  process.stdin.pipe(inputBuffer);
  outputBuffer.pipe(process.stdout);

  function spawnChild(): void {
    console.error('[Wrapper] Starting MCP server...');

    // Strip --debug from child args (wrapper already set debug context) and add --child flag
    const args = process.argv.slice(2).filter((arg) => !arg.startsWith('--debug'));
    args.push('--child');

    const child = spawn(process.execPath, [__filename, ...args], {
      stdio: ['pipe', 'pipe', 'inherit'],
      windowsHide: true,
    });

    inputBuffer.pipe(child.stdin!);
    child.stdout!.pipe(outputBuffer, { end: false });

    child.on('exit', (code, signal) => {
      console.error(`[Wrapper] Child exited (code=${code}, signal=${signal})`);

      inputBuffer.unpipe(child.stdin!);
      child.stdout!.unpipe(outputBuffer);

      if (code === 42) {
        console.error('[Wrapper] Reload requested, restarting...');
        setTimeout(() => spawnChild(), 100);
      } else {
        console.error('[Wrapper] Server terminated, shutting down');
        process.exit(code || 0);
      }
    });

    child.on('error', (err) => {
      console.error(`[Wrapper] Child error: ${err.message}`);
      process.exit(1);
    });

    process.on('SIGTERM', () => {
      child.kill();
      process.exit(0);
    });

    process.on('SIGINT', () => {
      child.kill();
      process.exit(0);
    });
  }

  spawnChild();
}

/**
 * Registers signal/close handlers that properly tear down the WebSocket server
 * before exiting. Force-exits after 5s if graceful shutdown hangs.
 */
function setupExitWatchdog(backend: AgentSessionManager, server: Server): void {
  let cleanupDone = false;

  const cleanup = async (): Promise<void> => {
    if (cleanupDone) return;
    cleanupDone = true;

    if ((global as any).DEBUG_MODE) {
      console.error('[cli] Cleanup initiated — releasing port');
    }

    // Force-exit after 5s if graceful shutdown hangs
    const forceExit = setTimeout(() => {
      if ((global as any).DEBUG_MODE) {
        console.error('[cli] Forcing exit after timeout');
      }
      process.exit(0);
    }, 5000);
    forceExit.unref();

    try {
      await backend.serverClosed();
      await server.close();
    } catch {
      // Best-effort — force-exit timer will catch us
    }

    process.exit(0);
  };

  process.stdin.on('close', cleanup);
  process.on('SIGINT', cleanup);
  process.on('SIGTERM', cleanup);
}

// Idle expiry is per agent: AgentSessionManager disconnects a username after agents.idle_timeout_ms.

/** Boot the MCP server: init logging, create AgentSessionManager, wire MCP handlers, start stdio transport. */
async function main(options: any): Promise<void> {
  const engine = loadEngine();
  // Load .env from cwd before anything reads process.env
  engine.loadDotenv(process.cwd());
  engine.setSkillsInstalled(engine.detectPluginSkills());

  // This process is always a JSON-RPC transport over stdout (MCP protocol) —
  // the upgrade notice MUST go to stderr, never stdout, or it corrupts the
  // protocol stream. Checked/recorded before any other output.
  const versionCheck = checkAndTouchVersionState(VERSION);
  if (versionCheck.shouldNotify) {
    console.error(UPGRADE_NOTICE_MESSAGE);
  }

  const configService = buildConfigService(options, (m) => console.error(`[server] ${m}`));
  const debugSetting = configService.get().logging.debug;
  const debugMode: DebugMode = debugSetting === 'no_truncate'
    ? 'no_truncate'
    : debugSetting
      ? 'truncate'
      : false;
  (global as any).DEBUG_MODE = !!debugMode;

  // The server's own `shared` copy is a separate registry from the engine's: configure both.
  // Both loggers are built before any line is written (each constructor truncates the log file).
  const reg = engine.getRegistry();
  reg.debugMode = debugMode;
  getRegistry().debugMode = debugMode;

  const logger = engine.getLogger(options.logFile);
  const serverLogger = getLogger(options.logFile);
  if (debugMode) {
    logger.enable();
    serverLogger.enable();
    logger.log('[cli] Starting SuperSurf MCP server in PASSIVE mode');
    logger.log('[cli] Version:', VERSION);
    logger.log('[cli] Debug mode:', debugMode);
    logger.log('[cli] Log file:', logger.logFilePath);
    if (options.port) {
      logger.log('[cli] Custom port:', options.port);
    }
  }

  const config = backendConfigFrom(configService, VERSION, versionCheck.shouldNotify);
  const backend = new engine.AgentSessionManager(config, createEngineHost(VERSION));

  if ((global as any).DEBUG_MODE) {
    console.error(`[cli] Creating MCP Server v${VERSION}...`);
  }

  const server = new Server(
    { name: config.server.name, version: config.server.version },
    { capabilities: { tools: { listChanged: true }, logging: {} } }
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const tools = await backend.listTools();
    return { tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    return await backend.callTool(name, args ?? {});
  });

  await backend.initialize(server, {});

  // Wire up exit watchdog now that backend + server exist
  setupExitWatchdog(backend, server);

  if ((global as any).DEBUG_MODE) {
    console.error('[cli] Starting stdio transport...');
  }

  const transport = new StdioServerTransport();
  await server.connect(transport);

  if ((global as any).DEBUG_MODE) {
    console.error('[cli] MCP server ready (passive mode)');
  }
}

// --- CLI setup ---

const program = new Command();

program
  .version('Version ' + VERSION)
  .name('supersurf')
  .description('MCP server for browser automation using the SuperSurf Chrome extension')
  .option('--debug [mode]', 'Enable debug mode (verbose logging, reload tool). Use --debug=no_truncate for full payloads.')
  .option('--log-file <path>', 'Custom log file path')
  .option('--port <number>', 'WebSocket server port (default: 5555)', parseInt)
  .option('--child', 'Internal: child process spawned by wrapper')
  .option('--script-mode', 'JSON-RPC over stdio for automation scripts')
  .option('--disable-secure-eval', 'Disable secure_eval RCE protection on browser_evaluate (not recommended — equivalent to SUPERSURF_DISABLE_SECURE_EVAL=1)')
  .option('--disable-playbook-eval', 'Refuse agent-invoked playbook scripts that declare the `eval` permission (equivalent to SUPERSURF_DISABLE_PLAYBOOK_EVAL=1). Terminal `supersurf playbook run` is unaffected.')
  .option('--multi-agent', 'Opt in to username-based multi-agent mode: one server process serves many agents, each passing its own `username` (equivalent to SUPERSURF_MULTI_AGENT=1)')
  .option('--disable-legacy-server', 'Turn off the legacy Node server: supersurf-mcp hands its stdio to supersurf-server, and the daemon hosts the engine (equivalent to SUPERSURF_DISABLE_LEGACY_SERVER=1)')
  .action(async (options) => {
    if (options.scriptMode) {
      const engine = loadEngine();
      engine.loadDotenv(process.cwd());
      // Script mode is JSON-RPC over stdio too — same stderr-only rule as MCP mode.
      const versionCheck = checkAndTouchVersionState(VERSION);
      if (versionCheck.shouldNotify) {
        console.error(UPGRADE_NOTICE_MESSAGE);
      }
      const configService = buildConfigService(options, (m) => console.error(`[server] ${m}`));
      const config = backendConfigFrom(configService, VERSION, versionCheck.shouldNotify);
      await engine.startScriptMode(config, createEngineHost(VERSION));
      return;
    }

    if (!options.child) {
      const code = await relayDecision(options, argv.slice(2));
      if (code !== null) {
        process.exitCode = code;
        return;
      }
    }

    if (options.debug && !options.child) {
      runAsWrapper();
      return;
    }

    if (options.child) {
      // Child inherits debug mode — wrapper always enables debug
      options.debug = options.debug || true;
    }

    await main(options);
  });

// `supersurf playbook run` at a terminal shells out to THIS program. The
// compiled `supersurf` binary cannot carry `playbooks/runner.ts` — it pulls the
// AgentSession, the daemon and, through `tools/`, the `sharp` native
// addon. So `run` is the ONLY playbook subcommand registered here; `ls`,
// `inspect`, `validate` and `migrate` stay in the binary and never reach the
// server. Do not grow this into a second playbook CLI.
//
// Registering a subcommand leaves the root `.action()` above intact: Commander
// still runs it when no subcommand is named, so a bare `npx supersurf-mcp`
// starts the MCP server exactly as before. The `mcp` argv filter below is
// likewise untouched.
const playbook = program
  .command('playbook')
  .description('Playbook operations that need the server; `supersurf playbook` covers the rest');

playbook
  .command('run')
  .description('Run a playbook script against a browser (no MCP client needed)')
  .argument('<name>', 'playbook name')
  .option('--param <key=value>', 'script argument; repeat for each param', (v: string, acc: string[]) => acc.concat(v), [] as string[])
  .option('--profile <profile>', 'managed browser profile; overrides the script\'s own default')
  .option('--json', 'print machine-readable JSON instead of the run trail')
  .action(async (name: string, flags: { param?: string[]; profile?: string; json?: boolean }) => {
    // Lazy on purpose: `playbooks/run-cli` reaches the runner, the sandbox host
    // and the experiment registry. An MCP start must not pay for a subcommand
    // it never invokes.
    try {
      process.exitCode = await loadEngine().runPlaybookCli(name, flags, { host: createEngineHost(VERSION) });
    } catch (err) {
      console.error(`[playbook] ${err instanceof Error ? err.message : String(err)}`);
      process.exitCode = 1;
    }
  });

// Owner ruling R1 (BACKLOG #25): `npx supersurf-mcp@latest mcp` was the
// documented invocation for two releases and is baked into every MCP client
// config written from README.md:109. Drop exactly one leading `mcp`
// positional so that legacy form and the new bare form behave identically,
// with no warning. Do not mutate process.argv itself -- build a filtered
// copy and hand that to Commander instead.
const argv =
  process.argv[2] === 'mcp'
    ? [...process.argv.slice(0, 2), ...process.argv.slice(3)]
    : process.argv;

program.parse(argv);
