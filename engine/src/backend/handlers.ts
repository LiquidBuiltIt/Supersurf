/**
 * Connection-level tool handlers — connect, disconnect, status, experimental features, reload.
 *
 * Each handler receives the AgentSessionAPI (mutable state), the tool arguments,
 * and an options object. Handlers return either MCP content responses (for MCP mode)
 * or raw JSON objects (for script mode via `rawResult: true`).
 *
 * State transitions managed here:
 *   - `onConnect`:  passive -> active (host opens the daemon link, creates BrowserBridge)
 *   - `onDisconnect`: active/connected -> passive (closes daemon session)
 *   - `onReloadMCP`: triggers exit code 42 for the debug wrapper to restart
 *
 * @module backend/handlers
 */

import { isMultiAgent, type AgentSessionAPI, type ResumeEntry } from './types';
import { isVersionMismatch, type DaemonLink, type IExtensionTransport } from 'shared';
import { createLog, getRegistry } from 'shared';
import { experimentRegistry, applyInitialState } from '../experimental/index';
import {
  initSession as initHumanization,
  destroySession as destroyHumanization,
} from '../experimental/mouse-humanization/index';
import {
  bindSession as bindEphemeralSession,
  dropSession as dropEphemeralSession,
} from '../experimental/fingerprinting/ephemeral-handles';
import { clearTipCounters } from '../tips';
import { loadBrowserBridge } from './load-bridge';
import { dropTrail } from '../playbooks/trail';
import { UPGRADE_NOTICE_MESSAGE } from 'shared';

const log = createLog('[Conn]');

/**
 * Compare two dot-separated version strings numerically, part by part.
 * Negative when `a` < `b`, positive when `a` > `b`, zero when equal.
 */
function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map((n) => parseInt(n, 10) || 0);
  const pb = b.split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const diff = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

/**
 * Build the "connect refused, daemon/server versions differ" failure response.
 * Shared by the restart-skipped path (other sessions are live on the stale
 * daemon) and the still-mismatched-after-restart path — only the reason
 * sentence differs between them.
 *
 * BACKLOG #46: the two sides go stale in different ways and need different
 * fixes. The daemon is short-lived and respawns on demand, so `npx
 * supersurf-daemon@latest restart` actually does something when the DAEMON is
 * the old side. But an MCP client (Claude Code, Cursor) spawns the server once
 * and holds that process for the life of the session — after an upgrade the
 * server is usually the stale half, and restarting the daemon changes nothing
 * because the server can't restart itself. A `null` daemonVersion means a
 * pre-3.0 daemon that predates the version field entirely, which is always
 * the stale side.
 */
function versionMismatchFailure(
  mgr: AgentSessionAPI,
  daemonVersion: string | null,
  serverVersion: string,
  reason: string,
  options: { rawResult?: boolean },
): any {
  const daemonIsStale = daemonVersion === null || compareVersions(daemonVersion, serverVersion) < 0;
  const action = daemonIsStale
    ? 'Restarting the daemon so both match is strongly recommended: `npx supersurf-daemon@latest restart`'
    : 'The **server** is the stale side here, and it cannot restart itself — restarting the daemon changes nothing. ' +
      'Restart your MCP client (or whatever process spawned this server) so it picks up the current `supersurf-mcp` version.';
  const hint =
    `A daemon/server version mismatch causes instability and errors ` +
    `(daemon: ${daemonVersion ?? 'pre-3.0'}, server: ${serverVersion}). ${reason} ${action}`;
  // An early return has to record the reason, or a later `status` renders a
  // bare "Disabled" with no trace of why the connect was refused.
  mgr.lastConnectError = hint;
  if (options.rawResult) {
    return { success: false, error: 'version_mismatch', message: hint };
  }
  return {
    content: [{ type: 'text', text: `### Daemon Version Mismatch\n\n${hint}` }],
    isError: true,
  };
}

// ─── Connect ──────────────────────────────────────────────────

