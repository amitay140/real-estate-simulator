/**
 * src/server/logger.js
 * Rotating JSONL Server Logger (`data/logs/app.jsonl`) + Query Helper.
 * Redacts API keys / tokens before persisting to disk.
 */

import fs from 'node:fs';
import path from 'node:path';
import { redactSecrets } from '../core/app-logger.js';

const LEVEL_RANK = { debug: 0, info: 1, warn: 2, error: 3 };

/**
 * @param {object} [options]
 */
export function createServerLogger(options = {}) {
  const opts = options || {};
  const logFile = opts.logFile || path.resolve(process.cwd(), 'data/logs/app.jsonl');
  const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : 5 * 1024 * 1024;
  const maxFiles = Number(opts.maxFiles) > 0 ? Number(opts.maxFiles) : 3;

  function ensureDir() {
    fs.mkdirSync(path.dirname(logFile), { recursive: true });
  }

  function rotateIfNeeded(pendingBytes = 0) {
    try {
      if (!fs.existsSync(logFile)) return false;
      const stat = fs.statSync(logFile);
      if (stat.size + pendingBytes <= maxBytes) return false;

      for (let i = maxFiles - 1; i >= 1; i--) {
        const src = `${logFile}.${i}`;
        const dst = `${logFile}.${i + 1}`;
        if (fs.existsSync(src)) {
          if (i + 1 > maxFiles) {
            fs.unlinkSync(src);
          } else {
            fs.renameSync(src, dst);
          }
        }
      }
      if (maxFiles >= 1) {
        fs.renameSync(logFile, `${logFile}.1`);
      } else {
        fs.unlinkSync(logFile);
      }
      return true;
    } catch (err) {
      console.error('[server-logger] rotate failed:', err?.message || err);
      return false;
    }
  }

  /**
   * @param {any} raw
   */
  function normalizeEntry(raw) {
    const e = raw && typeof raw === 'object' ? raw : { event: String(raw || 'unknown') };
    const lvl = e.level && LEVEL_RANK[e.level] !== undefined ? e.level : 'info';
    const meta = e.meta !== undefined ? redactSecrets(e.meta) : undefined;
    return {
      ts: typeof e.ts === 'string' && e.ts ? e.ts : new Date().toISOString(),
      level: lvl,
      module: String(e.module || 'server'),
      event: String(e.event || 'log'),
      ...(e.runId ? { runId: String(e.runId) } : {}),
      ...(Number.isFinite(e.durationMs) ? { durationMs: Math.round(e.durationMs) } : {}),
      ...(meta !== undefined ? { meta } : {})
    };
  }

  /**
   * @param {any[]} entries
   */
  function appendEntries(entries) {
    const list = Array.isArray(entries) ? entries : [entries];
    if (list.length === 0) return 0;

    ensureDir();
    const lines = list.map((item) => JSON.stringify(normalizeEntry(item)) + '\n');
    const chunk = lines.join('');
    rotateIfNeeded(Buffer.byteLength(chunk, 'utf8'));
    fs.appendFileSync(logFile, chunk, 'utf8');
    return list.length;
  }

  /**
   * @param {'debug'|'info'|'warn'|'error'} level
   * @param {string} moduleName
   * @param {string} event
   * @param {any} [meta]
   * @param {any} [extra]
   */
  function log(level, moduleName, event, meta, extra) {
    return appendEntries([{
      ts: new Date().toISOString(),
      level,
      module: moduleName,
      event,
      meta,
      ...(extra || {})
    }]);
  }

  /**
   * @param {{ level?: string, module?: string, runId?: string, query?: string, limit?: number }} [filter]
   */
  function queryLogs(filter = {}) {
    if (!fs.existsSync(logFile)) return [];
    const f = filter || {};
    const minRank = f.level && LEVEL_RANK[f.level] !== undefined ? LEVEL_RANK[f.level] : 0;
    const mod = f.module && f.module !== 'all' ? String(f.module) : null;
    const runId = f.runId ? String(f.runId) : null;
    const q = f.query ? String(f.query).toLowerCase() : '';
    const limit = Number(f.limit) > 0 ? Math.min(2000, Number(f.limit)) : 200;

    const raw = fs.readFileSync(logFile, 'utf8');
    const lines = raw.split('\n').filter(Boolean);
    /** @type {any[]} */
    const parsed = [];

    for (let i = 0; i < lines.length; i++) {
      try {
        const item = JSON.parse(lines[i]);
        if ((LEVEL_RANK[item.level] ?? 1) < minRank) continue;
        if (mod && item.module !== mod) continue;
        if (runId && item.runId !== runId) continue;
        if (q) {
          const text = `${item.module || ''} ${item.event || ''} ${JSON.stringify(item.meta || {})}`.toLowerCase();
          if (!text.includes(q)) continue;
        }
        parsed.push(item);
      } catch (err) {
        console.warn('[server-logger] skipped malformed log line:', err?.message || err);
      }
    }

    return parsed.slice(-limit);
  }

  return {
    logFile,
    appendEntries,
    log,
    info: (mod, evt, meta, extra) => log('info', mod, evt, meta, extra),
    warn: (mod, evt, meta, extra) => log('warn', mod, evt, meta, extra),
    error: (mod, evt, meta, extra) => log('error', mod, evt, meta, extra),
    debug: (mod, evt, meta, extra) => log('debug', mod, evt, meta, extra),
    queryLogs
  };
}

export default createServerLogger;
