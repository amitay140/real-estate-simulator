/**
 * src/core/app-logger.js
 * Standardized Observability & Telemetry Layer for Real Estate vs. Stock Simulator.
 *
 * Pure ES Module (shared between Node 24 server, Vite client, CLI & Vitest).
 * Features:
 *  - Structured JSON log events: { ts, seq, level, module, event, runId, durationMs, meta }
 *  - 500-event ring buffer + optional injected storage persistence
 *  - Normal vs Debug Mode (?debug=1 URL flag or runtime toggle)
 *  - Global window.onerror & unhandledrejection capture
 *  - Per-run Pipeline Scorecard (verified, apiErrors, retries, cacheHitRate, gisCallMs, etc.)
 *  - Extension log ingestion & Sync Health telemetry
 *  - Secret redaction + 1-click Debug Bundle builder
 */

export const MAX_EVENTS = 500;
export const MAX_RUNS = 20;
export const LOGS_STORAGE_KEY = 're_sim_debug_logs_v1';
export const RUNS_STORAGE_KEY = 're_sim_debug_runs_v1';
export const DEBUG_MODE_KEY = 're_sim_debug_mode_v1';

const LEVEL_RANK = { debug: 10, info: 20, warn: 30, error: 40 };
const SECRET_KEY_RE = /api.?key|token|secret|password|authorization|bearer/i;

export function redactString(str) {
  return String(str)
    .replace(/([?&](?:key|api_key|apikey|token|secret)=)[^&\s"']+/gi, '$1[REDACTED]')
    .replace(/(AIza[0-9A-Za-z\-_]{20,})/g, '[REDACTED_API_KEY]')
    .replace(/(Bearer\s+)[A-Za-z0-9._\-~+/]+=*/gi, '$1[REDACTED]');
}

export function redactSecrets(val, depth = 0) {
  if (depth > 8) return '[MAX_DEPTH]';
  if (val === null || val === undefined) return val;
  if (typeof val === 'string') return redactString(val);
  if (typeof val === 'number' || typeof val === 'boolean') return val;
  if (val instanceof Error) {
    return {
      name: val.name,
      message: redactString(val.message || ''),
      stack: val.stack ? redactString(val.stack).slice(0, 1200) : undefined
    };
  }
  if (Array.isArray(val)) {
    return val.slice(0, 100).map((item) => redactSecrets(item, depth + 1));
  }
  if (typeof val === 'object') {
    const out = {};
    const keys = Object.keys(val);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (SECRET_KEY_RE.test(k)) {
        out[k] = val[k] ? '[REDACTED]' : '';
      } else {
        out[k] = redactSecrets(val[k], depth + 1);
      }
    }
    return out;
  }
  return String(val);
}

function safeReadStorage(storage, key) {
  if (!storage || typeof storage.getItem !== 'function') return null;
  try {
    return storage.getItem(key);
  } catch (err) {
    if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn('[app-logger] storage read failed', key, err && err.message ? err.message : String(err));
    }
    return null;
  }
}

function safeWriteStorage(storage, key, val) {
  if (!storage || typeof storage.setItem !== 'function') return false;
  try {
    storage.setItem(key, val);
    return true;
  } catch (err) {
    if (typeof console !== 'undefined' && typeof console.warn === 'function') {
      console.warn('[app-logger] storage write failed', key, err && err.message ? err.message : String(err));
    }
    return false;
  }
}

function detectUrlDebugFlag(locationObj) {
  if (!locationObj || typeof locationObj.search !== 'string') return null;
  const m = locationObj.search.match(/[?&]debug=([^&]+)/i);
  if (!m) return null;
  const v = m[1].toLowerCase();
  if (v === '1' || v === 'true' || v === 'yes') return true;
  if (v === '0' || v === 'false' || v === 'no') return false;
  return null;
}

/**
 * @param {object} [options]
 */
