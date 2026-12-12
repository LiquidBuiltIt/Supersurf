/**
 * The daemon endpoint: how a client reaches the daemon and how the daemon listens. POSIX: a Unix
 * socket file at 0600. The Windows epic (BACKLOG #107) adds TCP loopback plus a token file.
 *
 * @module platform/endpoint
 */
import fs from 'fs';
import net from 'net';

/** Connect to the endpoint at `file`. Never throws: a failure arrives as the socket's 'error' event. */
export function connectEndpoint(file: string): net.Socket {
  return net.createConnection(file);
}

/**
 * Listen on `file`. `listening` resolves once bound and chmod'ed to 0600, with the chmod error or null.
 * A bind error is the server's 'error' event (the caller attaches its listener right after this returns).
 */
export function listenEndpoint(file: string, onConnection: (socket: net.Socket) => void): { server: net.Server; listening: Promise<Error | null> } {
  const server = net.createServer(onConnection);
  const listening = new Promise<Error | null>((resolve) => {
    server.listen(file, () => {
      try { fs.chmodSync(file, 0o600); resolve(null); } catch (err) { resolve(err as Error); }
    });
  });
  return { server, listening };
}

/**
 * True when something accepts a connection on the endpoint `file`. An
 * unresponsive listener (no answer in 1 s) counts as live: callers delete an
 * endpoint only when this is false, so a wrong "live" is harmless and a wrong
 * "dead" cuts a running daemon off.
 */
export function isEndpointLive(file: string): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const s = connectEndpoint(file);
    const done = (v: boolean) => { s.destroy(); resolve(v); };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    s.setTimeout(1000, () => done(true));
  });
}

/** What names one endpoint instance: inode (as a string) plus ctime. A recycled inode alone does not prove sameness. */
export interface EndpointId { node: string; ctimeMs: number }

/** Identity of the endpoint at `file` (lstat). Throws when it is missing. */
export function endpointId(file: string): EndpointId {
  const { ino, ctimeMs } = fs.lstatSync(file);
  return { node: String(ino), ctimeMs };
}

export function sameEndpoint(a: EndpointId, b: EndpointId): boolean {
  return a.node === b.node && a.ctimeMs === b.ctimeMs;
}

/** Node part only (stat, follows links), or null when `file` is missing. */
export function endpointNode(file: string): string | null {
  try { return String(fs.statSync(file).ino); } catch { return null; }
}
