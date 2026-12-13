import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { spawnSync } from 'child_process';
import {
  readEndpointFile, listenTcpEndpoint, connectTcpEndpoint, isTcpEndpointLive, tcpEndpointId, tcpEndpointNode,
} from '../platform/endpoint';

let dir: string;
let file: string;
const closers: Array<() => void> = [];
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-ept-')); file = path.join(dir, 'daemon.sock'); });
afterEach(() => { closers.splice(0).forEach((c) => c()); fs.rmSync(dir, { recursive: true, force: true }); });

function listen(onConnection: (s: net.Socket) => void) {
  const l = listenTcpEndpoint(file, onConnection);
  closers.push(() => l.server.close());
  return l;
}
const waitClose = (s: net.Socket) => new Promise<void>((r) => { s.on('error', () => {}); s.on('close', () => r()); });
const later = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('TCP endpoint', () => {
  it('a failed endpoint-file write closes the server and emits the error', async () => {
    file = path.join(dir, 'no-such-dir', 'daemon.sock');
    const l = listenTcpEndpoint(file, () => {});
    const emitted = new Promise<Error>((r) => l.server.on('error', r));
    const err = await l.listening;
    expect(err).toBeInstanceOf(Error);
    expect(await emitted).toBe(err);
    expect(l.server.listening).toBe(false);
  });

  it('listen writes port, token and pid; a line written before connect reaches onConnection', async () => {
    const got: string[] = [];
    const { listening } = listen((s) => { s.on('data', (d) => { got.push(String(d)); s.end(); }); });
    expect(await listening).toBeNull();
    const info = readEndpointFile(file)!;
    expect(info.port).toBeGreaterThan(0);
    expect(info.token).toMatch(/^[0-9a-f]{64}$/);
    expect(info.pid).toBe(process.pid);
    expect(fs.readdirSync(dir)).toEqual(['daemon.sock']);
    const c = connectTcpEndpoint(file);
    c.write('hello\n');
    await waitClose(c);
    expect(got.join('')).toBe('hello\n');
  });

  it('bytes after the auth line in the same packet are not lost', async () => {
    const got: string[] = [];
    const { listening } = listen((s) => { s.on('data', (d) => { got.push(String(d)); s.end(); }); });
    await listening;
    const info = readEndpointFile(file)!;
    const c = net.connect(info.port, '127.0.0.1');
    c.write(JSON.stringify({ type: 'endpoint_auth', token: info.token }) + '\n{"a":1}\n');
    await waitClose(c);
    expect(got.join('')).toBe('{"a":1}\n');
  });

  it('a wrong token closes the socket and never reaches onConnection', async () => {
    let called = false;
    const { listening } = listen(() => { called = true; });
    await listening;
    const info = readEndpointFile(file)!;
    const c = net.connect(info.port, '127.0.0.1');
    c.write(JSON.stringify({ type: 'endpoint_auth', token: 'f'.repeat(64) }) + '\n');
    await waitClose(c);
    expect(called).toBe(false);
  });

  it('closes a connection that sends no auth line within 5 s', async () => {
    let called = false;
    const { listening } = listen(() => { called = true; });
    await listening;
    const c = net.connect(readEndpointFile(file)!.port, '127.0.0.1');
    await waitClose(c);
    expect(called).toBe(false);
  }, 10000);

  it('closes a connection whose first line is over 256 bytes', async () => {
    let called = false;
    const { listening } = listen(() => { called = true; });
    await listening;
    const c = net.connect(readEndpointFile(file)!.port, '127.0.0.1');
    c.write('x'.repeat(300));
    await waitClose(c);
    expect(called).toBe(false);
  });

  it('a missing or malformed file gives a socket that errors ENOENT and does not throw', async () => {
    for (const make of [() => {}, () => fs.writeFileSync(file, 'not json')]) {
      make();
      const c = connectTcpEndpoint(file);
      const err = await new Promise<NodeJS.ErrnoException>((r) => c.once('error', r));
      expect(err.code).toBe('ENOENT');
    }
    expect(readEndpointFile(file)).toBeNull();
  });
});

describe('TCP endpoint liveness', () => {
  function stranger(onConn: (s: net.Socket) => void): Promise<number> {
    const srv = net.createServer(onConn);
    closers.push(() => srv.close());
    return new Promise((r) => srv.listen(0, '127.0.0.1', () => r((srv.address() as net.AddressInfo).port)));
  }
  const token = 'a'.repeat(64);

  it('true against a server that answers daemon_status', async () => {
    const { listening } = listen((s) => {
      s.on('data', (d) => { if (String(d).includes('daemon_status')) { s.write('{"type":"daemon_status"}\n'); s.end(); } });
    });
    await listening;
    expect(await isTcpEndpointLive(file)).toBe(true);
  });

  it('false at once when the recorded pid is dead', async () => {
    const child = spawnSync(process.execPath, ['-e', 'process.stdout.write(String(process.pid))']);
    const pid = Number(String(child.stdout));
    const port = await stranger(() => {});
    fs.writeFileSync(file, JSON.stringify({ port, token, pid }));
    const t0 = Date.now();
    expect(await isTcpEndpointLive(file)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(100);
  });

  it('false when a stranger holds the port and closes on data', async () => {
    const port = await stranger((s) => s.on('data', () => s.destroy()));
    fs.writeFileSync(file, JSON.stringify({ port, token, pid: process.pid }));
    expect(await isTcpEndpointLive(file)).toBe(false);
  });

  it('true after about 1 s when the listener never answers', async () => {
    const port = await stranger(() => {});
    fs.writeFileSync(file, JSON.stringify({ port, token, pid: process.pid }));
    const t0 = Date.now();
    expect(await isTcpEndpointLive(file)).toBe(true);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
  });

  it('false for a missing file', async () => {
    expect(await isTcpEndpointLive(file)).toBe(false);
  });

  it.skipIf(process.platform !== 'win32')('F11: time a connect to a closed port (logged, not asserted)', async () => {
    const port = await stranger(() => {});
    const t0 = Date.now();
    await new Promise<void>((r) => {
      const s = net.connect(port + 1, '127.0.0.1');
      s.on('error', () => r()); s.on('connect', () => { s.destroy(); r(); });
    });
    console.log(`F11 closed-port connect failed after ${Date.now() - t0} ms`);
  });
});

describe('TCP endpoint identity', () => {
  it('is the token with ctime 0; two listens differ; missing file is null or throws', async () => {
    const a = listen(() => {});
    await a.listening;
    const idA = tcpEndpointId(file);
    expect(idA).toEqual({ node: readEndpointFile(file)!.token, ctimeMs: 0 });
    expect(tcpEndpointNode(file)).toBe(idA.node);
    a.server.close();
    await later(10);
    await listen(() => {}).listening;
    expect(tcpEndpointId(file).node).not.toBe(idA.node);
    const missing = path.join(dir, 'none');
    expect(tcpEndpointNode(missing)).toBeNull();
    expect(() => tcpEndpointId(missing)).toThrow(/ENOENT/);
  });
});
