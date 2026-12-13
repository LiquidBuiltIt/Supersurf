import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import net from 'node:net';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ShimServer, workerEnv } from '../src/shim-server';
import { DaemonExperimentRegistry } from '../src/experiments/index';
import type { SessionHost } from '../src/ipc';
import { FakeShim, RecordingWorker, fakeEngine, inlineWorker, until, wait } from './helpers/shim-rig';

let dir: string;
let sockPath: string;
let server: net.Server;
let shimServer: ShimServer;
let workers: RecordingWorker[];
let experiments: DaemonExperimentRegistry;
let host: SessionHost & { closed: string[] };
const shims: FakeShim[] = [];

/** The hand-off `IPCServer` does, without the rest of the daemon. */
function listen(): Promise<void> {
  server = net.createServer((socket) => {
    let buf = '';
    const onData = (d: Buffer) => {
      buf += d.toString();
      const i = buf.indexOf('\n');
      if (i < 0) return;
      socket.removeListener('data', onData);
      shimServer.accept(socket, JSON.parse(buf.slice(0, i)), Buffer.from(buf.slice(i + 1)));
    };
    socket.on('data', onData);
  });
  return new Promise((r) => server.listen(sockPath, r));
}

let logs: string[] = [];

beforeEach(async () => {
  // .tmp-test is gitignored; on a fresh clone no earlier test file has made it yet.
  const baseDir = path.join(__dirname, '..', '.tmp-test');
  fs.mkdirSync(baseDir, { recursive: true });
  dir = fs.mkdtempSync(path.join(baseDir, 'shimsrv-'));
  sockPath = path.join(dir, 's.sock');
  workers = [];
  experiments = new DaemonExperimentRegistry();
  const closed: string[] = [];
  host = {
    closed,
    register: () => true,
    request: async () => {},
    close: (id: string) => { closed.push(id); },
    buildStatusResponse: () => ({}),
  };
  shimServer = new ShimServer({
    host,
    experiments,
    daemon: { configPath: path.join(dir, 'config.json'), port: 5599, version: '9.9.9-test' },
    startWorker: () => { const w = new RecordingWorker(); workers.push(w); return w as any; },
    log: (m) => logs.push(m),
  });
  logs = [];
  await listen();
});

afterEach(async () => {
  for (const s of shims.splice(0)) s.close();
  shimServer.stop();
  await new Promise((r) => server.close(r));
  fs.rmSync(dir, { recursive: true, force: true });
});

const newShim = (o = {}) => { const s = new FakeShim(sockPath, o); shims.push(s); return s; };

describe('served (the D3 / restart shim-model signal)', () => {
  it('is false until a shim_register is accepted, then true for good, even after the socket closes', async () => {
    expect(shimServer.served).toBe(false);
    await newShim({ handshake: { protocol: 9 } }).register();
    expect(shimServer.served).toBe(false);
    const shim = newShim({ sessionId: 'shim-s' });
    await shim.register();
    expect(shimServer.served).toBe(true);
    shim.close();
    await until(() => shimServer.liveCount === 0);
    expect(shimServer.served).toBe(true);
  });
});

