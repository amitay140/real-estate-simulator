/**
 * src/core/over-api.js
 * Resilient REST client for over.org.il (or local server proxy /api/over).
 *
 * Pure ES Module: in-memory + optional injected storage/cache adapter,
 * in-flight request deduplication, HTTP 429/5xx exponential backoff + Retry-After,
 * and structured observability via AppLogger.
 */
import defaultLogger from './app-logger.js';

export const DEFAULT_BASE_URL = 'https://www.over.org.il/api';
const DEFAULT_TIMEOUT_MS = 12000;
const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_RETRY_BASE_MS = 350;
const DEFAULT_RETRY_MAX_MS = 10000;
const STORAGE_PREFIX = 'over_api_cache_v1_';

export function cleanTabularString(val) {
  if (val === null || val === undefined) return '';
  if (typeof val !== 'string') return val;
  return val.replace(/[\s\u00a0]+/g, ' ').trim();
}

export function buildQueryString(params) {
  if (!params || typeof params !== 'object') return '';
  const keys = Object.keys(params).sort();
  const parts = [];
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    const v = params[k];
    if (v === undefined || v === null || v === '') continue;
    parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
  }
  return parts.length > 0 ? '?' + parts.join('&') : '';
}

export function parseRetryAfterMs(resp, maxMs = DEFAULT_RETRY_MAX_MS) {
  if (!resp || !resp.headers) return null;
  let raw = null;
  if (typeof resp.headers.get === 'function') {
    raw = resp.headers.get('Retry-After') || resp.headers.get('retry-after');
  } else if (typeof resp.headers === 'object') {
    raw = resp.headers['Retry-After'] || resp.headers['retry-after'] || null;
  }
  if (!raw) return null;
  const secs = Number(raw);
  if (Number.isFinite(secs) && secs >= 0) {
    return Math.min(maxMs, Math.round(secs * 1000));
  }
  const dt = Date.parse(raw);
  if (Number.isFinite(dt)) {
    const delta = dt - Date.now();
    return delta > 0 ? Math.min(maxMs, delta) : 0;
  }
  return null;
}

