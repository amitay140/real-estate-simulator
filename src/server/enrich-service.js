/**
 * src/server/enrich-service.js
 * Server-side Gov & GIS Verification Pipeline + Job / SSE Progress Broadcaster.
 *
 * Uses SQLite WAL (`parcel_cache`, `gis_cache`, `over_http_cache`) and updates
 * ONLY `gov_json` via `db.mergeListingGov` so concurrent Pass-2 `description`
 * or LLM updates are never overwritten.
 */

import { createClient as createOverClient } from '../core/over-api.js';
import * as MarketEngine from '../core/market-engine.js';
import { enrichListingsWithGovData, getCanonicalCityBbox, resolveCanonicalCity } from '../core/deal-ranker.js';
import { SSE_HEADERS, attachSseHeartbeat } from './sse-utils.js';

/**
 * Delta verification selector:
 * - Default: listings missing `gov`, OR previously `unverified_address` that now have `hasExactAddress === true` (Pass 2!)
 * - `retryFailed`: also retries `api_error`, `address_not_found`, `error`, or `gis_error`
 * - `forceAll`: processes all listings
 *
 * @param {any[]} listings
 * @param {{ retryFailed?: boolean, forceAll?: boolean, canonicalIds?: string[] }} [options]
 */
export function selectListingsForVerification(listings, options = {}) {
  const list = Array.isArray(listings) ? listings : [];
  const opts = options || {};

  if (Array.isArray(opts.canonicalIds) && opts.canonicalIds.length > 0) {
    const idSet = new Set(opts.canonicalIds);
    return list.filter((l) => l && idSet.has(l.canonicalId));
  }
  if (opts.forceAll) {
    return list;
  }
  if (opts.retryFailed) {
    return list.filter((l) => {
      if (!l) return false;
      if (!l.gov) return true;
      const st = l.gov.status;
      if (st === 'api_error' || st === 'address_not_found' || st === 'error') return true;
      if (l.gov.gisStatus === 'gis_error') return true;
      return st === 'unverified_address' && Boolean(l.hasExactAddress);
    });
  }
  return list.filter((l) => {
    if (!l) return false;
    if (!l.gov) return true;
    return l.gov.status === 'unverified_address' && Boolean(l.hasExactAddress);
  });
}

/**
 * @param {object} deps
 */
