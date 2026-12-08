import { describe, it, expect, afterEach } from 'vitest';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createAppDb } from '../src/server/db.js';
import { createAppServer } from '../src/server/index.js';
import { createAgyPool, DEFAULT_AGY_MODEL, normalizeAgyModel, resolveAgyBinary } from '../src/server/agy-pool.js';
import { createAgyLocationReconciler } from '../src/server/agy-location-reconciler.js';
import { createServerLogger } from '../src/server/logger.js';
import { computeDescriptionHash } from '../src/core/llm-ad-parser.js';

const tempDirs = [];

function makeTempDir(prefix = 're-sim-n3-') {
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

function createMockSpawn({ delayMs = 20, handler = null } = {}) {
  let pidCounter = 50000;
  let activeCount = 0;
  let maxConcurrent = 0;
  const calls = [];

  const spawnImpl = (bin, args, opts) => {
    /** @type {any} */
    const child = new EventEmitter();
    child.pid = ++pidCounter;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.killedWith = null;
    child.kill = (sig) => {
      child.killedWith = sig;
      activeCount = Math.max(0, activeCount - 1);
      child.emit('close', null);
    };

    activeCount++;
    if (activeCount > maxConcurrent) maxConcurrent = activeCount;

    const modelIdx = args.indexOf('--model');
    const promptIdx = args.indexOf('--print');
    const logIdx = args.indexOf('--log-file');
    const schemaIdx = args.indexOf('--json-schema');
    const promptStr = promptIdx >= 0 ? args[promptIdx + 1] : '';
    const cidMatch = promptStr.match(/"canonicalId"\s*:\s*"([^"]+)"/);
    const canonicalId = cidMatch ? cidMatch[1] : '';

    calls.push({
      bin,
      args,
      opts,
      canonicalId,
      model: modelIdx >= 0 ? args[modelIdx + 1] : null,
      logFile: logIdx >= 0 ? args[logIdx + 1] : null,
      schemaPath: schemaIdx >= 0 ? args[schemaIdx + 1] : null
    });

    const timer = setTimeout(() => {
      if (child.killedWith) return;
      activeCount = Math.max(0, activeCount - 1);
      const outcome = handler
        ? handler({ canonicalId, callIndex: calls.length, args, opts })
        : {
            code: 0,
            stdout: JSON.stringify({
              structured_output: {
                canonicalId,
                pb_stage_claimed: 'signatures',
                claimed_extra_sqm: 14,
                claimed_developer: 'אזורים',
                condition: 'livable',
                red_flags: ['ללא מעלית'],
                summary_he: 'תוצאה מ-agy mock.'
              }
            })
          };
      if (outcome.holdOpen) return;
      if (outcome.stderr) child.stderr.emit('data', outcome.stderr);
      if (outcome.stdout) child.stdout.emit('data', outcome.stdout);
      child.emit('close', outcome.code ?? 0);
    }, delayMs);
    child._timer = timer;

    return child;
  };

  return {
    spawnImpl,
    getCalls: () => calls,
    getMaxConcurrent: () => maxConcurrent
  };
}