/** A username ends up in the `metrics-<username>-…` log filename, so keep it filename-safe. */
export const USERNAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const BAD_NAME_TEXT =
  '`username` must be 1-64 characters: letters, digits, dot, dash or underscore, starting with a letter or digit (e.g. `claudebox-geo-research`).';

/**
 * Connect to the SuperSurf daemon: validate username, open the daemon link via the host,
 * create BrowserBridge, apply pre-enabled experiments.
 * Transitions state from passive to active.
 */
export async function onConnect(
  mgr: AgentSessionAPI,
  args: Record<string, unknown> = {},
  options: { rawResult?: boolean } = {}
): Promise<any> {
  // Reset first: an already-connected or invalid call must not re-log the previous spawn.
  mgr.daemonSpawnReason = null;
  // Default mode (4.0.0 parity): the agent's name is `client_id`; the manager maps it onto `username`.
  const multi = isMultiAgent(mgr.config);
  const idKey = multi ? 'username' : 'client_id';
  const raw = typeof args.username === 'string' ? args.username.trim() : '';
  if (!raw) {
    if (options.rawResult) {
      return { success: false, error: `missing_${idKey}`, message: `${idKey} is required` };
    }
    const example = multi ? "connect username='geo-research'" : "connect client_id='my-project'";
    return {
      content: [
        {
          type: 'text',
          text: `### Missing Required Parameter\n\n\`${idKey}\` is required.\n\n**Example:**\n\`\`\`\n${example}\n\`\`\``,
        },
      ],
      isError: true,
    };
  }
  // 4.0.0 accepted any client_id; the log filenames sanitize it themselves.
  if (multi && !USERNAME_RE.test(raw)) {
    if (options.rawResult) {
      return { success: false, error: 'invalid_username', message: BAD_NAME_TEXT };
    }
    return {
      content: [{ type: 'text', text: `### Invalid username\n\n${BAD_NAME_TEXT}` }],
      isError: true,
    };
  }

  if (args.throwaway !== undefined && typeof args.throwaway !== 'boolean') {
    const msg = '`throwaway` must be true or false.';
    if (options.rawResult) return { success: false, error: 'throwaway_not_boolean', message: msg };
    return { content: [{ type: 'text', text: `### Invalid parameters\n\n${msg}` }], isError: true };
  }
  if (args.profile && args.throwaway === true) {
    const msg = 'Pass `profile` or `throwaway`, not both.';
    if (options.rawResult) return { success: false, error: 'profile_and_throwaway', message: msg };
    return { content: [{ type: 'text', text: `### Invalid parameters\n\n${msg}` }], isError: true };
  }
  // An explicit `throwaway` wins; otherwise a profile-less connect follows the config default.
  const throwaway =
    !args.profile &&
    (typeof args.throwaway === 'boolean'
      ? args.throwaway
      : mgr.config.configService?.get().profiles.throwaway_default === true);

  if (mgr.state !== 'passive') {
    if (options.rawResult) {
      return {
        success: true,
        already_connected: true,
        state: mgr.state,
        browser: mgr.connectedBrowserName,
        [idKey]: mgr.clientId,
      };
    }
    return {
      content: [
        {
          type: 'text',
          text:
            mgr.statusHeader() +
            `### Already Connected\n\n**State:** ${mgr.state}\n**${multi ? 'Username' : 'Client ID'}:** ${mgr.clientId}\n\nTo restart, call \`disconnect\` first.`,
        },
      ],
    };
  }

  mgr.clientId = raw;
  log('Username set to:', mgr.clientId);

  // Fresh attempt — clear any stale failure reason from a prior connect.
  mgr.lastConnectError = null;
  mgr.profile = null;

  try {
    const port = mgr.config.port || 5555;

    // The host spawns the daemon if needed, connects, and enforces the
    // daemon/server version guard (see server/src/socket-link.ts).
    let client: DaemonLink;
    try {
      client = await mgr.host.openLink({
        clientId: mgr.clientId!,
        port,
        debug: mgr.debugMode,
        experiments: mgr.config.enabledExperiments || [],
        serverVersion: mgr.config.server.version,
        guardVersion: true,
        resumable: mgr.resumable !== false,
      });
    } catch (e) {
      if (!isVersionMismatch(e)) throw e;
      mgr.state = 'passive';
      return versionMismatchFailure(mgr, e.daemonVersion, e.serverVersion, e.reason, options);
    }

    // Record the spawn before any later failure: a restart followed by a failed connect is the silent restart the metric counts.
    mgr.daemonSpawnReason = client.spawnReason ?? null;

    // A version-rejected extension. Without this the session proceeds, the
    // matchmaker refuses every slot, and the agent discovers the problem as a
    // 50s profiles.connect timeout with no cause attached.
    //
    // Two guards keep this scoped. `session_ack` is emitted before any profile
    // binding exists, so its `extensionVersionError` can only describe the
    // UNMANAGED slot — refusing a `connect profile='work'` because the user's
    // everyday Chrome is out of date would blame a browser this session never
    // touches. A managed or throwaway connect is already covered: `profiles.connect` below
    // fast-fails with the message scoped to that profile. And `extensionConnected`
    // reports the unmanaged slot too, so a stale second extension that poisoned
    // the slot must not refuse a session a healthy one is still serving.
    const extensionVersionError = client.extensionVersionError;
    if (extensionVersionError && !args.profile && !throwaway && !client.extensionConnected) {
      await client.stop().catch(() => {});
      mgr.state = 'passive';
      // The generic catch-all records this; an early return has to do it too, or
      // a later `status` renders a bare "Disabled" with no trace of the reason.
      mgr.lastConnectError = extensionVersionError;
      if (options.rawResult) {
        return {
          success: false,
          error: 'extension_version_mismatch',
          message: extensionVersionError,
        };
      }
      return {
        content: [
          { type: 'text', text: `### Extension Version Mismatch\n\n${extensionVersionError}` },
        ],
        isError: true,
      };
    }

    await attachLink(mgr, client);

    mgr.state = 'active';
    mgr.connectedBrowserName = client.browser;
    mgr.extensionConnected = client.extensionConnected;

    // Connect to a managed profile if requested
    if (args.profile && typeof args.profile === 'string') {
      log('Connecting to profile:', args.profile);
      await client.sendCmd('profiles.connect', { profile: args.profile }, 50000);
      mgr.profile = args.profile;
      // profiles.connect resolves only when the matchmaker has a live
      // extension connection for this profile slot.
      mgr.extensionConnected = true;
    } else if (throwaway) {
      log('Connecting to a throwaway profile');
      const res = (await client.sendCmd('profiles.connect', { throwaway: true }, 50000)) as { profile: string };
      mgr.profile = res.profile;
      mgr.extensionConnected = true;
    }

    // Pre-enable session features from resolved config (fire-and-forget IPC to daemon)
    // Flag-ordered, so not in bindSessionState; released by releaseSessionState.
    if (mgr.config.configService) {
      applyInitialState(mgr.clientId!, mgr.config.configService.get().experiments);
    }

    // Mouse humanization keeps per-session cursor + personality state. Create
    // the session here or generateMovement() has nothing to look up and every
    // humanized move silently degrades to a teleport.
    // Profile-ordered, so not in bindSessionState; released by releaseSessionState.
    if (experimentRegistry.isEnabled('mouse_humanization', mgr.clientId!)) {
      initHumanization(mgr.clientId!);
    }

    // Notify MCP client that tool list changed
    mgr.notifyToolsListChanged().catch((err: any) =>
      log('Error sending notification:', err)
    );

    // Notify client about experiment configuration path
    mgr.sendLogNotification(
      'info',
      'SuperSurf experiments are toggled via ~/.supersurf/config.json (auto-scaffolded on first daemon start). Restart the daemon after edits.',
      'experiments'
    ).catch(() => {});

    if (options.rawResult) {
      return {
        success: true,
        state: mgr.state,
        browser: mgr.connectedBrowserName,
        [idKey]: mgr.clientId,
        port,
        ...(throwaway ? { profile: mgr.profile, throwaway: true } : {}),
      };
    }

    return {
      content: [
        {
          type: 'text',
          text:
            mgr.statusHeader() +
            (mgr.config.showUpgradeNotice ? `${UPGRADE_NOTICE_MESSAGE}\n\n` : '') +
            `### Connected to Service\n\n` +
            `**State:** ${mgr.extensionConnected ? 'Active' : 'Active — no extension connected'}\n` +
            `**Browser:** ${mgr.connectedBrowserName}\n` +
            (throwaway ? `**Profile:** ${mgr.profile} (throwaway — deleted on disconnect)\n` : '') +
            `\n` +
            (mgr.extensionConnected
              ? ''
              : `⚠️ **No extension connected** — browser tools will fail. Open the SuperSurf popup and click "Enable", or reconnect with \`profile:'<name>'\` to spawn a managed browser.\n\n`) +
            `**Next Steps:**\n` +
            `1. Call \`browser_tabs action='list'\` to see tabs\n` +
            `2. Call \`browser_tabs action='attach' index=N\` to attach\n\n` +
            `**Skill guide:** https://liquidbuiltit.github.io/Supersurf/skill.md`,
        },
      ],
    };
  } catch (error: any) {
    log('Failed to connect:', error);
    await dropFailedLink(mgr);
    // Remember why, so a follow-up `status` call surfaces the real cause
    // (e.g. wedged-port EADDRINUSE) instead of a bare cached "Disabled".
    mgr.lastConnectError = error.message;

    if (options.rawResult) {
      return {
        success: false,
        error: 'connection_failed',
        message: error.message,
      };
    }

    return {
      content: [{ type: 'text', text: `### Connection Failed\n\n${error.message}` }],
      isError: true,
    };
  }
}

