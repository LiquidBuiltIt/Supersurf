import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { connectEndpoint, listenEndpoint, isEndpointLive, endpointId, sameEndpoint, endpointNode } from '../platform/endpoint';

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-ep-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

describe('endpoint transport', () => {
  it('listenEndpoint binds the file at 0600 and connectEndpoint reaches it', async () => {
    const file = path.join(dir, 's.sock');
    const got: string[] = [];
    const { server, listening } = listenEndpoint(file, (s) => s.on('data', (d) => { got.push(String(d)); s.end(); }));
    expect(await listening).toBeNull();
    expect(fs.statSync(file).mode & 0o777).toBe(0o600);
    const c = connectEndpoint(file);
    c.write('hi');
    await new Promise((r) => c.on('close', r));
    expect(got.join('')).toBe('hi');
    expect(await isEndpointLive(file)).toBe(true);
    await new Promise((r) => server.close(r));
  });

  it('a bind error arrives as the server error event', async () => {
    const file = path.join(dir, 'missing-dir', 's.sock');
    const { server } = listenEndpoint(file, () => {});
    const err = await new Promise<NodeJS.ErrnoException>((r) => server.once('error', r));
    // Some kernels (LSM-confined hosts) report EACCES for a missing parent dir; plain net.Server does the same.
    expect(['ENOENT', 'EACCES']).toContain(err.code);
  });

  it('connectEndpoint reports a missing endpoint as an error event, not a throw', async () => {
    const c = connectEndpoint(path.join(dir, 'none.sock'));
    const err = await new Promise<NodeJS.ErrnoException>((r) => c.once('error', r));
    expect(err.code).toBe('ENOENT');
  });

  it('isEndpointLive is false with nothing listening', async () => {
    expect(await isEndpointLive(path.join(dir, 'none.sock'))).toBe(false);
  });
});

describe('endpoint identity', () => {
  it('names one file the same way twice and two files differently', () => {
    const a = path.join(dir, 'a'); const b = path.join(dir, 'b');
    fs.writeFileSync(a, ''); fs.writeFileSync(b, '');
    const id = endpointId(a);
    expect(typeof id.node).toBe('string');
    expect(endpointNode(a)).toBe(id.node);
    expect(sameEndpoint(id, endpointId(a))).toBe(true);
    expect(sameEndpoint(id, endpointId(b))).toBe(false);
  });

  it('a ctime change breaks sameness (inode reuse guard)', async () => {
    const a = path.join(dir, 'a');
    fs.writeFileSync(a, '');
    const id = endpointId(a);
    await new Promise((r) => setTimeout(r, 20));
    fs.chmodSync(a, 0o600);
    expect(endpointId(a).node).toBe(id.node);
    expect(sameEndpoint(id, endpointId(a))).toBe(false);
  });

  it('endpointNode is null and endpointId throws for a missing file', () => {
    expect(endpointNode(path.join(dir, 'none'))).toBeNull();
    expect(() => endpointId(path.join(dir, 'none'))).toThrow(/ENOENT/);
  });
});