describe('Phase N3: Smart 4-Worker Per-Ad agy Pool, SSE Streaming & Caching', () => {
  it('resolveAgyBinary, normalizeAgyModel & getStatus expose default gemini-4-hydrogen-low and cap concurrency', () => {
    const dir = makeTempDir();
    const fakeBin = path.join(dir, 'agy');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    expect(resolveAgyBinary({ agyBin: fakeBin })).toBe(fakeBin);
    expect(resolveAgyBinary({ agyBin: path.join(dir, 'missing-agy') })).toBeNull();
    expect(normalizeAgyModel('gemini-3.8-flash-low')).toBe('gemini-4-hydrogen-low');
    expect(normalizeAgyModel('gemini-3.8-flash-medium')).toBe('gemini-4-hydrogen-medium');

    const pool = createAgyPool({ agyBin: fakeBin, cpuCount: 8, rootDir: dir });
    const status = pool.getStatus();
    expect(status.ok).toBe(true);
    expect(status.available).toBe(true);
    expect(status.binPath).toBe(fakeBin);
    expect(status.defaultModel).toBe(DEFAULT_AGY_MODEL);
    expect(status.defaultModel).toBe('gemini-4-hydrogen-low');
    expect(status.defaultConcurrency).toBe(4);
    expect(status.models).toContain('gemini-4-hydrogen-low');
    pool.close();
  });

  it('Executes up to 4 concurrent workers with isolated sandbox cwd, per-slot logs, and deduplicates by descriptionHash', async () => {
    const dir = makeTempDir();
    const fakeBin = path.join(dir, 'agy');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const db = createAppDb({ dbPath: path.join(dir, 'pool.db') });

    const listings = [];
    for (let i = 1; i <= 6; i++) {
      listings.push({
        sourceId: `p${i}`,
        street: 'ביאליק',
        houseNumber: String(i),
        city: 'רמת גן',
        price: 2000000 + i * 50000,
        rooms: 3,
        sqm: 68,
        description: `דירה ${i} עם 85% חתימות לפינוי בינוי ותוספת 14 מ"ר`
      });
    }
    db.upsertListings(listings);

    const mockSpawn = createMockSpawn({ delayMs: 40 });
    const pool = createAgyPool({
      db,
      rootDir: dir,
      agyBin: fakeBin,
      cpuCount: 8,
      staggerMs: 2,
      spawnImpl: mockSpawn.spawnImpl
    });

    try {
      const started = pool.startJob({ limit: 10 });
      expect(started.totalQueued).toBe(6);
      expect(started.cachedSkipped).toBe(0);

      let snap = pool.getJob(started.jobId);
      while (snap && snap.status === 'running') {
        await new Promise((r) => setTimeout(r, 20));
        snap = pool.getJob(started.jobId);
      }

      expect(snap?.status).toBe('completed');
      expect(snap?.succeeded).toBe(6);
      expect(mockSpawn.getMaxConcurrent()).toBe(4);

      const calls = mockSpawn.getCalls();
      expect(calls).toHaveLength(6);
      for (const c of calls) {
        expect(c.model).toBe('gemini-4-hydrogen-low');
        expect(c.opts.cwd).toBe(path.join(dir, 'data/agy-sandbox'));
        expect(fs.existsSync(c.opts.cwd)).toBe(true);
        expect(c.opts.detached).toBe(true);
        expect(c.opts.env.LANG).toBe('en_US.UTF-8');
        expect(c.logFile).toMatch(/agy-worker-[1-4]\.log$/);
        expect(c.args.indexOf('--log-file')).toBeLessThan(c.args.indexOf('--print'));
      }

      const stored = db.getListings();
      expect(stored.every((l) => l.llm && l.llm.descriptionHash === computeDescriptionHash(l.description))).toBe(true);

      // Second run with identical descriptions skips all 6 via descriptionHash cache!
      const second = pool.startJob({ limit: 10 });
      expect(second.totalQueued).toBe(0);
      expect(second.cachedSkipped).toBe(6);
      expect(second.status).toBe('completed');
      expect(mockSpawn.getCalls()).toHaveLength(6);
    } finally {
      pool.close();
      db.close();
    }
  });

  it('Throttles under macOS VM pressure and steps down 4 -> 2 -> 1 with backoff + 1 retry on 429', async () => {
    const dir = makeTempDir();
    const fakeBin = path.join(dir, 'agy');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const db = createAppDb({ dbPath: path.join(dir, 'throttle.db') });

    db.upsertListings([1, 2, 3, 4].map((i) => ({
      sourceId: `t${i}`,
      street: 'הרואה',
      houseNumber: String(i),
      city: 'רמת גן',
      price: 2100000,
      rooms: 3,
      sqm: 66,
      description: `תיאור בדיקה ${i} למודעה ישנה`
    })));

    // 1. VM pressure >= 2 clamps cap down to 2
    const mockPressureSpawn = createMockSpawn({ delayMs: 30 });
    const pressurePool = createAgyPool({
      db,
      rootDir: dir,
      agyBin: fakeBin,
      cpuCount: 8,
      staggerMs: 0,
      spawnImpl: mockPressureSpawn.spawnImpl,
      getSystemPressureImpl: async () => ({ vmPressure: 2, load1: 1.0 })
    });
    const j1 = pressurePool.startJob({ limit: 4 });
    while (pressurePool.getJob(j1.jobId)?.status === 'running') {
      await new Promise((r) => setTimeout(r, 15));
    }
    expect(mockPressureSpawn.getMaxConcurrent()).toBeLessThanOrEqual(2);
    pressurePool.close();

    // 2. 429 / RESOURCE_EXHAUSTED steps down and retries once
    let firstAttemptHit429 = false;
    const mock429Spawn = createMockSpawn({
      delayMs: 10,
      handler: ({ canonicalId }) => {
        if (canonicalId === 'yad2:t1' && !firstAttemptHit429) {
          firstAttemptHit429 = true;
          return { code: 1, stderr: 'HTTP 429 RESOURCE_EXHAUSTED: slow down' };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            canonicalId,
            pb_stage_claimed: 'early_talk',
            claimed_extra_sqm: null,
            claimed_developer: null,
            condition: 'unknown',
            red_flags: [],
            summary_he: 'הצליח בניסיון חוזר.'
          })
        };
      }
    });

    const retryPool = createAgyPool({
      db,
      rootDir: dir,
      agyBin: fakeBin,
      cpuCount: 8,
      staggerMs: 0,
      rateLimitBackoffMs: 15,
      spawnImpl: mock429Spawn.spawnImpl,
      getSystemPressureImpl: async () => ({ vmPressure: 1, load1: 0.5 })
    });
    const j2 = retryPool.startJob({ limit: 4, force: true });
    while (retryPool.getJob(j2.jobId)?.status === 'running') {
      await new Promise((r) => setTimeout(r, 15));
    }
    const snap2 = retryPool.getJob(j2.jobId);
    expect(snap2?.status).toBe('completed');
    expect(snap2?.succeeded).toBe(4);
    expect(snap2?.rateLimitRetries).toBe(1);
    retryPool.close();
    db.close();
  });

  it('HTTP endpoints (/api/agy/status, POST /api/analyze-agy, SSE stream, cancel) work end-to-end with dryRun and cancellation', async () => {
    const dir = makeTempDir();
    const distDir = path.join(dir, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<html></html>', 'utf8');

    const fakeBin = path.join(dir, 'agy');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const db = createAppDb({ dbPath: path.join(dir, 'http.db') });
    const logger = createServerLogger({ logFile: path.join(dir, 'app.jsonl') });

    db.upsertListings([
      {
        sourceId: 's1',
        street: 'ביאליק',
        houseNumber: '10',
        city: 'רמת גן',
        price: 2150000,
        rooms: 3,
        sqm: 68,
        description: 'בניין עם 80% חתימות ותוספת +15 מ"ר.'
      },
      {
        sourceId: 's2',
        street: 'הרצל',
        houseNumber: '20',
        city: 'רמת גן',
        price: 2250000,
        rooms: 3,
        sqm: 70,
        description: 'דירה משופצת בהיתר בנייה.'
      }
    ]);

    const holdMock = createMockSpawn({
      delayMs: 5,
      handler: () => ({ holdOpen: true })
    });

    const agyPool = createAgyPool({
      db,
      logger,
      rootDir: dir,
      agyBin: fakeBin,
      staggerMs: 0,
      spawnImpl: holdMock.spawnImpl
    });

    const srv = createAppServer({
      rootDir: dir,
      distDir,
      db,
      logger,
      agyPool,
      port: 0,
      skipBuildCheck: true
    });
    const info = await srv.start();

    try {
      const base = `http://127.0.0.1:${info.port}`;
      const stRes = await fetch(`${base}/api/agy/status`);
      expect(stRes.status).toBe(200);
      const stBody = await stRes.json();
      expect(stBody.available).toBe(true);
      expect(stBody.defaultModel).toBe('gemini-4-hydrogen-low');

      // 1. Dry-run SSE streaming
      const dryRes = await fetch(`${base}/api/analyze-agy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dryRun: true })
      });
      expect(dryRes.status).toBe(202);
      const dryBody = await dryRes.json();
      expect(dryBody.totalQueued).toBe(2);
      expect(dryBody.streamUrl).toContain('/api/agy/jobs/');

      const sseRes = await fetch(`${base}${dryBody.streamUrl}`);
      expect(sseRes.status).toBe(200);
      const sseText = await sseRes.text();
      expect(sseText).toContain('event: item');
      expect(sseText).toContain('event: progress');
      expect(sseText).toContain('event: completed');

      const stored = db.getListings();
      expect(stored.find((l) => l.sourceId === 's1')?.llm?.pb_stage_claimed).toBe('signatures');
      expect(stored.find((l) => l.sourceId === 's2')?.llm?.pb_stage_claimed).toBe('permit_soon');
      expect(db.getPipelineRuns(5).some((r) => r.type === 'agy-llm')).toBe(true);

      // 2. Cancel running non-dryRun job via POST /api/agy/jobs/:id/cancel
      const runRes = await fetch(`${base}/api/analyze-agy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true, dryRun: false })
      });
      expect(runRes.status).toBe(202);
      const runBody = await runRes.json();
      await new Promise((r) => setTimeout(r, 40));

      const cancelRes = await fetch(`${base}/api/agy/jobs/${encodeURIComponent(runBody.jobId)}/cancel`, {
        method: 'POST'
      });
      expect(cancelRes.status).toBe(200);
      const cancelJson = await cancelRes.json();
      expect(cancelJson.status).toBe('cancelled');

      const jobCheck = await fetch(`${base}/api/agy/jobs/${encodeURIComponent(runBody.jobId)}`);
      expect((await jobCheck.json()).job.status).toBe('cancelled');
    } finally {
      await srv.close();
      db.close();
    }
  });

  it('Falls back to default CLI model once on invalid model selection and exposes scorecard.lastError when failing', async () => {
    const dir = makeTempDir();
    const fakeBin = path.join(dir, 'agy');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    const db = createAppDb({ dbPath: path.join(dir, 'fallback.db') });

    db.upsertListings([{
      sourceId: 'fb1',
      street: 'ביאליק',
      houseNumber: '10',
      city: 'רמת גן',
      price: 2100000,
      rooms: 3,
      sqm: 68,
      description: 'בניין עם תב"ע מאושרת'
    }]);

    // 1. First call rejects --model -> automatically retries omitting --model (--effort low) and succeeds
    const mockFallbackSpawn = createMockSpawn({
      delayMs: 5,
      handler: ({ args, canonicalId }) => {
        if (args.includes('--model')) {
          return { code: 1, stderr: 'error: invalid model selection: model foo-bad is not recognized as a known model' };
        }
        return {
          code: 0,
          stdout: JSON.stringify({
            canonicalId,
            pb_stage_claimed: 'approved',
            claimed_extra_sqm: 12,
            claimed_developer: null,
            condition: 'livable',
            red_flags: [],
            summary_he: 'תוצאה אחרי נפילה לברירת מחדל.'
          })
        };
      }
    });

    const pool1 = createAgyPool({
      db,
      rootDir: dir,
      agyBin: fakeBin,
      staggerMs: 0,
      spawnImpl: mockFallbackSpawn.spawnImpl
    });
    const j1 = pool1.startJob({ model: 'foo-bad', limit: 1 });
    while (pool1.getJob(j1.jobId)?.status === 'running') {
      await new Promise((r) => setTimeout(r, 15));
    }
    const snap1 = pool1.getJob(j1.jobId);
    expect(snap1?.succeeded).toBe(1);
    expect(snap1?.failed).toBe(0);
    const calls1 = mockFallbackSpawn.getCalls();
    expect(calls1).toHaveLength(2);
    expect(calls1[0].model).toBe('foo-bad');
    expect(calls1[1].model).toBeNull();
    expect(calls1[1].args).toContain('--effort');
    pool1.close();

    // 2. When fallback also fails, scorecard reports status=error, failed=1, lastError
    const mockErrSpawn = createMockSpawn({
      delayMs: 5,
      handler: () => ({ code: 1, stderr: 'authentication token expired' })
    });
    const pool2 = createAgyPool({
      db,
      rootDir: dir,
      agyBin: fakeBin,
      staggerMs: 0,
      spawnImpl: mockErrSpawn.spawnImpl
    });
    const j2 = pool2.startJob({ force: true, limit: 1 });
    while (pool2.getJob(j2.jobId)?.status === 'running') {
      await new Promise((r) => setTimeout(r, 15));
    }
    const snap2 = pool2.getJob(j2.jobId);
    expect(snap2?.scorecard?.status).toBe('error');
    expect(snap2?.scorecard?.failed).toBe(1);
    expect(snap2?.scorecard?.lastError).toContain('authentication token expired');
    pool2.close();
    db.close();
  });

  it('SSE stream emits event: cancelled even when child exits asynchronously after cancelJob', async () => {
    const dir = makeTempDir();
    const distDir = path.join(dir, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<html></html>', 'utf8');
    const fakeBin = path.join(dir, 'agy');
    fs.writeFileSync(fakeBin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });

    const db = createAppDb({ dbPath: path.join(dir, 'async-cancel.db') });
    const logger = createServerLogger({ logFile: path.join(dir, 'app.jsonl') });
    db.upsertListings([{
      sourceId: 'ac1',
      street: 'ביאליק',
      houseNumber: '10',
      city: 'רמת גן',
      price: 2100000,
      rooms: 3,
      sqm: 68,
      description: 'בניין עם תב"ע מאושרת'
    }]);

    let pidSeq = 61000;
    const delayedKillSpawn = () => {
      /** @type {any} */
      const child = new EventEmitter();
      child.pid = ++pidSeq;
      child.stdout = new EventEmitter();
      child.stderr = new EventEmitter();
      child.kill = () => {
        // Simulate real OS child taking 40ms to exit after SIGTERM
        setTimeout(() => child.emit('close', null), 40);
      };
      return child;
    };

    const agyPool = createAgyPool({ db, logger, rootDir: dir, agyBin: fakeBin, staggerMs: 0, spawnImpl: delayedKillSpawn });
    const srv = createAppServer({ rootDir: dir, distDir, db, logger, agyPool, port: 0, skipBuildCheck: true });
    const info = await srv.start();

    try {
      const base = `http://127.0.0.1:${info.port}`;
      const startRes = await fetch(`${base}/api/analyze-agy`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true })
      });
      const { jobId, streamUrl } = await startRes.json();
      await new Promise((r) => setTimeout(r, 30));

      const cancelRes = await fetch(`${base}/api/agy/jobs/${encodeURIComponent(jobId)}/cancel`, { method: 'POST' });
      expect(cancelRes.status).toBe(200);

      // Connect SSE right after cancel while child has not exited yet -> must still receive event: cancelled
      const sseRes = await fetch(`${base}${streamUrl}`);
      expect(sseRes.headers.get('x-accel-buffering')).toBe('no');
      const sseText = await sseRes.text();
      expect(sseText).toContain('event: cancelled');
    } finally {
      await srv.close();
      db.close();
    }
  });

  it('Executes agy-pool in gemini-api mode with descriptionHash caching, 429 Retry-After backoff, and cancellation abort', async () => {
    const dir = makeTempDir();
    const db = createAppDb({ dbPath: path.join(dir, 'gemini-pool.db') });
    const logger = createServerLogger({ logFile: path.join(dir, 'app.jsonl') });

    db.upsertListings([
      {
        sourceId: 'g1',
        street: 'ביאליק',
        houseNumber: '12',
        city: 'רמת גן',
        price: 2150000,
        rooms: 3,
        sqm: 68,
        description: 'דירת 3 חדרים עם תב"ע מאושרת לפינוי בינוי ותוספת 12 מ"ר'
      },
      {
        sourceId: 'g2',
        street: 'ביאליק',
        houseNumber: '14',
        city: 'רמת גן',
        price: 2250000,
        rooms: 3.5,
        sqm: 74,
        description: 'דירה שמורה בפרויקט חתום מול יזם אזורים'
      }
    ]);

    let callNum = 0;
    const pool = createAgyPool({
      db,
      logger,
      rootDir: dir,
      llmProvider: 'gemini-api',
      geminiApiKey: 'AQ.AbSyntheticPoolTestKey00000000001',
      geminiBackend: 'ai-studio',
      geminiRpm: 0,
      geminiConcurrency: 2,
      rateLimitBackoffMs: 10,
      fetchImpl: async (_url, init) => {
        callNum++;
        const payload = JSON.parse(String(init?.body || '{}'));
        const promptText = payload?.contents?.[0]?.parts?.[0]?.text || '';
        const cidMatch = promptText.match(/"canonicalId"\s*:\s*"([^"]+)"/);
        const canonicalId = cidMatch ? cidMatch[1] : '';

        // Simulate 1 transient 429 on first call
        if (callNum === 1) {
          return new Response(JSON.stringify({ error: { message: 'RESOURCE_EXHAUSTED' } }), {
            status: 429,
            headers: { 'Retry-After': '0', 'Content-Type': 'application/json' }
          });
        }

        return new Response(JSON.stringify({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  canonicalId,
                  pb_stage_claimed: 'approved',
                  claimed_extra_sqm: 12,
                  claimed_developer: 'אזורים',
                  condition: 'livable',
                  red_flags: [],
                  summary_he: 'תוצאה ישירה מ-Gemini API.'
                })
              }]
            }
          }]
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
    });

    try {
      const st = pool.getStatus();
      expect(st.available).toBe(true);
      expect(st.provider).toBe('gemini-api');
      expect(st.defaultModel).toBe('gemini-2.5-flash');
      expect(st.models).toContain('gemini-2.5-flash-lite');

      const started = pool.startJob({ limit: 10, model: 'gemini-4-hydrogen-low' });
      expect(started.provider).toBe('gemini-api');
      expect(started.model).toBe('gemini-2.5-flash');
      expect(started.totalQueued).toBe(2);

      let snap = pool.getJob(started.jobId);
      while (snap && snap.status === 'running') {
        await new Promise((r) => setTimeout(r, 15));
        snap = pool.getJob(started.jobId);
      }
      expect(snap?.status).toBe('completed');
      expect(snap?.succeeded).toBe(2);
      expect(snap?.rateLimitRetries).toBe(1);

      // Cached run skips both listings
      const second = pool.startJob({ limit: 10 });
      expect(second.totalQueued).toBe(0);
      expect(second.cachedSkipped).toBe(2);

      // Cancellation aborts in-flight Gemini fetch
      let abortedCount = 0;
      /** @type {(value?: unknown) => void} */
      let markFetchStarted = () => {};
      const fetchStarted = new Promise((r) => {
        markFetchStarted = r;
      });
      const slowPool = createAgyPool({
        db,
        logger,
        rootDir: dir,
        staggerMs: 0,
        llmProvider: 'gemini-api',
        geminiApiKey: 'AQ.AbSyntheticPoolTestKey00000000001',
        geminiBackend: 'ai-studio',
        geminiRpm: 0,
        fetchImpl: async (_url, init) => new Promise((_resolve, reject) => {
          markFetchStarted();
          init?.signal?.addEventListener('abort', () => {
            abortedCount++;
            reject(Object.assign(new Error('Aborted'), { name: 'AbortError' }));
          }, { once: true });
        })
      });
      const slowJob = slowPool.startJob({ force: true, limit: 1 });
      await fetchStarted;
      const cancelRes = slowPool.cancelJob(slowJob.jobId);
      expect(cancelRes?.status).toBe('cancelled');
      await new Promise((r) => setTimeout(r, 25));
      expect(abortedCount).toBe(1);
      expect(slowPool.getJob(slowJob.jobId)?.status).toBe('cancelled');
      slowPool.close();
    } finally {
      pool.close();
      db.close();
    }
  });

  it('createAgyLocationReconciler reconciles neighborhood aliases via Gemini API mode', async () => {
    const dir = makeTempDir();
    const reconciler = createAgyLocationReconciler({
      rootDir: dir,
      llmProvider: 'gemini-api',
      geminiApiKey: 'AQ.AbSyntheticLocationTestKey0000001',
      geminiBackend: 'ai-studio',
      geminiRpm: 0,
      fetchImpl: async () => new Response(JSON.stringify({
        candidates: [{
          content: {
            parts: [{
              text: JSON.stringify({
                matches: [
                  { overName: 'שיכון ותיקים מרכז', yad2Id: 101, confidence: 0.92, reason: 'match' },
                  { overName: 'לא מוכר', yad2Id: 999999, confidence: 0.95, reason: 'invalid id' }
                ]
              })
            }]
          }
        }]
      }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    });

    const res = await reconciler.reconcileCityAliases({
      cityName: 'רמת גן',
      cityCode: 8600,
      overNames: ['שיכון ותיקים מרכז', 'לא מוכר'],
      yad2Entries: [{ yad2Id: 101, name: 'שיכון ותיקים', aliases: [] }]
    });

    expect(res.ok).toBe(true);
    expect(res.provider).toBe('gemini-api');
    expect(res.matches).toEqual([
      { overName: 'שיכון ותיקים מרכז', yad2Id: 101, confidence: 0.92, reason: 'match' }
    ]);
    expect(res.rejectedCount).toBe(1);
  });
});