/**
 * Wire a freshly opened daemon link into the session: hooks, per-session stores and the
 * BrowserBridge. Shared by `onConnect` and `onResume`; the callers set the state afterwards.
 */
async function attachLink(mgr: AgentSessionAPI, client: DaemonLink): Promise<void> {
  mgr.extensionServer = client;

  // Handle extension reconnections — re-query the attached tab so its URL is
  // restored immediately, rather than waiting for the next navigation event.
  // Note: `client` here is always a DaemonClient, and DaemonClient never
  // invokes `onReconnect` (only the deleted bridge.ts ExtensionServer did,
  // on a raw WS reconnect) — so this hook does not currently fire in the
  // live daemon transport. `extensionConnected` intentionally stays
  // whatever it was last set to (seeded false/true at connect, then
  // event-driven by bridge call outcomes) until wired to a real daemon
  // reconnect signal.
  mgr.extensionServer.onReconnect = () => {
    log('Extension reconnected, rehydrating tab state...');
    void rehydrateAttachedTab(mgr, mgr.extensionServer!);
  };

  // Monitor tab info updates
  mgr.extensionServer.onTabInfoUpdate = (tabInfo: any) => {
    log('Tab info update:', tabInfo);
    applyTabInfoUpdate(mgr, tabInfo);
  };

  // Open every per-session store, keyed by this session's id (see bindSessionState)
  bindSessionState(mgr.clientId!, client);

  const BB = await loadBrowserBridge();
  mgr.bridge = new BB(mgr.config, mgr.extensionServer);
  await mgr.bridge.initialize(mgr.server, mgr.clientInfo, mgr, mgr.metricsLogger);
}

