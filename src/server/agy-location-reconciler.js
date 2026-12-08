/**
 * src/server/agy-location-reconciler.js
 * One-time LLM reasoning & validation pass via local `agy` CLI to reconcile
 * unmatched `over.org.il` (CBS/Tax Authority) neighborhood names against
 * canonical Yad2 neighborhood entries in `config/yad2-locations.json`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildAliasReconciliationPrompt,
  normalizeAliasReconciliationResult
} from '../core/yad2-locations.js';
import { normalizeNeighbourhoodName } from '../core/yad2-parser.js';
import { parseJsonResponseText } from '../core/llm-ad-parser.js';
import { normalizeAgyModel, resolveAgyBinary } from './agy-pool.js';
import { createGeminiClient, resolveGeminiModel, resolveLlmProviderConfig } from './gemini-client.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_SCHEMA_PATH = path.resolve(__dirname, 'schemas/location-aliases.schema.json');
const INVALID_MODEL_RE = /invalid model selection|is not recognized as a known model/i;

/**
 * Extracts a `{ matches: [...] }` payload from `agy --output-format json` CLI output.
 * @param {string} stdoutText
 */
export function extractAliasResultFromCliOutput(stdoutText) {
  const parsed = parseJsonResponseText(stdoutText);
  if (!parsed || typeof parsed !== 'object') return null;
  if (Array.isArray(parsed.matches)) return parsed;
  const envelopeKeys = ['structured_output', 'output', 'result', 'response', 'text', 'content'];
  for (let i = 0; i < envelopeKeys.length; i++) {
    const val = parsed[envelopeKeys[i]];
    if (val && typeof val === 'object' && Array.isArray(val.matches)) {
      return val;
    }
    if (typeof val === 'string') {
      const inner = parseJsonResponseText(val);
      if (inner && typeof inner === 'object' && Array.isArray(inner.matches)) {
        return inner;
      }
    }
  }
  return null;
}

/**
 * @param {object} [options]
 */
