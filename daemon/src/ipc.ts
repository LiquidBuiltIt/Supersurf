/**
 * IPC Server — Unix socket server for MCP session connections.
 *
 * Accepts connections from MCP servers over a Unix domain socket. Session
 * work (register, request, close) goes through `SessionHost` and a
 * `SessionSink`, so a non-socket link can use the same code.
 * Protocol:
 *   1. MCP server sends: { type: "session_register", sessionId: "..." }\n
 *   2. Daemon responds: { type: "session_ack", browser: "...", buildTimestamp: "...",
 *                          extensionVersionError: string | null, activeSessionCount: number }\n
 *      or { type: "session_reject", reason: "..." }\n
 *      `extensionVersionError` is null whenever no extension has been rejected for a
 *      version mismatch, which is the normal case. It is only a string while the
 *      unmanaged slot is holding a rejection.
 *   3. Post-handshake: NDJSON (newline-delimited JSON-RPC 2.0) for tool calls
 *
 * @module ipc
 */

import type net from 'net';
import crypto from 'crypto';
import type { FileLogger } from 'shared';
import { daemonCommand, stopProcess, listenEndpoint, isProcessAlive } from 'shared';
import type { ExtensionBridge } from './extension-bridge';
import type { SessionRegistry } from './session';
import type { SessionSink } from './types';
import type { SnapSession } from './resume';
import type { RequestScheduler } from './scheduler';
import type { DaemonExperimentRegistry } from './experiments/index';
import { isExperimentMethod } from './experiments/types';
import { isProfileMethod } from './profiles/types';
import type { ProfileRegistry } from './profiles/registry';
import type { Matchmaker } from './profiles/matchmaker';
import type { PooledConnection } from './profiles/types';
import { spawnChromium, appendPidLog, chromiumExitMessage } from './profiles/chrome';
import { getExtensionDir, isExtensionCached } from './profiles/extension-source';
import { shouldKeepBrowserOnSessionEnd } from './profiles/keep-browser';

const debugLog = (...args: unknown[]) => {
  const logger = (global as any).DAEMON_LOGGER as FileLogger | undefined;
  if (logger) logger.log('[IPC]', ...args);
  else if ((global as any).DAEMON_DEBUG) console.error('[IPC]', ...args);
};

/** Callback invoked when the number of sessions changes (for idle timeout management). */
export type SessionCountCallback = (count: number) => void;

/** Metadata passed from main to IPCServer for status queries. */
export interface IPCServerMeta {
  port: number;
  version: string;
  startupOpts?: {
    disableGpu?: boolean;
    chromePath?: string | null;
  };
  /**
   * Why the startup extension pull failed, or null/undefined if it succeeded.
   * Carried so spawnProfile can fail with a cause instead of launching a
   * Chromium that will never connect.
   */
  extensionPullError?: string | null;
  /**
   * Settles when the startup extension pull is done (it runs after the socket
   * is listening). spawnProfile waits for it; unmanaged sessions never do.
   * `extensionPullError` is set before it settles.
   */
  extensionReady?: Promise<unknown>;
  /**
   * Successor of a hand-off: settles when the old daemon is gone and the extension
   * pull is done. spawnProfile waits for it before the bootstrap queue (N1).
   */
  spawnGate?: Promise<unknown>;
}

/** What the restart hand-off (`handoff.ts`, wired in `main.ts`) adds to the IPC surface. */
export interface HandoffHook {
  /** A `daemon_restart` line: call `reply` once with the outcome (`handoff_committed`, `handoff_failed` or `handoff_in_progress`). */
  restart(reply: (m: any) => void): void;
  /** Extra `daemon_status` fields (`takeover`, `bindError`, `shimSessions`). */
  status(): Record<string, unknown>;
  /** Successor only: the old daemon's `takeover_commit` line. */
  takeoverCommit?(msg: any): void;
}

/** A sink that writes one NDJSON line per message to a socket. */
export function socketSink(socket: net.Socket): SessionSink {
  return {
    send(msg) {
      if (!socket.writable) return;
      socket.write(JSON.stringify(msg) + '\n');
    },
    end() {
      socket.end();
    },
  };
}

/** Takes over a socket whose first line was `shim_register` (`ShimServer`). `rest` is what was already read after that line. */
export interface ShimHook {
  accept(socket: net.Socket, handshake: any, rest: Buffer): void;
}

/** E9: how a register may claim a session the successor parked (`resume` and the connection's `cid`). */
export interface RegisterOpts {
  resume?: boolean;
  cid?: string;
}

