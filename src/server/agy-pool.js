/**
 * src/server/agy-pool.js
 * Controlled 4-Worker Per-Ad `agy` CLI Pool with:
 *  - Apple Silicon / macOS VM pressure & CPU load monitoring (`sysctl`, `os.loadavg`, never `os.freemem()`)
 *  - Isolated empty `cwd` (`data/agy-sandbox`) so `agy` skips loading workspace AGENTS.md
 *  - Per-slot `--log-file` (`data/logs/agy-worker-<slot>.log`) + 200ms stagger
 *  - Automatic 4 -> 2 -> 1 rate-limit step-down (`429` / `RESOURCE_EXHAUSTED`) + 1 retry
 *  - Per-ad `computeDescriptionHash` cache skipping + atomic `db.mergeListingLlm` commits
 *  - Live SSE `item` / `progress` / `completed` / `cancelled` / `error` streaming
 *  - Process-group `kill(-pid, 'SIGTERM')` + 1.5s `SIGKILL` fallback cancellation
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildSingleAdPrompt,
  computeDescriptionHash,
  dryRunExtract,
  extractSingleResultFromCliOutput,
  normalizeLlmResult
} from '../core/llm-ad-parser.js';
import {
  SUPPORTED_GEMINI_MODELS,
  createGeminiClient,
  resolveGeminiModel,
  resolveLlmProviderConfig
} from './gemini-client.js';
import { SSE_HEADERS, attachSseHeartbeat } from './sse-utils.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const DEFAULT_AGY_MODEL = 'gemini-4-hydrogen-low';
export const SUPPORTED_AGY_MODELS = [
  'gemini-4-hydrogen-low',
  'gemini-4-hydrogen-medium',
  'gemini-4-hydrogen-high',
  'gemini-4-carbon-low',
  'gemini-4-neon-low',
  'default'
];

const LEGACY_AGY_MODEL_MAP = {
  'gemini-3.8-flash-low': 'gemini-4-hydrogen-low',
  'gemini-3.8-flash-medium': 'gemini-4-hydrogen-medium',
  'gemini-3.8-flash-high': 'gemini-4-hydrogen-high'
};

/**
 * Normalizes legacy or UI-supplied `agy` model IDs to current CLI identifiers.
 * @param {unknown} rawModel
 * @returns {string}
 */
export function normalizeAgyModel(rawModel) {
  const trimmed = typeof rawModel === 'string' ? rawModel.trim() : '';
  if (!trimmed) return DEFAULT_AGY_MODEL;
  const mapped = LEGACY_AGY_MODEL_MAP[trimmed] || trimmed;
  return SUPPORTED_AGY_MODELS.includes(mapped) ? mapped : (mapped || DEFAULT_AGY_MODEL);
}

const RATE_LIMIT_RE = /429|RESOURCE_EXHAUSTED|rate[\s_-]?limit|quota[\s_-]?exceeded/i;
const INVALID_MODEL_RE = /invalid model selection|is not recognized as a known model/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isExecutableFile(filePath, fsImpl = fs) {
  if (!filePath || typeof filePath !== 'string') return false;
  try {
    const stat = fsImpl.statSync(filePath);
    if (!stat.isFile()) return false;
    if (typeof fsImpl.accessSync === 'function' && fsImpl.constants?.X_OK !== undefined) {
      fsImpl.accessSync(filePath, fsImpl.constants.X_OK);
    }
    return true;
  } catch (err) {
    void err;
    return false;
  }
}

/**
 * Resolves the `agy` CLI binary path without relying solely on GUI app PATH.
 * @param {object} [options]
 * @returns {string|null}
 */
