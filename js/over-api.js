/**
 * js/over-api.js
 * Public REST client for over.org.il (open CORS, file:// compatible)
 *
 * Features:
 *  - In-memory + sessionStorage TTL caching (prevents duplicate network calls)
 *  - In-flight request deduplication
 *  - Automatic pagination for /api/deals/search (up to maxRows, default 600)
 *  - Timeout via AbortController & graceful offline/error fallback (never rejects)
 *
 * Compatible with browser <script> (window.OverAPI) and Node/JSC (module.exports).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
  }
  root.OverAPI = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (globalRoot) {
  'use strict';

  const DEFAULT_BASE_URL = 'https://www.over.org.il/api';
  const DEFAULT_TIMEOUT_MS = 12000;
  const DEFAULT_CACHE_TTL_MS = 15 * 60 * 1000; // 15 minutes
  const STORAGE_PREFIX = 'over_api_cache_v1_';

  function buildQueryString(params) {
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

  function createClient(options) {
    const opts = {
      baseUrl: DEFAULT_BASE_URL,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      cacheTtlMs: DEFAULT_CACHE_TTL_MS,
      fetchImpl: typeof globalRoot.fetch === 'function' ? globalRoot.fetch.bind(globalRoot) : null,
      storageImpl: (function () {
        try {
          return globalRoot.sessionStorage || null;
        } catch (e) {
          return null;
        }
      })(),
      ...(options || {})
    };

    const memCache = new Map();
    const inFlight = new Map();

    function readCache(key) {
      const now = Date.now();
      const memEntry = memCache.get(key);
      if (memEntry && now < memEntry.expiresAt) {
        return memEntry.value;
      }
      if (memEntry) memCache.delete(key);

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
        } catch (e) {
          // Ignore storage quota / private-mode errors
        }
      }
      return null;
    }

    function writeCache(key, value) {
      const entry = { expiresAt: Date.now() + opts.cacheTtlMs, value };
      memCache.set(key, entry);
      if (opts.storageImpl) {
        try {
          opts.storageImpl.setItem(STORAGE_PREFIX + key, JSON.stringify(entry));
        } catch (e) {
          // Ignore storage quota errors (large deal payloads stay in memCache)
        }
      }
    }

    function clearCache() {
      memCache.clear();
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
        } catch (e) {
          // Ignore
        }
      }
    }

    async function fetchJson(pathWithQuery, requestOpts) {
      const reqOpts = requestOpts || {};
      const cacheKey = pathWithQuery;

      if (!reqOpts.bypassCache) {
        const cached = readCache(cacheKey);
        if (cached !== null) {
          return { ok: true, data: cached, fromCache: true, status: 200 };
        }
      }

      if (inFlight.has(cacheKey)) {
        return inFlight.get(cacheKey);
      }

      const runner = (async function () {
        if (typeof opts.fetchImpl !== 'function') {
          return {
            ok: false,
            offline: true,
            status: 0,
            error: 'fetch API unavailable in this environment'
          };
        }

        const url = opts.baseUrl + pathWithQuery;
        let controller = null;
        let timer = null;
        const fetchInit = { method: 'GET', headers: { Accept: 'application/json' } };

        if (typeof AbortController === 'function' && opts.timeoutMs > 0) {
          controller = new AbortController();
          fetchInit.signal = controller.signal;
          timer = setTimeout(function () {
            try { controller.abort(); } catch (e) {}
          }, opts.timeoutMs);
        }

        try {
          const resp = await opts.fetchImpl(url, fetchInit);
          if (timer) clearTimeout(timer);

          if (!resp || !resp.ok) {
            return {
              ok: false,
              offline: false,
              status: resp ? resp.status : 0,
              error: 'HTTP ' + (resp ? resp.status : 'error') + (resp && resp.statusText ? ' ' + resp.statusText : '')
            };
          }

          let data;
          try {
            data = await resp.json();
          } catch (parseErr) {
            return {
              ok: false,
              offline: false,
              status: resp.status,
              error: 'Malformed JSON response'
            };
          }

          writeCache(cacheKey, data);
          return { ok: true, data, fromCache: false, status: resp.status };
        } catch (err) {
          if (timer) clearTimeout(timer);
          const isAbort = err && err.name === 'AbortError';
          return {
            ok: false,
            offline: true,
            status: 0,
            error: isAbort ? 'Request timed out (' + opts.timeoutMs + 'ms)' : (err && err.message ? err.message : 'Network error')
          };
        } finally {
          inFlight.delete(cacheKey);
        }
      })();

      inFlight.set(cacheKey, runner);
      return runner;
    }

    // 1. List Israeli settlements sorted by deal volume
    async function getSettlements(requestOpts) {
      const res = await fetchJson('/deals/settlements', requestOpts);
      if (!res.ok) return res;
      const list = Array.isArray(res.data) ? res.data : (res.data && Array.isArray(res.data.data) ? res.data.data : []);
      return { ok: true, data: list, fromCache: res.fromCache };
    }

    // 2. List neighborhoods & stat areas for a settlement (Hebrew city name)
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
        fromCache: res.fromCache
      };
    }

    // 3. Paginated deal search (up to maxRows, default 600, pageSize 200)
    async function searchDeals(params, searchOpts) {
      const sOpts = {
        maxRows: 600,
        pageSize: 200,
        bypassCache: false,
        onProgress: null,
        ...(searchOpts || {})
      };

      const cleanParams = { ...(params || {}) };
      delete cleanParams.limit;
      delete cleanParams.offset;

      const aggregateKey = '/deals/search#agg' + buildQueryString({ ...cleanParams, maxRows: sOpts.maxRows });
      if (!sOpts.bypassCache) {
        const cached = readCache(aggregateKey);
        if (cached !== null) {
          return { ok: true, data: cached.deals, total: cached.total, totalCapped: cached.totalCapped, fromCache: true };
        }
      }

      const allDeals = [];
      let total = null;
      let totalCapped = false;
      let offset = 0;
      const maxPages = Math.max(1, Math.ceil(sOpts.maxRows / sOpts.pageSize));

      for (let page = 0; page < maxPages; page++) {
        const remaining = sOpts.maxRows - allDeals.length;
        if (remaining <= 0) break;
        const limit = Math.min(sOpts.pageSize, remaining);
        const qs = buildQueryString({ ...cleanParams, limit, offset });

        const res = await fetchJson('/deals/search' + qs, { bypassCache: sOpts.bypassCache });
        if (!res.ok) {
          if (allDeals.length > 0) {
            // Partial success: return what we already fetched with a warning
            return {
              ok: true,
              data: allDeals,
              total: total || allDeals.length,
              totalCapped,
              partialError: res.error,
              fromCache: false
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
          } catch (e) {}
        }

        if (batch.length < limit) break;
        if (total !== null && allDeals.length >= total) break;
        offset += batch.length;
      }

      writeCache(aggregateKey, { deals: allDeals, total: total !== null ? total : allDeals.length, totalCapped });
      return {
        ok: true,
        data: allDeals,
        total: total !== null ? total : allDeals.length,
        totalCapped,
        fromCache: false
      };
    }

    // 4. Historical yearly trend series
    async function getSeries(params, requestOpts) {
      const qs = buildQueryString(params || {});
      const res = await fetchJson('/deals/series' + qs, requestOpts);
      if (!res.ok) return res;
      const list = Array.isArray(res.data) ? res.data : (res.data && Array.isArray(res.data.data) ? res.data.data : []);
      return { ok: true, data: list, fromCache: res.fromCache };
    }

    // 5. Address-to-Parcel Dossier Lookup (Phase 3)
    // NOTE: over.org.il /api/nadlan/address expects `number` (not `house`)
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
      return { ok: true, data: list, first: list[0] || null, fromCache: res.fromCache };
    }

    // 6. Parcel Dossier by Gush / Helka (Phase 3)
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
      return { ok: true, data: list[0] || null, all: list, fromCache: res.fromCache };
    }

    // 7. Full Parcel Deal History (Phase 3)
    async function getParcelDeals(gush, helka, opts) {
      const g = String(gush || '').trim();
      const h = String(helka || '').trim();
      if (!g || !h) {
        return { ok: false, offline: false, status: 400, error: 'Missing gush or helka' };
      }
      const limit = (opts && opts.limit) || 200;
      const path = '/nadlan/parcel/' + encodeURIComponent(g) + '/' + encodeURIComponent(h) + '/deals' + buildQueryString({ limit });
      const res = await fetchJson(path, opts);
      if (!res.ok) return res;
      const list = res.data && Array.isArray(res.data.data) ? res.data.data : (Array.isArray(res.data) ? res.data : []);
      const total = res.data && typeof res.data.total === 'number' ? res.data.total : list.length;
      return { ok: true, data: list, total, fromCache: res.fromCache };
    }

    // 8. Declared Urban Renewal GIS GeoJSON Polygons around (lon, lat) or explicit bbox (Phase 3 & 5F)
    async function getUrbanRenewalPolygonsInBbox(minLon, minLat, maxLon, maxLat, opts) {
      const a = Number(minLon), b = Number(minLat), c = Number(maxLon), d = Number(maxLat);
      if (!Number.isFinite(a) || !Number.isFinite(b) || !Number.isFinite(c) || !Number.isFinite(d)) {
        return { ok: false, offline: false, status: 400, error: 'Invalid bbox coordinates' };
      }
      const bbox = [a.toFixed(5), b.toFixed(5), c.toFixed(5), d.toFixed(5)].join(',');
      const path = '/tables/append_gis_urban_renewal_fbc765da_a225ac29/features' + buildQueryString({ bbox });
      const res = await fetchJson(path, opts);
      if (!res.ok) return res;
      const fc = res.data && Array.isArray(res.data.features) ? res.data : { type: 'FeatureCollection', features: [] };
      return { ok: true, data: fc, fromCache: res.fromCache };
    }

    async function getUrbanRenewalPolygons(lon, lat, opts) {
      const numLon = Number(lon);
      const numLat = Number(lat);
      if (!Number.isFinite(numLon) || !Number.isFinite(numLat)) {
        return { ok: false, offline: false, status: 400, error: 'Invalid lon/lat coordinates' };
      }
      const delta = (opts && Number(opts.delta)) || 0.005;
      return getUrbanRenewalPolygonsInBbox(numLon - delta, numLat - delta, numLon + delta, numLat + delta, opts);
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
      clearCache,
      buildQueryString
    };
  }

  const defaultClient = createClient();

  return {
    DEFAULT_BASE_URL,
    createClient,
    buildQueryString,
    getSettlements: defaultClient.getSettlements,
    getAreas: defaultClient.getAreas,
    searchDeals: defaultClient.searchDeals,
    getSeries: defaultClient.getSeries,
    lookupAddress: defaultClient.lookupAddress,
    getParcelDossier: defaultClient.getParcelDossier,
    getParcelDeals: defaultClient.getParcelDeals,
    getUrbanRenewalPolygons: defaultClient.getUrbanRenewalPolygons,
    getUrbanRenewalPolygonsInBbox: defaultClient.getUrbanRenewalPolygonsInBbox,
    clearCache: defaultClient.clearCache
  };
});