/** What a link needs from the daemon to run a session, whatever carries its bytes. */
export interface SessionHost {
  /** Register a session. On a duplicate id, sends the reject, ends the sink and returns false. */
  register(sessionId: string, sink: SessionSink, opts?: RegisterOpts): boolean;
  /** Route one JSON-RPC request from a registered session. */
  request(sessionId: string, sink: SessionSink, msg: any): Promise<void>;
  /** End a session. Ignored when `sink` is no longer the one that holds the id. */
  close(sessionId: string, sink: SessionSink): void;
  buildStatusResponse(): any;
}

/**
 * Unix domain socket server for MCP session connections.
 * Handles session handshake, NDJSON message routing, and cleanup.
 */
export class IPCServer implements SessionHost {
  private server: net.Server | null = null;
  /** Every accepted socket, so stop() can destroy the ones that will not leave. */
  private sockets = new Set<net.Socket>();
  private socketPath: string;
  private bridge: ExtensionBridge;
  private sessions: SessionRegistry;
  private scheduler: RequestScheduler;
  private experiments: DaemonExperimentRegistry;
  private profileRegistry: ProfileRegistry;
  private onSessionCountChange: SessionCountCallback | null = null;
  private startedAt: number = Date.now();
  private meta: IPCServerMeta;
  private configDrift: boolean = false;
  private shim: ShimHook | null = null;
  private handoff: HandoffHook | null = null;
  private restarting = false;
  /** E9 successor: pre-handshake `session_register` / `shim_register` wait while this is set. */
  private resumeGate: Promise<unknown> | null = null;
  /** E9 successor: restored sessions nobody has claimed yet, with the shim id allowed to claim each. */
  private parked = new Map<string, { sink: SessionSink; shim: string }>();
  /** E9: until when a request from a restored session waits for its extension (row 7). */
  private resumeUntil = new Map<string, number>();
  private graceTimer: NodeJS.Timeout | null = null;

  constructor(
    socketPath: string,
    bridge: ExtensionBridge,
    sessions: SessionRegistry,
    scheduler: RequestScheduler,
    experiments: DaemonExperimentRegistry,
    profileRegistry: ProfileRegistry,
    meta: IPCServerMeta = { port: 5555, version: 'unknown' },
  ) {
    this.socketPath = socketPath;
    this.bridge = bridge;
    this.sessions = sessions;
    this.scheduler = scheduler;
    this.experiments = experiments;
    this.meta = meta;
    this.profileRegistry = profileRegistry;
  }

  /** Set a callback for session count changes (used by idle timeout). */
  setSessionCountCallback(cb: SessionCountCallback): void {
    this.onSessionCountChange = cb;
  }

  /** Let `shim_register` connections through to `shim`. Without it they get the usual `session_reject`. */
  setShimServer(shim: ShimHook): void {
    this.shim = shim;
  }

  setHandoffHook(h: HandoffHook): void {
    this.handoff = h;
  }

  /** After the hand-off commit: every new pre-handshake line gets `restarting` and the socket ends. */
  setRestarting(): void {
    this.restarting = true;
  }

  /** E9 successor: hold `session_register` and `shim_register` until `p` settles (never `daemon_status`, `takeover_commit`, `daemon_restart`). */
  setResumeGate(p: Promise<unknown>): void {
    const open = (): void => { if (this.resumeGate === gate) this.resumeGate = null; };
    const gate: Promise<unknown> = p.then(open, open);
    this.resumeGate = gate;
  }

  /**
   * E9 successor: restore the snapshot's sessions under a parked sink. A register with `resume`
   * from the same shim connection claims one; at `graceMs` the rest end through the normal `close`.
   */
  parkSessions(entries: SnapSession[], graceMs: number, onGrace?: () => void): void {
    const until = Date.now() + graceMs;
    for (const e of entries) {
      const sink: SessionSink = { send() {}, end() {} };
      if (!this.sessions.add(e.id, sink)) continue;
      const s = this.sessions.get(e.id)!;
      for (const t of e.ownedTabs) s.ownedTabs.add(t);
      for (const t of e.createdTabs) s.createdTabs.add(t);
      s.attachedTabId = e.attachedTabId;
      s.groupId = e.groupId;
      s.profileId = e.profileId;
      this.scheduler.addSession(e.id);
      this.experiments.initSession(e.id, Object.keys(e.experiments).filter((k) => e.experiments[k]));
      this.parked.set(e.id, { sink, shim: e.shim });
      this.resumeUntil.set(e.id, until);
    }
    if (this.onSessionCountChange) this.onSessionCountChange(this.sessions.count);
    this.graceTimer = setTimeout(() => {
      this.endParked();
      onGrace?.();
    }, graceMs);
    this.graceTimer.unref();
  }