function isRetryableStatus(status) {
  return status === 429 || (status >= 500 && status <= 599);
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * @param {object} [options]
 */
export function createClient(options = {}) {
  const provided = options || {};
  const logger = provided.logger || defaultLogger;

  function emitLog(level, event, meta, extra) {
    const activeLogger = provided.logger || defaultLogger || logger;
    if (activeLogger && typeof activeLogger.log === 'function') {
      activeLogger.log(level, 'over-api', event, meta, extra);
    }
  }

  const opts = {
    baseUrl: DEFAULT_BASE_URL,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    cacheTtlMs: DEFAULT_CACHE_TTL_MS,
    maxRetries: DEFAULT_MAX_RETRIES,
    retryBaseDelayMs: DEFAULT_RETRY_BASE_MS,
    retryMaxDelayMs: DEFAULT_RETRY_MAX_MS,
    sleepImpl: defaultSleep,
    randomImpl: Math.random,
    fetchImpl: typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null,
    storageImpl: null,
    cacheAdapter: null,
    ...provided
  };

  const memCache = new Map();
  const inFlight = new Map();

  async function readCache(key) {
    const now = Date.now();
    const memEntry = memCache.get(key);
    if (memEntry && now < memEntry.expiresAt) {
      return memEntry.value;
    }
    if (memEntry) memCache.delete(key);

    if (opts.cacheAdapter && typeof opts.cacheAdapter.get === 'function') {
      try {
        const hit = await opts.cacheAdapter.get(key);
        if (hit !== null && hit !== undefined) {
          memCache.set(key, { expiresAt: now + opts.cacheTtlMs, value: hit });
          return hit;
        }
      } catch (err) {
        emitLog('warn', 'cache_adapter_read_error', { key: key.slice(0, 80), error: err && err.message ? err.message : String(err) });
      }
    }

    if (opts.storageImpl) {
      try {
        const raw = opts.storageImpl.getItem(STORAGE_PREFIX + key);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && now < parsed.expiresAt) {
            memCache.set(key, parsed);
            return parsed.value;
          }
          opts.storageImpl.removeItem(STORAGE_PREFIX + key);
        }
      } catch (err) {
        emitLog('warn', 'cache_read_error', { key: key.slice(0, 80), error: err && err.message ? err.message : String(err) });
      }
    }
    return null;
  }

  async function writeCache(key, value) {
    const entry = { expiresAt: Date.now() + opts.cacheTtlMs, value };
    memCache.set(key, entry);
    if (opts.cacheAdapter && typeof opts.cacheAdapter.set === 'function') {
      try {
        await opts.cacheAdapter.set(key, value, opts.cacheTtlMs);
      } catch (err) {
        emitLog('warn', 'cache_adapter_write_error', { key: key.slice(0, 80), error: err && err.message ? err.message : String(err) });
      }
    }
    if (opts.storageImpl) {
      try {
        opts.storageImpl.setItem(STORAGE_PREFIX + key, JSON.stringify(entry));
      } catch (err) {
        emitLog('debug', 'cache_write_quota', { key: key.slice(0, 80), error: err && err.message ? err.message : String(err) });
      }
    }
  }

  function clearCache() {
    memCache.clear();
    if (opts.cacheAdapter && typeof opts.cacheAdapter.clear === 'function') {
      try {
        opts.cacheAdapter.clear();
      } catch (err) {
        emitLog('warn', 'cache_adapter_clear_error', { error: err && err.message ? err.message : String(err) });
      }
    }
    if (opts.storageImpl) {
      try {
        const toRemove = [];
        for (let i = 0; i < opts.storageImpl.length; i++) {
          const k = opts.storageImpl.key(i);
          if (k && k.indexOf(STORAGE_PREFIX) === 0) toRemove.push(k);
        }
        for (let i = 0; i < toRemove.length; i++) {
          opts.storageImpl.removeItem(toRemove[i]);
        }
      } catch (err) {
        emitLog('warn', 'cache_clear_error', { error: err && err.message ? err.message : String(err) });
      }
    }
  }

  async function fetchJson(pathWithQuery, requestOpts = {}) {
    const reqOpts = requestOpts || {};
    const cacheKey = pathWithQuery;
    const runId = reqOpts.runId || null;

    if (!reqOpts.bypassCache) {
      const cached = await readCache(cacheKey);
      if (cached !== null) {
        emitLog('debug', 'cache_hit', { path: pathWithQuery.slice(0, 120) }, { runId, durationMs: 0 });
        return { ok: true, data: cached, fromCache: true, status: 200, retries: 0, durationMs: 0 };
      }
    }

    if (inFlight.has(cacheKey)) {
      return inFlight.get(cacheKey);
    }

    const runner = (async () => {
      const t0 = Date.now();
      if (typeof opts.fetchImpl !== 'function') {
        emitLog('error', 'fetch_unavailable', { path: pathWithQuery.slice(0, 120) }, { runId });
        return {
          ok: false,
          offline: true,
          status: 0,
          retries: 0,
          durationMs: 0,
          error: 'fetch API unavailable in this environment'
        };
      }

      const url = opts.baseUrl + pathWithQuery;
      const maxRetries = Math.max(0, Number(reqOpts.maxRetries !== undefined ? reqOpts.maxRetries : opts.maxRetries) || 0);
      let retries = 0;

      try {
        for (let attempt = 0; attempt <= maxRetries; attempt++) {
          let controller = null;
          let timer = null;
          /** @type {RequestInit} */
          const fetchInit = { method: 'GET', headers: { Accept: 'application/json' } };

          if (typeof AbortController === 'function' && opts.timeoutMs > 0) {
            controller = new AbortController();
            fetchInit.signal = controller.signal;
            timer = setTimeout(() => {
              try {
                controller.abort();
              } catch (abortErr) {
                emitLog('debug', 'abort_error', { path: pathWithQuery.slice(0, 80), error: abortErr && abortErr.message ? abortErr.message : String(abortErr) }, { runId });
              }
            }, opts.timeoutMs);
          }

          let resp = null;
          let netErr = null;
          try {
            resp = await opts.fetchImpl(url, fetchInit);
          } catch (err) {
            netErr = err;
          } finally {
            if (timer) clearTimeout(timer);
          }

          if (netErr) {
            const isAbort = netErr && netErr.name === 'AbortError';
            const errMsg = isAbort
              ? 'Request timed out (' + opts.timeoutMs + 'ms)'
              : (netErr && netErr.message ? netErr.message : 'Network error');

            if (attempt < maxRetries) {
              retries++;
              const jitter = Math.round((opts.randomImpl() || 0) * 120);
              const delayMs = Math.min(opts.retryMaxDelayMs, opts.retryBaseDelayMs * Math.pow(2, attempt) + jitter);
              emitLog('warn', 'http_retry', { path: pathWithQuery.slice(0, 120), attempt: attempt + 1, reason: errMsg, delayMs }, { runId });
              await opts.sleepImpl(delayMs);
              continue;
            }

            const elapsed = Date.now() - t0;
            emitLog('error', 'http_network_error', { path: pathWithQuery.slice(0, 120), error: errMsg, retries }, { runId, durationMs: elapsed });
            return {
              ok: false,
              offline: true,
              status: 0,
              retries,
              durationMs: elapsed,
              error: errMsg
            };
          }

          if (!resp || !resp.ok) {
            const status = resp ? resp.status : 0;
            const errMsg = 'HTTP ' + (status || 'error') + (resp && resp.statusText ? ' ' + resp.statusText : '');

            if (isRetryableStatus(status) && attempt < maxRetries) {
              retries++;
              const retryAfterMs = parseRetryAfterMs(resp, opts.retryMaxDelayMs);
              const jitter = Math.round((opts.randomImpl() || 0) * 120);
              const expDelay = Math.min(opts.retryMaxDelayMs, opts.retryBaseDelayMs * Math.pow(2, attempt) + jitter);
              const delayMs = retryAfterMs !== null ? retryAfterMs : expDelay;
              emitLog('warn', 'http_retry', { path: pathWithQuery.slice(0, 120), status, attempt: attempt + 1, delayMs, usedRetryAfter: retryAfterMs !== null }, { runId });
              await opts.sleepImpl(delayMs);
              continue;
            }

            const elapsed = Date.now() - t0;
            emitLog(status >= 500 || status === 429 ? 'error' : 'warn', 'http_error', { path: pathWithQuery.slice(0, 120), status, error: errMsg, retries }, { runId, durationMs: elapsed });
            return {
              ok: false,
              offline: false,
              status,
              retries,
              durationMs: elapsed,
              error: errMsg
            };
          }

          let data;
          try {
            data = await resp.json();
          } catch (parseErr) {
            const elapsed = Date.now() - t0;
            emitLog('error', 'json_parse_error', { path: pathWithQuery.slice(0, 120), status: resp.status, error: parseErr && parseErr.message ? parseErr.message : String(parseErr) }, { runId, durationMs: elapsed });
            return {
              ok: false,
              offline: false,
              status: resp.status,
              retries,
              durationMs: elapsed,
              error: 'Malformed JSON response'
            };
          }

          const elapsed = Date.now() - t0;
          await writeCache(cacheKey, data);
          emitLog('debug', 'http_ok', { path: pathWithQuery.slice(0, 120), status: resp.status, retries }, { runId, durationMs: elapsed });
          return { ok: true, data, fromCache: false, status: resp.status, retries, durationMs: elapsed };
        }
      } finally {
        inFlight.delete(cacheKey);
      }
      return { ok: false, offline: false, status: 0, retries, durationMs: Date.now() - t0, error: 'Retry loop exited' };
    })();

    inFlight.set(cacheKey, runner);
    return runner;
  }

  async function getSettlements(requestOpts) {
    const res = await fetchJson('/deals/settlements', requestOpts);
    if (!res.ok) return res;
    const list = Array.isArray(res.data) ? res.data : (res.data && Array.isArray(res.data.data) ? res.data.data : []);
    return { ok: true, data: list, fromCache: res.fromCache, retries: res.retries || 0, durationMs: res.durationMs || 0 };
  }

  async function getAreas(settlement, requestOpts) {
    if (!settlement || !String(settlement).trim()) {
      return { ok: false, offline: false, status: 400, error: 'Missing settlement name' };
    }
    const qs = buildQueryString({ settlement: String(settlement).trim() });
    const res = await fetchJson('/deals/areas' + qs, requestOpts);
    if (!res.ok) return res;
    const payload = res.data || {};
    return {
      ok: true,
      data: {
        settlement: payload.settlement || settlement,
        settlement_code: payload.settlement_code || null,
        neighbourhoods: Array.isArray(payload.neighbourhoods) ? payload.neighbourhoods : [],
        stat_areas: Array.isArray(payload.stat_areas) ? payload.stat_areas : []
      },
      fromCache: res.fromCache,
      retries: res.retries || 0,
      durationMs: res.durationMs || 0
    };
  }

  async function searchDeals(params, searchOpts = {}) {
    const sOpts = {
      maxRows: 600,
      pageSize: 200,
      bypassCache: false,
      onProgress: null,
      runId: null,
      ...(searchOpts || {})
    };

    const cleanParams = { ...(params || {}) };
    delete cleanParams.limit;
    delete cleanParams.offset;

    const aggregateKey = '/deals/search#agg' + buildQueryString({ ...cleanParams, maxRows: sOpts.maxRows });
    if (!sOpts.bypassCache) {
      const cached = await readCache(aggregateKey);
      if (cached !== null) {
        emitLog('debug', 'search_agg_cache_hit', { settlement: cleanParams.settlement, neighbourhood: cleanParams.neighbourhood }, { runId: sOpts.runId, durationMs: 0 });
        return { ok: true, data: cached.deals, total: cached.total, totalCapped: cached.totalCapped, fromCache: true, retries: 0 };
      }
    }

    const allDeals = [];
    let total = null;
    let totalCapped = false;
    let offset = 0;
    let totalRetries = 0;
    const maxPages = Math.max(1, Math.ceil(sOpts.maxRows / sOpts.pageSize));

    for (let page = 0; page < maxPages; page++) {
      const remaining = sOpts.maxRows - allDeals.length;
      if (remaining <= 0) break;
      const limit = Math.min(sOpts.pageSize, remaining);
      const qs = buildQueryString({ ...cleanParams, limit, offset });

      const res = await fetchJson('/deals/search' + qs, { bypassCache: sOpts.bypassCache, runId: sOpts.runId });
      totalRetries += (res.retries || 0);
      if (!res.ok) {
        if (allDeals.length > 0) {
          return {
            ok: true,
            data: allDeals,
            total: total || allDeals.length,
            totalCapped,
            partialError: res.error,
            fromCache: false,
            retries: totalRetries
          };
        }
        return res;
      }

      const payload = res.data || {};
      const batch = Array.isArray(payload.data) ? payload.data : (Array.isArray(payload) ? payload : []);
      if (typeof payload.total === 'number') total = payload.total;
      if (payload.total_capped) totalCapped = true;

      for (let i = 0; i < batch.length; i++) {
        allDeals.push(batch[i]);
      }

      if (typeof sOpts.onProgress === 'function') {
        try {
          sOpts.onProgress({ fetched: allDeals.length, total: total || allDeals.length, page: page + 1 });
        } catch (cbErr) {
          emitLog('warn', 'progress_callback_error', { error: cbErr && cbErr.message ? cbErr.message : String(cbErr) }, { runId: sOpts.runId });
        }
      }

      if (batch.length < limit) break;
      if (total !== null && allDeals.length >= total) break;
      offset += batch.length;
    }

    await writeCache(aggregateKey, { deals: allDeals, total: total !== null ? total : allDeals.length, totalCapped });
    return {
      ok: true,
      data: allDeals,
      total: total !== null ? total : allDeals.length,
      totalCapped,
      fromCache: false,
      retries: totalRetries
    };
  }

  async function getSeries(params, requestOpts) {
    const qs = buildQueryString(params || {});
    const res = await fetchJson('/deals/series' + qs, requestOpts);
    if (!res.ok) return res;
    const list = Array.isArray(res.data) ? res.data : (res.data && Array.isArray(res.data.data) ? res.data.data : []);
    return { ok: true, data: list, fromCache: res.fromCache, retries: res.retries || 0, durationMs: res.durationMs || 0 };
  }

  async function lookupAddress(params, requestOpts) {
    const p = params || {};
    const city = p.city ? String(p.city).trim() : '';
    const street = p.street ? String(p.street).trim() : '';
    const number = p.number !== undefined && p.number !== null && String(p.number).trim() !== ''
      ? String(p.number).trim()
      : (p.house !== undefined && p.house !== null ? String(p.house).trim() : '');

    if (!city || !street) {
      return { ok: false, offline: false, status: 400, error: 'Missing city or street' };
    }
    const qs = buildQueryString({ city, street, number: number || undefined });
    const res = await fetchJson('/nadlan/address' + qs, requestOpts);
    if (!res.ok) return res;
    const list = res.data && Array.isArray(res.data.data) ? res.data.data : [];
    return { ok: true, data: list, first: list[0] || null, fromCache: res.fromCache, retries: res.retries || 0, durationMs: res.durationMs || 0 };
  }

  async function getParcelDossier(gush, helka, requestOpts) {
    const g = String(gush || '').trim();
    const h = String(helka || '').trim();
    if (!g || !h) {
      return { ok: false, offline: false, status: 400, error: 'Missing gush or helka' };
    }
    const path = '/nadlan/parcel/' + encodeURIComponent(g) + '/' + encodeURIComponent(h);
    const res = await fetchJson(path, requestOpts);
    if (!res.ok) return res;
    const list = res.data && Array.isArray(res.data.data) ? res.data.data : (res.data && res.data.identity ? [res.data] : []);
    return { ok: true, data: list[0] || null, all: list, fromCache: res.fromCache, retries: res.retries || 0, durationMs: res.durationMs || 0 };
  }

  async function getParcelDeals(gush, helka, reqOpts = {}) {
    const g = String(gush || '').trim();
    const h = String(helka || '').trim();
    if (!g || !h) {
      return { ok: false, offline: false, status: 400, error: 'Missing gush or helka' };
    }
    const limit = (reqOpts && reqOpts.limit) || 200;
    const path = '/nadlan/parcel/' + encodeURIComponent(g) + '/' + encodeURIComponent(h) + '/deals' + buildQueryString({ limit });
    const res = await fetchJson(path, reqOpts);
    if (!res.ok) return res;
    const list = res.data && Array.isArray(res.data.data) ? res.data.data : (Array.isArray(res.data) ? res.data : []);
    const total = res.data && typeof res.data.total === 'number' ? res.data.total : list.length;
    return { ok: true, data: list, total, fromCache: res.fromCache, retries: res.retries || 0, durationMs: res.durationMs || 0 };
  }

  async function getUrbanRenewalPolygonsInBbox(minLon, minLat, maxLon, maxLat, reqOpts) {
    const a = Number(minLon), b = Number(minLat), c = Number(maxLon), d = Number(maxLat);
    if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c) || !Number.isFinite(d)) {
      return { ok: false, offline: false, status: 400, error: 'Invalid bbox coordinates' };
    }
    const bbox = [a.toFixed(5), b.toFixed(5), c.toFixed(5), d.toFixed(5)].join(',');
    const path = '/tables/append_gis_urban_renewal_fbc765da_a225ac29/features' + buildQueryString({ bbox });
    const res = await fetchJson(path, reqOpts);
    if (!res.ok) return res;
    const fc = res.data && Array.isArray(res.data.features) ? res.data : { type: 'FeatureCollection', features: [] };
    return { ok: true, data: fc, fromCache: res.fromCache, retries: res.retries || 0, durationMs: res.durationMs || 0 };
  }

  async function getUrbanRenewalPolygons(lon, lat, reqOpts = {}) {
    const numLon = Number(lon);
    const numLat = Number(lat);
    if (!Number.isFinite(numLon) || !Number.isFinite(numLat)) {
      return { ok: false, offline: false, status: 400, error: 'Invalid lon/lat coordinates' };
    }
    const delta = (reqOpts && Number(reqOpts.delta)) || 0.005;
    return getUrbanRenewalPolygonsInBbox(numLon - delta, numLat - delta, numLon + delta, numLat + delta, reqOpts);
  }

  /**
   * @param {{ maxRows?: number, pageSize?: number, bypassCache?: boolean, runId?: string|null, semelYeshuv?: string|number|null, city?: string }} [reqOpts]
   */
  async function getUrbanRenewalTabularRows(reqOpts = {}) {
    /** @type {{ maxRows: number, pageSize: number, bypassCache: boolean, runId: string|null, semelYeshuv: string|number|null, city: string }} */
    const rOpts = {
      maxRows: 5000,
      pageSize: 200,
      bypassCache: false,
      runId: null,
      semelYeshuv: null,
      city: '',
      ...(reqOpts || {})
    };

    const aggCacheKey = '/append/7224f67f-c7ea-467d-af2e-871c3334141a/rows#all';
    let allRows = null;
    let fromCache = false;
    let totalRetries = 0;

    if (!rOpts.bypassCache) {
      const cached = await readCache(aggCacheKey);
      if (cached && Array.isArray(cached.rows)) {
        allRows = cached.rows;
        fromCache = true;
      }
    }

    if (!allRows) {
      allRows = [];
      let total = null;
      let offset = 0;
      const maxPages = Math.max(1, Math.ceil(rOpts.maxRows / rOpts.pageSize));

      for (let page = 0; page < maxPages; page++) {
        const remaining = rOpts.maxRows - allRows.length;
        if (remaining <= 0) break;
        const limit = Math.min(rOpts.pageSize, remaining);
        const path = '/append/7224f67f-c7ea-467d-af2e-871c3334141a/rows' + buildQueryString({ limit, offset });
        const res = await fetchJson(path, { bypassCache: rOpts.bypassCache, runId: rOpts.runId });
        totalRetries += (res.retries || 0);
        if (!res.ok) {
          if (allRows.length > 0) break;
          return res;
        }
        const payload = res.data || {};
        const rawBatch = Array.isArray(payload.rows) ? payload.rows : (Array.isArray(payload.data) ? payload.data : (Array.isArray(payload) ? payload : []));
        if (typeof payload.total === 'number') total = payload.total;

        for (let i = 0; i < rawBatch.length; i++) {
          const r = rawBatch[i];
          if (!r || typeof r !== 'object') continue;
          /** @type {Record<string, any>} */
          const cleaned = {};
          const keys = Object.keys(r);
          for (let k = 0; k < keys.length; k++) {
            const key = keys[k];
            cleaned[key] = typeof r[key] === 'string' ? cleanTabularString(r[key]) : r[key];
          }
          allRows.push(cleaned);
        }

        if (rawBatch.length < limit) break;
        if (total !== null && allRows.length >= total) break;
        offset += rawBatch.length;
      }

      if (allRows.length > 0) {
        await writeCache(aggCacheKey, { rows: allRows, total: allRows.length });
      }
    }

    let filtered = allRows;
    const rawSemel = rOpts.semelYeshuv !== undefined && rOpts.semelYeshuv !== null && String(rOpts.semelYeshuv).trim() !== ''
      ? rOpts.semelYeshuv
      : /** @type {any} */ (rOpts).SemelYeshuv;
    if (rawSemel !== undefined && rawSemel !== null && String(rawSemel).trim() !== '') {
      const targetCode = String(Number(String(rawSemel).trim()) || String(rawSemel).trim());
      filtered = filtered.filter((r) => {
        const rc = String(r.SemelYeshuv || '').trim();
        return rc && String(Number(rc) || rc) === targetCode;
      });
    } else if (rOpts.city && String(rOpts.city).trim()) {
      const targetCity = cleanTabularString(String(rOpts.city));
      filtered = filtered.filter((r) => cleanTabularString(r.Yeshuv) === targetCity);
    }

    return {
      ok: true,
      data: filtered,
      total: filtered.length,
      totalAll: allRows.length,
      fromCache,
      retries: totalRetries
    };
  }

  async function getCadastralParcelsInBbox(minLon, minLat, maxLon, maxLat, reqOpts = {}) {
    const a = Number(minLon), b = Number(minLat), c = Number(maxLon), d = Number(maxLat);
    if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c) || !Number.isFinite(d)) {
      return { ok: false, offline: false, status: 400, error: 'Invalid bbox coordinates' };
    }
    const bbox = [a.toFixed(5), b.toFixed(5), c.toFixed(5), d.toFixed(5)].join(',');
    const path = '/tables/append_shape_ff3176b1/features' + buildQueryString({ bbox });
    const res = await fetchJson(path, reqOpts);
    if (!res.ok) return res;
    const fc = res.data && Array.isArray(res.data.features) ? res.data : { type: 'FeatureCollection', features: [] };
    return { ok: true, data: fc, fromCache: res.fromCache, retries: res.retries || 0, durationMs: res.durationMs || 0 };
  }

  /**
   * Queries Tax Authority / cadastral parcels within `radiusMeters` of `(lat, lon)`.
   * @param {{ lat?: number, lon?: number, radiusMeters?: number, limit?: number, deals?: boolean, statArea?: boolean, geometry?: boolean }} [params]
   * @param {object} [reqOpts]
   */
  async function getParcelsAroundPoint(params = {}, reqOpts = {}) {
    const p = /** @type {any} */ (params || {});
    const lat = Number(p.lat);
    const lon = Number(p.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon)) {
      return { ok: false, offline: false, status: 400, error: 'Invalid lat/lon coordinates' };
    }
    const radiusMeters = Math.max(50, Math.min(2000, Math.round(Number(p.radiusMeters ?? 300) || 300)));
    const limit = Math.max(1, Math.min(500, Math.round(Number(p.limit ?? 200) || 200)));
    const qs = buildQueryString({
      lat: lat.toFixed(6),
      lon: lon.toFixed(6),
      radius_m: radiusMeters,
      limit,
      deals: p.deals === false ? 'false' : 'true',
      stat_area: p.statArea === false ? 'false' : 'true',
      geometry: p.geometry ? 'true' : 'false'
    });
    const res = await fetchJson('/nadlan/point' + qs, reqOpts);
    if (!res.ok) return res;
    const list = res.data && Array.isArray(res.data.data)
      ? res.data.data
      : (Array.isArray(res.data) ? res.data : []);
    return {
      ok: true,
      data: list,
      query: res.data?.query || null,
      fromCache: res.fromCache,
      retries: res.retries || 0,
      durationMs: res.durationMs || 0
    };
  }

  return {
    getSettlements,
    getAreas,
    searchDeals,
    getSeries,
    lookupAddress,
    getParcelDossier,
    getParcelDeals,
    getUrbanRenewalPolygons,
    getUrbanRenewalPolygonsInBbox,
    getUrbanRenewalTabularRows,
    getCadastralParcelsInBbox,
    getParcelsAroundPoint,
    fetchJson,
    clearCache,
    buildQueryString
  };
}

