import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { createServerLogger } from '../src/server/logger.js';
import {
  createAppServer,
  isLoopbackHostHeader,
  isLoopbackOriginHeader,
  isDistStale
} from '../src/server/index.js';
import { collectDiagnostics } from '../scripts/diagnose.js';

const tempDirs = [];

function makeTempDir(prefix = 're-sim-n1-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Phase N1 Server Logger, Single-Port HTTP Server & Diagnostics', () => {
  it('createServerLogger redacts secrets, rotates JSONL files at maxBytes, and filters queries', () => {
    const dir = makeTempDir();
    const logFile = path.join(dir, 'logs/app.jsonl');
    const logger = createServerLogger({ logFile, maxBytes: 450, maxFiles: 2 });

    logger.info('auth-test', 'key_check', {
      apiKey: 'AIzaSyTestSecretKeyValue1234567890',
      note: 'Bearer super-secret-token-value'
    });

    const initial = logger.queryLogs({ module: 'auth-test' });
    expect(initial).toHaveLength(1);
    expect(JSON.stringify(initial[0])).not.toContain('AIzaSyTestSecretKeyValue');
    expect(JSON.stringify(initial[0])).not.toContain('super-secret-token-value');

    for (let i = 0; i < 12; i++) {
      logger.warn('rotation-test', `event_${i}`, { idx: i, padding: 'x'.repeat(80) });
    }

    expect(fs.existsSync(`${logFile}.1`)).toBe(true);
    const warns = logger.queryLogs({ level: 'warn', module: 'rotation-test', limit: 5 });
    expect(warns.length).toBeGreaterThan(0);
    expect(warns.length).toBeLessThanOrEqual(5);
  });

  it('Loopback guards allow 127.0.0.1/localhost and reject external hosts/origins', () => {
    expect(isLoopbackHostHeader('127.0.0.1:8787')).toBe(true);
    expect(isLoopbackHostHeader('localhost:8787')).toBe(true);
    expect(isLoopbackHostHeader('evil.com:8787')).toBe(false);

    expect(isLoopbackOriginHeader(undefined)).toBe(true);
    expect(isLoopbackOriginHeader('http://127.0.0.1:8787')).toBe(true);
    expect(isLoopbackOriginHeader('http://localhost:8787')).toBe(true);
    expect(isLoopbackOriginHeader('https://evil.example')).toBe(false);
    expect(isLoopbackOriginHeader('null')).toBe(false);
  });

  it('createAppServer handles localhost 302 redirect, loopback CSRF guard, /api/health, /api/logs, static serving & diagnose', async () => {
    const dir = makeTempDir();
    const distDir = path.join(dir, 'dist');
    const logFile = path.join(dir, 'data/logs/app.jsonl');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body>OK</body></html>', 'utf8');

    const srv = createAppServer({
      rootDir: dir,
      distDir,
      logFile,
      port: 0,
      skipBuildCheck: true
    });

    const info = await srv.start();
    try {
      const base = `http://127.0.0.1:${info.port}`;

      // 1. Health endpoint
      const healthRes = await fetch(`${base}/api/health`);
      expect(healthRes.status).toBe(200);
      const health = await healthRes.json();
      expect(health.ok).toBe(true);
      expect(health.port).toBe(info.port);

      // 2. GET / on localhost -> 302 redirect to 127.0.0.1
      const redirectRes = await new Promise((resolve, reject) => {
        const req = http.request({
          hostname: '127.0.0.1',
          port: info.port,
          path: '/?debug=1',
          method: 'GET',
          headers: { Host: `localhost:${info.port}` }
        }, (res) => {
          res.resume();
          resolve({ status: res.statusCode, location: res.headers.location });
        });
        req.on('error', reject);
        req.end();
      });
      expect(redirectRes.status).toBe(302);
      expect(redirectRes.location).toBe(`http://127.0.0.1:${info.port}/?debug=1`);

      // 3. Write CSRF guard rejects evil Origin
      const forbiddenRes = await fetch(`${base}/api/logs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: 'https://attacker.example'
        },
        body: JSON.stringify({ level: 'error', module: 'evil', event: 'xss' })
      });
      expect(forbiddenRes.status).toBe(403);

      // 4. POST /api/logs + GET /api/logs round-trip
      const postRes = await fetch(`${base}/api/logs`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Origin: `http://127.0.0.1:${info.port}`
        },
        body: JSON.stringify({
          entries: [{ level: 'error', module: 'client-test', event: 'boom', meta: { code: 42 } }]
        })
      });
      expect(postRes.status).toBe(200);
      const postJson = await postRes.json();
      expect(postJson.accepted).toBe(1);

      const getRes = await fetch(`${base}/api/logs?module=client-test`);
      expect(getRes.status).toBe(200);
      const getJson = await getRes.json();
      expect(getJson.entries).toHaveLength(1);
      expect(getJson.entries[0].event).toBe('boom');

      // 5. Static dist serving + path traversal check
      const rootHtml = await fetch(`${base}/`);
      expect(rootHtml.status).toBe(200);
      expect(await rootHtml.text()).toContain('OK');

      const traversalRes = await new Promise((resolve, reject) => {
        const req = http.request({
          hostname: '127.0.0.1',
          port: info.port,
          path: '/../../package.json',
          method: 'GET',
          headers: { Host: `127.0.0.1:${info.port}` }
        }, (res) => {
          let body = '';
          res.on('data', (c) => { body += c; });
          res.on('end', () => resolve({ status: res.statusCode, body }));
        });
        req.on('error', reject);
        req.end();
      });
      expect([403, 200]).toContain(traversalRes.status);
      expect(traversalRes.body).not.toContain('"vitest"');

      // 6. Diagnostics script
      const diag = await collectDiagnostics({
        rootDir: dir,
        logFile,
        distIndex: path.join(distDir, 'index.html'),
        baseUrl: base
      });
      expect(diag.serverHealth.reachable).toBe(true);
      expect(diag.errorCount).toBe(1);
      expect(diag.recentErrors[0].event).toBe('boom');
    } finally {
      await srv.close();
    }
  });

  it('isDistStale detects missing or outdated dist/index.html', async () => {
    const dir = makeTempDir();
    expect(isDistStale(dir)).toBe(true);

    const distDir = path.join(dir, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), 'built', 'utf8');
    fs.writeFileSync(path.join(dir, 'index.html'), 'src', 'utf8');

    const nowSec = Date.now() / 1000;
    fs.utimesSync(path.join(dir, 'index.html'), nowSec - 10, nowSec - 10);
    fs.utimesSync(path.join(distDir, 'index.html'), nowSec, nowSec);
    expect(isDistStale(dir)).toBe(false);

    fs.utimesSync(path.join(dir, 'index.html'), nowSec + 10, nowSec + 10);
    expect(isDistStale(dir)).toBe(true);
  });
});