  /** E9: end every still-parked session through the normal `close` and clear the grace and resume state. */
  private endParked(): void {
    if (this.graceTimer) { clearTimeout(this.graceTimer); this.graceTimer = null; }
    for (const [id, p] of this.parked) this.close(id, p.sink);
    this.parked.clear();
    this.resumeUntil.clear();
  }

  /** E9: flag a session so `close()` leaves it, its tabs and its browser alone (the successor adopts it). */
  keepSession(sessionId: string): void {
    const s = this.sessions.get(sessionId);
    if (s) s.keep = true;
  }

  /** E9: undo every `keepSession` (a rolled-back hand-off tears down as today). */
  clearKeep(): void {
    for (const s of this.sessions.values()) s.keep = false;
  }

  /** End every legacy session socket; their normal close path runs. Never closes the listener. */
  async endSessions(): Promise<void> {
    this.endParked(); // a parked sink's end() is a no-op; nobody claimed these
    for (const session of this.sessions.values()) session.sink.end();
  }

  /** Mark that the on-disk config has changed since daemon startup. */
  setConfigDrift(drifted: boolean): void {
    this.configDrift = drifted;
  }

  /** Start listening on the daemon endpoint. */
  async start(): Promise<void> {
    return new Promise((resolve, reject) => {
      const ep = listenEndpoint(this.socketPath, (socket) => this.handleConnection(socket));
      this.server = ep.server;

      this.server.on('error', (error) => {
        debugLog('IPC server error:', error);
        reject(error);
      });

      void ep.listening.then((chmodError) => {
        if (chmodError) debugLog('IPC socket chmod failed:', chmodError);
        debugLog(`IPC listening on ${this.socketPath}`);
        resolve();
      });
    });
  }

  /** Handle a new connection from an MCP server. */
  private handleConnection(socket: net.Socket): void {
    debugLog('New IPC connection');
    this.sockets.add(socket);
    socket.on('close', () => this.sockets.delete(socket));

    const sink = socketSink(socket);
    let buffer = '';
    let sessionId: string | null = null;
    let handshakeComplete = false;
    let held = false;

    const onData = (data: Buffer): void => {
      buffer += data.toString();

      let newlineIdx: number;
      while ((newlineIdx = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, newlineIdx).trim();
        buffer = buffer.slice(newlineIdx + 1);

        if (!line) continue;

        try {
          const msg = JSON.parse(line);

          if (!handshakeComplete) {
            if (this.restarting) {
              this.send(sink, { type: 'restarting' });
              sink.end();
              return;
            }

            if (msg?.type === 'takeover_commit' && this.handoff?.takeoverCommit) {
              this.handoff.takeoverCommit(msg);
              return;
            }

            // Restart hand-off request: one reply line, then the socket ends.
            if (msg?.type === 'daemon_restart' && this.handoff) {
              this.handoff.restart((m) => { this.send(sink, m); sink.end(); });
              return;
            }

            // Pre-auth status query — no handshake needed
            if (msg?.type === 'daemon_status') {
              this.send(sink, this.buildStatusResponse());
              sink.end();
              return;
            }

            // E9 successor: wait for the snapshot load, then run this line again.
            if ((msg?.type === 'shim_register' || msg?.type === 'session_register') && this.resumeGate) {
              buffer = line + '\n' + buffer;
              if (!held) {
                held = true;
                this.resumeGate.then(() => { held = false; if (!socket.destroyed) onData(Buffer.alloc(0)); });
              }
              return;
            }

            // The shim hook owns the socket from here: stop reading it.
            // shortcut: the remainder is re-encoded from the decoded string, so a multibyte character split across chunks would break; the shim waits for the ack before it sends more.
            if (msg?.type === 'shim_register' && this.shim) {
              socket.removeListener('data', onData);
              this.shim.accept(socket, msg, Buffer.from(buffer));
              return;
            }

            // Expecting session_register handshake
            if (msg?.type === 'session_register' && msg.sessionId) {
              // Only after the duplicate check: a rejected socket's close handler
              // must not see a sessionId and tear down the live session.
              if (!this.register(msg.sessionId, sink)) return;
              sessionId = msg.sessionId;
              handshakeComplete = true;
            } else {
              this.send(sink, {
                type: 'session_reject',
                reason: 'Expected session_register handshake',
              });
              sink.end();
            }
          } else {
            // Post-handshake: JSON-RPC 2.0 requests
            this.request(sessionId!, sink, msg);
          }
        } catch (err: any) {
          debugLog('Parse error:', err.message);
          if (handshakeComplete && sessionId) {
            this.send(sink, {
              jsonrpc: '2.0',
              id: null,
              error: { code: -32700, message: `Parse error: ${err.message}` },
            });
          }
        }
      }
    };
    socket.on('data', onData);

    socket.on('close', () => {
      if (sessionId) this.close(sessionId, sink);
    });

    socket.on('error', (error) => {
      debugLog('Socket error:', error.message);
    });
  }