/** Undo a failed attempt: nothing else releases what it bound before it threw (`onDisconnect` returns early when passive). */
async function dropFailedLink(mgr: AgentSessionAPI): Promise<void> {
  mgr.bridge = null;
  if (mgr.extensionServer) {
    await mgr.extensionServer.stop().catch(() => {});
    mgr.extensionServer = null;
  }
  if (mgr.clientId) releaseSessionState(mgr.clientId);
  mgr.state = 'passive';
  mgr.profile = null;
  mgr.extensionConnected = false;
}

/**
 * E9: rebuild a session the daemon parked across a restart hand-off, as `active`, with no
 * `connect` call from the agent. Claims the parked id with a `resume` link, then runs the
 * same wiring as `onConnect` (`attachLink`) but takes the state from the daemon's ack and
 * the snapshot entry, not from config. Skips `profiles.connect` (the daemon kept the
 * binding) and the client notifications. Never throws: a failure leaves the session passive.
 * `clientInfo` is whatever the manager holds at that point (`{}`: the shim's `initialize`
 * replay comes after the resume). Returns whether the session came back.
 */
export async function onResume(mgr: AgentSessionAPI, entry: ResumeEntry): Promise<boolean> {
  const id = entry.id.trim();
  if (!id || (isMultiAgent(mgr.config) && !USERNAME_RE.test(id))) {
    log('Resume refused, bad session id:', entry.id);
    return false;
  }
  mgr.clientId = id;
  let client: DaemonLink | null = null;
  try {
    client = await mgr.host.openLink({
      clientId: id,
      port: mgr.config.port || 5555,
      debug: mgr.debugMode,
      experiments: [],
      serverVersion: mgr.config.server.version,
      guardVersion: true,
      resumable: true,
      resume: true,
    });
    if (client.resumed !== true) {
      log('Resume: the daemon did not hand back', id);
      await client.stop().catch(() => {});
      mgr.clientId = null;
      return false;
    }
    await attachLink(mgr, client);
    mgr.state = 'active';
    mgr.connectedBrowserName = client.browser;
    mgr.extensionConnected = client.extensionConnected;
    mgr.profile = client.profileId ?? entry.profileId;
    // The daemon restored these per-session flags; mirror them in the local cache.
    for (const [name, on] of Object.entries(entry.experiments)) {
      if (!experimentRegistry.isAvailable(name)) continue;
      if (on) experimentRegistry.enable(id, name); else experimentRegistry.disable(id, name);
    }
    if (experimentRegistry.isEnabled('mouse_humanization', id)) initHumanization(id);
    const tabId = client.attachedTabId ?? entry.attachedTabId;
    if (tabId !== null && tabId !== undefined) {
      mgr.attachedTab = { id: tabId };
      void rehydrateAttachedTab(mgr, client);
    }
    log('Resumed session', id);
    return true;
  } catch (error: any) {
    log('Failed to resume:', error);
    if (client && !mgr.extensionServer) await client.stop().catch(() => {});
    await dropFailedLink(mgr);
    mgr.clientId = null;
    return false;
  }
}