export function resolveAgyBinary(options = {}) {
  const opts = options || {};
  const fsImpl = opts.fsImpl || fs;
  const execSyncFn = opts.execFileSyncImpl || execFileSync;

  if (opts.agyBin === null) return null;
  if (typeof opts.agyBin === 'string' && opts.agyBin.trim()) {
    const explicit = opts.agyBin.trim();
    return isExecutableFile(explicit, fsImpl) ? explicit : null;
  }

  const envBin = process.env.AGY_BIN;
  if (envBin && isExecutableFile(envBin.trim(), fsImpl)) {
    return envBin.trim();
  }

  const candidates = ['/opt/homebrew/bin/agy', '/usr/local/bin/agy'];
  for (let i = 0; i < candidates.length; i++) {
    if (isExecutableFile(candidates[i], fsImpl)) {
      return candidates[i];
    }
  }

  try {
    const out = execSyncFn('which', ['agy'], {
      encoding: 'utf8',
      timeout: 1500,
      env: {
        ...process.env,
        PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ''}`
      }
    });
    const resolved = String(out || '').trim().split(/\r?\n/)[0]?.trim();
    if (resolved && isExecutableFile(resolved, fsImpl)) {
      return resolved;
    }
  } catch (err) {
    void err;
  }
  return null;
}

/**
 * @param {object} [options]
 */
export function createAgyPool(options = {}) {
  const opts = options || {};
  const db = opts.db;
  const logger = opts.logger || null;
  const rootDir = opts.rootDir || process.cwd();
  const fsImpl = opts.fsImpl || fs;
  const osImpl = opts.osImpl || os;
  const spawnImpl = opts.spawnImpl || spawn;
  const execFileFn = opts.execFileImpl || execFile;
  const schemaPath = opts.schemaPath || path.join(__dirname, 'schemas/ad-single.schema.json');
  const staggerMs = opts.staggerMs !== undefined ? Math.max(0, Number(opts.staggerMs) || 0) : 200;
  const rateLimitBackoffMs = opts.rateLimitBackoffMs !== undefined ? Math.max(0, Number(opts.rateLimitBackoffMs) || 0) : 1500;
  const defaultTimeoutSec = Math.max(10, Number(opts.timeoutSec) || 90);
  const nowMsFn = opts.nowMsImpl || (() => Date.now());

  const cpuCount = Math.max(
    1,
    Number(opts.cpuCount)
      || (typeof osImpl.availableParallelism === 'function' ? osImpl.availableParallelism() : 0)
      || (Array.isArray(osImpl.cpus?.()) ? osImpl.cpus().length : 0)
      || 4
  );
  const defaultConcurrency = Math.max(2, Math.min(4, Math.floor(cpuCount / 2)));

  const providerCfg = resolveLlmProviderConfig(opts);
  const provider = providerCfg.provider;
  const geminiClient = opts.geminiClient || (provider === 'gemini-api'
    ? createGeminiClient({
        apiKey: providerCfg.apiKey,
        backend: opts.geminiBackend,
        defaultModel: opts.geminiModel,
        rpm: opts.geminiRpm,
        fetchImpl: opts.fetchImpl,
        logger,
        nowMsImpl: opts.nowMsImpl,
        sleepImpl: opts.sleepImpl
      })
    : null);
  const rawGeminiConcurrency = opts.geminiConcurrency !== undefined
    ? Number(opts.geminiConcurrency)
    : (process.env.GEMINI_API_CONCURRENCY !== undefined ? Number(process.env.GEMINI_API_CONCURRENCY) : 2);
  const geminiConcurrency = Number.isFinite(rawGeminiConcurrency) && rawGeminiConcurrency >= 1
    ? Math.min(4, Math.round(rawGeminiConcurrency))
    : 2;

  /** @type {any} */
  let cachedAdSchema;
  function getAdSchema() {
    if (cachedAdSchema !== undefined) return cachedAdSchema;
    try {
      cachedAdSchema = JSON.parse(fsImpl.readFileSync(schemaPath, 'utf8'));
    } catch (err) {
      logger?.warn('agy-pool', 'schema_read_failed', { schemaPath, error: err?.message || String(err) });
      cachedAdSchema = null;
    }
    return cachedAdSchema;
  }

  /** @type {Map<string, any>} */
  const jobs = new Map();
  /** @type {Set<import('node:http').ServerResponse>} */
  const activeStreams = new Set();
  /** @type {Set<() => void>} */
  const activeHeartbeats = new Set();
  /** @type {Set<ReturnType<typeof setTimeout>>} */
  const pendingTimers = new Set();
  let closed = false;
  let jobSeq = 0;

  let cachedPressure = { checkedAt: 0, vmPressure: 1, load1: 0 };

  function canWriteDb() {
    if (closed || !db) return false;
    if (db.db && db.db.isOpen === false) return false;
    return true;
  }

  function getActiveJobCount() {
    if (closed) return 0;
    let count = 0;
    for (const job of jobs.values()) {
      if (job.status === 'running') count++;
    }
    return count;
  }

  function getStatus() {
    if (provider === 'gemini-api') {
      const available = Boolean(geminiClient && typeof geminiClient.isConfigured === 'function' && geminiClient.isConfigured());
      return {
        ok: true,
        available,
        provider: 'gemini-api',
        backend: typeof geminiClient?.getBackend === 'function' ? geminiClient.getBackend() : 'auto',
        binPath: null,
        defaultModel: geminiClient?.defaultModel || 'gemini-2.5-flash',
        models: SUPPORTED_GEMINI_MODELS.slice(),
        defaultConcurrency: geminiConcurrency,
        rpmLimit: geminiClient?.rpm ?? 10,
        activeJobs: getActiveJobCount()
      };
    }

    const binPath = resolveAgyBinary({
      agyBin: opts.agyBin,
      fsImpl,
      execFileSyncImpl: opts.execFileSyncImpl
    });
    return {
      ok: true,
      available: Boolean(binPath),
      provider: 'agy-cli',
      binPath,
      defaultModel: DEFAULT_AGY_MODEL,
      models: SUPPORTED_AGY_MODELS.slice(),
      defaultConcurrency,
      activeJobs: getActiveJobCount()
    };
  }

  async function readSystemPressure() {
    const now = nowMsFn();
    if (now - cachedPressure.checkedAt < 2000) {
      return cachedPressure;
    }

    if (typeof opts.getSystemPressureImpl === 'function') {
      try {
        const custom = await opts.getSystemPressureImpl();
        cachedPressure = {
          checkedAt: now,
          vmPressure: Number(custom?.vmPressure) || 1,
          load1: Number(custom?.load1) || 0
        };
        return cachedPressure;
      } catch (err) {
        logger?.debug('agy-pool', 'custom_pressure_check_failed', { error: err?.message || String(err) });
      }
    }

    const loadArr = typeof osImpl.loadavg === 'function' ? osImpl.loadavg() : [0];
    const load1 = Number(loadArr[0]) || 0;
    let vmPressure = 1;

    if (process.platform === 'darwin') {
      vmPressure = await new Promise((resolve) => {
        execFileFn('sysctl', ['-n', 'kern.memorystatus_vm_pressure_level'], { timeout: 1000 }, (err, stdout) => {
          if (err) {
            logger?.debug('agy-pool', 'sysctl_vm_pressure_failed', { error: err?.message || String(err) });
            resolve(1);
            return;
          }
          const level = Number(String(stdout || '').trim());
          resolve(Number.isFinite(level) && level >= 1 ? level : 1);
        });
      });
    }

    cachedPressure = { checkedAt: now, vmPressure, load1 };
    return cachedPressure;
  }

  function emitJobEvent(job, eventName, payload) {
    const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    job.history.push({ eventName, payload });
    if (job.history.length > 200) job.history.shift();
    for (const listener of job.listeners) {
      try {
        listener(msg);
      } catch (err) {
        logger?.warn('agy-pool', 'sse_write_failed', { jobId: job.id, error: err?.message || String(err) });
        job.listeners.delete(listener);
      }
    }
  }

  function buildScorecard(job) {
    const finishedAt = job.finishedAt || new Date().toISOString();
    const elapsedMs = Math.max(0, (job.finishedMs || Date.now()) - job.startedMs);
    const status = job.status === 'cancelled'
      ? 'cancelled'
      : (job.errorCount > 0 && job.succeededCount === 0
          ? 'error'
          : (job.errorCount > 0 ? 'partial' : 'completed'));
    return {
      runId: job.id,
      type: 'agy-llm',
      provider: job.provider,
      status,
      model: job.model,
      dryRun: job.dryRun,
      concurrency: job.maxWorkers,
      startedAt: job.startedAt,
      finishedAt,
      elapsedMs,
      total: job.totalQueued + job.cachedSkipped,
      totalQueued: job.totalQueued,
      cachedSkipped: job.cachedSkipped,
      completed: job.completedCount,
      verified: job.succeededCount,
      unverified: job.errorCount,
      failed: job.errorCount,
      apiErrors: job.errorCount,
      lastError: job.lastError || null,
      retries: job.rateLimitRetries,
      cacheHits: job.cachedSkipped,
      cacheMisses: job.totalQueued,
      cacheHitRate: (job.cachedSkipped + job.totalQueued) > 0
        ? Math.round((job.cachedSkipped / (job.cachedSkipped + job.totalQueued)) * 1000) / 10
        : 0,
      gisInside: 0
    };
  }

  function saveScorecard(job) {
    const scorecard = buildScorecard(job);
    job.scorecard = scorecard;
    if (canWriteDb()) {
      db.savePipelineRun(scorecard);
    }
    return scorecard;
  }

  function finalizeCancelled(job) {
    if (job.finalized) return;
    job.finalized = true;
    job.status = 'cancelled';
    job.finishedMs = Date.now();
    job.finishedAt = new Date().toISOString();
    const scorecard = saveScorecard(job);
    emitJobEvent(job, 'cancelled', {
      jobId: job.id,
      status: 'cancelled',
      scorecard,
      listings: canWriteDb() ? db.getListings() : []
    });
    logger?.info('agy-pool', 'job_cancelled', {
      jobId: job.id,
      completed: job.completedCount,
      totalQueued: job.totalQueued
    });
  }

  function killChildGroup(child, pidOverride) {
    const pid = Number(pidOverride || child?.pid);
    if (!Number.isFinite(pid) || pid <= 0) return;

    const killSig = (sig) => {
      try {
        process.kill(-pid, sig);
      } catch (err) {
        logger?.debug('agy-pool', 'kill_pgid_fallback', { pid, sig, error: err?.message || String(err) });
        try {
          if (child && typeof child.kill === 'function') child.kill(sig);
        } catch (err2) {
          logger?.debug('agy-pool', 'kill_child_failed', { pid, sig, error: err2?.message || String(err2) });
        }
      }
    };

    killSig('SIGTERM');
    const killTimer = setTimeout(() => {
      pendingTimers.delete(killTimer);
      killSig('SIGKILL');
    }, 1500);
    if (typeof killTimer.unref === 'function') killTimer.unref();
    pendingTimers.add(killTimer);
  }

  async function runSingleAdGemini(job, item) {
    if (job.cancelRequested || closed || !geminiClient) {
      return { status: 'cancelled' };
    }

    const controller = new AbortController();
    job.activeControllers.add(controller);

    try {
      const prompt = buildSingleAdPrompt(item);
      const schema = getAdSchema();
      const fallbackModel = geminiClient.defaultModel || 'gemini-2.5-flash';
      const targetModel = job.useDefaultModelFallback ? fallbackModel : job.model;

      let res = await geminiClient.generateJson({
        prompt,
        schema,
        model: targetModel,
        timeoutMs: job.timeoutSec * 1000,
        signal: controller.signal
      });

      if (!res.ok && !res.cancelled && res.invalidModel && !job.useDefaultModelFallback && targetModel !== fallbackModel) {
        job.useDefaultModelFallback = true;
        logger?.warn('agy-pool', 'invalid_model_fallback_default', {
          jobId: job.id,
          rejectedModel: targetModel,
          fallbackModel
        });
        res = await geminiClient.generateJson({
          prompt,
          schema,
          model: fallbackModel,
          timeoutMs: job.timeoutSec * 1000,
          signal: controller.signal
        });
      }

      if (res.cancelled || job.cancelRequested || closed) {
        return { status: 'cancelled' };
      }

      if (!res.ok) {
        return {
          status: 'error',
          rateLimited: Boolean(res.rateLimited),
          retryAfterMs: Number(res.retryAfterMs) || 0,
          error: res.error || 'Gemini API request failed'
        };
      }

      let parsed = null;
      if (res.data && typeof res.data === 'object') {
        const candidate = Array.isArray(res.data.results) ? res.data.results[0] : res.data;
        if (candidate && typeof candidate === 'object') {
          parsed = {
            canonicalId: String(candidate.canonicalId || item.canonicalId || '').trim(),
            ...normalizeLlmResult(candidate)
          };
        }
      }
      if (!parsed && res.rawText) {
        parsed = extractSingleResultFromCliOutput(res.rawText, item.canonicalId);
      }

      if (!parsed) {
        return {
          status: 'error',
          rateLimited: false,
          error: 'Could not parse structured JSON output from Gemini API'
        };
      }

      return {
        status: 'ok',
        result: parsed
      };
    } catch (err) {
      if (job.cancelRequested || closed || err?.name === 'AbortError') {
        return { status: 'cancelled' };
      }
      return {
        status: 'error',
        rateLimited: RATE_LIMIT_RE.test(err?.message || ''),
        error: err?.message || String(err)
      };
    } finally {
      job.activeControllers.delete(controller);
    }
  }

  function runSingleAdCli(job, item, slot, { omitModel = false } = {}) {
    return new Promise((resolve) => {
      if (job.cancelRequested || closed) {
        resolve({ status: 'cancelled' });
        return;
      }

      const sandboxDir = path.join(rootDir, 'data/agy-sandbox');
      const logsDir = path.join(rootDir, 'data/logs');
      fsImpl.mkdirSync(sandboxDir, { recursive: true });
      fsImpl.mkdirSync(logsDir, { recursive: true });

      const slotLogFile = path.join(logsDir, `agy-worker-${slot}.log`);
      const prompt = buildSingleAdPrompt(item);
      const timeoutSec = job.timeoutSec;
      const usedExplicitModel = !omitModel && !job.useDefaultModelFallback && Boolean(job.model) && job.model !== 'default';

      const args = [
        '--output-format', 'json',
        '--json-schema', schemaPath,
        '--disable-slash-commands',
        '--print-timeout', `${timeoutSec}s`,
        ...(usedExplicitModel ? ['--model', job.model] : ['--effort', 'low']),
        '--log-file', slotLogFile,
        '--print', prompt
      ];

      let child;
      try {
        child = spawnImpl(job.binPath, args, {
          cwd: sandboxDir,
          env: {
            ...process.env,
            PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ''}`,
            LANG: 'en_US.UTF-8'
          },
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe']
        });
      } catch (spawnErr) {
        resolve({
          status: 'error',
          rateLimited: false,
          error: spawnErr?.message || String(spawnErr)
        });
        return;
      }

      let stdout = '';
      let stderr = '';
      let settled = false;

      const childEntry = { child, pid: child.pid, slot };
      job.activeChildren.add(childEntry);

      const watchdog = setTimeout(() => {
        if (settled) return;
        logger?.warn('agy-pool', 'worker_timeout_killed', { jobId: job.id, canonicalId: item.canonicalId, slot, pid: child.pid });
        killChildGroup(child, child.pid);
      }, (timeoutSec + 10) * 1000);
      if (typeof watchdog.unref === 'function') watchdog.unref();

      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(watchdog);
        job.activeChildren.delete(childEntry);
        resolve(outcome);
      };

      if (child.stdout && typeof child.stdout.on === 'function') {
        child.stdout.on('data', (chunk) => { stdout += String(chunk); });
      }
      if (child.stderr && typeof child.stderr.on === 'function') {
        child.stderr.on('data', (chunk) => { stderr += String(chunk); });
      }

      child.on('error', (err) => {
        if (job.cancelRequested || closed) {
          finish({ status: 'cancelled' });
          return;
        }
        const combined = `${stderr}\n${stdout}\n${err?.message || ''}`;
        finish({
          status: 'error',
          rateLimited: RATE_LIMIT_RE.test(combined),
          error: err?.message || String(err)
        });
      });

      child.on('close', (code) => {
        if (job.cancelRequested || closed) {
          finish({ status: 'cancelled' });
          return;
        }
        const combined = `${stderr}\n${stdout}`;
        const rateLimited = RATE_LIMIT_RE.test(combined);
        if (code !== 0) {
          if (!omitModel && usedExplicitModel && INVALID_MODEL_RE.test(combined)) {
            settled = true;
            clearTimeout(watchdog);
            job.activeChildren.delete(childEntry);
            job.useDefaultModelFallback = true;
            logger?.warn('agy-pool', 'invalid_model_fallback_default', {
              jobId: job.id,
              rejectedModel: job.model
            });
            void runSingleAdCli(job, item, slot, { omitModel: true }).then(resolve);
            return;
          }
          finish({
            status: 'error',
            rateLimited,
            error: stderr.trim() || stdout.trim() || `agy exited with code ${code}`
          });
          return;
        }
        const parsed = extractSingleResultFromCliOutput(stdout, item.canonicalId);
        if (!parsed) {
          finish({
            status: 'error',
            rateLimited,
            error: 'Could not parse structured JSON output from agy'
          });
          return;
        }
        finish({
          status: 'ok',
          result: parsed
        });
      });
    });
  }

  async function executeJob(job) {
    logger?.info('agy-pool', 'job_started', {
      jobId: job.id,
      model: job.model,
      dryRun: job.dryRun,
      totalQueued: job.totalQueued,
      cachedSkipped: job.cachedSkipped,
      maxWorkers: job.maxWorkers
    });

    if (job.queue.length === 0) {
      job.finalized = true;
      job.status = 'completed';
      job.finishedMs = Date.now();
      job.finishedAt = new Date().toISOString();
      const scorecard = saveScorecard(job);
      emitJobEvent(job, 'completed', {
        jobId: job.id,
        status: scorecard.status,
        scorecard,
        listings: canWriteDb() ? db.getListings() : []
      });
      return;
    }

    const freeSlots = [];
    for (let s = 1; s <= job.maxWorkers; s++) {
      freeSlots.push(s);
    }

    let activeCount = 0;
    let firstRampSlot = 0;

    await new Promise((resolveAll) => {
      let pumping = false;

      const checkDone = () => {
        if (job.cancelRequested || closed) {
          if (activeCount === 0) resolveAll();
          return true;
        }
        if (job.queue.length === 0 && activeCount === 0 && job.backoffCount === 0) {
          resolveAll();
          return true;
        }
        return false;
      };

      const pump = async () => {
        if (pumping) return;
        pumping = true;
        try {
          if (checkDone()) return;

          const pressure = await readSystemPressure();
          const systemCap = (pressure.vmPressure >= 2 || pressure.load1 > cpuCount * 0.85) ? 2 : job.maxWorkers;
          const effectiveCap = Math.max(1, Math.min(job.maxWorkers, job.rateLimitCap, systemCap));
          if (effectiveCap < job.maxWorkers) {
            job.lastEffectiveCap = effectiveCap;
          }

          while (
            !job.cancelRequested &&
            !closed &&
            job.queue.length > 0 &&
            activeCount < effectiveCap &&
            freeSlots.length > 0
          ) {
            const entry = job.queue.shift();
            const slot = freeSlots.shift();
            if (!entry || slot === undefined) break;

            activeCount++;
            const delayBeforeLaunch = firstRampSlot < job.maxWorkers ? (firstRampSlot * staggerMs) : 0;
            firstRampSlot++;

            void (async () => {
              try {
                if (delayBeforeLaunch > 0) {
                  await sleep(delayBeforeLaunch);
                }
                if (job.cancelRequested || closed) {
                  return;
                }

                let outcome;
                if (job.dryRun) {
                  const mock = dryRunExtract([entry.listing])[0];
                  outcome = { status: 'ok', result: mock };
                } else if (job.provider === 'gemini-api') {
                  outcome = await runSingleAdGemini(job, entry.listing);
                } else {
                  outcome = await runSingleAdCli(job, entry.listing, slot);
                }

                if (outcome.status === 'cancelled' || job.cancelRequested || closed) {
                  return;
                }

                const entryRetries = Number(entry.retries) || 0;
                if (outcome.status === 'error' && outcome.rateLimited && entryRetries < job.maxRateLimitRetries) {
                  entry.retries = entryRetries + 1;
                  entry.retried = true;
                  job.rateLimitRetries++;
                  job.rateLimitCap = job.rateLimitCap > 2 ? 2 : 1;
                  const waitMs = Math.max(rateLimitBackoffMs, Number(outcome.retryAfterMs) || 0);
                  logger?.warn('agy-pool', 'rate_limit_step_down', {
                    jobId: job.id,
                    canonicalId: entry.listing.canonicalId,
                    nextCap: job.rateLimitCap,
                    waitMs
                  });
                  job.backoffCount++;
                  const retryTimer = setTimeout(() => {
                    pendingTimers.delete(retryTimer);
                    job.backoffCount--;
                    if (!job.cancelRequested && !closed) {
                      job.queue.unshift(entry);
                      void pump();
                    } else {
                      checkDone();
                    }
                  }, waitMs);
                  pendingTimers.add(retryTimer);
                  return;
                }

                job.completedCount++;
                if (outcome.status === 'ok' && outcome.result) {
                  const llmObj = {
                    ...normalizeLlmResult(outcome.result),
                    descriptionHash: entry.descHash,
                    model: job.model,
                    ...(job.dryRun ? { dryRun: true } : {}),
                    analyzedAt: new Date().toISOString()
                  };
                  if (canWriteDb()) {
                    db.mergeListingLlm(entry.listing.canonicalId, llmObj);
                  }
                  job.succeededCount++;
                  emitJobEvent(job, 'item', {
                    jobId: job.id,
                    canonicalId: entry.listing.canonicalId,
                    llm: llmObj,
                    completed: job.completedCount,
                    totalQueued: job.totalQueued,
                    failed: job.errorCount
                  });
                } else {
                  job.errorCount++;
                  job.lastError = String(outcome.error || 'Unknown error').split(/\r?\n/)[0].slice(0, 220);
                  logger?.warn('agy-pool', 'item_failed', {
                    jobId: job.id,
                    canonicalId: entry.listing.canonicalId,
                    error: outcome.error || 'Unknown error'
                  });
                }

                emitJobEvent(job, 'progress', {
                  jobId: job.id,
                  completed: job.completedCount,
                  total: job.totalQueued,
                  totalQueued: job.totalQueued,
                  canonicalId: entry.listing.canonicalId,
                  failed: job.errorCount
                });
              } finally {
                activeCount--;
                freeSlots.push(slot);
                freeSlots.sort((a, b) => a - b);
                if (!checkDone()) {
                  void pump();
                }
              }
            })();
          }
        } finally {
          pumping = false;
        }
      };

      void pump();
    });

    if (job.cancelRequested || closed) {
      finalizeCancelled(job);
      return;
    }

    job.finalized = true;
    job.finishedMs = Date.now();
    job.finishedAt = new Date().toISOString();
    job.status = 'completed';
    const scorecard = saveScorecard(job);
    emitJobEvent(job, 'completed', {
      jobId: job.id,
      status: scorecard.status,
      scorecard,
      listings: canWriteDb() ? db.getListings() : []
    });
    logger?.info('agy-pool', 'job_completed', {
      jobId: job.id,
      status: scorecard.status,
      verified: scorecard.verified,
      totalQueued: job.totalQueued,
      cachedSkipped: job.cachedSkipped,
      apiErrors: scorecard.apiErrors,
      elapsedMs: scorecard.elapsedMs
    });
  }

  /**
   * @param {any} [requestOpts]
   */
  function startJob(requestOpts = {}) {
    const rOpts = requestOpts || {};
    const statusInfo = getStatus();
    const dryRun = Boolean(rOpts.dryRun);
    if (!dryRun && !statusInfo.available) {
      const msg = provider === 'gemini-api'
        ? 'GEMINI_API_KEY is not configured on this server'
        : 'agy CLI binary not found on this machine';
      throw Object.assign(new Error(msg), { statusCode: 503 });
    }

    const model = provider === 'gemini-api'
      ? resolveGeminiModel(rOpts.model, geminiClient?.defaultModel)
      : normalizeAgyModel(rOpts.model);
    const force = Boolean(rOpts.force);
    const limit = Math.max(1, Math.min(50, Number(rOpts.limit) || 10));
    const timeoutSec = Math.max(10, Number(rOpts.timeoutSec) || defaultTimeoutSec);
    const baseConc = provider === 'gemini-api' ? geminiConcurrency : defaultConcurrency;
    const maxWorkers = Math.max(1, Math.min(baseConc, Number(rOpts.maxWorkers) || baseConc));

    const allListings = Array.isArray(rOpts.listingsOverride)
      ? rOpts.listingsOverride
      : (canWriteDb() ? db.getListings() : []);

    let candidates;
    if (Array.isArray(rOpts.canonicalIds) && rOpts.canonicalIds.length > 0) {
      const byId = new Map(allListings.map((l) => [l.canonicalId, l]));
      candidates = rOpts.canonicalIds
        .map((id) => byId.get(id))
        .filter((l) => l && String(l.description || '').trim().length >= 5);
    } else {
      candidates = allListings
        .filter((l) => l && !l.disqualified && String(l.description || '').trim().length >= 5)
        .slice(0, limit);
    }

    const queue = [];
    let cachedSkipped = 0;
    for (let i = 0; i < candidates.length; i++) {
      const item = candidates[i];
      const descHash = computeDescriptionHash(item.description);
      if (!force && descHash && item.llm && item.llm.descriptionHash === descHash) {
        cachedSkipped++;
        continue;
      }
      queue.push({ listing: item, descHash, retried: false });
    }

    const id = 'agy_' + Date.now().toString(36) + '_' + (++jobSeq);
    const job = {
      id,
      provider,
      status: queue.length === 0 ? 'completed' : 'running',
      finalized: false,
      model,
      dryRun,
      binPath: statusInfo.binPath,
      maxWorkers,
      rateLimitCap: maxWorkers,
      lastEffectiveCap: maxWorkers,
      maxRateLimitRetries: provider === 'gemini-api' ? 2 : 1,
      timeoutSec,
      totalQueued: queue.length,
      cachedSkipped,
      completedCount: 0,
      succeededCount: 0,
      errorCount: 0,
      lastError: null,
      useDefaultModelFallback: false,
      rateLimitRetries: 0,
      backoffCount: 0,
      cancelRequested: false,
      startedAt: new Date().toISOString(),
      startedMs: Date.now(),
      finishedAt: null,
      finishedMs: null,
      scorecard: null,
      queue,
      activeChildren: new Set(),
      activeControllers: new Set(),
      listeners: new Set(),
      history: []
    };

    jobs.set(id, job);
    if (jobs.size > 50) {
      for (const [oldId, oldJob] of jobs.entries()) {
        if (jobs.size <= 50) break;
        if (oldJob.status !== 'running' && oldId !== id) {
          jobs.delete(oldId);
        }
      }
    }

    if (queue.length === 0) {
      job.finalized = true;
      job.finishedMs = Date.now();
      job.finishedAt = new Date().toISOString();
      const scorecard = saveScorecard(job);
      emitJobEvent(job, 'completed', {
        jobId: id,
        status: scorecard.status,
        scorecard,
        listings: canWriteDb() ? db.getListings() : []
      });
    } else {
      const timer = setTimeout(() => {
        pendingTimers.delete(timer);
        if (closed) return;
        void executeJob(job).catch((err) => {
          job.finalized = true;
          job.status = 'error';
          job.finishedMs = Date.now();
          job.finishedAt = new Date().toISOString();
          logger?.error('agy-pool', 'job_execution_failed', { jobId: id, error: err?.message || String(err) });
          emitJobEvent(job, 'error', { jobId: id, error: err?.message || String(err) });
        });
      }, 10);
      pendingTimers.add(timer);
    }

    return {
      ok: true,
      jobId: id,
      provider: job.provider,
      status: job.status,
      model: job.model,
      totalQueued: job.totalQueued,
      cachedSkipped: job.cachedSkipped,
      streamUrl: `/api/agy/jobs/${encodeURIComponent(id)}/stream`
    };
  }

  function getJob(jobId) {
    const job = jobs.get(jobId);
    if (!job) return null;
    return {
      jobId: job.id,
      provider: job.provider,
      status: job.status,
      model: job.model,
      dryRun: job.dryRun,
      maxWorkers: job.maxWorkers,
      lastEffectiveCap: job.lastEffectiveCap,
      totalQueued: job.totalQueued,
      cachedSkipped: job.cachedSkipped,
      completed: job.completedCount,
      succeeded: job.succeededCount,
      failed: job.errorCount,
      rateLimitRetries: job.rateLimitRetries,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      scorecard: job.scorecard
    };
  }

  function cancelJob(jobId) {
    const job = jobs.get(jobId);
    if (!job) return null;
    if (job.status !== 'running') {
      return { ok: true, jobId: job.id, status: job.status };
    }
    job.cancelRequested = true;
    job.status = 'cancelled';
    job.queue.length = 0;

    for (const childEntry of job.activeChildren) {
      killChildGroup(childEntry.child, childEntry.pid);
    }
    for (const controller of job.activeControllers) {
      try {
        controller.abort();
      } catch (err) {
        logger?.debug('agy-pool', 'controller_abort_failed', { jobId: job.id, error: err?.message || String(err) });
      }
    }

    if (job.activeChildren.size === 0 && job.activeControllers.size === 0) {
      finalizeCancelled(job);
    }

    return { ok: true, jobId: job.id, status: 'cancelled' };
  }

  /**
   * @param {string} jobId
   * @param {import('node:http').ServerResponse} res
   */
  function subscribeJobStream(jobId, res) {
    const job = jobs.get(jobId);
    if (!job || closed) return false;

    res.writeHead(200, SSE_HEADERS);
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }
    if (!job.finalized && !res.writableEnded) {
      res.write(': connected\n\n');
    }

    for (let i = 0; i < job.history.length; i++) {
      if (res.writableEnded) break;
      const h = job.history[i];
      res.write(`event: ${h.eventName}\ndata: ${JSON.stringify(h.payload)}\n\n`);
    }
    if (job.finalized) {
      if (!res.writableEnded) res.end();
      return true;
    }

    activeStreams.add(res);
    const stopHeartbeat = attachSseHeartbeat(res, { logger, moduleName: 'agy-pool' });
    activeHeartbeats.add(stopHeartbeat);
    const cleanupStream = () => {
      stopHeartbeat();
      activeHeartbeats.delete(stopHeartbeat);
      job.listeners.delete(writeChunk);
      activeStreams.delete(res);
    };
    const writeChunk = (chunk) => {
      if (!res.writableEnded) res.write(chunk);
      if (job.finalized) {
        cleanupStream();
        if (!res.writableEnded) res.end();
      }
    };
    job.listeners.add(writeChunk);
    res.on('close', cleanupStream);
    return true;
  }

  function close() {
    closed = true;
    for (const timer of pendingTimers) {
      clearTimeout(timer);
    }
    pendingTimers.clear();
    for (const stopHeartbeat of activeHeartbeats) {
      stopHeartbeat();
    }
    activeHeartbeats.clear();
    for (const [id, job] of jobs.entries()) {
      if (job.status === 'running') {
        cancelJob(id);
      }
      job.listeners.clear();
    }
    for (const res of activeStreams) {
      try {
        if (!res.writableEnded) res.end();
      } catch (err) {
        logger?.debug('agy-pool', 'sse_close_error', { error: err?.message || String(err) });
      }
    }
    activeStreams.clear();
  }

  return {
    getStatus,
    getActiveJobCount,
    startJob,
    getJob,
    cancelJob,
    subscribeJobStream,
    readSystemPressure,
    close
  };
}

export default createAgyPool;