  /** Register a session under `sessionId`. Returns false (after sending the reject and ending the sink) when the id is taken. */
  register(sessionId: string, sink: SessionSink, opts?: RegisterOpts): boolean {
    if (this.restarting) {
      this.send(sink, { type: 'session_reject', reason: 'Daemon restarting' });
      sink.end();
      return false;
    }
    const parked = this.parked.get(sessionId);
    const hash = opts?.cid?.lastIndexOf('#') ?? -1;
    if (parked && opts?.resume === true && hash >= 0 && opts!.cid!.slice(0, hash) === parked.shim) {
      this.parked.delete(sessionId);
      const s = this.sessions.get(sessionId)!;
      s.sink = sink;
      this.send(sink, {
        type: 'session_ack',
        resumed: true,
        browser: this.bridge.browser,
        buildTimestamp: this.bridge.buildTime,
        version: this.meta.version,
        attachedTabId: s.attachedTabId,
        profileId: s.profileId,
        extensionConnected: this.bridge.matchmaker.getConnectionForProfile(s.profileId) !== null,
        extensionVersionError: this.bridge.extensionVersionError ?? null,
        activeSessionCount: this.sessions.count,
      });
      debugLog(`Session resumed: "${sessionId}"`);
      return true;
    }
    if (this.sessions.has(sessionId)) {
      this.send(sink, {
        type: 'session_reject',
        reason:
          `Username "${sessionId}" is already in use by a live agent. ` +
          `Pick another username and call \`connect\` again.`,
      });
      sink.end();
      return false;
    }

    this.sessions.add(sessionId, sink);
    this.scheduler.addSession(sessionId);

    this.send(sink, {
      type: 'session_ack',
      browser: this.bridge.browser,
      buildTimestamp: this.bridge.buildTime,
      version: this.meta.version,
      // Unmanaged-slot extension presence. The session is not yet
      // profile-bound at ack time; a later profiles.connect success
      // is itself proof of a live extension for that slot.
      extensionConnected: this.bridge.matchmaker.getConnectionForProfile(null) !== null,
      // A version-rejected extension. Managed sessions learn via the
      // profiles.connect rejection; an unmanaged session has no such
      // round trip, so the ack is the only place to tell it.
      extensionVersionError: this.bridge.extensionVersionError ?? null,
      // Count AFTER this.sessions.add() above, so it includes the
      // caller itself. Lets a version-mismatch handler on the server
      // tell "just me" (count 1, safe to restart) from "someone
      // else is mid-workflow on this daemon" (count > 1, don't kill it).
      activeSessionCount: this.sessions.count,
    });

    debugLog(`Session registered: "${sessionId}"`);

    if (this.onSessionCountChange) {
      this.onSessionCountChange(this.sessions.count);
    }
    return true;
  }