const defaultClient = createClient();

export const getSettlements = defaultClient.getSettlements;
export const getAreas = defaultClient.getAreas;
export const searchDeals = defaultClient.searchDeals;
export const getSeries = defaultClient.getSeries;
export const lookupAddress = defaultClient.lookupAddress;
export const getParcelDossier = defaultClient.getParcelDossier;
export const getParcelDeals = defaultClient.getParcelDeals;
export const getUrbanRenewalPolygons = defaultClient.getUrbanRenewalPolygons;
export const getUrbanRenewalPolygonsInBbox = defaultClient.getUrbanRenewalPolygonsInBbox;
export const getUrbanRenewalTabularRows = defaultClient.getUrbanRenewalTabularRows;
export const getCadastralParcelsInBbox = defaultClient.getCadastralParcelsInBbox;
export const getParcelsAroundPoint = defaultClient.getParcelsAroundPoint;
export const clearCache = defaultClient.clearCache;

const OverAPI = {
  DEFAULT_BASE_URL,
  cleanTabularString,
  createClient,
  buildQueryString,
  parseRetryAfterMs,
  getSettlements,
  getAreas,
  searchDeals,
  getSeries,
  lookupAddress,
  getParcelDossier,
  getParcelDeals,
  getUrbanRenewalPolygons,
  getUrbanRenewalPolygonsInBbox,
  getUrbanRenewalTabularRows,
  getCadastralParcelsInBbox,
  getParcelsAroundPoint,
  clearCache
};

export default OverAPI;
