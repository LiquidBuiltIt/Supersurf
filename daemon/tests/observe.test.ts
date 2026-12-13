import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { followFile } from '../src/cli-commands';

/** Poll until `cond` holds or 5 s pass. */
async function until(cond: () => boolean): Promise<void> {
  for (let i = 0; i < 250 && !cond(); i++) await new Promise((r) => setTimeout(r, 20));
  expect(cond()).toBe(true);
}

describe('followFile (observe)', () => {
  let dir: string;
  let stop = () => {};
  afterEach(() => { stop(); fs.rmSync(dir, { recursive: true, force: true }); });

  function setup(initial: string) {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-observe-'));
    const file = path.join(dir, 'daemon.log');
    fs.writeFileSync(file, initial);
    const out: string[] = [];
    return { file, out, text: () => out.join('') };
  }

  it('starts with the last 10 lines', () => {
    const { file, out, text } = setup(Array.from({ length: 15 }, (_, i) => `line ${i + 1}\n`).join(''));
    stop = followFile(file, (t) => out.push(t), { interval: 20 });
    expect(text().split('\n').filter(Boolean)).toEqual(Array.from({ length: 10 }, (_, i) => `line ${i + 6}`));
  });

  it('prints lines appended later', async () => {
    const { file, out, text } = setup('one\n');
    stop = followFile(file, (t) => out.push(t), { interval: 20 });
    fs.appendFileSync(file, 'two\nthree\n');
    await until(() => text().includes('three'));
    expect(text()).toBe('one\ntwo\nthree\n');
  });

  it('follows across rotation (rename to .1, new file)', async () => {
    const { file, out, text } = setup('before rotation, a fairly long line\n');
    stop = followFile(file, (t) => out.push(t), { interval: 20 });
    fs.renameSync(file, `${file}.1`);
    fs.writeFileSync(file, 'after\n');
    await until(() => text().includes('after'));
    fs.appendFileSync(file, 'more\n');
    await until(() => text().includes('more'));
    expect(text()).toBe('before rotation, a fairly long line\nafter\nmore\n');
  });

  it('restarts from 0 when the file is truncated', async () => {
    const { file, out, text } = setup('a long first line\n');
    stop = followFile(file, (t) => out.push(t), { interval: 20 });
    fs.writeFileSync(file, 'new\n');
    await until(() => text().endsWith('new\n'));
  });
});
