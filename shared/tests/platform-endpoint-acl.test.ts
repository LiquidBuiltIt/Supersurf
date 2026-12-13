import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { listenTcpEndpoint } from '../platform/endpoint';

// The token file relies on the inherited ACL of the user profile (Windows ignores mode 0600).
describe.skipIf(process.platform !== 'win32')('token file ACL (Windows)', () => {
  it('os.tmpdir() is inside USERPROFILE, so a throwaway home inherits the profile ACL (F7)', () => {
    // realpath.native expands 8.3 short names (RUNNER~1) that os.tmpdir() returns on hosted runners.
    const real = (p: string) => fs.realpathSync.native(p).toLowerCase();
    const profile = real(process.env.USERPROFILE ?? os.homedir());
    const tmp = real(os.tmpdir());
    expect(tmp.startsWith(profile + path.sep), `F7: tmpdir ${tmp} is not inside USERPROFILE ${profile}; a throwaway home would not inherit the profile ACL`).toBe(true);
  });

  it('the endpoint file grants the current user and no broad group', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ss-acl-'));
    const file = path.join(dir, 'daemon.sock');
    const { server, listening } = listenTcpEndpoint(file, () => {});
    try {
      expect(await listening).toBeNull();
      const out = execFileSync('icacls', [file], { encoding: 'utf8' });
      expect(out).not.toMatch(/Everyone|BUILTIN\\Users|Authenticated Users/i);
      expect(out.toLowerCase()).toContain((process.env.USERNAME ?? os.userInfo().username).toLowerCase());
    } finally {
      server.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