// ─── Tab state ───────────────────────────────────────────────

/**
 * Apply a `tab_info_update` notification to the attached-tab snapshot.
 *
 * A null update clears the tab. A non-null update rebuilds the snapshot **even when
 * `attachedTab` was previously null** — the prior version skipped the update unless a
 * tab was already attached, which left the URL stale/empty after a reconnect (reconnect
 * nulls the tab) and mis-filed fingerprint captures into the 'unknown' bucket. Exported
 * for testing.
 */
export function applyTabInfoUpdate(mgr: AgentSessionAPI, tabInfo: any): void {
  if (tabInfo === null) {
    mgr.attachedTab = null;
    return;
  }
  mgr.attachedTab = {
    ...(mgr.attachedTab || {}),
    id: tabInfo.id,
    title: tabInfo.title,
    url: tabInfo.url,
    // A null/absent field means "unknown", not "cleared" — keep the stored value.
    index: tabInfo.index ?? mgr.attachedTab?.index,
    techStack: tabInfo.techStack ?? mgr.attachedTab?.techStack ?? null,
  };
}

/** Minimal daemon-client surface needed to re-query tabs. */
interface TabQueryClient {
  sendCmd: (method: string, params: Record<string, unknown>, timeout?: number) => Promise<unknown>;
}

