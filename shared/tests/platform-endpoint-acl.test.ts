import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { execFileSync } from 'child_process';
import { listenTcpEndpoint } from '../platform/endpoint';

// The token file relies on the inherited ACL of the user profile (Windows ignores mode 0600).
describe.skipIf(process.platform !== 'win32')('token file ACL (Windows)', () => {
  it('os.tmpdir() is inside USERPROFILE, so a throwaway home inherits the profile ACL (F7)', () => {
    const profile = path.resolve(process.env.USERPROFILE ?? os.homedir()).toLowerCase();
    expect(path.resolve(os.tmpdir()).toLowerCase().startsWith(profile + path.sep)).toBe(true);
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