export function createLogger(options = {}) {
  const opts = options || {};
  const maxEvents = Math.max(20, Number(opts.maxEvents) || MAX_EVENTS);
  const maxRuns = Math.max(5, Number(opts.maxRuns) || MAX_RUNS);
  const sessionStore = opts.sessionStorageImpl !== undefined ? opts.sessionStorageImpl : null;
  const localStore = opts.localStorageImpl !== undefined ? opts.localStorageImpl : null;
  const locationObj = opts.locationImpl !== undefined
    ? opts.locationImpl
    : (typeof globalThis !== 'undefined' && globalThis.location ? globalThis.location : null);
  const consoleImpl = opts.consoleImpl !== undefined
    ? opts.consoleImpl
    : (typeof console !== 'undefined' ? console : null);

  let logs = [];
  let runs = [];
  let seq = 0;
  let runSeq = 0;
  let persistTimer = null;
  let handlersInstalled = false;
  const listeners = new Set();
  const ingestedExtIds = new Set();

  let syncHealth = {
    connected: false,
    protocolVersion: 2,
    extVersion: null,
    recording: false,
    lastSyncAt: null,
    lastAckMsgId: null,
    totalSynced: 0,
    lastReason: null,
    lastError: null
  };

  const urlFlag = detectUrlDebugFlag(locationObj);
  let debugMode = urlFlag !== null
    ? urlFlag
    : (localStore ? safeReadStorage(localStore, DEBUG_MODE_KEY) === '1' : Boolean(opts.initialDebugMode));

  (function hydrate() {
    const rawLogs = safeReadStorage(sessionStore, LOGS_STORAGE_KEY);
    if (rawLogs) {
      try {
        const parsed = JSON.parse(rawLogs);
        if (Array.isArray(parsed)) {
          logs = parsed.slice(-maxEvents);
          for (let i = 0; i < logs.length; i++) {
            if (logs[i] && typeof logs[i].seq === 'number' && logs[i].seq > seq) {
              seq = logs[i].seq;
            }
            if (logs[i] && logs[i].extId) {
              ingestedExtIds.add(logs[i].extId);
            }
          }
        }
      } catch (err) {
        logs = [];
        if (consoleImpl && typeof consoleImpl.warn === 'function') {
          consoleImpl.warn('[app-logger] failed to parse persisted logs', err && err.message ? err.message : String(err));
        }
      }
    }
    const rawRuns = safeReadStorage(sessionStore, RUNS_STORAGE_KEY);
    if (rawRuns) {
      try {
        const parsedRuns = JSON.parse(rawRuns);
        if (Array.isArray(parsedRuns)) {
          runs = parsedRuns.slice(-maxRuns);
        }
      } catch (err) {
        runs = [];
        if (consoleImpl && typeof consoleImpl.warn === 'function') {
          consoleImpl.warn('[app-logger] failed to parse persisted runs', err && err.message ? err.message : String(err));
        }
      }
    }
  })();

  function flushPersist() {
    if (persistTimer) {
      clearTimeout(persistTimer);
      persistTimer = null;
    }
    if (sessionStore) {
      safeWriteStorage(sessionStore, LOGS_STORAGE_KEY, JSON.stringify(logs));
      safeWriteStorage(sessionStore, RUNS_STORAGE_KEY, JSON.stringify(runs));
    }
  }

  function schedulePersist() {
    if (!sessionStore) return;
    if (typeof setTimeout !== 'function') {
      flushPersist();
      return;
    }
    if (persistTimer) return;
    persistTimer = setTimeout(() => {
      persistTimer = null;
      flushPersist();
    }, 250);
  }

  function notify(changeType, payload) {
    listeners.forEach((fn) => {
      try {
        fn(changeType, payload);
      } catch (err) {
        if (consoleImpl && typeof consoleImpl.error === 'function') {
          consoleImpl.error('[app-logger] listener error', err && err.message ? err.message : String(err));
        }
      }
    });
  }

  function log(level, moduleName, eventName, meta, extra) {
    const lvl = LEVEL_RANK[level] ? level : 'info';
    const ex = extra || {};
    const entry = {
      ts: ex.ts || new Date().toISOString(),
      seq: ++seq,
      level: lvl,
      module: String(moduleName || 'app'),
      event: String(eventName || 'event'),
      runId: ex.runId || (meta && meta.runId) || null,
      durationMs: typeof ex.durationMs === 'number'
        ? Math.round(ex.durationMs)
        : (meta && typeof meta.durationMs === 'number' ? Math.round(meta.durationMs) : null),
      meta: meta !== undefined ? redactSecrets(meta) : null
    };
    if (ex.extId) entry.extId = ex.extId;

    logs.push(entry);
    if (logs.length > maxEvents) {
      logs.splice(0, logs.length - maxEvents);
    }

    if (debugMode && consoleImpl) {
      const prefix = '[' + entry.module + '] ' + entry.event + (entry.durationMs !== null ? ' (' + entry.durationMs + 'ms)' : '');
      const fn = consoleImpl[lvl] || consoleImpl.log;
      if (typeof fn === 'function') {
        try {
          if (entry.meta !== null) fn.call(consoleImpl, prefix, entry.meta);
          else fn.call(consoleImpl, prefix);
        } catch (err) {
          void err;
        }
      }
    }

    schedulePersist();
    notify('log', entry);
    return entry;
  }

  function debug(moduleName, eventName, meta, extra) { return log('debug', moduleName, eventName, meta, extra); }
  function info(moduleName, eventName, meta, extra) { return log('info', moduleName, eventName, meta, extra); }
  function warn(moduleName, eventName, meta, extra) { return log('warn', moduleName, eventName, meta, extra); }
  function error(moduleName, eventName, meta, extra) { return log('error', moduleName, eventName, meta, extra); }

  function setDebugMode(enabled) {
    debugMode = Boolean(enabled);
    if (localStore) {
      safeWriteStorage(localStore, DEBUG_MODE_KEY, debugMode ? '1' : '0');
    }
    log('info', 'app-logger', 'debug_mode_changed', { debugMode });
    notify('mode', { debugMode });
    return debugMode;
  }

  function isDebugMode() {
    return debugMode;
  }

  function startRun(type, initialMeta) {
    const runId = 'run_' + Date.now().toString(36) + '_' + (++runSeq);
    const scorecard = {
      runId,
      type: String(type || 'pipeline'),
      status: 'running',
      startedAt: new Date().toISOString(),
      _t0: Date.now(),
      finishedAt: null,
      elapsedMs: 0,
      total: 0,
      verified: 0,
      unverified: 0,
      apiErrors: 0,
      retries: 0,
      cacheHits: 0,
      cacheMisses: 0,
      cacheHitRate: 0,
      gisCallMs: null,
      gisFeatures: 0,
      gisInside: 0,
      benchmarksLoaded: 0,
      outliers: 0,
      duplicates: 0,
      meta: initialMeta ? redactSecrets(initialMeta) : {}
    };
    runs.push(scorecard);
    if (runs.length > maxRuns) {
      runs.splice(0, runs.length - maxRuns);
    }
    log('info', scorecard.type, 'run_started', scorecard.meta, { runId });
    schedulePersist();
    notify('run', scorecard);
    return runId;
  }

  function findRun(runId) {
    for (let i = runs.length - 1; i >= 0; i--) {
      if (runs[i] && runs[i].runId === runId) return runs[i];
    }
    return null;
  }

  function recomputeCacheHitRate(sc) {
    const totalLookups = (sc.cacheHits || 0) + (sc.cacheMisses || 0);
    sc.cacheHitRate = totalLookups > 0 ? Math.round((sc.cacheHits / totalLookups) * 1000) / 10 : 0;
  }

  function updateRun(runId, patch) {
    const sc = findRun(runId);
    if (!sc || !patch || typeof patch !== 'object') return null;
    const keys = Object.keys(patch);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k === 'runId' || k === 'startedAt' || k === '_t0') continue;
      sc[k] = k === 'meta' ? redactSecrets(patch[k]) : patch[k];
    }
    recomputeCacheHitRate(sc);
    schedulePersist();
    notify('run', sc);
    return sc;
  }

  function incRunMetric(runId, metricKey, delta = 1) {
    const sc = findRun(runId);
    if (!sc || !metricKey) return null;
    const inc = typeof delta === 'number' ? delta : 1;
    sc[metricKey] = (Number(sc[metricKey]) || 0) + inc;
    recomputeCacheHitRate(sc);
    notify('run', sc);
    return sc;
  }

  function endRun(runId, finalPatch) {
    const sc = findRun(runId);
    if (!sc) return null;
    if (finalPatch && typeof finalPatch === 'object') {
      updateRun(runId, finalPatch);
    }
    sc.finishedAt = new Date().toISOString();
    sc.elapsedMs = typeof sc._t0 === 'number' ? Math.max(0, Date.now() - sc._t0) : (sc.elapsedMs || 0);
    if (sc.status === 'running') {
      sc.status = sc.apiErrors > 0 ? 'partial' : 'completed';
    }
    recomputeCacheHitRate(sc);
    log('info', sc.type, 'run_completed', {
      status: sc.status,
      total: sc.total,
      verified: sc.verified,
      unverified: sc.unverified,
      apiErrors: sc.apiErrors,
      retries: sc.retries,
      cacheHitRate: sc.cacheHitRate,
      gisCallMs: sc.gisCallMs,
      gisInside: sc.gisInside,
      benchmarksLoaded: sc.benchmarksLoaded,
      outliers: sc.outliers,
      duplicates: sc.duplicates
    }, { runId, durationMs: sc.elapsedMs });
    flushPersist();
    notify('run', sc);
    return sc;
  }

  function getRuns() {
    return runs.map((r) => {
      const copy = { ...r };
      delete copy._t0;
      return copy;
    });
  }

  function getLatestRun() {
    const list = getRuns();
    return list.length > 0 ? list[list.length - 1] : null;
  }

  function ingestExtensionLogs(extLogs) {
    if (!Array.isArray(extLogs) || extLogs.length === 0) return 0;
    let added = 0;
    for (let i = 0; i < extLogs.length; i++) {
      const item = extLogs[i];
      if (!item || typeof item !== 'object') continue;
      const dedupKey = item.id || ((item.ts || '') + '|' + (item.module || 'ext') + '|' + (item.event || '') + '|' + (item.seq || ''));
      if (ingestedExtIds.has(dedupKey)) continue;
      ingestedExtIds.add(dedupKey);
      if (ingestedExtIds.size > 1000) {
        const first = ingestedExtIds.values().next().value;
        ingestedExtIds.delete(first);
      }
      log(
        item.level || 'info',
        item.module || 'ext',
        item.event || 'ext_event',
        item.meta || null,
        { ts: item.ts, durationMs: item.durationMs, extId: dedupKey }
      );
      added++;
    }
    return added;
  }

  function updateSyncHealth(patch) {
    if (!patch || typeof patch !== 'object') return { ...syncHealth };
    syncHealth = Object.assign({}, syncHealth, redactSecrets(patch));
    notify('sync', syncHealth);
    return syncHealth;
  }

  function getSyncHealth() {
    return { ...syncHealth };
  }

  function getLogs(filter = {}) {
    const f = filter || {};
    const minRank = f.level && LEVEL_RANK[f.level] ? LEVEL_RANK[f.level] : 0;
    const mod = f.module && f.module !== 'all' ? String(f.module) : null;
    const query = f.query ? String(f.query).trim().toLowerCase() : '';
    return logs.filter((entry) => {
      if (minRank && (LEVEL_RANK[entry.level] || 0) < minRank) return false;
      if (mod && entry.module !== mod) return false;
      if (query) {
        const hay = (entry.module + ' ' + entry.event + ' ' + JSON.stringify(entry.meta || '')).toLowerCase();
        if (hay.indexOf(query) === -1) return false;
      }
      return true;
    });
  }

  function getStats() {
    let errors = 0;
    let warns = 0;
    const modules = new Set();
    for (let i = 0; i < logs.length; i++) {
      const l = logs[i];
      if (l.level === 'error') errors++;
      else if (l.level === 'warn') warns++;
      if (l.module) modules.add(l.module);
    }
    return {
      total: logs.length,
      errors,
      warns,
      modules: Array.from(modules).sort()
    };
  }

  function clearLogs() {
    logs = [];
    ingestedExtIds.clear();
    flushPersist();
    notify('clear', null);
  }

  function installGlobalHandlers(win) {
    const target = win || (typeof globalThis !== 'undefined' ? globalThis : null);
    if (handlersInstalled || !target || typeof target.addEventListener !== 'function') return false;
    handlersInstalled = true;

    target.addEventListener('error', (ev) => {
      const errObj = ev && ev.error;
      error('global', 'window_onerror', {
        message: ev && ev.message ? ev.message : 'Uncaught error',
        filename: ev && ev.filename ? ev.filename : null,
        lineno: ev && ev.lineno ? ev.lineno : null,
        colno: ev && ev.colno ? ev.colno : null,
        stack: errObj && errObj.stack ? String(errObj.stack).slice(0, 1200) : null
      });
    });

    target.addEventListener('unhandledrejection', (ev) => {
      const reason = ev ? ev.reason : 'Unknown rejection';
      error('global', 'unhandled_rejection', {
        reason: reason instanceof Error ? { name: reason.name, message: reason.message, stack: reason.stack } : String(reason)
      });
    });

    return true;
  }

  function buildDebugBundle(extraContext = {}) {
    const extra = extraContext || {};
    const nav = typeof navigator !== 'undefined' ? navigator : {};
    const loc = locationObj || {};
    return redactSecrets({
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      debugMode,
      env: {
        protocol: loc.protocol || 'unknown',
        pathname: loc.pathname || '',
        userAgent: nav.userAgent || 'node',
        language: nav.language || ''
      },
      stats: getStats(),
      syncHealth: getSyncHealth(),
      runs: getRuns(),
      stateSnapshot: extra.stateSnapshot || null,
      cacheStats: extra.cacheStats || null,
      logs: logs.slice()
    });
  }

  function subscribe(fn) {
    if (typeof fn !== 'function') return () => {};
    listeners.add(fn);
    return () => {
      listeners.delete(fn);
    };
  }

  return {
    MAX_EVENTS: maxEvents,
    log,
    debug,
    info,
    warn,
    error,
    isDebugMode,
    setDebugMode,
    startRun,
    updateRun,
    incRunMetric,
    endRun,
    getRuns,
    getLatestRun,
    ingestExtensionLogs,
    updateSyncHealth,
    getSyncHealth,
    getLogs,
    getStats,
    clearLogs,
    flushPersist,
    installGlobalHandlers,
    buildDebugBundle,
    redactSecrets,
    subscribe
  };
}

