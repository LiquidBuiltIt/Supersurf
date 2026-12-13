/**
 * The daemon endpoint: how a client reaches the daemon and how the daemon listens. POSIX: a Unix
 * socket file at 0600. Windows (BACKLOG #107): TCP loopback plus a token file; `daemon.sock` holds
 * `{port, token, pid}` and is written only after `listen` succeeds, so "the file exists" keeps its POSIX meaning.
 *
 * @module platform/endpoint
 */
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import { replaceFile } from './fs';

/** Connect to the endpoint at `file`. Never throws: a failure arrives as the socket's 'error' event. */
export function connectEndpoint(file: string): net.Socket {
  if (process.platform === 'win32') return connectTcpEndpoint(file);
  return net.createConnection(file);
}

/**
 * Listen on `file`. `listening` resolves once bound and chmod'ed to 0600, with the chmod error or null.
 * A bind error is the server's 'error' event (the caller attaches its listener right after this returns).
 */
export function listenEndpoint(file: string, onConnection: (socket: net.Socket) => void): { server: net.Server; listening: Promise<Error | null> } {
  if (process.platform === 'win32') return listenTcpEndpoint(file, onConnection);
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
  if (process.platform === 'win32') return isTcpEndpointLive(file);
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
  if (process.platform === 'win32') return tcpEndpointId(file);
  const { ino, ctimeMs } = fs.lstatSync(file);
  return { node: String(ino), ctimeMs };
}

export function sameEndpoint(a: EndpointId, b: EndpointId): boolean {
  return a.node === b.node && a.ctimeMs === b.ctimeMs;
}

/** Node part only (stat, follows links), or null when `file` is missing. */
export function endpointNode(file: string): string | null {
  if (process.platform === 'win32') return tcpEndpointNode(file);
  try { return String(fs.statSync(file).ino); } catch { return null; }
}

// ---- TCP loopback plus token (the Windows body; runs on any OS so Linux CI tests it for real) ----

/** What the endpoint file holds on Windows. */
export interface EndpointFile { port: number; token: string; pid: number }

const AUTH_LINE_MAX = 256;
const AUTH_TIMEOUT_MS = 5000;

/** The parsed endpoint file, or null when it is missing or malformed. */
export function readEndpointFile(file: string): EndpointFile | null {
  try {
    const o = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!Number.isInteger(o?.port) || o.port < 1 || o.port > 65535) return null;
    if (typeof o.token !== 'string' || !/^[0-9a-f]{64}$/.test(o.token)) return null;
    if (!Number.isInteger(o.pid) || o.pid < 1) return null;
    return { port: o.port, token: o.token, pid: o.pid };
  } catch { return null; }
}

/** First line must be `{"type":"endpoint_auth","token":<hex>}`; nothing is written back, so the protocol after it is the POSIX one. */
function authenticate(socket: net.Socket, want: Buffer, onConnection: (s: net.Socket) => void): void {
  let buf = Buffer.alloc(0);
  const onError = () => {};
  const timer = setTimeout(() => socket.destroy(), AUTH_TIMEOUT_MS);
  const cleanup = () => { clearTimeout(timer); socket.off('data', onData); socket.off('error', onError); socket.off('close', cleanup); };
  const fail = () => { cleanup(); socket.destroy(); };
  function onData(d: Buffer): void {
    buf = Buffer.concat([buf, d]);
    const nl = buf.indexOf(10);
    if (nl < 0 || nl > AUTH_LINE_MAX) { if (buf.length > AUTH_LINE_MAX) fail(); return; }
    let got: Buffer;
    try {
      const m = JSON.parse(buf.subarray(0, nl).toString('utf8'));
      if (m?.type !== 'endpoint_auth' || typeof m.token !== 'string') return fail();
      got = Buffer.from(m.token);
    } catch { return fail(); }
    if (got.length !== want.length || !crypto.timingSafeEqual(got, want)) return fail();
    cleanup();
    const rest = buf.subarray(nl + 1);
    if (rest.length) socket.unshift(rest);
    onConnection(socket);
  }
  socket.on('data', onData);
  socket.on('error', onError);
  socket.on('close', cleanup);
}

/** Listen on 127.0.0.1 (port 0) and publish `{port, token, pid}` at `file` once bound. `listening` resolves with the write error or null. */
export function listenTcpEndpoint(file: string, onConnection: (socket: net.Socket) => void): { server: net.Server; listening: Promise<Error | null> } {
  const token = crypto.randomBytes(32).toString('hex');
  const want = Buffer.from(token);
  const server = net.createServer((socket) => authenticate(socket, want, onConnection));
  const listening = new Promise<Error | null>((resolve) => {
    server.listen({ host: '127.0.0.1', port: 0 }, () => {
      const tmp = `${file}.tmp-${process.pid}`;
      try {
        const { port } = server.address() as net.AddressInfo;
        fs.writeFileSync(tmp, JSON.stringify({ port, token, pid: process.pid }), { flag: 'wx', mode: 0o600 });
        replaceFile(tmp, file);
        resolve(null);
      } catch (err) {
        try { fs.unlinkSync(tmp); } catch { /* nothing to clean */ }
        // No endpoint file means no client can reach this server: fail the start like a bind error, not like a chmod error.
        server.close();
        if (server.listenerCount('error')) server.emit('error', err);
        resolve(err as Error);
      }
    });
  });
  return { server, listening };
}

/** Connect and write the auth line at once (Node queues it ahead of any caller write). Never throws: a missing file is an 'error' event with code ENOENT. */
export function connectTcpEndpoint(file: string): net.Socket {
  const info = readEndpointFile(file);
  if (!info) {
    const s = new net.Socket();
    process.nextTick(() => s.destroy(Object.assign(new Error(`ENOENT: no endpoint file ${file}`), { code: 'ENOENT' })));
    return s;
  }
  const s = net.createConnection({ host: '127.0.0.1', port: info.port });
  s.write(JSON.stringify({ type: 'endpoint_auth', token: info.token }) + '\n');
  return s;
}

/**
 * Live = the file's pid is alive and the port answers `daemon_status`. A dead pid is false at once (a closed
 * loopback port can take seconds to refuse on Windows). No answer in 1 s counts as live, as on POSIX.
 */
export function isTcpEndpointLive(file: string): Promise<boolean> {
  const info = readEndpointFile(file);
  if (!info) return Promise.resolve(false);
  try { process.kill(info.pid, 0); } catch (e) { if ((e as NodeJS.ErrnoException).code !== 'EPERM') return Promise.resolve(false); }
  return new Promise<boolean>((resolve) => {
    const s = connectTcpEndpoint(file);
    let buf = '';
    const done = (v: boolean) => { s.destroy(); resolve(v); };
    s.write('{"type":"daemon_status"}\n');
    s.on('data', (d) => {
      buf += d;
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      try { done(JSON.parse(buf.slice(0, nl))?.type === 'daemon_status'); } catch { done(false); }
    });
    s.once('error', () => done(false));
    s.once('close', () => done(false));
    s.setTimeout(1000, () => done(true));
  });
}

/** Windows identity: the token names one listen; ctime is unused. Throws ENOENT when the file is unusable, as `lstat` does. */
export function tcpEndpointId(file: string): EndpointId {
  const info = readEndpointFile(file);
  if (!info) throw Object.assign(new Error(`ENOENT: no endpoint file ${file}`), { code: 'ENOENT' });
  return { node: info.token, ctimeMs: 0 };
}

export function tcpEndpointNode(file: string): string | null {
  return readEndpointFile(file)?.token ?? null;
}
