import { describe, it, expect, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { redactString } from '../src/core/app-logger.js';
import { createAppDb } from '../src/server/db.js';
import { parseEnvContent, loadDotEnv } from '../src/server/env-loader.js';
import {
  AI_STUDIO_BASE_URL,
  DEFAULT_GEMINI_MODEL,
  VERTEX_EXPRESS_BASE_URL,
  createGeminiClient,
  createRpmPacer,
  resolveGeminiModel,
  resolveLlmProviderConfig,
  toGeminiResponseSchema
} from '../src/server/gemini-client.js';
import { SSE_HEADERS, attachSseHeartbeat } from '../src/server/sse-utils.js';
import { backupSqliteDb } from '../scripts/backup-db.js';

const tempDirs = [];

function makeTempDir(prefix = 're-sim-gem-') {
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

describe('Gemini API Client, Env Loader, SSE Heartbeat, AQ Redaction & WAL Backup', () => {
  it('redactString masks both AIza and AQ. Google API keys', () => {
    const aqDummy = 'AQ.Ab8RN6SyntheticUnitTestKeyOnly0000012345';
    const aizaDummy = 'AIzaSySyntheticUnitTestKeyOnly0000012345';
    const out = redactString(`aq=${aqDummy} other=${aizaDummy}`);
    expect(out).not.toContain('Ab8RN6SyntheticUnitTestKeyOnly');
    expect(out).not.toContain('SySyntheticUnitTestKeyOnly');
    expect(out).toBe('aq=[REDACTED_API_KEY] other=[REDACTED_API_KEY]');
  });

  it('toGeminiResponseSchema converts ad-single and location-aliases Draft-07 schemas to OpenAPI responseSchema', () => {
    const adSchema = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'src/server/schemas/ad-single.schema.json'), 'utf8')
    );
    const convertedAd = toGeminiResponseSchema(adSchema);
    expect(convertedAd.$schema).toBeUndefined();
    expect(convertedAd.title).toBeUndefined();
    expect(convertedAd.additionalProperties).toBeUndefined();
    expect(convertedAd.type).toBe('OBJECT');
    expect(convertedAd.properties.claimed_extra_sqm).toEqual({
      type: 'NUMBER',
      nullable: true,
      description: adSchema.properties.claimed_extra_sqm.description
    });
    expect(convertedAd.properties.claimed_developer).toEqual({
      type: 'STRING',
      nullable: true,
      description: adSchema.properties.claimed_developer.description
    });
    expect(convertedAd.properties.red_flags).toEqual({
      type: 'ARRAY',
      items: { type: 'STRING' },
      description: adSchema.properties.red_flags.description
    });

    const aliasSchema = JSON.parse(
      fs.readFileSync(path.resolve(process.cwd(), 'src/server/schemas/location-aliases.schema.json'), 'utf8')
    );
    const convertedAlias = toGeminiResponseSchema(aliasSchema);
    expect(convertedAlias.type).toBe('OBJECT');
    expect(convertedAlias.properties.matches.type).toBe('ARRAY');
    expect(convertedAlias.properties.matches.items.properties.yad2Id).toEqual({
      type: 'INTEGER',
      nullable: true
    });
    expect(convertedAlias.properties.matches.items.properties.confidence).toEqual({
      type: 'NUMBER',
      minimum: 0,
      maximum: 1
    });
  });

  it('resolveGeminiModel maps agy CLI aliases and default while preserving public Gemini model IDs', () => {
    expect(resolveGeminiModel('gemini-4-hydrogen-low')).toBe(DEFAULT_GEMINI_MODEL);
    expect(resolveGeminiModel('gemini-3.8-flash-medium')).toBe(DEFAULT_GEMINI_MODEL);
    expect(resolveGeminiModel('default')).toBe(DEFAULT_GEMINI_MODEL);
    expect(resolveGeminiModel('', 'gemini-2.5-flash-lite')).toBe('gemini-2.5-flash-lite');
    expect(resolveGeminiModel('gemini-2.5-flash-lite')).toBe('gemini-2.5-flash-lite');
    expect(resolveGeminiModel('gemini-2.5-pro')).toBe('gemini-2.5-pro');
  });

  it('resolveLlmProviderConfig keeps deterministic isolation and explicit precedence', () => {
    expect(resolveLlmProviderConfig({ agyBin: '/tmp/agy' })).toEqual({ provider: 'agy-cli', apiKey: '' });
    expect(resolveLlmProviderConfig({ agyBin: null })).toEqual({ provider: 'agy-cli', apiKey: '' });
    expect(resolveLlmProviderConfig({ geminiApiKey: 'AQ.AbDummyKey00000000000000001' })).toEqual({
      provider: 'gemini-api',
      apiKey: 'AQ.AbDummyKey00000000000000001'
    });
    expect(resolveLlmProviderConfig({ llmProvider: 'agy-cli', geminiApiKey: 'AQ.AbDummyKey00000000000000001' })).toEqual({
      provider: 'agy-cli',
      apiKey: ''
    });
  });

  it('createRpmPacer spaces request starts and aborts queued waiters immediately on AbortSignal', async () => {
    let clockMs = 1000;
    const sleeps = [];
    const pacer = createRpmPacer({
      rpm: 10,
      nowMsImpl: () => clockMs,
      sleepImpl: async (ms) => {
        sleeps.push(ms);
        clockMs += ms;
      }
    });

    await pacer.acquire();
    await pacer.acquire();
    clockMs += 1000;
    await pacer.acquire();
    expect(sleeps).toEqual([6000, 5000]);

    // Real abort test with slow real pacer
    const slowPacer = createRpmPacer({ rpm: 1 });
    await slowPacer.acquire();
    const ac = new AbortController();
    const pending = slowPacer.acquire(ac.signal);
    const t0 = Date.now();
    ac.abort();
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
    expect(Date.now() - t0).toBeLessThan(150);
  });

  it('createGeminiClient sends x-goog-api-key header, strips thought parts, and falls back to Vertex Express for AQ.* keys', async () => {
    const calls = [];
    const aqKey = 'AQ.AbSyntheticTestKeyForUnitTests0001';

    const client = createGeminiClient({
      apiKey: aqKey,
      backend: 'auto',
      rpm: 0,
      fetchImpl: async (url, init) => {
        calls.push({ url: String(url), headers: init?.headers || {}, body: JSON.parse(String(init?.body || '{}')) });
        if (String(url).startsWith(AI_STUDIO_BASE_URL)) {
          return new Response(JSON.stringify({ error: { message: 'API key not valid. Please pass a valid API key.' } }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' }
          });
        }
        return new Response(JSON.stringify({
          candidates: [{
            content: {
              parts: [
                { thought: true, text: '{"pb_stage_claimed":"none"}' },
                { text: JSON.stringify({ canonicalId: 'yad2:1', pb_stage_claimed: 'approved' }) }
              ]
            }
          }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    });

    const first = await client.generateJson({
      prompt: 'Analyze ad',
      schema: { type: 'object', properties: { canonicalId: { type: 'string' }, pb_stage_claimed: { type: 'string' } } },
      model: 'gemini-4-hydrogen-low'
    });

    expect(first.ok).toBe(true);
    expect(first.backend).toBe('vertex-express');
    expect(first.model).toBe(DEFAULT_GEMINI_MODEL);
    expect(first.data).toEqual({ canonicalId: 'yad2:1', pb_stage_claimed: 'approved' });
    expect(client.getBackend()).toBe('vertex-express');
    expect(calls).toHaveLength(2);
    expect(calls[0].url).toBe(`${AI_STUDIO_BASE_URL}/${DEFAULT_GEMINI_MODEL}:generateContent`);
    expect(calls[1].url).toBe(`${VERTEX_EXPRESS_BASE_URL}/${DEFAULT_GEMINI_MODEL}:generateContent`);
    expect(calls[0].url).not.toContain(aqKey);
    expect(calls[0].headers['x-goog-api-key']).toBe(aqKey);

    // Subsequent call uses cached vertex-express directly without hitting AI Studio again
    const second = await client.generateJson({ prompt: 'Second call' });
    expect(second.ok).toBe(true);
    expect(calls).toHaveLength(3);
    expect(calls[2].url).toBe(`${VERTEX_EXPRESS_BASE_URL}/${DEFAULT_GEMINI_MODEL}:generateContent`);
  });

  it('createGeminiClient classifies 429 Retry-After, 404 invalid model, and caller abort cleanly', async () => {
    const client429 = createGeminiClient({
      apiKey: 'AIzaSySyntheticTestKey00000123456',
      backend: 'ai-studio',
      rpm: 0,
      fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'Quota exceeded' } }), {
        status: 429,
        headers: { 'Retry-After': '3', 'Content-Type': 'application/json' }
      })
    });
    const res429 = await client429.generateJson({ prompt: 'hi' });
    expect(res429.ok).toBe(false);
    expect(res429.rateLimited).toBe(true);
    expect(res429.retryAfterMs).toBe(3000);

    const client404 = createGeminiClient({
      apiKey: 'AIzaSySyntheticTestKey00000123456',
      backend: 'ai-studio',
      rpm: 0,
      fetchImpl: async () => new Response(JSON.stringify({ error: { message: 'Model not found' } }), {
        status: 404,
        headers: { 'Content-Type': 'application/json' }
      })
    });
    const res404 = await client404.generateJson({ prompt: 'hi', model: 'gemini-unknown' });
    expect(res404.ok).toBe(false);
    expect(res404.invalidModel).toBe(true);

    const ac = new AbortController();
    ac.abort();
    const resAbort = await client404.generateJson({ prompt: 'hi', signal: ac.signal });
    expect(resAbort.ok).toBe(false);
    expect(resAbort.cancelled).toBe(true);
  });

  it('parseEnvContent and loadDotEnv handle Windows CRLF, BOM, quotes, comments, and non-override semantics', () => {
    const raw = [
      '\uFEFF# Comment line',
      'PORT=9090',
      'export RE_SIM_ALLOWED_ORIGINS="https://fx504.tail123.ts.net,http://100.64.0.2:8787" # trailing',
      "GEMINI_API_KEY='AQ.SyntheticTestValue_1234567890'",
      'EMPTY_VAL=',
      'MULTILINE="line1\\nline2"'
    ].join('\r\n');

    expect(parseEnvContent(raw)).toEqual({
      PORT: '9090',
      RE_SIM_ALLOWED_ORIGINS: 'https://fx504.tail123.ts.net,http://100.64.0.2:8787',
      GEMINI_API_KEY: 'AQ.SyntheticTestValue_1234567890',
      EMPTY_VAL: '',
      MULTILINE: 'line1\nline2'
    });

    const dir = makeTempDir();
    expect(loadDotEnv({ rootDir: dir }).loaded).toBe(false);

    fs.writeFileSync(path.join(dir, '.env'), raw, 'utf8');
    /** @type {Record<string, string|undefined>} */
    const targetEnv = { PORT: '8787' };
    const loaded = loadDotEnv({ rootDir: dir, targetEnv });
    expect(loaded.loaded).toBe(true);
    expect(targetEnv.PORT).toBe('8787');
    expect(targetEnv.GEMINI_API_KEY).toBe('AQ.SyntheticTestValue_1234567890');
    expect(targetEnv.RE_SIM_ALLOWED_ORIGINS).toBe('https://fx504.tail123.ts.net,http://100.64.0.2:8787');
  });

  it('attachSseHeartbeat emits : keepalive comments and cleans up on close, and SSE_HEADERS disables proxy buffering', async () => {
    expect(SSE_HEADERS['X-Accel-Buffering']).toBe('no');
    const chunks = [];
    const mockRes = new EventEmitter();
    // @ts-ignore test mock response
    mockRes.writableEnded = false;
    // @ts-ignore test mock response
    mockRes.destroyed = false;
    // @ts-ignore test mock response
    mockRes.write = (chunk) => {
      chunks.push(chunk);
      return true;
    };

    // @ts-ignore test mock response
    const stop = attachSseHeartbeat(mockRes, { intervalMs: 15 });
    await new Promise((r) => setTimeout(r, 45));
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.every((c) => c === ': keepalive\n\n')).toBe(true);
    mockRes.emit('close');
    const countAtClose = chunks.length;
    await new Promise((r) => setTimeout(r, 35));
    expect(chunks.length).toBe(countAtClose);
    stop();
  });

  it('backupSqliteDb creates a readable WAL-safe VACUUM INTO snapshot and prunes older backups', () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'simulator.db');
    const backupDir = path.join(dir, 'backups');

    const db = createAppDb({ dbPath });
    db.saveSimulatorState({ propertyPrice: 2850000, equityPct: 30 });
    db.upsertListings([{
      sourceId: 'bk1',
      street: 'הרואה',
      houseNumber: '5',
      city: 'רמת גן',
      price: 2200000,
      rooms: 3,
      sqm: 70,
      description: 'דירה לשחזור גיבוי'
    }]);

    try {
      const b1 = backupSqliteDb({ dbPath, backupDir, keep: 2, now: new Date(2026, 11, 1, 4, 15, 0) });
      const b2 = backupSqliteDb({ dbPath, backupDir, keep: 2, now: new Date(2026, 11, 2, 4, 15, 0) });
      const b3 = backupSqliteDb({ dbPath, backupDir, keep: 2, now: new Date(2026, 11, 3, 4, 15, 0) });

      expect(b1.ok).toBe(true);
      expect(b3.pruned).toBe(1);
      expect(fs.existsSync(b1.backupPath)).toBe(false);
      expect(fs.existsSync(b2.backupPath)).toBe(true);
      expect(fs.existsSync(b3.backupPath)).toBe(true);

      const verifyDb = new DatabaseSync(b3.backupPath, { readOnly: true });
      try {
        const row = verifyDb.prepare("SELECT value_json FROM app_state WHERE key = 'simulator_state'").get();
        expect(JSON.parse(String(row?.value_json || '{}')).propertyPrice).toBe(2850000);
        const countRow = verifyDb.prepare('SELECT COUNT(*) AS cnt FROM listings').get();
        expect(Number(countRow?.cnt)).toBe(1);
      } finally {
        verifyDb.close();
      }
    } finally {
      db.close();
    }
  });
});
