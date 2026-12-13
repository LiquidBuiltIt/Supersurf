/**
 * Ask the daemon to run its full shutdown over its endpoint. Windows has no graceful signal, so stop callers use this there.
 *
 * @module daemon-ipc/stop
 */
import { connectEndpoint } from '../platform/endpoint';
import { sockPath } from '../daemon-paths';

/** True once the daemon acked `daemon_stopping`; false on error, close or a 3 s timeout. */
export function sendDaemonStop(sock: string = sockPath()): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const s = connectEndpoint(sock);
    let buf = '';
    const done = (v: boolean) => { clearTimeout(timer); s.destroy(); resolve(v); };
    const timer = setTimeout(() => done(false), 3000);
    s.once('connect', () => s.write('{"type":"daemon_stop"}\n'));
    s.on('data', (d) => { buf += d; if (buf.includes('\n')) done(buf.includes('"daemon_stopping"')); });
    s.once('error', () => done(false));
    s.once('close', () => done(false));
  });
}