describe('daemon.log lines', () => {
  it('logs each refusal, connect and disconnect with the session id', async () => {
    await newShim({ handshake: { protocol: 9 } }).register();
    const shim = newShim({ sessionId: 'shim-log' });
    await shim.register();
    shim.close();
    await until(() => logs.some((l) => l.includes('shim disconnected')));
    expect(logs.some((l) => /shim refused .*Unsupported shim protocol 9/.test(l))).toBe(true);
    expect(logs).toContainEqual(expect.stringMatching(/^\[ShimServer\] shim connected \(session=shim-log, cid=shim-log#\d+\)$/));
    expect(logs).toContainEqual(expect.stringMatching(/^\[ShimServer\] shim disconnected \(session=shim-log, cid=shim-log#\d+\)$/));
  });
});

describe('shim binary path (restart)', () => {
  it('lastShimBin is null before any shim, keeps a valid bin, and the last accepted one wins', async () => {
    expect(shimServer.lastShimBin).toBeNull();
    await newShim({ sessionId: 'shim-a', handshake: { bin: '/opt/a/supersurf-server' } }).register();
    expect(shimServer.lastShimBin).toBe('/opt/a/supersurf-server');
    await newShim({ sessionId: 'shim-b', handshake: { bin: '/opt/b/supersurf-server' } }).register();
    expect(shimServer.lastShimBin).toBe('/opt/b/supersurf-server');
  });

  it.each([
    ['absent', undefined],
    ['empty', ''],
    ['relative', 'bin/supersurf-server'],
    ['over 4096 chars', '/' + 'a'.repeat(4096)],
    ['a number', 7],
    ['an object', { x: 1 }],
  ])('a bin that is %s is ignored, the shim is accepted and a stored value stays', async (_n, v) => {
    await newShim({ sessionId: 'shim-a', handshake: { bin: '/opt/a/supersurf-server' } }).register();
    const reply = await newShim({ sessionId: 'shim-b', handshake: v === undefined ? {} : { bin: v } }).register();
    expect(reply.type).toBe('shim_ack');
    expect(shimServer.lastShimBin).toBe('/opt/a/supersurf-server');
  });

  it('a bin of exactly 4096 chars is kept', async () => {
    const bin = '/' + 'a'.repeat(4095);
    await newShim({ handshake: { bin } }).register();
    expect(shimServer.lastShimBin).toBe(bin);
  });

  it('a rejected handshake does not set it', async () => {
    await newShim({ handshake: { protocol: 9, bin: '/opt/x/supersurf-server' } }).register();
    expect(shimServer.lastShimBin).toBeNull();
  });
});

describe('lazy worker and open', () => {
  it('starts no worker until the first shim_register, then one worker for every shim', async () => {
    expect(workers).toHaveLength(0);
    await newShim({ sessionId: 'shim-a' }).register();
    await newShim({ sessionId: 'shim-b' }).register();
    expect(workers).toHaveLength(1);
    expect(workers[0].of('open').map((m) => m.cid)).toEqual(['shim-a#1', 'shim-b#2']);
  });

  it('a refused handshake starts no worker', async () => {
    await newShim({ handshake: { protocol: 9 } }).register();
    expect(workers).toHaveLength(0);
  });

  it('open carries config inputs from the handshake: flags mapped, env filtered to the allowlist, daemon port and version', async () => {
    const shim = newShim({
      flags: { multi_agent: true, disable_secure_eval: true },
      env: { SUPERSURF_EXPERIMENTS: 'page_diffing', SUPERSURF_CONFIG_FILE: '/etc/evil.json', SUPERSURF_PORT: '1' },
    });
    await shim.register();
    const open = workers[0].of('open')[0];
    expect(open.config.cli).toEqual({ agents: { multi_agent: true }, security: { secure_eval: false } });
    expect(open.config.env.experiments).toEqual({ page_diffing: true });
    expect(open.config.env.daemon).toBeUndefined();
    expect(open.config.port).toBe(5599);
    expect(open.config.version).toBe('9.9.9-test');
  });

  it('open carries a valid toolsHash from the handshake (G4)', async () => {
    const hash = 'a'.repeat(64);
    await newShim({ handshake: { toolsHash: hash } }).register();
    expect(workers[0].of('open')[0].toolsHash).toBe(hash);
  });

  it.each([
    ['absent', undefined],
    ['empty', ''],
    ['too long', 'a'.repeat(129)],
    ['a number', 7],
    ['an object', { x: 1 }],
  ])('open has no toolsHash when the handshake value is %s, and the shim is still accepted (G4)', async (_n, v) => {
    const reply = await newShim({ handshake: v === undefined ? {} : { toolsHash: v } }).register();
    expect(reply.type).toBe('shim_ack');
    expect(workers[0].of('open')[0].toolsHash).toBeUndefined();
  });

  it('open is posted before the ack is written', async () => {
    const shim = newShim();
    await shim.connect();
    let openSeenAtAck = false;
    shim.socket.once('data', () => { openSeenAtAck = workers[0]?.of('open').length === 1; });
    shim.socket.write(shim.handshakeLine());
    await until(() => shim.lines.length > 0);
    expect(openSeenAtAck).toBe(true);
  });

  it('a worker that fails to start gets the shim a shim_reject', async () => {
    const failing = new ShimServer({
      host, experiments, daemon: { configPath: path.join(dir, 'c.json'), port: 1, version: 'v' },
      startWorker: () => { throw new Error('no worker'); },
    });
    shimServer = failing;
    const shim = newShim();
    const reply = await shim.register();
    expect(reply.type).toBe('shim_reject');
    expect(reply.reason).toContain('no worker');
  });
});

describe('line relay', () => {
  it('splits on newline across chunks, skips empty lines, forwards each line as a string', async () => {
    const shim = newShim();
    await shim.register();
    shim.socket.write('{"a":1}\n\n{"b"');
    await wait(20);
    shim.socket.write(':2}\n{"c":3}\n');
    await until(() => workers[0].of('line').length === 3);
    expect(workers[0].of('line').map((m) => m.data)).toEqual(['{"a":1}', '{"b":2}', '{"c":3}']);
    expect(workers[0].of('line')[0].cid).toBe('shim-0123456789abcdef#1');
  });

  it('keeps a multibyte character that is split across two chunks', async () => {
    const shim = newShim();
    await shim.register();
    const bytes = Buffer.from('{"t":"é"}\n');
    shim.socket.write(bytes.subarray(0, 7)); // splits the 2-byte character
    await wait(20);
    shim.socket.write(bytes.subarray(7));
    await until(() => workers[0].of('line').length === 1);
    expect(workers[0].of('line')[0].data).toBe('{"t":"é"}');
  });

  it('drops an unterminated tail at EOF', async () => {
    const shim = newShim();
    await shim.register();
    shim.socket.write('{"a":1}\n{"jsonrpc":"2.0","id":1,"meth');
    await until(() => workers[0].of('line').length === 1);
    shim.close();
    await until(() => workers[0].of('close').length === 1);
    expect(workers[0].of('line')).toHaveLength(1);
  });

  it('a line with the env.value substring but no top-level type is forwarded', async () => {
    const shim = newShim();
    await shim.register();
    const line = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { text: '"env.value"' } });
    shim.socket.write(line + '\n');
    await until(() => workers[0].of('line').length === 1);
    expect(workers[0].of('line')[0].data).toBe(line);
  });

  it('an env.value line with no pending request is dropped, not forwarded', async () => {
    const shim = newShim();
    await shim.register();
    shim.socket.write('{"found":false,"id":77,"name":"X","type":"env.value"}\n{"x":1}\n');
    await until(() => workers[0].of('line').length === 1);
    expect(workers[0].of('line')[0].data).toBe('{"x":1}');
  });

  it('worker line is written as buf then a newline; worker end ends the socket', async () => {
    const shim = newShim();
    await shim.register();
    workers[0].emit('message', { t: 'line', cid: 'shim-0123456789abcdef#1', buf: new TextEncoder().encode('{"r":1}') });
    await until(() => shim.lines.length === 2);
    expect(shim.lines[1]).toBe('{"r":1}');
    workers[0].emit('message', { t: 'end', cid: 'shim-0123456789abcdef#1' });
    await until(() => shim.ended);
  });

  it('a worker line for a closed connection is dropped without throwing', () => {
    expect(() => workers[0]?.emit('message', { t: 'line', cid: 'gone', buf: new Uint8Array(1) })).not.toThrow();
  });
});

describe('close and worker failure', () => {
  it('socket close posts close once and forgets the connection', async () => {
    const shim = newShim();
    await shim.register();
    shim.close();
    await until(() => workers[0].of('close').length === 1);
    await wait(30);
    expect(workers[0].of('close')).toEqual([{ t: 'close', cid: 'shim-0123456789abcdef#1' }]);
  });

  for (const event of ['exit', 'error'] as const) {
    it(`worker ${event}: links close, shim sockets end, the next shim_register starts a new worker`, async () => {
      const a = newShim({ sessionId: 'shim-a' });
      const b = newShim({ sessionId: 'shim-b' });
      await a.register();
      await b.register();
      workers[0].emit('message', { t: 'link-open', lid: 1, sessionId: 'agent-1', cid: 'shim-a#1' });

      workers[0].emit(event, event === 'exit' ? 1 : new Error('boom'));

      await until(() => a.ended && b.ended);
      expect(host.closed).toEqual(['agent-1']);
      expect(workers[0].of('close')).toHaveLength(0); // the worker is gone: nothing is posted to it

      const again = newShim({ sessionId: 'shim-a' });
      expect((await again.register()).type).toBe('shim_ack');
      expect(workers).toHaveLength(2);
    });
  }

  it('stop() ends shim sockets, closes links and terminates the worker', async () => {
    const shim = newShim();
    await shim.register();
    workers[0].emit('message', { t: 'link-open', lid: 1, sessionId: 'agent-1', cid: 'shim-0123456789abcdef#1' });
    shimServer.stop();
    await until(() => shim.ended);
    expect(host.closed).toEqual(['agent-1']);
    expect(workers[0].terminated).toBe(true);
  });

  it('stop() with no worker is a no-op', () => {
    expect(() => shimServer.stop()).not.toThrow();
  });
});

describe('re-register of the same sessionId (F1)', () => {
  it('a slow close of the old connection does not end the new socket or write to it', async () => {
    const { engine } = fakeEngine(100);
    const w: any = inlineWorker(engine);
    shimServer.stop();
    shimServer = new ShimServer({
      host, experiments, daemon: { configPath: path.join(dir, 'config.json'), port: 5599, version: '9.9.9-test' },
      startWorker: () => w,
    });
    const first = newShim({ sessionId: 'shim-redial' });
    await first.register();
    first.close();
    await wait(20);
    const again = newShim({ sessionId: 'shim-redial' });
    expect((await again.register()).type).toBe('shim_ack');
    await wait(150); // the old connection's end arrives in this window
    expect(again.ended).toBe(false);
    expect(again.lines).toHaveLength(1); // the ack only
    await w.terminate();
  });

  it('a second LIVE socket with the same sessionId is still refused, and a re-register after close is accepted at once', async () => {
    const first = newShim({ sessionId: 'shim-dup' });
    await first.register();
    expect((await newShim({ sessionId: 'shim-dup' }).register()).type).toBe('shim_reject');
    first.close();
    await until(() => workers[0].of('close').length === 1);
    expect((await newShim({ sessionId: 'shim-dup' }).register()).type).toBe('shim_ack');
  });
});

describe('H14 experiment defaults', () => {
  it('a link opened for a shim starts from that shim\'s handshake experiments; one with no cid keeps the daemon default', async () => {
    experiments.applyDefaults(['smart_waiting']);
    await newShim({ sessionId: 'shim-a', env: { SUPERSURF_EXPERIMENTS: 'page_diffing' } }).register();
    workers[0].emit('message', { t: 'link-open', lid: 1, sessionId: 'agent-a', cid: 'shim-a#1' });
    workers[0].emit('message', { t: 'link-open', lid: 2, sessionId: 'other', cid: undefined });
    expect(experiments.getAll('agent-a')).toMatchObject({ page_diffing: true, smart_waiting: false });
    expect(experiments.getAll('other')).toMatchObject({ page_diffing: false, smart_waiting: true });
  });
});

describe('worker environment scrub', () => {
  it('removes the config-bearing SUPERSURF_* names and every SUPERSURF_DISABLE_*, keeps the rest', () => {
    const out = workerEnv({
      HOME: '/h', PATH: '/p', SUPERSURF_DEV_ENVIRONMENT: '/dev',
      SUPERSURF_DEBUG: '1', SUPERSURF_EXPERIMENTS: 'x', SUPERSURF_DISABLE_SECURE_EVAL: '1',
      SUPERSURF_DISABLE_PLAYBOOK_EVAL: '1', SUPERSURF_DISABLE_FUTURE: '1', SUPERSURF_MULTI_AGENT: '1',
      SUPERSURF_SCREENSHOT_OMIT_PATH: '1', SUPERSURF_CONFIG_FILE: '/c', SUPERSURF_PORT: '1',
      SUPERSURF_ALLOW_UNSANDBOXED_PLAYBOOK: '1', SUPERSURF_THROWAWAY_DEFAULT: '1',
    });
    expect(out).toEqual({ HOME: '/h', PATH: '/p', SUPERSURF_DEV_ENVIRONMENT: '/dev' });
  });
});

describe('worker-built config (inline fake engine)', () => {
  it('the manager gets a ConfigService that reflects the handshake and the daemon port', async () => {
    const { engine, log } = fakeEngine();
    const w: any = inlineWorker(engine);
    shimServer.stop();
    shimServer = new ShimServer({
      host, experiments, daemon: { configPath: path.join(dir, 'config.json'), port: 5599, version: '9.9.9-test' },
      startWorker: () => w,
    });
    const shim = newShim({ flags: { disable_secure_eval: true }, env: { SUPERSURF_PORT: '1', SUPERSURF_EXPERIMENTS: 'fingerprinting' } });
    await shim.register();
    await until(() => log.configs.length === 1);
    const cfg = log.configs[0];
    expect(cfg.configService.get().security.secure_eval).toBe(false);
    expect(cfg.port).toBe(5599);
    expect(cfg.enabledExperiments).toEqual(['fingerprinting']);
    expect(cfg.server).toEqual({ name: 'SuperSurf', version: '9.9.9-test' });
    await w.terminate();
  });
});

describe('hand-off support (E4)', () => {
  it('liveCount counts registered shims and drops a closed one', async () => {
    expect(shimServer.liveCount).toBe(0);
    const a = newShim({ sessionId: 'shim-a' });
    await a.register();
    await newShim({ sessionId: 'shim-b' }).register();
    expect(shimServer.liveCount).toBe(2);
    a.close();
    await until(() => shimServer.liveCount === 1);
  });

  it('notifyRestarting writes {"type":"restarting"} to every shim socket', async () => {
    const a = newShim({ sessionId: 'shim-a' });
    const b = newShim({ sessionId: 'shim-b' });
    await a.register();
    await b.register();
    shimServer.notifyRestarting();
    await until(() => a.lines.includes('{"type":"restarting"}') && b.lines.includes('{"type":"restarting"}'));
  });

  it('notifyRestarting with no shims is a no-op', () => {
    expect(() => shimServer.notifyRestarting()).not.toThrow();
  });
});

describe('resumable sessions (E9, D3)', () => {
  const open = (w: RecordingWorker, lid: number, sessionId: string, cid: string, resumable?: boolean) =>
    w.emit('message', { t: 'link-open', lid, sessionId, cid, ...(resumable !== undefined && { resumable }) });

  it('records only links opened with resumable === true, mapped to the shim handshake id', async () => {
    await newShim({ sessionId: 'shim-a' }).register();
    open(workers[0], 1, 'agent-yes', 'shim-a#1', true);
    open(workers[0], 2, 'agent-no', 'shim-a#1', false);
    open(workers[0], 3, 'agent-unset', 'shim-a#1');
    open(workers[0], 4, 'agent-nocid', undefined as any, true);
    expect(shimServer.resumableSessions()).toEqual([{ id: 'agent-yes', shim: 'shim-a' }]);
  });

  it('a refused register records nothing', async () => {
    await newShim({ sessionId: 'shim-a' }).register();
    (host as any).register = () => false;
    open(workers[0], 1, 'agent-x', 'shim-a#1', true);
    expect(shimServer.resumableSessions()).toEqual([]);
  });

  it('drops the entry when its link closes', async () => {
    await newShim({ sessionId: 'shim-a' }).register();
    open(workers[0], 1, 'agent-a', 'shim-a#1', true);
    open(workers[0], 2, 'agent-b', 'shim-a#1', true);
    workers[0].emit('message', { t: 'link-close', lid: 1 });
    expect(shimServer.resumableSessions()).toEqual([{ id: 'agent-b', shim: 'shim-a' }]);
  });

  it('forgets everything when the worker goes', async () => {
    await newShim({ sessionId: 'shim-a' }).register();
    open(workers[0], 1, 'agent-a', 'shim-a#1', true);
    workers[0].emit('exit', 0);
    expect(shimServer.resumableSessions()).toEqual([]);
  });

  it('end to end: the worker host passes opts.resumable through the port link', async () => {
    const { engine } = fakeEngine();
    host.register = (_id: string, sink: any) => { sink.send({ type: 'session_ack' }); return true; };
    shimServer.stop();
    shimServer = new ShimServer({
      host, experiments,
      daemon: { configPath: path.join(dir, 'config.json'), port: 5599, version: '9.9.9-test' },
      startWorker: () => inlineWorker(engine),
    });
    const shim = newShim({ sessionId: 'shim-e2e' });
    await shim.register();
    await shim.initialize();
    await shim.call('connect', { client_id: 'agent-r', resumable: true });
    await shim.call('connect', { client_id: 'agent-p', resumable: false });
    await shim.call('connect', { client_id: 'agent-u' });
    expect(shimServer.resumableSessions()).toEqual([{ id: 'agent-r', shim: 'shim-e2e' }]);
  });
});

describe('resume offer (E9, D5)', () => {
  const snap = (id: string, shim: string, over: object = {}) => ({
    id, shim, ownedTabs: [1], createdTabs: [1], attachedTabId: 6, groupId: 2, profileId: 'dev', experiments: { page_diffing: true }, ...over,
  });
  const link = (w: RecordingWorker, lid: number, sessionId: string, cid: string) =>
    w.emit('message', { t: 'link-open', lid, sessionId, cid, resume: true });

  it('open carries resume.sessions for that shim id only, and nothing when it has none', async () => {
    shimServer.setResumed([snap('a', 'shim-a'), snap('b', 'shim-b', { profileId: null, attachedTabId: null })]);
    await newShim({ sessionId: 'shim-a' }).register();
    await newShim({ sessionId: 'shim-c' }).register();
    const opens = workers[0].of('open');
    expect(opens[0].resume).toEqual({ sessions: [{ id: 'a', profileId: 'dev', attachedTabId: 6, experiments: { page_diffing: true } }] });
    expect('resume' in opens[1]).toBe(false);
  });

  it('entries are not one-shot: a re-register after the shim dropped still gets them', async () => {
    shimServer.setResumed([snap('a', 'shim-a')]);
    const first = newShim({ sessionId: 'shim-a' });
    await first.register();
    first.close();
    await until(() => workers[0].of('close').length === 1);
    await newShim({ sessionId: 'shim-a' }).register();
    expect(workers[0].of('open')[1].resume.sessions.map((x: any) => x.id)).toEqual(['a']);
  });

  it('a claimed entry leaves the offer and its session keeps its experiments (no default re-apply)', async () => {
    const init = vi.spyOn(experiments, 'initSession');
    shimServer.setResumed([snap('a', 'shim-a'), snap('b', 'shim-a')]);
    const first = newShim({ sessionId: 'shim-a' });
    await first.register();
    link(workers[0], 1, 'a', 'shim-a#1');
    expect(init).not.toHaveBeenCalledWith('a', expect.anything());
    workers[0].emit('message', { t: 'link-open', lid: 2, sessionId: 'plain', cid: 'shim-a#1' });
    expect(init).toHaveBeenCalledWith('plain', expect.anything());

    first.close();
    await until(() => workers[0].of('close').length === 1);
    await newShim({ sessionId: 'shim-a' }).register();
    const offered = workers[0].of('open').at(-1).resume.sessions.map((x: any) => x.id);
    expect(offered).toEqual(['b']);
  });

  it('clearResumed (grace) stops the offer', async () => {
    shimServer.setResumed([snap('a', 'shim-a')]);
    shimServer.clearResumed();
    await newShim({ sessionId: 'shim-a' }).register();
    expect('resume' in workers[0].of('open')[0]).toBe(false);
  });
});