/**
 * After a reconnect, re-query the extension for the attached tab and repopulate
 * `mgr.attachedTab` (URL included). Without this, the tab stays null until the next
 * navigation fires a `tab_info_update`, so any fingerprint capture in between has no
 * live URL and gets dropped. Best-effort: any failure falls back to null. Exported for testing.
 */
export async function rehydrateAttachedTab(mgr: AgentSessionAPI, client: TabQueryClient): Promise<void> {
  try {
    const res: any = await client.sendCmd('getTabs', {}, 10000);
    const tabs: any[] = res?.tabs || [];
    const attached = tabs.find((t) => t.attached);
    mgr.attachedTab = attached
      ? {
          id: attached.id,
          index: attached.index,
          title: attached.title,
          url: attached.url,
          techStack: attached.techStack || null,
        }
      : null;
  } catch {
    mgr.attachedTab = null;
  }
}

// ─── Disconnect ─────────────────────────────────────────────────

/*
 * Per-session stores open in bindSessionState and close in releaseSessionState.
 * A new per-session store adds one line to each function, in the same PR.
 * applyInitialState and initHumanization stay in onConnect: they are flag- and
 * profile-ordered.
 */

/**
 * Open the session log and reset every per-session store for `id`, so a reused
 * id starts clean. Mirror of releaseSessionState.
 */
export function bindSessionState(id: string, transport: IExtensionTransport): void {
  const reg = getRegistry();
  if (reg.debugMode) {
    const sessionLogger = reg.setSessionLog(id);
    log('Session log:', sessionLogger.logFilePath);
  }
  clearTipCounters(id);
  dropTrail(id); // a late call from a previous session may have recreated it
  experimentRegistry.bind(id, transport);
  bindEphemeralSession(id);
}

/**
 * Close the session log, clear tip suppression counters, drop session-scoped
 * experiment + cursor state. All keyed by username (the daemon session id) so another agent's
 * AgentSession in this process keeps its own. Safe for an id that never got
 * bound — every callee ignores unknown ids.
 */
export function releaseSessionState(id: string): void {
  getRegistry().clearSessionLog(id);
  clearTipCounters(id);
  dropTrail(id);
  experimentRegistry.unbind(id);
  dropEphemeralSession(id);
  destroyHumanization(id);
}

/**
 * Disconnect from the daemon: tear down bridge, close DaemonClient session,
 * reset experiments and mouse humanization, transition back to passive.
 * The daemon stays alive for other sessions.
 */
export async function onDisconnect(
  mgr: AgentSessionAPI,
  options: { rawResult?: boolean } = {}
): Promise<any> {
  if (mgr.state === 'passive') {
    if (options.rawResult) {
      return { success: true, already_disconnected: true, state: 'passive' };
    }
    return {
      content: [
        {
          type: 'text',
          text:
            mgr.statusHeader() +
            `### Already Disconnected\n\nNot connected to service. Call \`connect\` to activate.`,
        },
      ],
    };
  }

  log('Disconnecting...');

  // Read the other live sessions BEFORE any teardown below runs — once
  // mgr.extensionServer is stopped and nulled out, this would read [] forever.
  const transport: any = mgr.extensionServer;
  const peers: string[] = typeof transport?.getPeerSessions === 'function' ? transport.getPeerSessions() : [];

  if (mgr.bridge) {
    mgr.bridge.serverClosed();
    mgr.bridge = null;
  }

  if (mgr.extensionServer) {
    await mgr.extensionServer.stop();
    mgr.extensionServer = null;
  }

  if (mgr.clientId) releaseSessionState(mgr.clientId);

  mgr.state = 'passive';
  mgr.connectedBrowserName = null;
  mgr.attachedTab = null;
  mgr.profile = null;
  mgr.extensionConnected = false;

  mgr.notifyToolsListChanged().catch((err: any) =>
    log('Error sending notification:', err)
  );

  // Report, do not decide. A second agent holding the browser is not this
  // agent's fault, so this is a release with a truthful note — never an error.
  const peerCount = peers.length;
  const released = 'Session released. Your tabs are closed and tabs you attached to are released.';
  const message =
    peerCount === 0
      ? `${released} No other agents connected.`
      : `${released} Browser stays open — ${peerCount} other agent(s) still connected.`;

  if (options.rawResult) {
    return { success: true, state: 'passive', peer_count: peerCount, message };
  }

  return {
    content: [
      {
        type: 'text',
        text:
          mgr.statusHeader() +
          `### Disconnected from Service\n\n${message} Call \`connect\` to reconnect.`,
      },
    ],
  };
}

