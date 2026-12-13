import { describe, it, expect } from 'vitest';
import os from 'os';
import path from 'path';
import { sandboxPath } from '../src/tools/lib/sandbox';

describe('sandboxPath', () => {
  const home = os.homedir();

  it('returns absolute paths inside $HOME as-is (normalized)', () => {
    const input = path.join(home, 'x.png');
    expect(sandboxPath(input)).toBe(path.resolve(input));
  });

  it('does not double-prefix an absolute path already under $HOME', () => {
    const input = path.join(home, 'shots', 'a.png');
    const result = sandboxPath(input);
    expect(result).toBe(path.resolve(input));
    expect(result).not.toContain(home + home);
  });

  it('resolves an absolute path exactly equal to $HOME', () => {
    expect(sandboxPath(home)).toBe(home);
  });

  it('throws a clear error for an absolute path outside $HOME', () => {
    expect(() => sandboxPath('/tmp/shot.png')).toThrow(
      'Path must be inside your home directory. Use a relative path (resolved from $HOME) or an absolute path under $HOME.'
    );
  });

  it('does not echo the resolved/rewritten path in the out-of-jail error', () => {
    try {
      sandboxPath('/etc/passwd');
      expect.unreachable('sandboxPath should have thrown');
    } catch (err: any) {
      expect(err.message).not.toContain('/etc/passwd');
      expect(err.message).not.toContain(home);
    }
  });

  it('resolves relative paths against $HOME unchanged from today', () => {
    expect(sandboxPath('Desktop/file.png')).toBe(path.resolve(home, 'Desktop/file.png'));
  });

  it('throws the same clear error for `..` traversal escaping $HOME', () => {
    expect(() => sandboxPath('../../etc/passwd')).toThrow(
      'Path must be inside your home directory. Use a relative path (resolved from $HOME) or an absolute path under $HOME.'
    );
  });

  it('allows `..` traversal that stays within $HOME (symlink-free normalization)', () => {
    const result = sandboxPath(path.join(home, 'a', '..', 'b'));
    expect(result).toBe(path.resolve(home, 'b'));
  });

  describe('injected path implementation', () => {
    const msg = /Path must be inside your home directory/;
    const win = (p: string) => sandboxPath(p, path.win32, 'c:\\users\\a');
    const posix = (p: string) => sandboxPath(p, path.posix, '/home/a');

    it('win32: matches case-insensitively', () => {
      expect(win('C:\\Users\\A\\x')).toBe('C:\\Users\\A\\x');
    });
    it('win32: another drive is outside', () => {
      expect(() => win('D:\\x')).toThrow(msg);
    });
    it('win32: a sibling sharing the prefix is outside', () => {
      expect(() => win('C:\\Users\\AB')).toThrow(msg);
    });
    it('win32: `..` escape is refused', () => {
      expect(() => win('..\\..\\Windows')).toThrow(msg);
    });
    it('win32: home itself is inside', () => {
      expect(win('c:\\users\\a')).toBe('c:\\users\\a');
    });
    it('win32: a relative path resolves under home', () => {
      expect(win('Desktop\\f.png')).toBe('c:\\users\\a\\Desktop\\f.png');
    });
    it('posix: a sibling sharing the prefix is outside', () => {
      expect(() => posix('/home/a2')).toThrow(msg);
    });
    it('posix: case differences stay outside', () => {
      expect(() => posix('/HOME/a/x')).toThrow(msg);
    });
    it('posix: `..` and absolute escapes are refused', () => {
      expect(() => posix('../b')).toThrow(msg);
      expect(() => posix('/etc/passwd')).toThrow(msg);
    });
    it('posix: home and a name starting with dots are inside', () => {
      expect(posix('/home/a')).toBe('/home/a');
      expect(posix('..foo')).toBe('/home/a/..foo');
    });
  });
});
