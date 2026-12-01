/**
 * src/client/api-client.js
 * Typed HTTP Client communicating with the local Node 24 Server + SQLite Store + /api/over proxy.
 */

import { createClient as createOverClient } from '../core/over-api.js';

/**
 * @param {object} [options]
 */
export function createApiClient(options = {}) {
  const opts = options || {};
  const win = opts.window || (typeof window !== 'undefined' ? window : globalThis);
  const fetchImpl = opts.fetchImpl || (win?.fetch ? win.fetch.bind(win) : globalThis.fetch);
  const baseUrl = opts.baseUrl || '';
  const logger = opts.logger || null;

  async function requestJson(method, route, body = undefined, extraFetchOpts = {}) {
    if (typeof fetchImpl !== 'function') {
      throw new Error('fetch is unavailable');
    }
    const reqInit = {
      method,
      headers: {
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        Accept: 'application/json'
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...extraFetchOpts
    };
    const resp = await fetchImpl(`${baseUrl}${route}`, reqInit);
    const data = await resp.json().catch((err) => {
      logger?.warn('api-client', 'json_decode_error', { route, status: resp.status, error: err?.message || String(err) });
      return null;
    });
    if (!resp.ok || !data || data.ok === false) {
      const msg = (data && data.error) || `HTTP ${resp.status} on ${method} ${route}`;
      throw new Error(msg);
    }
    return data;
  }

  function bootstrap() {
    return requestJson('GET', '/api/bootstrap');
  }

  function saveState(payload, { keepalive = false } = {}) {
    return requestJson('PUT', '/api/state', payload, keepalive ? { keepalive: true } : {});
  }

  function saveRankerMeta(rankerMeta) {
    return requestJson('PUT', '/api/state', { rankerMeta });
  }

  function upsertListings(listings, searchMeta = null) {
    return requestJson('POST', '/api/listings/upsert', { listings, searchMeta });
  }

  function clearListings() {
    return requestJson('DELETE', '/api/listings');
  }

  function clearCaches() {
    return requestJson('POST', '/api/caches/clear', {});
  }

  function subscribeJobStream(streamUrl, handlers = {}) {
    const ES = opts.EventSourceImpl || win?.EventSource;
    if (typeof ES !== 'function') return null;

    return new Promise((resolve, reject) => {
      const es = new ES(`${baseUrl}${streamUrl}`);
      let settled = false;

      es.addEventListener('item', (ev) => {
        try {
          const payload = JSON.parse(ev.data);
          handlers.onItem?.(payload);
        } catch (err) {
          logger?.warn('api-client', 'sse_item_parse_error', { error: err?.message || String(err) });
        }
      });

      es.addEventListener('progress', (ev) => {
        try {
          const payload = JSON.parse(ev.data);
          handlers.onProgress?.(payload);
        } catch (err) {
          logger?.warn('api-client', 'sse_progress_parse_error', { error: err?.message || String(err) });
        }
      });

      es.addEventListener('completed', (ev) => {
        if (settled) return;
        settled = true;
        es.close();
        try {
          resolve(JSON.parse(ev.data));
        } catch (err) {
          reject(err);
        }
      });

      es.addEventListener('cancelled', (ev) => {
        if (settled) return;
        settled = true;
        es.close();
        try {
          const payload = JSON.parse(ev.data);
          handlers.onCancelled?.(payload);
          resolve({ ok: false, cancelled: true, ...payload });
        } catch (err) {
          reject(err);
        }
      });

      es.addEventListener('error', (ev) => {
        if (settled) return;
        settled = true;
        es.close();
        let errMsg = 'SSE stream error';
        if (ev && ev.data) {
          try {
            const p = JSON.parse(ev.data);
            if (p?.error) errMsg = p.error;
          } catch (err) {
            logger?.debug('api-client', 'sse_error_parse', { error: err?.message || String(err) });
          }
        }
        reject(new Error(errMsg));
      });
    });
  }

  async function verifyListings(verifyOpts = {}) {
    const useSse = Boolean(verifyOpts.onProgress && (opts.EventSourceImpl || win?.EventSource));
    if (!useSse) {
      return requestJson('POST', '/api/listings/verify', { ...verifyOpts, async: false });
    }
    const started = await requestJson('POST', '/api/listings/verify', { ...verifyOpts, async: true });
    const streamRes = await subscribeJobStream(started.streamUrl, { onProgress: verifyOpts.onProgress });
    return {
      ok: true,
      listings: streamRes.listings,
      scorecard: streamRes.scorecard
    };
  }

  function getAgyStatus() {
    return requestJson('GET', '/api/agy/status');
  }

  function startAgyAnalysis(agyOpts = {}) {
    return requestJson('POST', '/api/analyze-agy', agyOpts);
  }

  function getAgyJob(jobId) {
    return requestJson('GET', `/api/agy/jobs/${encodeURIComponent(jobId)}`);
  }

  function cancelAgyJob(jobId) {
    return requestJson('POST', `/api/agy/jobs/${encodeURIComponent(jobId)}/cancel`, {});
  }

  async function runAgyAnalysis(agyOpts = {}) {
    const started = await startAgyAnalysis({
      canonicalIds: agyOpts.canonicalIds,
      limit: agyOpts.limit,
      model: agyOpts.model,
      force: Boolean(agyOpts.force),
      dryRun: Boolean(agyOpts.dryRun)
    });
    agyOpts.onStarted?.(started);

    if (started.totalQueued === 0 || started.status === 'completed') {
      const boot = await bootstrap().catch(() => null);
      return {
        ok: true,
        jobId: started.jobId,
        status: started.status,
        totalQueued: 0,
        cachedSkipped: started.cachedSkipped || 0,
        listings: boot?.listings || null
      };
    }

    const ES = opts.EventSourceImpl || win?.EventSource;
    if (typeof ES === 'function' && started.streamUrl) {
      const streamRes = await subscribeJobStream(started.streamUrl, {
        onItem: agyOpts.onItem,
        onProgress: agyOpts.onProgress,
        onCancelled: agyOpts.onCancelled
      });
      return {
        ok: !streamRes?.cancelled,
        cancelled: Boolean(streamRes?.cancelled),
        jobId: started.jobId,
        totalQueued: started.totalQueued,
        cachedSkipped: started.cachedSkipped || 0,
        scorecard: streamRes?.scorecard || null,
        listings: streamRes?.listings || null
      };
    }

    // Fallback polling when EventSource is unavailable
    let snapshot = await getAgyJob(started.jobId);
    while (snapshot?.job?.status === 'running') {
      await new Promise((r) => setTimeout(r, 250));
      snapshot = await getAgyJob(started.jobId);
      agyOpts.onProgress?.({
        jobId: started.jobId,
        completed: snapshot?.job?.completed || 0,
        total: snapshot?.job?.totalQueued || started.totalQueued
      });
    }
    const boot = await bootstrap().catch(() => null);
    return {
      ok: snapshot?.job?.status !== 'cancelled' && snapshot?.job?.status !== 'error',
      cancelled: snapshot?.job?.status === 'cancelled',
      jobId: started.jobId,
      totalQueued: started.totalQueued,
      cachedSkipped: started.cachedSkipped || 0,
      scorecard: snapshot?.job?.scorecard || null,
      listings: boot?.listings || null
    };
  }

  function sendLogs(entries) {
    return requestJson('POST', '/api/logs', { entries }, { keepalive: true });
  }

  function getServerLogs(params = {}) {
    const sp = new URLSearchParams();
    sp.set('limit', String(params.limit ?? 150));
    if (params.level) sp.set('level', String(params.level));
    if (params.module) sp.set('module', String(params.module));
    return requestJson('GET', `/api/logs?${sp.toString()}`);
  }

  function createServerOverApi() {
    return createOverClient({
      baseUrl: `${baseUrl}/api/over`,
      fetchImpl,
      logger
    });
  }

  return {
    bootstrap,
    saveState,
    saveRankerMeta,
    upsertListings,
    clearListings,
    clearCaches,
    verifyListings,
    getAgyStatus,
    startAgyAnalysis,
    getAgyJob,
    cancelAgyJob,
    runAgyAnalysis,
    subscribeJobStream,
    sendLogs,
    getServerLogs,
    createServerOverApi
  };
}

export default createApiClient;
