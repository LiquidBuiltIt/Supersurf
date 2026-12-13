/**
 * Type definitions for profile management.
 *
 * @module profiles/types
 */

import type { WebSocket } from 'ws';
import type { ExtensionVersionStatus } from './extension-version';

/** Persisted profile configuration stored in supersurf.json. */
export interface ProfileConfig {
  name: string;
  created: string;
  initialized: boolean;
  experiments?: Record<string, boolean>;
  /** Temporary profile from `connect throwaway`; deleted when its last session ends. */
  throwaway?: boolean;
}

/** Runtime profile entry combining config with process state. */
export interface ProfileEntry {
  name: string;
  config: ProfileConfig;
  pid: number | null;
}

/** A single line in the managed-pids.jsonl crash-recovery log. */
export interface PidLogEntry {
  action: 'spawn' | 'kill';
  profile: string;
  pid: number;
  ts: string;
  /** Who initiated the spawn. Absent on pre-3.2 entries — treated as 'daemon'. */
  owner?: 'daemon' | 'user';
}

/** A WebSocket connection from an extension instance sitting in the matchmaker pool. */
export interface PooledConnection {
  ws: WebSocket;
  profile: string | null;
  browser: string;
  buildTimestamp: string | null;
  pingInterval: ReturnType<typeof setInterval> | null;
  inflight: Map<string, { resolve: (v: unknown) => void; reject: (e: Error) => void }>;
  /**
   * When true, daemon does not kill this Chromium on last MCP session disconnect.
   * Default false (opt-in). Idle / shutdown / orphan paths ignore this flag.
   */
  keepBrowserOnSessionEnd: boolean;
  /** Manifest version reported in the handshake, or null before/without one. */
  version: string | null;
  /**
   * Version check lifecycle. Starts 'pending' because the connection enters the
   * pool before its handshake arrives; the Matchmaker refuses to hand out a
   * 'pending' or 'rejected' connection.
   */
  versionStatus: ExtensionVersionStatus;
  /** User-facing reason for a 'warn' or 'rejected' status. */
  versionError: string | null;
}

/** A version-rejected extension, retained after its socket closes. */
export interface VersionRejection {
  profile: string | null;
  version: string | null;
  message: string;
}

/** An agent waiting for a matching extension connection. */
export interface PendingMatch {
  profile: string | null;
  resolve: (conn: PooledConnection) => void;
  reject: (err: Error) => void;
  timeout: ReturnType<typeof setTimeout>;
  retries: number;
}

/** Check if a JSON-RPC method is a profile IPC message. */
export function isProfileMethod(method: string): boolean {
  return method === 'profiles.create'
    || method === 'profiles.list'
    || method === 'profiles.delete'
    || method === 'profiles.rename'
    || method === 'profiles.connect'
    || method === 'profiles.launch';
}
