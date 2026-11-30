import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import os from 'os';
import { UsageMetricsLogger, redactParams } from '../src/usage-metrics-logger';

let tempDir: string;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'supersurf-metrics-test-'));
});

afterEach(() => {
  try {
    fs.rmSync(tempDir, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors
  }
});

describe('redactParams', () => {
  it('redacts sensitive fields', () => {
    const result = redactParams({
      selector: '#login',
      value: 'my-password-123',
      password: 'secret',
      token: 'abc-123',
    });

    expect(result.selector).toBe('#login');
    expect(result.value).toBe('[REDACTED]');
    expect(result.password).toBe('[REDACTED]');
    expect(result.token).toBe('[REDACTED]');
  });

  it('redacts case-insensitively', () => {
    const result = redactParams({ Password: 'foo', TOKEN: 'bar' });
    expect(result.Password).toBe('[REDACTED]');
    expect(result.TOKEN).toBe('[REDACTED]');
  });

  it('passes through non-sensitive fields unchanged', () => {
    const result = redactParams({
      selector: 'button.submit',
      action: 'click',
      coordinate: '100,200',
    });

    expect(result.selector).toBe('button.submit');
    expect(result.action).toBe('click');
    expect(result.coordinate).toBe('100,200');
  });

  it('strips data fields entirely', () => {
    const result = redactParams({
      format: 'jpeg',
      data: 'aVeryLongBase64String...',
      quality: 80,
    });

    expect(result.format).toBe('jpeg');
    expect(result.quality).toBe(80);
    expect(result).not.toHaveProperty('data');
  });

  it('handles empty params', () => {
    expect(redactParams({})).toEqual({});
  });
});

describe('UsageMetricsLogger', () => {
  it('writes to metrics-* file path (not audit-*)', () => {
    const logger = new UsageMetricsLogger('test-session', tempDir);
    expect(logger.filePath).toMatch(/metrics-test-session-/);
    expect(logger.filePath).not.toMatch(/audit-/);
  });

  it('creates metrics file in the correct directory', () => {
    const logger = new UsageMetricsLogger('test-session', tempDir);
    const logPath = logger.getPath();

    expect(logPath).toContain(tempDir);
    expect(logPath).toContain('metrics-test-session-');
    expect(logPath).toMatch(/\.ndjson$/);
  });

  it('sanitizes session ID in filename', () => {
    const logger = new UsageMetricsLogger('bad/session:name.here', tempDir);
    const logPath = logger.getPath();

    expect(path.basename(logPath)).not.toContain('/');
    expect(path.basename(logPath)).not.toContain(':');
    expect(logPath).toContain('metrics-bad_session_name_here-');
  });

  it('writes hosted on every line when given, and omits it when not', () => {
    const entry = { session_id: 'h', tool: 'status', params: {}, result: 'ok' as const, duration_ms: 1 };
    const shim = new UsageMetricsLogger('hosted-shim', tempDir, '1.0.0', 'shim');
    shim.write(entry);
    expect(JSON.parse(fs.readFileSync(shim.filePath, 'utf-8').trim()).hosted).toBe('shim');
    const none = new UsageMetricsLogger('hosted-none', tempDir, '1.0.0');
    none.write(entry);
    expect('hosted' in JSON.parse(fs.readFileSync(none.filePath, 'utf-8').trim())).toBe(false);
  });

  it('writes valid JSON lines', () => {
    const logger = new UsageMetricsLogger('json-test', tempDir);

    logger.write({
      session_id: 'json-test',
      tool: 'browser_navigate',
      params: { url: 'https://example.com' },
      result: 'ok',
      duration_ms: 150,
    });

    logger.write({
      session_id: 'json-test',
      tool: 'browser_interact',
      params: { action: 'click', selector: '#btn' },
      result: 'ok',
      url: 'https://example.com',
      duration_ms: 42,
    });

    const content = fs.readFileSync(logger.getPath(), 'utf8');
    const lines = content.trim().split('\n');
    expect(lines).toHaveLength(2);

    for (const line of lines) {
      const parsed = JSON.parse(line);
      expect(parsed).toHaveProperty('ts');
      expect(parsed).toHaveProperty('session_id');
      expect(parsed).toHaveProperty('tool');
      expect(parsed).toHaveProperty('params');
      expect(parsed).toHaveProperty('result');
      expect(parsed).toHaveProperty('duration_ms');
    }
  });

  it('includes ISO timestamp', () => {
    const logger = new UsageMetricsLogger('ts-test', tempDir);

    logger.write({
      session_id: 'ts-test',
      tool: 'browser_snapshot',
      params: {},
      result: 'ok',
      duration_ms: 10,
    });

    const content = fs.readFileSync(logger.getPath(), 'utf8');
    const entry = JSON.parse(content.trim());
    expect(entry.ts).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/);
  });

  it('logs error result with error message', () => {
    const logger = new UsageMetricsLogger('error-test', tempDir);

    logger.write({
      session_id: 'error-test',
      tool: 'browser_evaluate',
      params: { expression: 'bad()' },
      result: 'error',
      error: 'ReferenceError: bad is not defined',
      duration_ms: 5,
    });

    const content = fs.readFileSync(logger.getPath(), 'utf8');
    const entry = JSON.parse(content.trim());
    expect(entry.result).toBe('error');
    expect(entry.error).toBe('ReferenceError: bad is not defined');
  });

  it('redacts sensitive fields in written entries', () => {
    const logger = new UsageMetricsLogger('redact-test', tempDir);

    logger.write({
      session_id: 'redact-test',
      tool: 'secure_fill',
      params: { selector: '#password', value: 'super-secret-123' },
      result: 'ok',
      duration_ms: 200,
    });

    const content = fs.readFileSync(logger.getPath(), 'utf8');
    const entry = JSON.parse(content.trim());
    expect(entry.params.selector).toBe('#password');
    expect(entry.params.value).toBe('[REDACTED]');
    expect(content).not.toContain('super-secret-123');
  });

  it('strips data fields from written entries', () => {
    const logger = new UsageMetricsLogger('strip-test', tempDir);

    logger.write({
      session_id: 'strip-test',
      tool: 'browser_take_screenshot',
      params: { format: 'jpeg', data: 'base64blobhere...' },
      result: 'ok',
      duration_ms: 300,
    });

    const content = fs.readFileSync(logger.getPath(), 'utf8');
    const entry = JSON.parse(content.trim());
    expect(entry.params.format).toBe('jpeg');
    expect(entry.params).not.toHaveProperty('data');
  });

  it('includes url when provided', () => {
    const logger = new UsageMetricsLogger('url-test', tempDir);

    logger.write({
      session_id: 'url-test',
      tool: 'browser_interact',
      params: { action: 'click' },
      result: 'ok',
      url: 'https://example.com/page',
      duration_ms: 50,
    });

    const content = fs.readFileSync(logger.getPath(), 'utf8');
    const entry = JSON.parse(content.trim());
    expect(entry.url).toBe('https://example.com/page');
  });

  it('omits url when not provided', () => {
    const logger = new UsageMetricsLogger('no-url-test', tempDir);

    logger.write({
      session_id: 'no-url-test',
      tool: 'browser_snapshot',
      params: {},
      result: 'ok',
      duration_ms: 10,
    });

    const content = fs.readFileSync(logger.getPath(), 'utf8');
    const entry = JSON.parse(content.trim());
    expect(entry.url).toBeUndefined();
  });

  it('includes tip field when provided', () => {
    const logger = new UsageMetricsLogger('test', tempDir);
    logger.write({
      session_id: 'test',
      tool: 'browser_evaluate',
      params: { expression: 'document.querySelector("button").click()' },
      result: 'ok',
      duration_ms: 50,
      tip: 'Tip: use browser_interact instead',
    });

    const lines = fs.readFileSync(logger.getPath(), 'utf8').trim().split('\n');
    const entry = JSON.parse(lines[lines.length - 1]);
    expect(entry.tip).toBe('Tip: use browser_interact instead');
  });

  it('omits tip field when null', () => {
    const logger = new UsageMetricsLogger('test', tempDir);
    logger.write({
      session_id: 'test',
      tool: 'browser_tabs',
      params: { action: 'list' },
      result: 'ok',
      duration_ms: 10,
    });

    const lines = fs.readFileSync(logger.getPath(), 'utf8').trim().split('\n');
    const entry = JSON.parse(lines[lines.length - 1]);
    expect(entry.tip).toBeUndefined();
  });

  it('includes client field when provided', () => {
    const logger = new UsageMetricsLogger('test', tempDir);
    logger.write({
      session_id: 'test',
      tool: 'connect',
      params: { client_id: 'my-session' },
      result: 'ok',
      duration_ms: 500,
      client: { name: 'claude-code', version: '1.0.0' },
    });

    const content = fs.readFileSync(logger.getPath(), 'utf8');
    const entry = JSON.parse(content.trim());
    expect(entry.client).toEqual({ name: 'claude-code', version: '1.0.0' });
  });

  it('includes experiments snapshot when provided', () => {
    const logger = new UsageMetricsLogger('test', tempDir);
    logger.write({
      session_id: 'test',
      tool: 'browser_interact',
      params: { action: 'click' },
      result: 'ok',
      duration_ms: 42,
      experiments: { page_diffing: true, smart_waiting: false, mouse_humanization: true, fingerprinting: false },
    });

    const content = fs.readFileSync(logger.getPath(), 'utf8');
    const entry = JSON.parse(content.trim());
    expect(entry.experiments).toEqual({
      page_diffing: true,
      smart_waiting: false,
      mouse_humanization: true,
      fingerprinting: false,
    });
  });

  it('omits client and experiments when not provided', () => {
    const logger = new UsageMetricsLogger('test', tempDir);
    logger.write({
      session_id: 'test',
      tool: 'browser_snapshot',
      params: {},
      result: 'ok',
      duration_ms: 10,
    });

    const content = fs.readFileSync(logger.getPath(), 'utf8');
    const entry = JSON.parse(content.trim());
    expect(entry.client).toBeUndefined();
    expect(entry.experiments).toBeUndefined();
  });

  it('stamps each entry with the version it was constructed with', () => {
    const logger = new UsageMetricsLogger('version-test', tempDir, '9.9.9');
    logger.write({
      session_id: 'version-test',
      tool: 'browser_navigate',
      params: {},
      result: 'ok',
      duration_ms: 1,
    });
    const entry = JSON.parse(fs.readFileSync(logger.getPath(), 'utf8').trim().split('\n').pop()!);
    expect(entry.version).toBe('9.9.9');
  });
});

