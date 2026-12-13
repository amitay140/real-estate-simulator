/**
 * src/client/api-client.js
 * Typed HTTP Client communicating with the local Node 24 Server + SQLite Store + /api/over proxy.
 */

import { createClient as createOverClient } from '../core/over-api.js';
import { decodeViewportFrameBinary } from '../core/viewport-stream-policy.js';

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
      const msg = (data && (data.error || data.messageHe)) || `HTTP ${resp.status} on ${method} ${route}`;
      throw Object.assign(new Error(msg), {
        status: resp.status,
        code: data?.code || data?.blockedReason || null,
        data
      });
    }
    return data;
  }

  function getHealth() {
    return requestJson('GET', '/api/health');
  }

  function checkForUpdates() {
    return requestJson('POST', '/api/system/check-update', {});
  }

  function restartServer({ force = false, pull = false } = {}) {
    /** @type {{ force: boolean, pull?: boolean }} */
    const payload = { force: Boolean(force) };
    if (pull) payload.pull = true;
    return requestJson('POST', '/api/system/restart', payload);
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

  function clearListings(clearOpts = null) {
    if (clearOpts && (Array.isArray(clearOpts.canonicalIds) || Array.isArray(clearOpts.searchKeys))) {
      /** @type {{ canonicalIds?: string[], searchKeys?: string[] }} */
      const payload = {};
      if (Array.isArray(clearOpts.canonicalIds)) payload.canonicalIds = clearOpts.canonicalIds;
      if (Array.isArray(clearOpts.searchKeys)) payload.searchKeys = clearOpts.searchKeys;
      return requestJson('DELETE', '/api/listings', payload);
    }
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

      es.addEventListener('page_captured', (ev) => {
        try {
          const payload = JSON.parse(ev.data);
          handlers.onPageCaptured?.(payload);
        } catch (err) {
          logger?.warn('api-client', 'sse_page_captured_parse_error', { error: err?.message || String(err) });
        }
      });

      es.addEventListener('paused', (ev) => {
        try {
          const payload = JSON.parse(ev.data);
          handlers.onPaused?.(payload);
        } catch (err) {
          logger?.warn('api-client', 'sse_paused_parse_error', { error: err?.message || String(err) });
        }
      });

      es.addEventListener('resumed', (ev) => {
        try {
          const payload = JSON.parse(ev.data);
          handlers.onResumed?.(payload);
        } catch (err) {
          logger?.warn('api-client', 'sse_resumed_parse_error', { error: err?.message || String(err) });
        }
      });

      es.addEventListener('locations_resolved', (ev) => {
        try {
          const payload = JSON.parse(ev.data);
          handlers.onLocationsResolved?.(payload);
        } catch (err) {
          logger?.warn('api-client', 'sse_locations_resolved_parse_error', { error: err?.message || String(err) });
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
    const bodyPayload = {
      retryFailed: Boolean(verifyOpts.retryFailed),
      forceAll: Boolean(verifyOpts.forceAll),
      canonicalIds: verifyOpts.canonicalIds,
      city: verifyOpts.city,
      config: verifyOpts.config
    };
    const useSse = Boolean((verifyOpts.onProgress || verifyOpts.onItem) && (opts.EventSourceImpl || win?.EventSource));
    if (!useSse) {
      return requestJson('POST', '/api/listings/verify', { ...bodyPayload, async: false });
    }
    const started = await requestJson('POST', '/api/listings/verify', { ...bodyPayload, async: true });
    const streamRes = await subscribeJobStream(started.streamUrl, {
      onProgress: verifyOpts.onProgress,
      onItem: verifyOpts.onItem
    });
    return {
      ok: true,
      listings: streamRes.listings,
      scorecard: streamRes.scorecard
    };
  }

  function deleteListing(canonicalId) {
    return requestJson('DELETE', `/api/listings/${encodeURIComponent(String(canonicalId || ''))}`);
  }

  function fetchManualIntakeUrl(url) {
    return requestJson('POST', '/api/listings/intake/fetch-url', { url });
  }

  function extractManualIntake(payload = {}) {
    return requestJson('POST', '/api/listings/intake/extract', payload);
  }

  function commitManualIntake(payload = {}) {
    return requestJson('POST', '/api/listings/intake/commit', payload);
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

  function getYad2Status() {
    return requestJson('GET', '/api/yad2/status');
  }

  function saveYad2Config(payload = {}) {
    return requestJson('PUT', '/api/yad2/config', payload);
  }

  function startYad2Collect(collectOpts = {}) {
    return requestJson('POST', '/api/yad2/collect', collectOpts);
  }

  function getYad2NeighbourhoodCatalog() {
    return requestJson('GET', '/api/yad2/neighbourhoods');
  }

  function getYad2Job(jobId) {
    return requestJson('GET', `/api/yad2/jobs/${encodeURIComponent(jobId)}`);
  }

  function confirmYad2Human(jobId, action = 'revalidate') {
    return requestJson('POST', `/api/yad2/jobs/${encodeURIComponent(jobId)}/confirm`, { action });
  }

  function buildViewportWsUrl(jobId) {
    const pathSuffix = `/api/yad2/jobs/${encodeURIComponent(jobId)}/viewport/ws`;
    if (baseUrl && /^https?:\/\//i.test(baseUrl)) {
      return `${baseUrl.replace(/^http/i, 'ws').replace(/\/+$/, '')}${pathSuffix}`;
    }
    const loc = win?.location;
    if (loc && loc.host) {
      const wsProto = loc.protocol === 'https:' ? 'wss:' : 'ws:';
      const prefix = baseUrl ? baseUrl.replace(/\/+$/, '') : '';
      return `${wsProto}//${loc.host}${prefix}${pathSuffix}`;
    }
    return null;
  }

  function subscribeYad2Viewport(jobId, handlers = {}) {
    if (!jobId) return null;
    const ES = opts.EventSourceImpl !== undefined ? opts.EventSourceImpl : win?.EventSource;
    const WS = opts.WebSocketImpl !== undefined ? opts.WebSocketImpl : win?.WebSocket;
    const wsUrl = typeof WS === 'function' ? buildViewportWsUrl(jobId) : null;

    let closed = false;
    let fellBackToSse = false;
    let wsEverOpened = false;
    /** @type {any} */
    let activeWs = null;
    /** @type {any} */
    let activeEs = null;
    /** @type {ReturnType<typeof setTimeout> | null} */
    let reconnectTimer = null;

    const parseJson = (raw, eventName) => {
      try {
        return raw ? JSON.parse(raw) : null;
      } catch (err) {
        logger?.warn('api-client', `viewport_${eventName}_parse_error`, { error: err?.message || String(err) });
        return null;
      }
    };

    const sendAck = (frameId) => {
      if (closed || !activeWs || activeWs.readyState !== 1) return false;
      try {
        activeWs.send(JSON.stringify({ type: 'ack', frameId }));
        return true;
      } catch (err) {
        logger?.debug('api-client', 'viewport_ws_ack_failed', { error: err?.message || String(err) });
        return false;
      }
    };

    const sendInput = (events) => {
      if (closed || !activeWs || activeWs.readyState !== 1) return false;
      try {
        activeWs.send(JSON.stringify({
          type: 'input',
          events: Array.isArray(events) ? events : [events]
        }));
        return true;
      } catch (err) {
        logger?.debug('api-client', 'viewport_ws_input_failed', { error: err?.message || String(err) });
        return false;
      }
    };

    const openSseFallback = () => {
      if (closed || activeEs) return false;
      if (typeof ES !== 'function') return false;
      fellBackToSse = true;
      const streamUrl = `${baseUrl}/api/yad2/jobs/${encodeURIComponent(jobId)}/viewport/stream`;
      const es = new ES(streamUrl);
      activeEs = es;

      es.addEventListener('meta', (ev) => {
        const payload = parseJson(ev?.data, 'meta');
        if (payload) handlers.onMeta?.({ transport: 'sse', ...payload });
      });
      es.addEventListener('frame', (ev) => {
        const payload = parseJson(ev?.data, 'frame');
        if (payload) handlers.onFrame?.(payload);
      });
      es.addEventListener('url', (ev) => {
        const payload = parseJson(ev?.data, 'url');
        if (payload) handlers.onUrl?.(payload);
      });
      es.addEventListener('closed', (ev) => {
        if (closed) return;
        closed = true;
        es.close();
        const payload = parseJson(ev?.data, 'closed');
        handlers.onClosed?.(payload || { reason: 'closed' });
      });
      es.addEventListener('error', (ev) => {
        if (closed) return;
        handlers.onError?.(ev);
      });
      return true;
    };

    const handleBinaryFrame = (rawBuf) => {
      if (closed) return;
      const decoded = decodeViewportFrameBinary(rawBuf);
      if (!decoded) return;
      handlers.onFrame?.({
        ...decoded,
        isBinary: true,
        ack: () => sendAck(decoded.frameId)
      });
    };

    const connectWs = () => {
      if (closed || fellBackToSse || !wsUrl) return;
      let ws;
      try {
        ws = new WS(wsUrl);
      } catch (err) {
        logger?.warn('api-client', 'viewport_ws_construct_failed', { error: err?.message || String(err) });
        if (!openSseFallback()) handlers.onError?.(err);
        return;
      }
      ws.binaryType = 'arraybuffer';
      activeWs = ws;
      let thisWsOpened = false;

      ws.addEventListener('open', () => {
        if (closed) {
          ws.close();
          return;
        }
        thisWsOpened = true;
        wsEverOpened = true;
      });

      ws.addEventListener('message', (ev) => {
        if (closed) return;
        const data = ev?.data;
        if (typeof data === 'string') {
          const msg = parseJson(data, 'ws_control');
          if (!msg || typeof msg !== 'object') return;
          if (msg.type === 'meta') {
            handlers.onMeta?.({ transport: 'ws', ...msg });
          } else if (msg.type === 'url') {
            handlers.onUrl?.(msg);
          } else if (msg.type === 'stats') {
            handlers.onStats?.(msg);
          } else if (msg.type === 'closed') {
            closed = true;
            try {
              ws.close();
            } catch (closeErr) {
              logger?.debug('api-client', 'viewport_ws_close_failed', { error: closeErr?.message || String(closeErr) });
            }
            handlers.onClosed?.(msg);
          }
          return;
        }
        if (data instanceof ArrayBuffer || ArrayBuffer.isView(data)) {
          handleBinaryFrame(data);
        } else if (data && typeof data.arrayBuffer === 'function') {
          data.arrayBuffer().then(handleBinaryFrame).catch((err) => {
            logger?.debug('api-client', 'viewport_ws_blob_decode_failed', { error: err?.message || String(err) });
          });
        }
      });

      ws.addEventListener('error', (ev) => {
        if (closed || fellBackToSse) return;
        if (!wsEverOpened && !thisWsOpened) {
          logger?.debug('api-client', 'viewport_ws_fallback_to_sse', { jobId });
          try {
            ws.close();
          } catch (closeErr) {
            logger?.debug('api-client', 'viewport_ws_fallback_close_err', { error: closeErr?.message || String(closeErr) });
          }
          activeWs = null;
          if (!openSseFallback()) {
            handlers.onError?.(ev);
          }
          return;
        }
        handlers.onError?.(ev);
      });

      ws.addEventListener('close', (ev) => {
        if (activeWs === ws) activeWs = null;
        if (closed || fellBackToSse) return;
        if (!wsEverOpened && !thisWsOpened) {
          if (!openSseFallback()) {
            handlers.onError?.(ev);
          }
          return;
        }
        handlers.onError?.(ev);
        if (!reconnectTimer) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            connectWs();
          }, 1000);
        }
      });
    };

    if (wsUrl) {
      connectWs();
    } else if (!openSseFallback()) {
      return null;
    }

    return {
      sendInput,
      sendAck,
      getTransport: () => {
        if (activeWs && activeWs.readyState === 1) return 'ws';
        if (fellBackToSse && activeEs) return 'sse';
        return 'connecting';
      },
      close: () => {
        if (closed) return;
        closed = true;
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        if (activeWs) {
          try {
            activeWs.close();
          } catch (err) {
            logger?.debug('api-client', 'viewport_ws_close_on_dispose_failed', { error: err?.message || String(err) });
          }
          activeWs = null;
        }
        if (activeEs) {
          try {
            activeEs.close();
          } catch (err) {
            logger?.debug('api-client', 'viewport_sse_close_on_dispose_failed', { error: err?.message || String(err) });
          }
          activeEs = null;
        }
      }
    };
  }

  function sendYad2ViewportInput(jobId, events) {
    return requestJson('POST', `/api/yad2/jobs/${encodeURIComponent(jobId)}/viewport/input`, {
      events: Array.isArray(events) ? events : [events]
    });
  }

  function reloadYad2Viewport(jobId) {
    return requestJson('POST', `/api/yad2/jobs/${encodeURIComponent(jobId)}/viewport/reload`, {});
  }

  function cancelYad2Job(jobId) {
    return requestJson('POST', `/api/yad2/jobs/${encodeURIComponent(jobId)}/cancel`, {});
  }

  async function attachYad2JobStream(jobId, handlers = {}) {
    const streamUrl = `/api/yad2/jobs/${encodeURIComponent(jobId)}/stream`;
    const ES = opts.EventSourceImpl || win?.EventSource;
    if (typeof ES === 'function') {
      const streamRes = await subscribeJobStream(streamUrl, {
        onProgress: handlers.onProgress,
        onPageCaptured: handlers.onPageCaptured,
        onPaused: handlers.onPaused,
        onResumed: handlers.onResumed,
        onLocationsResolved: handlers.onLocationsResolved,
        onCancelled: handlers.onCancelled
      });
      return {
        ok: !streamRes?.cancelled,
        cancelled: Boolean(streamRes?.cancelled),
        jobId,
        jobType: streamRes?.jobType || 'collect',
        cappedBy: streamRes?.cappedBy || null,
        stoppedReason: streamRes?.stoppedReason || null,
        pass2SkippedOverpriced: streamRes?.pass2SkippedOverpriced ?? 0,
        watchlistQueued: streamRes?.watchlistQueued ?? 0,
        watchlistChecked: streamRes?.watchlistChecked ?? 0,
        delistedDetected: streamRes?.delistedDetected ?? 0,
        syncSummary: streamRes?.syncSummary || null,
        scorecard: streamRes?.scorecard || null,
        dailyQuota: streamRes?.dailyQuota || null,
        listings: streamRes?.listings || null,
        searchMeta: streamRes?.searchMeta || null,
        locations: streamRes?.locations || null
      };
    }

    let snapshot = await getYad2Job(jobId);
    while (snapshot?.job?.status === 'running' || snapshot?.job?.status === 'paused_human') {
      if (snapshot.job.status === 'paused_human' && snapshot.job.pauseInfo) {
        handlers.onPaused?.({ jobId, status: 'paused_human', pauseInfo: snapshot.job.pauseInfo });
      }
      await new Promise((r) => setTimeout(r, 350));
      snapshot = await getYad2Job(jobId);
      handlers.onProgress?.(snapshot?.job || { jobId });
    }
    const boot = await bootstrap().catch(() => null);
    return {
      ok: snapshot?.job?.status !== 'cancelled' && snapshot?.job?.status !== 'error',
      cancelled: snapshot?.job?.status === 'cancelled',
      jobId,
      jobType: snapshot?.job?.jobType || 'collect',
      cappedBy: snapshot?.job?.cappedBy || null,
      stoppedReason: snapshot?.job?.stoppedReason || null,
      pass2SkippedOverpriced: snapshot?.job?.pass2SkippedOverpriced ?? 0,
      watchlistQueued: snapshot?.job?.watchlistQueued ?? 0,
      watchlistChecked: snapshot?.job?.watchlistChecked ?? 0,
      delistedDetected: snapshot?.job?.delistedDetected ?? 0,
      syncSummary: snapshot?.job?.syncSummary || null,
      scorecard: snapshot?.job?.scorecard || null,
      dailyQuota: snapshot?.job?.dailyQuota || null,
      listings: boot?.listings || null,
      searchMeta: boot?.rankerMeta?.searchMeta || null
    };
  }

  function toggleListingStar(canonicalId, starred) {
    return requestJson('POST', `/api/listings/${encodeURIComponent(canonicalId)}/star`, {
      starred: Boolean(starred)
    });
  }

  function startYad2WatchlistRefresh(wlOpts = {}) {
    return requestJson('POST', '/api/yad2/watchlist/refresh', wlOpts);
  }

  async function runYad2WatchlistRefresh(wlOpts = {}) {
    const started = await startYad2WatchlistRefresh({
      scopeSpec: wlOpts.scopeSpec,
      canonicalIds: wlOpts.canonicalIds,
      forceAllFresh: Boolean(wlOpts.forceAllFresh),
      config: wlOpts.config
    });
    wlOpts.onStarted?.(started);
    return attachYad2JobStream(started.jobId, wlOpts);
  }

  async function runYad2Collection(collectOpts = {}) {
    const started = await startYad2Collect({
      searchUrls: collectOpts.searchUrls,
      searchTargets: collectOpts.searchTargets,
      config: collectOpts.config
    });
    collectOpts.onStarted?.(started);
    return attachYad2JobStream(started.jobId, collectOpts);
  }

  function startYad2LocationSync(syncOpts = {}) {
    return requestJson('POST', '/api/yad2/locations/sync', syncOpts);
  }

  async function syncYad2Locations(syncOpts = {}) {
    const started = await startYad2LocationSync({
      city: syncOpts.city,
      cityCode: syncOpts.cityCode,
      forceRefresh: Boolean(syncOpts.forceRefresh),
      config: syncOpts.config
    });
    syncOpts.onStarted?.(started);
    return attachYad2JobStream(started.jobId, syncOpts);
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
    getHealth,
    checkForUpdates,
    restartServer,
    bootstrap,
    saveState,
    saveRankerMeta,
    upsertListings,
    deleteListing,
    fetchManualIntakeUrl,
    extractManualIntake,
    commitManualIntake,
    clearListings,
    clearCaches,
    verifyListings,
    getAgyStatus,
    startAgyAnalysis,
    getAgyJob,
    cancelAgyJob,
    runAgyAnalysis,
    getYad2Status,
    getYad2NeighbourhoodCatalog,
    saveYad2Config,
    startYad2Collect,
    getYad2Job,
    confirmYad2Human,
    subscribeYad2Viewport,
    sendYad2ViewportInput,
    reloadYad2Viewport,
    cancelYad2Job,
    attachYad2JobStream,
    runYad2Collection,
    startYad2LocationSync,
    syncYad2Locations,
    toggleListingStar,
    startYad2WatchlistRefresh,
    runYad2WatchlistRefresh,
    subscribeJobStream,
    sendLogs,
    getServerLogs,
    createServerOverApi
  };
}

export default createApiClient;
