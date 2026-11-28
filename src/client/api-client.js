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

  function sendLogs(entries) {
    return requestJson('POST', '/api/logs', { entries }, { keepalive: true });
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
    subscribeJobStream,
    sendLogs,
    createServerOverApi
  };
}

export default createApiClient;