  /** End a session: release its tabs, profile and state. A stale close from an old sink must not delete a newer session of the same id. */
  close(sessionId: string, sink: SessionSink): void {
    const live = this.sessions.get(sessionId);
    if (live?.sink !== sink) return;
    if (live.keep) return; // E9: kept for the successor; the process exits with it still registered
    debugLog(`Session disconnected: "${sessionId}"`);

    // Read before remove(): the extension closes these tabs on disconnect
    const closeTabIds = [...(this.sessions.get(sessionId)?.createdTabs ?? [])];

    // Unbind profile if set
    const profileId = this.sessions.getProfileId(sessionId);
    if (profileId) {
      this.sessions.setProfileId(sessionId, null);
    }

    this.scheduler.removeSession(sessionId);
    this.sessions.remove(sessionId);
    this.experiments.deleteSession(sessionId);

    // Notify extension to ungroup the session's tabs
    if (profileId) {
      this.bridge.sendCmdToProfile(profileId, 'sessionDisconnect', { sessionId, closeTabIds }, 5000).catch(() => {});

      // Kill Chromium if no other sessions are using this profile.
      // User-owned browsers (launched via `supersurf profiles open`) are
      // never killed by session lifecycle — the human closes them.
      // Daemon-owned browsers are killed unless keepBrowserOnSessionEnd is true.
      const remaining = this.sessions.getSessionsForProfile(profileId);
      if (remaining.length === 0) {
        const pid = this.profileRegistry.getRunningPid(profileId);
        const extConn = this.bridge.matchmaker.getConnectionForProfile(profileId);
        const throwaway = this.profileRegistry.isThrowaway(profileId);
        const keep = !throwaway && shouldKeepBrowserOnSessionEnd(extConn);
        if (
          pid &&
          !this.profileRegistry.isUserOwned(profileId) &&
          !keep
        ) {
          debugLog(`Last session for profile "${profileId}" disconnected — killing Chromium (pid ${pid})`);
          try {
            stopProcess(pid, { tree: true });
            appendPidLog({ action: 'kill', profile: profileId, pid, ts: new Date().toISOString() });
          } catch {}
          this.profileRegistry.clearRunningPid(profileId);
        } else if (pid && keep) {
          debugLog(`Last session for profile "${profileId}" disconnected — keeping Chromium (pid ${pid})`);
        }
        if (throwaway) this.removeThrowaway(profileId, pid);
      }
    } else {
      this.bridge.sendCmd('sessionDisconnect', { sessionId, closeTabIds }, 5000).catch(() => {});
    }

    if (this.onSessionCountChange) {
      this.onSessionCountChange(this.sessions.count);
    }
  }

  /** Route a JSON-RPC 2.0 request — experiment methods are handled directly, everything else goes to the scheduler. */
  async request(sessionId: string, sink: SessionSink, msg: any): Promise<void> {
    if (msg?.jsonrpc !== '2.0' || !msg.method || msg.id === undefined) {
      this.send(sink, {
        jsonrpc: '2.0',
        id: msg?.id ?? null,
        error: { code: -32600, message: 'Invalid JSON-RPC 2.0 request' },
      });
      return;
    }

    // After the hand-off commit the successor owns the work: tell the caller to reconnect and re-send.
    if (this.restarting) {
      this.send(sink, {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32001, message: 'Daemon restarting: reconnect and re-send' },
      });
      return;
    }