// ─── Status ──────────────────────────────────────────────────

/** Return current connection state, browser info, and attached tab details. */
export async function onStatus(
  mgr: AgentSessionAPI,
  options: { rawResult?: boolean } = {}
): Promise<any> {
  const statusData: Record<string, unknown> = {
    state: mgr.state,
    browser: mgr.connectedBrowserName,
    [isMultiAgent(mgr.config) ? 'username' : 'client_id']: mgr.clientId,
    attached_tab: mgr.attachedTab
      ? {
          index: mgr.attachedTab.index,
          title: mgr.attachedTab.title,
          url: mgr.attachedTab.url,
        }
      : null,
  };

  if (options.rawResult) {
    return statusData;
  }

  if (mgr.state === 'passive') {
    return {
      content: [
        {
          type: 'text',
          text:
            mgr.statusHeader() +
            `### Disconnected\n\nNot connected to service. Call \`connect\` to activate.`,
        },
      ],
    };
  }

  let statusText = `### Connected to Service\n\n`;
  if (mgr.connectedBrowserName) {
    statusText += `**Browser:** ${mgr.connectedBrowserName}\n`;
  }

  if (mgr.attachedTab) {
    statusText += `**Tab:** #${mgr.attachedTab.index} — ${mgr.attachedTab.title || 'Untitled'}\n`;
    statusText += `**URL:** ${mgr.attachedTab.url || 'N/A'}\n\n`;
    statusText += `Ready for automation!`;
  } else {
    statusText += `\nNo tab attached. Use \`browser_tabs action='attach' index=N\`.`;
  }

  return {
    content: [{ type: 'text', text: mgr.statusHeader() + statusText }],
  };
}

// ─── Profile Management ──────────────────────────────────────

/** Daemon connection handle used by profile handlers. */
interface DaemonHandle {
  sendCmd: (method: string, params: Record<string, unknown>, timeout?: number) => Promise<unknown>;
}

/**
 * Execute a callback with a daemon connection. Reuses the existing extensionServer
 * if connected, otherwise spawns the daemon (if needed) and creates a temporary
 * DaemonClient for the duration of the call. This lets profile tools work from
 * passive state without a full connect/disconnect cycle.
 */
async function withDaemonConnection(
  mgr: AgentSessionAPI,
  fn: (client: DaemonHandle) => Promise<any>
): Promise<any> {
  // Reuse existing connection if available
  if (mgr.extensionServer) {
    return fn({
      sendCmd: (method, params, timeout) => mgr.extensionServer!.sendCmd(method, params, timeout),
    });
  }

  // Create a temporary daemon connection (no version guard: profile tools never refused on mismatch)
  const tempClient = await mgr.host.openLink({
    clientId: `profile-mgmt-${Date.now()}`,
    port: mgr.config.port || 5555,
    debug: mgr.debugMode,
    experiments: mgr.config.enabledExperiments || [],
    serverVersion: mgr.config.server.version,
    guardVersion: false,
  });
  try {
    return await fn({
      sendCmd: (method, params, timeout) => tempClient.sendCmd(method, params, timeout),
    });
  } finally {
    await tempClient.stop().catch(() => {});
  }
}

