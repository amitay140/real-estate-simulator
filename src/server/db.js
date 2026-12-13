/**
 * src/server/db.js
 * Single-Source-of-Truth SQLite Persistence Layer (`node:sqlite` DatabaseSync, WAL mode).
 *
 * Tables:
 *  - app_state        (key-value JSON for simulator_state & ranker_meta)
 *  - listings         (Yad2 merged snapshots + isolated gov_json & llm_json columns)
 *  - parcel_cache     (unlimited 30-day TTL Tax Authority + address cache)
 *  - gis_cache        (24h TTL GIS polygon cache keyed by canonical city)
 *  - over_http_cache  (shared HTTP cache for /api/over/* proxy)
 *  - pipeline_runs    (enrichment / LLM scorecard audit trail)
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { mergeListingSnapshots, PARCEL_CACHE_TTL_MS, resolveCanonicalCity } from '../core/deal-ranker.js';

export const GIS_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
export const OVER_HTTP_CACHE_TTL_MS = 15 * 60 * 1000;

/**
 * @param {unknown} str
 * @param {any} [fallback]
 */
function safeJsonParse(str, fallback = null) {
  if (!str || typeof str !== 'string') return fallback;
  try {
    return JSON.parse(str);
  } catch (err) {
    void err;
    return fallback;
  }
}

/**
 * @param {object} [options]
 */