export function createAgyLocationReconciler(options = {}) {
  const opts = options || {};
  const rootDir = opts.rootDir || process.cwd();
  const logger = opts.logger || null;
  const fsImpl = opts.fsImpl || fs;
  const spawnImpl = opts.spawnImpl || spawn;
  const schemaPath = opts.schemaPath || DEFAULT_SCHEMA_PATH;
  const defaultModel = normalizeAgyModel(opts.model || 'gemini-4-hydrogen-medium');
  const providerCfg = resolveLlmProviderConfig(opts);
  const provider = providerCfg.provider;
  const geminiClient = opts.geminiClient || (provider === 'gemini-api'
    ? createGeminiClient({
        apiKey: providerCfg.apiKey,
        backend: opts.geminiBackend,
        defaultModel: opts.geminiModel,
        rpm: opts.geminiRpm,
        fetchImpl: opts.fetchImpl,
        logger
      })
    : null);

  /** @type {any} */
  let cachedAliasSchema;
  function getAliasSchema() {
    if (cachedAliasSchema !== undefined) return cachedAliasSchema;
    try {
      cachedAliasSchema = JSON.parse(fsImpl.readFileSync(schemaPath, 'utf8'));
    } catch (err) {
      logger?.warn('agy-locations', 'schema_read_failed', { schemaPath, error: err?.message || String(err) });
      cachedAliasSchema = null;
    }
    return cachedAliasSchema;
  }

  function killChildGroup(child) {
    const pid = Number(child?.pid);
    if (!Number.isFinite(pid) || pid <= 0) return;
    try {
      process.kill(-pid, 'SIGTERM');
    } catch (err) {
      logger?.debug?.('agy-locations', 'kill_pgid_fallback', { pid, error: err?.message || String(err) });
      try {
        if (child && typeof child.kill === 'function') child.kill('SIGTERM');
      } catch (err2) {
        logger?.debug?.('agy-locations', 'kill_child_failed', { pid, error: err2?.message || String(err2) });
      }
    }
  }

  function invokeAgyOnce({ binPath, prompt, model, timeoutSec, omitModel = false }) {
    return new Promise((resolve) => {
      const sandboxDir = path.join(rootDir, 'data/agy-sandbox');
      const logsDir = path.join(rootDir, 'data/logs');
      fsImpl.mkdirSync(sandboxDir, { recursive: true });
      fsImpl.mkdirSync(logsDir, { recursive: true });

      const logFile = path.join(logsDir, 'agy-locations.log');
      const useModel = !omitModel && Boolean(model) && model !== 'default';
      const args = [
        '--output-format', 'json',
        '--json-schema', schemaPath,
        '--disable-slash-commands',
        '--print-timeout', `${timeoutSec}s`,
        ...(useModel ? ['--model', model] : ['--effort', 'medium']),
        '--log-file', logFile,
        '--print', prompt
      ];

      let child;
      try {
        child = spawnImpl(binPath, args, {
          cwd: sandboxDir,
          env: {
            ...process.env,
            PATH: `/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || ''}`,
            LANG: 'en_US.UTF-8'
          },
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe']
        });
      } catch (err) {
        resolve({ ok: false, invalidModel: false, stdout: '', stderr: '', error: err?.message || String(err) });
        return;
      }

      let stdout = '';
      let stderr = '';
      let settled = false;

      const watchdog = setTimeout(() => {
        if (settled) return;
        logger?.warn('agy-locations', 'reconcile_timeout_killed', { pid: child.pid });
        killChildGroup(child);
      }, (timeoutSec + 10) * 1000);
      if (typeof watchdog.unref === 'function') watchdog.unref();

      const finish = (res) => {
        if (settled) return;
        settled = true;
        clearTimeout(watchdog);
        resolve(res);
      };

      if (child.stdout && typeof child.stdout.on === 'function') {
        child.stdout.on('data', (d) => { stdout += String(d); });
      }
      if (child.stderr && typeof child.stderr.on === 'function') {
        child.stderr.on('data', (d) => { stderr += String(d); });
      }

      child.on('error', (err) => {
        const combined = `${stderr}\n${stdout}\n${err?.message || ''}`;
        finish({
          ok: false,
          invalidModel: INVALID_MODEL_RE.test(combined),
          stdout,
          stderr,
          error: err?.message || String(err)
        });
      });

      child.on('close', (code) => {
        const combined = `${stderr}\n${stdout}`;
        if (code !== 0) {
          finish({
            ok: false,
            invalidModel: INVALID_MODEL_RE.test(combined),
            stdout,
            stderr,
            error: stderr.trim() || `agy exited with code ${code}`
          });
          return;
        }
        finish({ ok: true, invalidModel: false, stdout, stderr, error: null });
      });
    });
  }

  /**
   * Reconciles unmatched over.org.il neighborhood names against Yad2 entries.
   * @param {{ cityName: string, cityCode: number|string, overNames: string[], yad2Entries: Array<{ yad2Id: number, name: string, aliases?: string[] }>, knownUnmappedNames?: string[], model?: string, timeoutSec?: number }} params
   */
  async function reconcileCityAliases(params) {
    const p = /** @type {any} */ (params || {});
    const cityName = String(p.cityName || '').trim();
    const cityCode = Number(p.cityCode) || 0;
    const overNames = Array.isArray(p.overNames) ? p.overNames : [];
    const yad2Entries = Array.isArray(p.yad2Entries) ? p.yad2Entries : [];
    const knownUnmappedList = Array.isArray(p.knownUnmappedNames) ? p.knownUnmappedNames : [];
    const timeoutSec = Math.max(10, Number(p.timeoutSec) || 45);
    const model = normalizeAgyModel(p.model || defaultModel);

    if (!cityCode || overNames.length === 0 || yad2Entries.length === 0) {
      return { ok: true, skipped: true, unmatchedCount: 0, matches: [], rejectedCount: 0 };
    }

    // Filter out names already known in Yad2 canonical names, aliases, or confirmed unmapped names
    const knownKeys = new Set();
    const validIds = new Set();
    for (let i = 0; i < yad2Entries.length; i++) {
      const e = yad2Entries[i];
      if (!e || !e.yad2Id) continue;
      validIds.add(Number(e.yad2Id));
      const cKey = normalizeNeighbourhoodName(e.name);
      if (cKey) knownKeys.add(cKey);
      if (Array.isArray(e.aliases)) {
        for (let j = 0; j < e.aliases.length; j++) {
          const aKey = normalizeNeighbourhoodName(e.aliases[j]);
          if (aKey) knownKeys.add(aKey);
        }
      }
    }

    const knownUnmappedKeys = new Set(
      knownUnmappedList.map((n) => normalizeNeighbourhoodName(n)).filter(Boolean)
    );

    const unmatchedOverNames = Array.from(new Set(
      overNames
        .map((n) => String(n || '').trim())
        .filter((n) => {
          const k = normalizeNeighbourhoodName(n);
          return Boolean(k) && !knownKeys.has(k) && !knownUnmappedKeys.has(k);
        })
    ));

    if (unmatchedOverNames.length === 0) {
      return { ok: true, skipped: true, unmatchedCount: 0, matches: [], rejectedCount: 0 };
    }

    const prompt = buildAliasReconciliationPrompt({
      cityName,
      cityCode,
      overNames: unmatchedOverNames,
      yad2Entries
    });

    if (provider === 'gemini-api') {
      if (!geminiClient || !geminiClient.isConfigured()) {
        logger?.debug?.('agy-locations', 'gemini_unavailable_skip_reconcile', { cityCode, cityName });
        return { ok: false, skipped: true, unmatchedCount: unmatchedOverNames.length, matches: [], rejectedCount: 0 };
      }

      const fallbackModel = geminiClient.defaultModel || 'gemini-2.5-flash';
      const targetModel = resolveGeminiModel(p.model || defaultModel, fallbackModel);
      let apiRes = await geminiClient.generateJson({
        prompt,
        schema: getAliasSchema(),
        model: targetModel,
        timeoutMs: timeoutSec * 1000
      });
      if (!apiRes.ok && apiRes.invalidModel && targetModel !== fallbackModel) {
        logger?.warn('agy-locations', 'reconcile_model_fallback', { model: targetModel, fallbackModel, cityCode });
        apiRes = await geminiClient.generateJson({
          prompt,
          schema: getAliasSchema(),
          model: fallbackModel,
          timeoutMs: timeoutSec * 1000
        });
      }
      if (!apiRes.ok) {
        logger?.warn('agy-locations', 'reconcile_gemini_failed', { cityCode, cityName, error: apiRes.error });
        return { ok: false, skipped: false, unmatchedCount: unmatchedOverNames.length, matches: [], rejectedCount: 0, error: apiRes.error };
      }

      const extracted = apiRes.data && Array.isArray(apiRes.data.matches)
        ? apiRes.data
        : extractAliasResultFromCliOutput(apiRes.rawText || '');
      const normalized = normalizeAliasReconciliationResult(extracted, validIds, 0.75);
      logger?.info('agy-locations', 'llm_aliases_reconciled', {
        provider: 'gemini-api',
        cityCode,
        cityName,
        unmatchedCount: unmatchedOverNames.length,
        matchedCount: normalized.matches.length,
        rejectedCount: normalized.rejectedCount
      });

      return {
        ok: true,
        skipped: false,
        provider: 'gemini-api',
        unmatchedCount: unmatchedOverNames.length,
        matches: normalized.matches,
        rejectedCount: normalized.rejectedCount
      };
    }

    const binPath = resolveAgyBinary({ agyBin: opts.agyBin, fsImpl });
    if (!binPath) {
      logger?.debug?.('agy-locations', 'agy_unavailable_skip_reconcile', { cityCode, cityName });
      return { ok: false, skipped: true, unmatchedCount: unmatchedOverNames.length, matches: [], rejectedCount: 0 };
    }

    let cliRes = await invokeAgyOnce({ binPath, prompt, model, timeoutSec, omitModel: false });
    if (!cliRes.ok && cliRes.invalidModel) {
      logger?.warn('agy-locations', 'reconcile_model_fallback', { model, cityCode });
      cliRes = await invokeAgyOnce({ binPath, prompt, model, timeoutSec, omitModel: true });
    }

    if (!cliRes.ok) {
      logger?.warn('agy-locations', 'reconcile_cli_failed', { cityCode, cityName, error: cliRes.error });
      return { ok: false, skipped: false, unmatchedCount: unmatchedOverNames.length, matches: [], rejectedCount: 0, error: cliRes.error };
    }

    const extracted = extractAliasResultFromCliOutput(cliRes.stdout);
    const normalized = normalizeAliasReconciliationResult(extracted, validIds, 0.75);
    logger?.info('agy-locations', 'llm_aliases_reconciled', {
      cityCode,
      cityName,
      unmatchedCount: unmatchedOverNames.length,
      matchedCount: normalized.matches.length,
      rejectedCount: normalized.rejectedCount
    });

    return {
      ok: true,
      skipped: false,
      unmatchedCount: unmatchedOverNames.length,
      matches: normalized.matches,
      rejectedCount: normalized.rejectedCount
    };
  }

  return {
    reconcileCityAliases
  };
}

export default createAgyLocationReconciler;