export function createEnrichService(deps) {
  const db = deps.db;
  const logger = deps.logger || null;
  const overApi = deps.overApi || createOverClient({
    cacheAdapter: db ? {
      get: (key) => db.getOverHttpCache(key)?.data ?? null,
      set: (key, value, ttlMs) => db.setOverHttpCache(key, value, ttlMs),
      clear: () => db.clearCaches()
    } : null,
    logger: deps.appLogger || undefined
  });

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

  function canWriteDb() {
    if (closed || !db) return false;
    if (db.db && db.db.isOpen === false) return false;
    return true;
  }

  function emitJobEvent(job, eventName, payload) {
    const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    job.history.push({ eventName, payload });
    if (job.history.length > 100) job.history.shift();
    for (const listener of job.listeners) {
      try {
        listener(msg);
      } catch (err) {
        logger?.warn('enrich-service', 'sse_write_failed', { jobId: job.id, error: err?.message || String(err) });
        job.listeners.delete(listener);
      }
    }
  }

  /**
   * Executes verification on delta/requested listings and persists `gov_json` safely.
   * @param {any} [options]
   */
  async function verifyListings(options = {}) {
    const opts = options || {};
    const allListings = Array.isArray(opts.listingsOverride) ? opts.listingsOverride : db.getListings();
    const targetList = selectListingsForVerification(allListings, opts);
    const runId = opts.runId || ('verify_' + Date.now().toString(36) + '_' + (++jobSeq));
    const startedAt = new Date().toISOString();
    const t0 = Date.now();
    const bypassParcelCache = Boolean(opts.bypassParcelCache != null ? opts.bypassParcelCache : opts.retryFailed);
    const bypassHttpCache = Boolean(opts.bypassHttpCache != null ? opts.bypassHttpCache : opts.retryFailed);

    if (targetList.length === 0) {
      const emptyScorecard = {
        runId,
        type: 'deal-ranker',
        status: 'completed',
        startedAt,
        finishedAt: new Date().toISOString(),
        total: 0,
        verified: 0,
        unverified: 0,
        apiErrors: 0,
        retries: 0,
        cacheHits: 0,
        cacheMisses: 0,
        cacheHitRate: 0,
        gisInside: 0,
        elapsedMs: 0
      };
      if (canWriteDb()) {
        db.savePipelineRun(emptyScorecard);
      }
      return {
        ok: true,
        listings: canWriteDb() ? db.getListings() : allListings,
        processedCount: 0,
        scorecard: emptyScorecard
      };
    }

    logger?.info('enrich-service', 'verify_started', {
      runId,
      targetCount: targetList.length,
      totalStored: allListings.length,
      retryFailed: Boolean(opts.retryFailed),
      forceAll: Boolean(opts.forceAll),
      bypassParcelCache,
      bypassHttpCache
    });

    const byCity = new Map();
    for (let i = 0; i < targetList.length; i++) {
      const item = targetList[i];
      const itemCity = resolveCanonicalCity(item?.city || opts.city || allListings[0]?.city || 'רמת גן') || 'רמת גן';
      if (!byCity.has(itemCity)) byCity.set(itemCity, []);
      byCity.get(itemCity).push({ idx: i, item });
    }

    const enriched = new Array(targetList.length);
    let completedTotal = 0;
    const aggSc = {
      total: targetList.length,
      verified: 0,
      unverified: 0,
      apiErrors: 0,
      retries: 0,
      cacheHits: 0,
      cacheMisses: 0,
      gisCallMs: null,
      gisFeatures: 0,
      gisInside: 0,
      spatialEnriched: 0,
      benchmarksLoaded: 0
    };

    for (const [groupCity, groupEntries] of byCity.entries()) {
      const cityBbox = (byCity.size === 1 && opts.cityBbox) ? opts.cityBbox : getCanonicalCityBbox(groupCity);
      const groupItems = groupEntries.map((e) => e.item);
      const groupEnriched = await enrichListingsWithGovData(groupItems, {
        overApi,
        marketEngine: MarketEngine,
        city: groupCity,
        cityBbox,
        parcelCacheAdapter: db.parcelCacheAdapter,
        gisCacheAdapter: db.gisCacheAdapter,
        bypassParcelCache,
        bypassHttpCache,
        bypassGisCache: Boolean(opts.bypassGisCache),
        concurrency: opts.concurrency || 3,
        neighborhoodOldMedianPpsqm: opts.neighborhoodOldMedianPpsqm,
        onProgress: (p) => {
          if (p?.stage === 'parcels' && p?.listing) {
            completedTotal++;
          }
          if (typeof opts.onProgress === 'function') {
            opts.onProgress({
              ...p,
              completed: completedTotal,
              total: targetList.length
            });
          }
        }
      });

      for (let j = 0; j < groupEntries.length; j++) {
        const resItem = groupEnriched[j];
        enriched[groupEntries[j].idx] = resItem;
        if (resItem && resItem.canonicalId && resItem.gov && canWriteDb()) {
          db.mergeListingGov(resItem.canonicalId, resItem.gov);
        }
      }

      const gsc = groupEnriched.scorecard || {};
      aggSc.verified += gsc.verified || 0;
      aggSc.unverified += gsc.unverified || 0;
      aggSc.apiErrors += gsc.apiErrors || 0;
      aggSc.retries += gsc.retries || 0;
      aggSc.cacheHits += gsc.cacheHits || 0;
      aggSc.cacheMisses += gsc.cacheMisses || 0;
      if (typeof gsc.gisCallMs === 'number') {
        aggSc.gisCallMs = (aggSc.gisCallMs || 0) + gsc.gisCallMs;
      }
      aggSc.gisFeatures += gsc.gisFeatures || 0;
      aggSc.gisInside += gsc.gisInside || 0;
      aggSc.spatialEnriched += gsc.spatialEnriched || 0;
      aggSc.benchmarksLoaded += gsc.benchmarksLoaded || 0;
    }

    const totalLookups = aggSc.cacheHits + aggSc.cacheMisses;
    const scorecard = {
      ...aggSc,
      cacheHitRate: totalLookups > 0 ? Math.round((aggSc.cacheHits / totalLookups) * 1000) / 10 : 0,
      runId,
      type: 'deal-ranker',
      status: aggSc.apiErrors > 0 ? 'partial' : 'completed',
      startedAt,
      finishedAt: new Date().toISOString(),
      elapsedMs: Date.now() - t0
    };
    if (canWriteDb()) {
      db.savePipelineRun(scorecard);
    }

    logger?.info('enrich-service', 'verify_completed', {
      runId,
      verified: scorecard.verified,
      total: scorecard.total,
      gisInside: scorecard.gisInside,
      cacheHitRate: scorecard.cacheHitRate,
      apiErrors: scorecard.apiErrors,
      elapsedMs: scorecard.elapsedMs
    });

    return {
      ok: true,
      listings: canWriteDb() ? db.getListings() : enriched,
      processedCount: enriched.length,
      scorecard
    };
  }

  /**
   * Starts an asynchronous verification job whose progress streams over SSE (`/api/jobs/:id/stream`).
   * @param {any} [options]
   */
  function startVerifyJob(options = {}) {
    const id = 'job_' + Date.now().toString(36) + '_' + (++jobSeq);
    const job = {
      id,
      status: 'running',
      result: null,
      error: null,
      listeners: new Set(),
      history: []
    };
    jobs.set(id, job);
    emitJobEvent(job, 'progress', {
      jobId: id,
      stage: 'starting',
      stageIndex: 1,
      stagesTotal: 5,
      completed: 0,
      total: 0,
      pct: 2,
      messageHe: 'מתחיל אימות מול רשות המסים, GIS ורדיוס השוואה...'
    });
    if (jobs.size > 50) {
      for (const [oldId, oldJob] of jobs.entries()) {
        if (jobs.size <= 50) break;
        if (oldJob.status !== 'running' && oldId !== id) {
          jobs.delete(oldId);
        }
      }
    }

    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      if (closed) return;
      void verifyListings({
        ...(options || {}),
        runId: id,
        onProgress: (p) => {
          if (p?.listing?.canonicalId && p?.listing?.gov) {
            emitJobEvent(job, 'item', {
              jobId: id,
              canonicalId: p.listing.canonicalId,
              gov: p.listing.gov
            });
          }
          emitJobEvent(job, 'progress', {
            jobId: id,
            stage: p.stage || 'parcels',
            stageIndex: p.stageIndex || 2,
            stagesTotal: p.stagesTotal || 5,
            completed: p.completed,
            total: p.total,
            subCompleted: p.subCompleted ?? null,
            subTotal: p.subTotal ?? null,
            pct: p.pct ?? null,
            messageHe: p.messageHe || null,
            canonicalId: p.listing?.canonicalId || null
          });
        }
      }).then((res) => {
        job.status = 'completed';
        job.result = res;
        emitJobEvent(job, 'completed', {
          jobId: id,
          scorecard: res.scorecard,
          listings: res.listings
        });
      }).catch((err) => {
        job.status = 'error';
        job.error = err?.message || String(err);
        logger?.error('enrich-service', 'verify_job_failed', { jobId: id, error: job.error });
        emitJobEvent(job, 'error', { jobId: id, error: job.error });
      });
    }, 10);
    pendingTimers.add(timer);

    return { jobId: id, status: 'running' };
  }

  function getJob(jobId) {
    return jobs.get(jobId) || null;
  }

  function getActiveJobCount() {
    if (closed) return 0;
    let count = 0;
    for (const job of jobs.values()) {
      if (job.status === 'running') count++;
    }
    return count;
  }

  /**
   * Attaches an HTTP `ServerResponse` to an SSE job stream.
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
    if (job.status === 'running' && !res.writableEnded) {
      res.write(': connected\n\n');
    }

    for (const h of job.history) {
      if (res.writableEnded) break;
      res.write(`event: ${h.eventName}\ndata: ${JSON.stringify(h.payload)}\n\n`);
    }
    if (job.status === 'completed' || job.status === 'error') {
      if (!res.writableEnded) res.end();
      return true;
    }

    activeStreams.add(res);
    const stopHeartbeat = attachSseHeartbeat(res, { logger, moduleName: 'enrich-service' });
    activeHeartbeats.add(stopHeartbeat);
    const cleanupStream = () => {
      stopHeartbeat();
      activeHeartbeats.delete(stopHeartbeat);
      job.listeners.delete(writeChunk);
      activeStreams.delete(res);
    };
    const writeChunk = (chunk) => {
      if (!res.writableEnded) res.write(chunk);
      if (job.status === 'completed' || job.status === 'error') {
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
    for (const res of activeStreams) {
      try {
        if (!res.writableEnded) res.end();
      } catch (err) {
        logger?.debug('enrich-service', 'sse_close_error', { error: err?.message || String(err) });
      }
    }
    activeStreams.clear();
    for (const job of jobs.values()) {
      job.listeners.clear();
    }
  }

  return {
    overApi,
    verifyListings,
    startVerifyJob,
    getJob,
    getActiveJobCount,
    subscribeJobStream,
    close
  };
}

export default createEnrichService;
