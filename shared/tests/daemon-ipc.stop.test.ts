import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import { sendDaemonStop } from '../daemon-ipc/stop';
import { listenEndpoint } from '../platform/endpoint';

let dir = '';
let server: net.Server | null = null;
afterEach(() => { server?.close(); server = null; if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

async function fake(onLine: (s: net.Socket, line: string) => void): Promise<string> {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-stop-'));
  const sock = path.join(dir, 'daemon.sock');
  const l = listenEndpoint(sock, (s) => s.once('data', (d) => onLine(s, String(d).trim())));
  server = l.server;
  await l.listening;
  return sock;
}

describe('sendDaemonStop', () => {
  it('is true when the daemon acks daemon_stopping, and sends the one stop line', async () => {
    let got = '';
    const sock = await fake((s, line) => { got = line; s.end('{"type":"daemon_stopping"}\n'); });
    expect(await sendDaemonStop(sock)).toBe(true);
    expect(got).toBe('{"type":"daemon_stop"}');
  });

  it('is false on a refusal reply', async () => {
    const sock = await fake((s) => s.end('{"type":"session_reject"}\n'));
    expect(await sendDaemonStop(sock)).toBe(false);
  });

  it('is false when the daemon closes with no reply', async () => {
    const sock = await fake((s) => s.destroy());
    expect(await sendDaemonStop(sock)).toBe(false);
  });

  it('is false when nothing listens', async () => {
    expect(await sendDaemonStop(path.join(os.tmpdir(), 'ss-no-such-endpoint.sock'))).toBe(false);
  });

  it('is false after 3 s with no answer', async () => {
    const sock = await fake(() => {});
    const t = Date.now();
    expect(await sendDaemonStop(sock)).toBe(false);
    expect(Date.now() - t).toBeGreaterThanOrEqual(2900);
  }, 10000);
});