export function createAppDb(options = {}) {
  const opts = options || {};
  const dbPath = opts.dbPath || path.resolve(process.cwd(), 'data/simulator.db');
  const logger = opts.logger || null;

  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }

  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS app_state (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS listings (
      canonical_id TEXT PRIMARY KEY,
      source_id TEXT,
      url TEXT,
      street TEXT,
      house_number TEXT,
      city TEXT,
      neighbourhood TEXT,
      price REAL,
      rooms REAL,
      sqm REAL,
      floor INTEGER,
      has_exact_address INTEGER DEFAULT 0,
      description TEXT DEFAULT '',
      description_hash TEXT DEFAULT '',
      snapshots_json TEXT DEFAULT '[]',
      gov_json TEXT,
      llm_json TEXT,
      raw_json TEXT NOT NULL,
      first_seen_at TEXT,
      last_seen_at TEXT,
      updated_at TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_listings_city_addr ON listings(city, street, house_number);
    CREATE INDEX IF NOT EXISTS idx_listings_updated ON listings(updated_at);

    CREATE TABLE IF NOT EXISTS parcel_cache (
      addr_key TEXT PRIMARY KEY,
      parcel_key TEXT,
      cached_at INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS gis_cache (
      city_key TEXT PRIMARY KEY,
      bbox TEXT,
      cached_at INTEGER NOT NULL,
      feature_count INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS over_http_cache (
      cache_key TEXT PRIMARY KEY,
      status INTEGER NOT NULL DEFAULT 200,
      cached_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      payload_json TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS pipeline_runs (
      run_id TEXT PRIMARY KEY,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      elapsed_ms INTEGER,
      scorecard_json TEXT NOT NULL
    );
  `);

  const stmtGetAppState = db.prepare('SELECT value_json, updated_at FROM app_state WHERE key = ?');
  const stmtSetAppState = db.prepare(`
    INSERT INTO app_state (key, value_json, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET
      value_json = excluded.value_json,
      updated_at = excluded.updated_at
  `);

  const stmtSelectAllListings = db.prepare('SELECT * FROM listings ORDER BY updated_at DESC');
  const stmtSelectListingById = db.prepare('SELECT * FROM listings WHERE canonical_id = ?');
  const stmtUpsertListing = db.prepare(`
    INSERT INTO listings (
      canonical_id, source_id, url, street, house_number, city, neighbourhood,
      price, rooms, sqm, floor, has_exact_address, description, description_hash,
      snapshots_json, gov_json, llm_json, raw_json, first_seen_at, last_seen_at, updated_at
    ) VALUES (
      @canonical_id, @source_id, @url, @street, @house_number, @city, @neighbourhood,
      @price, @rooms, @sqm, @floor, @has_exact_address, @description, @description_hash,
      @snapshots_json, @gov_json, @llm_json, @raw_json, @first_seen_at, @last_seen_at, @updated_at
    )
    ON CONFLICT(canonical_id) DO UPDATE SET
      source_id = excluded.source_id,
      url = COALESCE(NULLIF(excluded.url, ''), listings.url),
      street = COALESCE(NULLIF(excluded.street, ''), listings.street),
      house_number = COALESCE(NULLIF(excluded.house_number, ''), listings.house_number),
      city = COALESCE(NULLIF(excluded.city, ''), listings.city),
      neighbourhood = COALESCE(NULLIF(excluded.neighbourhood, ''), listings.neighbourhood),
      price = excluded.price,
      rooms = COALESCE(NULLIF(excluded.rooms, 0), listings.rooms),
      sqm = COALESCE(NULLIF(excluded.sqm, 0), listings.sqm),
      floor = COALESCE(excluded.floor, listings.floor),
      has_exact_address = MAX(listings.has_exact_address, excluded.has_exact_address),
      description = CASE
        WHEN length(excluded.description) > 0 THEN excluded.description
        ELSE listings.description
      END,
      description_hash = CASE
        WHEN length(excluded.description_hash) > 0 THEN excluded.description_hash
        ELSE listings.description_hash
      END,
      snapshots_json = excluded.snapshots_json,
      gov_json = COALESCE(listings.gov_json, excluded.gov_json),
      llm_json = COALESCE(excluded.llm_json, listings.llm_json),
      raw_json = excluded.raw_json,
      first_seen_at = COALESCE(listings.first_seen_at, excluded.first_seen_at),
      last_seen_at = excluded.last_seen_at,
      updated_at = excluded.updated_at
  `);

  const stmtMergeGov = db.prepare(`
    UPDATE listings
    SET gov_json = ?, updated_at = ?
    WHERE canonical_id = ?
  `);

  const stmtMergeLlm = db.prepare(`
    UPDATE listings
    SET llm_json = ?, updated_at = ?
    WHERE canonical_id = ?
  `);

  const stmtUpdateListingRaw = db.prepare(`
    UPDATE listings
    SET raw_json = ?, updated_at = ?
    WHERE canonical_id = ?
  `);

  const stmtDeleteAllListings = db.prepare('DELETE FROM listings');
  const stmtDeleteListingById = db.prepare('DELETE FROM listings WHERE canonical_id = ?');
  const stmtCountListings = db.prepare('SELECT COUNT(*) AS cnt FROM listings');

  const stmtGetParcel = db.prepare('SELECT addr_key, parcel_key, cached_at, payload_json FROM parcel_cache WHERE addr_key = ?');
  const stmtSetParcel = db.prepare(`
    INSERT INTO parcel_cache (addr_key, parcel_key, cached_at, payload_json)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(addr_key) DO UPDATE SET
      parcel_key = excluded.parcel_key,
      cached_at = excluded.cached_at,
      payload_json = excluded.payload_json
  `);

  const stmtGetGis = db.prepare('SELECT city_key, bbox, cached_at, feature_count, payload_json FROM gis_cache WHERE city_key = ?');
  const stmtSetGis = db.prepare(`
    INSERT INTO gis_cache (city_key, bbox, cached_at, feature_count, payload_json)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(city_key) DO UPDATE SET
      bbox = excluded.bbox,
      cached_at = excluded.cached_at,
      feature_count = excluded.feature_count,
      payload_json = excluded.payload_json
  `);

  const stmtGetOverHttp = db.prepare('SELECT status, cached_at, expires_at, payload_json FROM over_http_cache WHERE cache_key = ?');
  const stmtSetOverHttp = db.prepare(`
    INSERT INTO over_http_cache (cache_key, status, cached_at, expires_at, payload_json)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(cache_key) DO UPDATE SET
      status = excluded.status,
      cached_at = excluded.cached_at,
      expires_at = excluded.expires_at,
      payload_json = excluded.payload_json
  `);

  const stmtSaveRun = db.prepare(`
    INSERT INTO pipeline_runs (run_id, type, status, started_at, finished_at, elapsed_ms, scorecard_json)
    VALUES (?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(run_id) DO UPDATE SET
      status = excluded.status,
      finished_at = excluded.finished_at,
      elapsed_ms = excluded.elapsed_ms,
      scorecard_json = excluded.scorecard_json
  `);
  const stmtListRuns = db.prepare('SELECT * FROM pipeline_runs ORDER BY started_at DESC LIMIT ?');

  /**
   * Executes a synchronous callback inside `BEGIN IMMEDIATE ... COMMIT`.
   * @template T
   * @param {() => T} fn
   * @returns {T}
   */
  function runTransaction(fn) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch (rbErr) {
        logger?.error('db', 'rollback_failed', { error: rbErr?.message || String(rbErr) });
      }
      throw err;
    }
  }

  function hydrateListingRow(row) {
    if (!row) return null;
    const base = safeJsonParse(row.raw_json, {}) || {};
    const snapshots = safeJsonParse(row.snapshots_json, null);
    if (Array.isArray(snapshots)) base.snapshots = snapshots;
    if (row.description) base.description = row.description;
    if (row.description_hash) base.descriptionHash = row.description_hash;
    if (row.gov_json) {
      const gov = safeJsonParse(row.gov_json, null);
      if (gov) base.gov = gov;
    }
    if (row.llm_json) {
      const llm = safeJsonParse(row.llm_json, null);
      if (llm) base.llm = llm;
    }
    if (!base.canonicalId) base.canonicalId = row.canonical_id;
    const isManual = base.sourceType === 'manual' || String(base.canonicalId || '').startsWith('manual:') || base.feedBucket === 'manual';
    base.sourceType = isManual ? 'manual' : 'yad2';
    if (!base.sourceLabel) {
      base.sourceLabel = isManual ? 'מתווך / ידני' : 'יד2';
    }
    return base;
  }

  function getAppState(key = 'simulator_state') {
    const row = stmtGetAppState.get(key);
    return row ? safeJsonParse(row.value_json, null) : null;
  }

  function saveAppState(key, value) {
    const now = new Date().toISOString();
    runTransaction(() => {
      stmtSetAppState.run(key, JSON.stringify(value ?? {}), now);
    });
    return { ok: true, updatedAt: now };
  }

  function getSimulatorState() {
    return getAppState('simulator_state');
  }

  function saveSimulatorState(stateObj) {
    return saveAppState('simulator_state', stateObj);
  }

  function getRankerMeta() {
    return getAppState('ranker_meta') || {};
  }

  function saveRankerMeta(metaPatch) {
    const now = new Date().toISOString();
    return runTransaction(() => {
      const current = getAppState('ranker_meta') || {};
      const merged = {
        ...current,
        ...(metaPatch || {}),
        searchMeta: metaPatch && 'searchMeta' in metaPatch
          ? (metaPatch.searchMeta === null
              ? {}
              : {
                  ...(current.searchMeta || {}),
                  ...(metaPatch.searchMeta || {})
                })
          : (current.searchMeta || {})
      };
      stmtSetAppState.run('ranker_meta', JSON.stringify(merged), now);
      return { ok: true, updatedAt: now };
    });
  }

  function getListings() {
    const rows = stmtSelectAllListings.all();
    return rows.map(hydrateListingRow).filter(Boolean);
  }

  function getListingById(canonicalId) {
    const row = stmtSelectListingById.get(canonicalId);
    return hydrateListingRow(row);
  }

  /**
   * Atomically merges incoming Yad2 listings into SQLite WITHOUT overwriting `gov_json` / `llm_json`.
   * @param {any[]} incomingListings
   * @param {Record<string, any>} [searchMetaPatch]
   */
  function upsertListings(incomingListings, searchMetaPatch = null) {
    const incoming = Array.isArray(incomingListings) ? incomingListings : [];
    const hasSearchMetaPatch = Boolean(
      searchMetaPatch &&
      typeof searchMetaPatch === 'object' &&
      Object.keys(searchMetaPatch).length > 0
    );
    if (incoming.length === 0 && !hasSearchMetaPatch) {
      return {
        listings: getListings(),
        addedCount: 0,
        updatedCount: 0,
        priceDropsCount: 0
      };
    }

    const now = new Date().toISOString();

    return runTransaction(() => {
      const existing = stmtSelectAllListings.all().map(hydrateListingRow).filter(Boolean);
      const mergeRes = mergeListingSnapshots(existing, incoming);

      for (let i = 0; i < mergeRes.listings.length; i++) {
        const rec = mergeRes.listings[i];
        const rawCopy = { ...rec };
        delete rawCopy.gov;
        delete rawCopy.llm;

        stmtUpsertListing.run({
          canonical_id: rec.canonicalId,
          source_id: rec.sourceId || '',
          url: rec.url || '',
          street: rec.street || '',
          house_number: rec.houseNumber || '',
          city: rec.city || '',
          neighbourhood: rec.neighbourhood || '',
          price: Number(rec.price) || 0,
          rooms: Number(rec.rooms) || 0,
          sqm: Number(rec.sqm) || 0,
          floor: rec.floor !== null && rec.floor !== undefined ? Number(rec.floor) : null,
          has_exact_address: rec.hasExactAddress ? 1 : 0,
          description: rec.description || '',
          description_hash: rec.descriptionHash || '',
          snapshots_json: JSON.stringify(rec.snapshots || []),
          gov_json: rec.gov ? JSON.stringify(rec.gov) : null,
          llm_json: rec.llm ? JSON.stringify(rec.llm) : null,
          raw_json: JSON.stringify(rawCopy),
          first_seen_at: rec.firstSeenAt || now,
          last_seen_at: rec.lastSeenAt || now,
          updated_at: now
        });
      }

      if (searchMetaPatch && typeof searchMetaPatch === 'object') {
        const currentMeta = getAppState('ranker_meta') || {};
        const nextSearchMeta = { ...(currentMeta.searchMeta || {}) };
        const entries = Array.isArray(searchMetaPatch) ? searchMetaPatch : [searchMetaPatch];
        entries.forEach((m) => {
          if (m && typeof m === 'object' && (m.searchKey || m.key)) {
            nextSearchMeta[m.searchKey || m.key] = m;
          } else if (m && typeof m === 'object') {
            Object.entries(m).forEach(([k, v]) => {
              if (v && typeof v === 'object') nextSearchMeta[k] = v;
            });
          }
        });
        stmtSetAppState.run('ranker_meta', JSON.stringify({ ...currentMeta, searchMeta: nextSearchMeta }), now);
      }

      const freshRows = stmtSelectAllListings.all().map(hydrateListingRow).filter(Boolean);
      return {
        listings: freshRows,
        addedCount: mergeRes.addedCount,
        updatedCount: mergeRes.updatedCount,
        priceDropsCount: mergeRes.priceDropsCount
      };
    });
  }

  /**
   * Updates ONLY `gov_json` so concurrent Pass-2 `description` or `llm` updates are never clobbered.
   * @param {string} canonicalId
   * @param {any} govObj
   */
  function mergeListingGov(canonicalId, govObj) {
    if (!canonicalId || !govObj) return false;
    const now = new Date().toISOString();
    const res = runTransaction(() => stmtMergeGov.run(JSON.stringify(govObj), now, canonicalId));
    return Number(res.changes || 0) > 0;
  }

  /**
   * Updates ONLY `llm_json` so concurrent gov or snapshot upserts are never clobbered.
   * @param {string} canonicalId
   * @param {any} llmObj
   */
  function mergeListingLlm(canonicalId, llmObj) {
    if (!canonicalId || !llmObj) return false;
    const now = new Date().toISOString();
    const res = runTransaction(() => stmtMergeLlm.run(JSON.stringify(llmObj), now, canonicalId));
    return Number(res.changes || 0) > 0;
  }

  /**
   * Toggles `starred` flag inside `raw_json` without clobbering `gov_json`, `llm_json`, or snapshots.
   * @param {string} canonicalId
   * @param {boolean} starred
   */
  function setListingStarred(canonicalId, starred) {
    if (!canonicalId) return null;
    const now = new Date().toISOString();
    return runTransaction(() => {
      const row = stmtSelectListingById.get(canonicalId);
      if (!row) return null;
      const rawObj = safeJsonParse(row.raw_json, {}) || {};
      rawObj.starred = Boolean(starred);
      stmtUpdateListingRaw.run(JSON.stringify(rawObj), now, canonicalId);
      return hydrateListingRow(stmtSelectListingById.get(canonicalId));
    });
  }

  /**
   * Marks a listing as delisted inside `raw_json` without clobbering `gov_json`, `llm_json`, or snapshots.
   * @param {string} canonicalId
   * @param {{ delistedAt?: string, reason?: string, pass2FetchedAt?: string|null }} [opts]
   */
  function markListingDelisted(canonicalId, opts = {}) {
    if (!canonicalId) return null;
    const now = new Date().toISOString();
    const delistedAt = (opts && opts.delistedAt) ? String(opts.delistedAt) : now;
    const reason = (opts && opts.reason) ? String(opts.reason) : 'yad2_removed';
    return runTransaction(() => {
      const row = stmtSelectListingById.get(canonicalId);
      if (!row) return null;
      const rawObj = safeJsonParse(row.raw_json, {}) || {};
      rawObj.listingStatus = 'delisted';
      rawObj.delistedAt = delistedAt;
      rawObj.delistedReason = reason;
      rawObj.lastCheckedAt = delistedAt;
      if (opts && opts.pass2FetchedAt) {
        rawObj.pass2FetchedAt = String(opts.pass2FetchedAt);
      }
      stmtUpdateListingRaw.run(JSON.stringify(rawObj), now, canonicalId);
      return hydrateListingRow(stmtSelectListingById.get(canonicalId));
    });
  }

  /**
   * Tracks listings belonging to `searchKey` that were absent from a clean full Pass 1 sweep.
   * After 2 consecutive full-sweep absences, marks the listing `delisted`.
   * @param {string} searchKey
   * @param {Set<string>|string[]} seenIdsSet
   * @param {string} [nowIso]
   */
  function applyFullSweepAbsence(searchKey, seenIdsSet, nowIso = new Date().toISOString()) {
    const key = String(searchKey || '').trim();
    if (!key) return { missedCount: 0, delistedIds: [] };
    const seen = seenIdsSet instanceof Set
      ? seenIdsSet
      : new Set(Array.isArray(seenIdsSet) ? seenIdsSet : []);
    const ts = String(nowIso || new Date().toISOString());

    return runTransaction(() => {
      const rows = stmtSelectAllListings.all();
      let missedCount = 0;
      /** @type {string[]} */
      const delistedIds = [];
      for (let i = 0; i < rows.length; i++) {
        const row = rows[i];
        const cid = String(row.canonical_id || '');
        if (!cid) continue;
        const rawObj = safeJsonParse(row.raw_json, {}) || {};
        if (cid.startsWith('manual:') || rawObj.sourceType === 'manual') continue;
        if (rawObj.listingStatus === 'delisted') continue;
        const keys = Array.isArray(rawObj.sourceSearchKeys) ? rawObj.sourceSearchKeys : [];
        if (!keys.includes(key)) continue;
        if (seen.has(cid)) continue;

        const nextMissed = Math.max(0, Math.round(Number(rawObj.missedFullSweeps) || 0)) + 1;
        rawObj.missedFullSweeps = nextMissed;
        missedCount++;
        if (nextMissed >= 2) {
          rawObj.listingStatus = 'delisted';
          rawObj.delistedAt = ts;
          rawObj.delistedReason = 'missing_from_full_sweep';
          delistedIds.push(cid);
        }
        stmtUpdateListingRaw.run(JSON.stringify(rawObj), ts, cid);
      }
      return { missedCount, delistedIds };
    });
  }

  /**
   * Deletes a single listing by canonicalId.
   * @param {string} canonicalId
   */
  function deleteListing(canonicalId) {
    const id = String(canonicalId || '').trim();
    if (!id) return { ok: false, removedCount: 0 };
    return runTransaction(() => {
      const res = stmtDeleteListingById.run(id);
      return { ok: Number(res.changes || 0) > 0, removedCount: Number(res.changes || 0) };
    });
  }

  /**
   * Clears either all listings or a targeted subset by canonical ID (plus optional matching searchMeta keys).
   * @param {{ canonicalIds?: string[], searchKeys?: string[] } | null} [options]
   */
  function clearListings(options = null) {
    if (options && (Array.isArray(options.canonicalIds) || Array.isArray(options.searchKeys))) {
      const ids = Array.isArray(options.canonicalIds)
        ? options.canonicalIds.map((id) => String(id || '').trim()).filter(Boolean)
        : [];
      const searchKeys = Array.isArray(options.searchKeys)
        ? options.searchKeys.map((k) => String(k || '').trim()).filter(Boolean)
        : [];
      if (ids.length === 0 && searchKeys.length === 0) {
        const currentMeta = getAppState('ranker_meta') || {};
        return { removedCount: 0, searchMeta: currentMeta.searchMeta || {} };
      }
      return runTransaction(() => {
        let removedCount = 0;
        for (let i = 0; i < ids.length; i++) {
          const r = stmtDeleteListingById.run(ids[i]);
          removedCount += Number(r.changes || 0);
        }
        const remainingCount = Number(stmtCountListings.get()?.cnt || 0);
        const currentMeta = getAppState('ranker_meta') || {};
        const prevSearchMeta = currentMeta.searchMeta && typeof currentMeta.searchMeta === 'object'
          ? currentMeta.searchMeta
          : {};
        let nextSearchMeta = prevSearchMeta;
        let metaChanged = false;

        if (remainingCount === 0) {
          if (Object.keys(prevSearchMeta).length > 0) {
            nextSearchMeta = {};
            metaChanged = true;
          }
        } else if (searchKeys.length > 0) {
          const cloned = { ...prevSearchMeta };
          for (let i = 0; i < searchKeys.length; i++) {
            if (searchKeys[i] in cloned) {
              delete cloned[searchKeys[i]];
              metaChanged = true;
            }
          }
          if (metaChanged) nextSearchMeta = cloned;
        }

        if (metaChanged) {
          const now = new Date().toISOString();
          stmtSetAppState.run('ranker_meta', JSON.stringify({ ...currentMeta, searchMeta: nextSearchMeta }), now);
        }
        return { removedCount, searchMeta: nextSearchMeta };
      });
    }
    return runTransaction(() => {
      const res = stmtDeleteAllListings.run();
      const currentMeta = getAppState('ranker_meta') || {};
      if (currentMeta.searchMeta && Object.keys(currentMeta.searchMeta).length > 0) {
        const now = new Date().toISOString();
        stmtSetAppState.run('ranker_meta', JSON.stringify({ ...currentMeta, searchMeta: {} }), now);
      }
      return { removedCount: Number(res.changes || 0), searchMeta: {} };
    });
  }

  const parcelCacheAdapter = {
    get(addrKey, nowMs = Date.now()) {
      if (!addrKey) return null;
      const row = stmtGetParcel.get(addrKey);
      if (!row) return null;
      if (nowMs - Number(row.cached_at) > PARCEL_CACHE_TTL_MS) return null;
      const parsed = safeJsonParse(row.payload_json, null);
      if (!parsed) return null;
      return {
        ...parsed,
        cachedAt: Number(row.cached_at)
      };
    },
    set(addrKey, entry) {
      if (!addrKey || !entry) return;
      const cachedAt = Number(entry.cachedAt) || Date.now();
      const parcelKey = entry.parcelKey || (entry.dossier?.identity?.parcelKey) || '';
      runTransaction(() => {
        stmtSetParcel.run(addrKey, parcelKey, cachedAt, JSON.stringify(entry));
      });
    }
  };

  const gisCacheAdapter = {
    get(cityOrKey, nowMs = Date.now()) {
      const cityKey = resolveCanonicalCity(cityOrKey) || String(cityOrKey || '').trim();
      if (!cityKey) return null;
      const row = stmtGetGis.get(cityKey);
      if (!row) return null;
      if (nowMs - Number(row.cached_at) > GIS_CACHE_TTL_MS) return null;
      return safeJsonParse(row.payload_json, null);
    },
    set(cityOrKey, featureCollection, cachedAtOrBbox = Date.now()) {
      const cityKey = resolveCanonicalCity(cityOrKey) || String(cityOrKey || '').trim();
      if (!cityKey || !featureCollection) return;
      const now = typeof cachedAtOrBbox === 'number' && Number.isFinite(cachedAtOrBbox) ? cachedAtOrBbox : Date.now();
      const bbox = typeof cachedAtOrBbox === 'string' ? cachedAtOrBbox : '';
      const count = Array.isArray(featureCollection.features) ? featureCollection.features.length : 0;
      runTransaction(() => {
        stmtSetGis.run(cityKey, bbox, now, count, JSON.stringify(featureCollection));
      });
    }
  };

  function getOverHttpCache(cacheKey, nowMs = Date.now()) {
    if (!cacheKey) return null;
    const row = stmtGetOverHttp.get(cacheKey);
    if (!row) return null;
    if (nowMs > Number(row.expires_at)) return null;
    return {
      status: Number(row.status) || 200,
      cachedAt: Number(row.cached_at),
      expiresAt: Number(row.expires_at),
      data: safeJsonParse(row.payload_json, null)
    };
  }

  function setOverHttpCache(cacheKey, data, ttlMs = OVER_HTTP_CACHE_TTL_MS, status = 200) {
    if (!cacheKey || data === undefined) return;
    const now = Date.now();
    const expiresAt = now + Math.max(1000, Number(ttlMs) || OVER_HTTP_CACHE_TTL_MS);
    runTransaction(() => {
      stmtSetOverHttp.run(cacheKey, status, now, expiresAt, JSON.stringify(data));
    });
  }

  function clearCaches() {
    runTransaction(() => {
      db.exec('DELETE FROM parcel_cache; DELETE FROM gis_cache; DELETE FROM over_http_cache;');
    });
    return { ok: true };
  }

  function savePipelineRun(scorecard) {
    if (!scorecard || !scorecard.runId) return false;
    runTransaction(() => {
      stmtSaveRun.run(
        scorecard.runId,
        scorecard.type || 'deal-ranker',
        scorecard.status || 'completed',
        scorecard.startedAt || new Date().toISOString(),
        scorecard.finishedAt || new Date().toISOString(),
        scorecard.elapsedMs !== undefined ? Math.round(scorecard.elapsedMs) : null,
        JSON.stringify(scorecard)
      );
    });
    return true;
  }

  function getPipelineRuns(limit = 20) {
    const rows = stmtListRuns.all(Math.max(1, Math.min(200, Number(limit) || 20)));
    return rows.map((r) => ({
      runId: r.run_id,
      type: r.type,
      status: r.status,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      elapsedMs: r.elapsed_ms,
      scorecard: safeJsonParse(r.scorecard_json, {})
    }));
  }

  function getStats() {
    const countOf = (tbl) => Number(db.prepare(`SELECT COUNT(*) AS cnt FROM ${tbl}`).get()?.cnt || 0);
    return {
      dbPath,
      listings: countOf('listings'),
      parcelCache: countOf('parcel_cache'),
      gisCache: countOf('gis_cache'),
      overHttpCache: countOf('over_http_cache'),
      pipelineRuns: countOf('pipeline_runs')
    };
  }

  function close() {
    if (db && db.isOpen) {
      db.close();
    }
  }

  return {
    db,
    dbPath,
    runTransaction,
    getAppState,
    saveAppState,
    getSimulatorState,
    saveSimulatorState,
    getRankerMeta,
    saveRankerMeta,
    getListings,
    getListingById,
    upsertListings,
    mergeListingGov,
    mergeListingLlm,
    setListingStarred,
    markListingDelisted,
    applyFullSweepAbsence,
    deleteListing,
    clearListings,
    parcelCacheAdapter,
    gisCacheAdapter,
    getOverHttpCache,
    setOverHttpCache,
    clearCaches,
    savePipelineRun,
    getPipelineRuns,
    getStats,
    close
  };
}

export default createAppDb;