    // Profile IPC — handle directly, skip scheduler
    if (isProfileMethod(msg.method)) {
      try {
        const result = await this.handleProfileRequest(sessionId, msg.method, msg.params || {});
        this.send(sink, { jsonrpc: '2.0', id: msg.id, result });
      } catch (error: any) {
        this.send(sink, {
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32000, message: error.message || String(error) },
        });
      }
      return;
    }

    // Experiment IPC — handle directly, skip scheduler
    if (isExperimentMethod(msg.method)) {
      try {
        const result = this.handleExperimentRequest(sessionId, msg.method, msg.params || {});
        this.send(sink, { jsonrpc: '2.0', id: msg.id, result });
      } catch (error: any) {
        this.send(sink, {
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32000, message: error.message || String(error) },
        });
      }
      return;
    }

    // E9 row 7: a resumed session's first request waits for its extension (bounded by the grace), then routes either way.
    const until = this.resumeUntil.get(sessionId);
    if (until !== undefined) {
      const remaining = until - Date.now();
      if (remaining > 0) {
        const profileId = this.sessions.getProfileId(sessionId);
        try {
          await (profileId
            ? this.awaitMatchWithDeathWatch(profileId, true, remaining)
            : this.bridge.matchmaker.requestMatch(null, remaining));
        } catch { /* route anyway: the scheduler reports the real error */ }
      }
      this.resumeUntil.delete(sessionId);
    }

    try {
      const result = await this.scheduler.enqueue(
        sessionId,
        msg.method,
        msg.params || {},
        msg.timeout || 30000,
      );
      this.send(sink, { jsonrpc: '2.0', id: msg.id, result });
    } catch (error: any) {
      this.send(sink, {
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32000, message: error.message || String(error) },
      });
    }
  }

  /** Handle an experiment IPC request directly (no scheduler round-trip). */
  private handleExperimentRequest(
    sessionId: string,
    method: string,
    params: Record<string, unknown>,
  ): unknown {
    switch (method) {
      case 'experiments.toggle':
        return {
          success: true,
          experiment: params.experiment,
          enabled: this.experiments.toggle(
            sessionId,
            params.experiment as string,
            params.enabled as boolean,
          ),
        };
      case 'experiments.get':
        return { experiments: this.experiments.getAll(sessionId) };
      case 'experiments.getOne':
        return {
          experiment: params.experiment,
          enabled: this.experiments.isEnabled(sessionId, params.experiment as string),
        };
      default:
        throw new Error(`Unknown experiment method: ${method}`);
    }
  }

  /** Handle a profile IPC request directly (no scheduler round-trip). */
  private async handleProfileRequest(
    sessionId: string,
    method: string,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    switch (method) {
      case 'profiles.create': {
        const name = params.name as string;
        const experiments = params.experiments as Record<string, boolean> | undefined;
        const config = this.profileRegistry.create(name, experiments);
        return { success: true, profile: config };
      }
      case 'profiles.list': {
        const matchmaker = this.bridge.matchmaker;
        const profiles = this.profileRegistry.list().map((p) => ({
          ...p,
          owner: this.profileRegistry.getOwner(p.name),
          connected: !!matchmaker?.getConnectionForProfile(p.name),
        }));
        return { profiles };
      }
      case 'profiles.delete': {
        const name = params.name as string;
        const refuseIfRunning = params.refuseIfRunning as boolean | undefined;
        this.profileRegistry.delete(name, this.sessions, { refuseIfRunning });
        return { success: true };
      }
      case 'profiles.rename': {
        const name = params.name as string;
        const newName = params.newName as string;
        const config = this.profileRegistry.rename(name, newName, this.sessions);
        return { success: true, profile: config };
      }
      case 'profiles.connect': {
        if (params.throwaway === true && params.profile) {
          throw new Error('Pass `profile` or `throwaway`, not both.');
        }
        const throwaway = params.throwaway === true;
        const profile = throwaway ? this.profileRegistry.createThrowaway().name : (params.profile as string);
        if (!profile) throw new Error('Profile name is required');
        if (!this.profileRegistry.exists(profile)) {
          throw new Error(`Profile '${profile}' not found. Use profile_create first.`);
        }
        if (!throwaway && this.profileRegistry.isThrowaway(profile)) {
          throw new Error(`Profile '${profile}' is a throwaway profile. Use \`throwaway: true\` to get one.`);
        }
        try {
          const matchmaker = this.bridge.matchmaker;
          const registry = this.profileRegistry;

          // Spawn Chromium only if it isn't running AND no live extension
          // connection exists for this profile. A CLI-launched (user-owned)
          // browser is unknown to registry.runningPids but present in the
          // matchmaker pool — without the pool check we'd double-spawn onto
          // the same --user-data-dir. Pool check first: it's side-effect-free,
          // whereas registry.isRunning() self-heals (clears the pid) on a dead
          // process, which would erase ownership tracking for a still-pooled
          // (but registry-untracked) user-launched browser.
          const didSpawn = !matchmaker.getConnectionForProfile(profile) && !registry.isRunning(profile);
          if (didSpawn) {
            await this.spawnProfile(profile, 'daemon');
          }

          // Wait for matching extension connection. When this request performed
          // the spawn, watch the Chromium PID and fail within ~1s of its death
          // instead of burning the full match window.
          debugLog(`Waiting for extension match for profile "${profile}"...`);
          const conn = await this.awaitMatchWithDeathWatch(profile, didSpawn, 45000);

          // Mark initialized if first launch succeeded
          if (!registry.isInitialized(profile)) {
            registry.markInitialized(profile);
          }

          // Bind session to profile
          this.sessions.setProfileId(sessionId, profile);
          // close() ran with no profile bound, so nothing else will clean this up: take the catch path.
          if (throwaway && !this.sessions.has(sessionId)) throw new Error('session closed during connect');

          // Apply experiment defaults from profile config
          const config = registry.get(profile);
          if (config?.experiments) {
            const expNames = Object.entries(config.experiments)
              .filter(([, v]) => v)
              .map(([k]) => k);
            if (expNames.length > 0) {
              for (const name of expNames) {
                this.experiments.toggle(sessionId, name, true);
              }
            }
          }

          return {
            success: true,
            profile,
            ...(throwaway ? { throwaway: true } : {}),
            browser: conn.browser,
            buildTimestamp: conn.buildTimestamp,
          };
        } catch (err) {
          // A throwaway profile nobody got bound to would otherwise linger until the next cold start.
          if (throwaway && this.sessions.getSessionsForProfile(profile).length === 0) {
            // A spawned Chromium may still run: stop it, then wait for it before deleting chrome-data.
            const pid = this.profileRegistry.getRunningPid(profile);
            if (pid && !this.profileRegistry.isUserOwned(profile)) {
              try {
                stopProcess(pid, { tree: true });
                appendPidLog({ action: 'kill', profile, pid, ts: new Date().toISOString() });
              } catch {}
            }
            this.removeThrowaway(profile, pid);
          }
          throw err;
        }
      }
      case 'profiles.launch': {
        const profile = params.profile as string;
        if (!profile) throw new Error('Profile name is required');
        if (!this.profileRegistry.exists(profile)) {
          throw new Error(`Profile '${profile}' not found. Use profile_create first.`);
        }
        if (this.profileRegistry.isThrowaway(profile)) {
          throw new Error(`Profile '${profile}' is a throwaway profile and cannot be launched.`);
        }

        const matchmaker = this.bridge.matchmaker;
        const registry = this.profileRegistry;

        // Already running (daemon- or user-owned) or already connected? Report, don't spawn.
        // Pool check first — isRunning() self-heals (clears stale pid+owner) which
        // would mask a live connection if checked second.
        if (matchmaker.getConnectionForProfile(profile) || registry.isRunning(profile)) {
          return { success: true, alreadyRunning: true, owner: registry.getOwner(profile) };
        }

        await this.spawnProfile(profile, 'user');

        // Wait for the extension in the fresh Chromium to announce itself.
        debugLog(`Waiting for extension match for profile "${profile}" (user launch)...`);
        await this.awaitMatchWithDeathWatch(profile, true, 45000);

        if (!registry.isInitialized(profile)) {
          registry.markInitialized(profile);
        }
        return { success: true, alreadyRunning: false, owner: registry.getOwner(profile) ?? 'user' };
      }
      default:
        throw new Error(`Unknown profile method: ${method}`);
    }
  }

  /**
   * Race the matchmaker wait against a liveness watch on the just-spawned
   * Chromium. Only watches when this request performed the spawn — a
   * user-launched browser is not registry-tracked, so watchPid=false skips
   * the watch entirely. The registry self-heals (spawnProfile's exit handler
   * clears the PID), so isRunning() flipping false means the process died.
   * Accepted scope gap: the watch only arms for Chromium this request spawned
   * (watchPid/didSpawn) — an already-running profile that dies mid-match
   * falls back to the full 45s timeout by design.
   */
  private awaitMatchWithDeathWatch(
    profile: string,
    watchPid: boolean,
    timeoutMs: number,
  ): Promise<PooledConnection> {
    const match = this.bridge.matchmaker.requestMatch(profile, timeoutMs);
    if (!watchPid) return match;

    let watcher: NodeJS.Timeout | undefined;
    const death = new Promise<never>((_, reject) => {
      watcher = setInterval(() => {
        if (!this.profileRegistry.isRunning(profile)) {
          reject(new Error(chromiumExitMessage(profile)));
        }
      }, 1000);
    });
    return Promise.race([match, death]).finally(() => {
      if (watcher) clearInterval(watcher);
      // A lost race leaves the pending match queued; its own timeout clears it.
    }) as Promise<PooledConnection>;
  }

  /**
   * Delete a throwaway profile once its browser is gone. Polls because the
   * kill above is a signal, and Chromium may still be writing chrome-data.
   */
  private removeThrowaway(profile: string, pid: number | null = null, waitedMs = 0): void {
    // A user opened this browser; only the human closes it. The next cold-start sweep removes the profile.
    if (this.profileRegistry.isUserOwned(profile)) {
      debugLog(`Throwaway profile "${profile}" is user-owned — left for the cold-start sweep`);
      return;
    }
    if (pid && isProcessAlive(pid) && waitedMs < 10_000) {
      setTimeout(() => this.removeThrowaway(profile, pid, waitedMs + 200), 200).unref();
      return;
    }
    if (pid && isProcessAlive(pid)) {
      try { stopProcess(pid, { force: true, tree: true }); } catch {}
    }
    if (this.sessions.getSessionsForProfile(profile).length > 0) return;
    try {
      this.profileRegistry.delete(profile, this.sessions);
      debugLog(`Throwaway profile "${profile}" deleted`);
    } catch (e) {
      debugLog(`Throwaway profile "${profile}" not deleted: ${(e as Error).message}`);
    }
  }

  /**
   * Spawn Chromium for a profile through the bootstrap queue.
   * owner='daemon': killed when the last session for the profile disconnects.
   * owner='user': survives sessions, daemon shutdown, and the orphan sweep.
   */
  private async spawnProfile(profile: string, owner: 'daemon' | 'user'): Promise<void> {
    const matchmaker = this.bridge.matchmaker;
    const registry = this.profileRegistry;

    // A hand-off successor holds spawns until the old daemon is gone (N1).
    await this.meta.spawnGate;

    // The socket opens before the extension pull ends; wait for it so the
    // check below sees the pull's outcome, not its absence.
    await this.meta.extensionReady;

    // Refuse before entering the bootstrap queue. Launching Chromium with a
    // --load-extension pointing at a directory that was never downloaded
    // produces a browser that starts fine and never connects — i.e. the exact
    // 45s match timeout this check exists to replace.
    if (this.meta.extensionPullError && !isExtensionCached()) {
      throw new Error(
        `SuperSurf could not download the browser extension, so profile '${profile}' cannot ` +
        `start: ${this.meta.extensionPullError}. Check your network connection and restart ` +
        `the daemon with \`${daemonCommand('restart')}\`.`,
      );
    }

    await matchmaker.enqueueBootstrap(async () => {
      if (registry.isRunning(profile)) return; // double-check after queue

      matchmaker.pendingSpawns.add(profile);
      try {
        // Always open the registration URL so the extension re-binds its
        // profile in chrome.storage.local on every spawn. An already-
        // initialized profile whose storage lost `supersurf_profile`
        // (force-kill, rsync'd profile, Chrome corruption) would otherwise
        // hand the daemon a handshake with no profile field, get pooled as
        // unmanaged, and never resolve the pending match.
        const child = spawnChromium(
          profile,
          getExtensionDir(),
          this.meta.port,
          true,
          this.meta.startupOpts ?? {},
        );
        const pid = child.pid!;
        registry.setRunningPid(profile, pid, owner);
        appendPidLog({ action: 'spawn', profile, pid, owner, ts: new Date().toISOString() });

        // Listen for crash/close
        child.on('exit', (code) => {
          debugLog(`Chromium exited for profile "${profile}" (code=${code})`);
          registry.clearRunningPid(profile);
          appendPidLog({ action: 'kill', profile, pid, ts: new Date().toISOString() });
          // A user-owned browser closing may unblock the idle timeout —
          // re-evaluate via the session-count callback.
          if (this.onSessionCountChange) {
            this.onSessionCountChange(this.sessions.count);
          }
        });
      } finally {
        matchmaker.pendingSpawns.delete(profile);
      }
    });
  }

  /** Build a status response from live daemon state. */
  buildStatusResponse(): any {
    const sessions: any[] = [];
    for (const session of this.sessions.values()) {
      sessions.push({
        sessionId: session.sessionId,
        attachedTabId: session.attachedTabId,
        ownedTabCount: session.ownedTabs.size,
        profileId: session.profileId,
      });
    }

    return {
      type: 'daemon_status',
      version: this.meta.version,
      uptimeSeconds: (Date.now() - this.startedAt) / 1000,
      port: this.meta.port,
      extensionConnected: this.bridge.connected,
      extensionBrowser: this.bridge.browser,
      sessions,
      schedulerQueueDepth: this.scheduler.getQueueDepth(),
      pid: process.pid,
      protocol: 1,
      ...(this.handoff?.status() ?? {}),
    };
  }

  /** Find the session id whose sink is the given one.
   *  ponytail: O(n) scan over single-digit sessions. Swap in a
   *  WeakMap<SessionSink, string> if the session count ever grows — no
   *  call-site churn either way. */
  private sinkSessionId(sink: SessionSink): string | null {
    for (const session of this.sessions.values()) {
      if (session.sink === sink) return session.sessionId;
    }
    return null;
  }

  /** Send a message to a sink. Injects `config_drift` and `peers`
   *  into session_ack and JSON-RPC response envelopes: `config_drift` when
   *  the config file has changed since daemon startup, `peers` with the
   *  other live session ids so a caller can tell the truth about who else
   *  is holding the browser. */
  private send(sink: SessionSink, data: any): void {
    const isEnvelope = data && typeof data === 'object'
      && (data.type === 'session_ack' || data.jsonrpc === '2.0');
    if (isEnvelope) {
      if (this.configDrift) data = { ...data, config_drift: true };
      const self = this.sinkSessionId(sink);
      const peers = this.sessions.ids().filter((id) => id !== self);
      data = { ...data, peers };
    }
    sink.send(data);
  }

  /** Gracefully shut down the IPC server. */
  async stop(): Promise<void> {
    this.endParked();
    return new Promise((resolve) => {
      if (!this.server) {
        resolve();
        return;
      }

      // Close all session sockets
      for (const session of this.sessions.values()) {
        session.sink.end();
      }

      // server.close() waits for every connection, and an idle client never
      // leaves: destroy whatever is still open after a short grace period.
      const grace = setTimeout(() => { for (const s of this.sockets) s.destroy(); }, 500);
      this.server.close(() => {
        clearTimeout(grace);
        debugLog('IPC server stopped');
        resolve();
      });
    });
  }
}