/** Create a new managed Chromium profile. */
export async function onProfileCreate(
  mgr: AgentSessionAPI,
  args: Record<string, unknown> = {},
  options: { rawResult?: boolean } = {}
): Promise<any> {
  try {
    return await withDaemonConnection(mgr, async (client) => {
      const result = await client.sendCmd('profiles.create', {
        name: args.name,
        experiments: args.experiments,
      }, 10000);

      if (options.rawResult) return result;
      return {
        content: [{
          type: 'text',
          text: mgr.statusHeader() +
            `### Profile Created\n\n` +
            `**Name:** ${(result as any).profile?.name}\n` +
            `**Created:** ${(result as any).profile?.created}\n\n` +
            `Use \`connect ${isMultiAgent(mgr.config) ? 'username' : 'client_id'}='...' profile='${(result as any).profile?.name}'\` to connect.`,
        }],
      };
    });
  } catch (error: any) {
    if (options.rawResult) return { success: false, error: 'create_failed', message: error.message };
    return { content: [{ type: 'text', text: `### Profile Creation Failed\n\n${error.message}` }], isError: true };
  }
}

/** List all managed Chromium profiles. */
export async function onProfileList(
  mgr: AgentSessionAPI,
  options: { rawResult?: boolean } = {}
): Promise<any> {
  try {
    return await withDaemonConnection(mgr, async (client) => {
      const result = await client.sendCmd('profiles.list', {}, 10000);
      if (options.rawResult) return result;

      const profiles = (result as any).profiles || [];
      if (profiles.length === 0) {
        return {
          content: [{
            type: 'text',
            text: mgr.statusHeader() + '### No Profiles\n\nUse `profile_create` to create one.',
          }],
        };
      }

      const lines = profiles.map((p: any) =>
        `- **${p.name}** — created ${p.created}${p.running ? ' (running)' : ''}`
      );
      return {
        content: [{
          type: 'text',
          text: mgr.statusHeader() + `### Profiles (${profiles.length})\n\n${lines.join('\n')}`,
        }],
      };
    });
  } catch (error: any) {
    if (options.rawResult) return { success: false, error: 'list_failed', message: error.message };
    return { content: [{ type: 'text', text: `### Profile List Failed\n\n${error.message}` }], isError: true };
  }
}

/** Delete a managed Chromium profile. */
export async function onProfileDelete(
  mgr: AgentSessionAPI,
  args: Record<string, unknown> = {},
  options: { rawResult?: boolean } = {}
): Promise<any> {
  try {
    return await withDaemonConnection(mgr, async (client) => {
      const result = await client.sendCmd('profiles.delete', {
        name: args.name,
      }, 10000);

      if (options.rawResult) return result;
      return {
        content: [{
          type: 'text',
          text: mgr.statusHeader() + `### Profile Deleted\n\nProfile "${args.name}" has been removed.`,
        }],
      };
    });
  } catch (error: any) {
    if (options.rawResult) return { success: false, error: 'delete_failed', message: error.message };
    return { content: [{ type: 'text', text: `### Profile Deletion Failed\n\n${error.message}` }], isError: true };
  }
}

// ─── Reload (debug) ──────────────────────────────────────────

/** Trigger hot reload by exiting with code 42. The debug wrapper catches this and respawns. */
export function onReloadMCP(
  mgr: AgentSessionAPI,
  options: { rawResult?: boolean } = {}
): any {
  if (!mgr.debugMode) {
    return {
      content: [{ type: 'text', text: 'reload_mcp only available in debug mode.' }],
      isError: true,
    };
  }

  if (options.rawResult) {
    setTimeout(() => process.exit(42), 100);
    return { success: true, message: 'Reloading...' };
  }

  setTimeout(() => process.exit(42), 100);
  return {
    content: [{ type: 'text', text: 'Reloading MCP server...' }],
  };
}