describe('UsageMetricsLogger response_bytes', () => {
  const base = { session_id: 's', tool: 't', params: {}, result: 'ok' as const, duration_ms: 1 };
  const last = (l: UsageMetricsLogger) => JSON.parse(fs.readFileSync(l.filePath, 'utf8').trim().split('\n').pop()!);

  it('is the UTF-8 byte length of the JSON response, not the char count', () => {
    const l = new UsageMetricsLogger('b1', tempDir);
    const response = { content: [{ type: 'text', text: 'héllo → 日本' }] };
    l.write(base, response);
    const bytes = Buffer.byteLength(JSON.stringify(response));
    expect(bytes).toBeGreaterThan(JSON.stringify(response).length);
    expect(last(l).response_bytes).toBe(bytes);
  });

  it('counts a data field that params stripping would drop', () => {
    const l = new UsageMetricsLogger('b2', tempDir);
    const response = { content: [{ type: 'image', data: 'A'.repeat(5000) }] };
    l.write(base, response);
    expect(last(l).response_bytes).toBe(Buffer.byteLength(JSON.stringify(response)));
    expect(last(l).response_bytes).toBeGreaterThan(5000);
  });

  it('counts a 2 MiB string exactly without stringifying it a second time', () => {
    const l = new UsageMetricsLogger('b5', tempDir);
    const response = { content: [{ type: 'image', data: 'A'.repeat(2 * 1024 * 1024) }] };
    const expected = Buffer.byteLength(JSON.stringify(response));
    const spy = vi.spyOn(JSON, 'stringify');
    try {
      l.write(base, response);
      const longest = Math.max(0, ...spy.mock.results.map((r) => (typeof r.value === 'string' ? r.value.length : 0)));
      expect(longest).toBeLessThanOrEqual(1 << 20);
    } finally {
      spy.mockRestore();
    }
    expect(last(l).response_bytes).toBe(expected);
  });

  it('is absent when no response is passed', () => {
    const l = new UsageMetricsLogger('b3', tempDir);
    l.write(base);
    expect('response_bytes' in last(l)).toBe(false);
  });

  it('a circular response does not throw and omits the field', () => {
    const l = new UsageMetricsLogger('b4', tempDir);
    const response: any = {};
    response.self = response;
    expect(() => l.write(base, response)).not.toThrow();
    const row = last(l);
    expect(row.tool).toBe('t');
    expect('response_bytes' in row).toBe(false);
  });
});