const defaultLogger = createLogger();

export const log = defaultLogger.log;
export const debug = defaultLogger.debug;
export const info = defaultLogger.info;
export const warn = defaultLogger.warn;
export const error = defaultLogger.error;
export const isDebugMode = defaultLogger.isDebugMode;
export const setDebugMode = defaultLogger.setDebugMode;
export const startRun = defaultLogger.startRun;
export const updateRun = defaultLogger.updateRun;
export const incRunMetric = defaultLogger.incRunMetric;
export const endRun = defaultLogger.endRun;
export const getRuns = defaultLogger.getRuns;
export const getLatestRun = defaultLogger.getLatestRun;
export const ingestExtensionLogs = defaultLogger.ingestExtensionLogs;
export const updateSyncHealth = defaultLogger.updateSyncHealth;
export const getSyncHealth = defaultLogger.getSyncHealth;
export const getLogs = defaultLogger.getLogs;
export const getStats = defaultLogger.getStats;
export const clearLogs = defaultLogger.clearLogs;
export const flushPersist = defaultLogger.flushPersist;
export const installGlobalHandlers = defaultLogger.installGlobalHandlers;
export const buildDebugBundle = defaultLogger.buildDebugBundle;
export const subscribe = defaultLogger.subscribe;

const AppLogger = Object.assign(defaultLogger, {
  createLogger,
  redactSecrets,
  redactString,
  LOGS_STORAGE_KEY,
  RUNS_STORAGE_KEY,
  DEBUG_MODE_KEY
});

export default AppLogger;
