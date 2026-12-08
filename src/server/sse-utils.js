/**
 * src/server/sse-utils.js
 * Shared SSE headers and proxy-safe keepalive heartbeat helper.
 */

export const SSE_HEADERS = Object.freeze({
  'Content-Type': 'text/event-stream; charset=utf-8',
  'Cache-Control': 'no-cache, no-transform',
  Connection: 'keep-alive',
  'X-Accel-Buffering': 'no'
});

/**
 * Attaches a periodic SSE comment heartbeat (`: keepalive\n\n`) so proxies and
 * tunnels (Tailscale / Cloudflare / nginx) do not drop idle long-running streams.
 *
 * @param {import('node:http').ServerResponse} res
 * @param {{ intervalMs?: number, logger?: any, moduleName?: string }} [options]
 * @returns {() => void}
 */
export function attachSseHeartbeat(res, options = {}) {
  const opts = options || {};
  const intervalMs = Number(opts.intervalMs) > 0 ? Math.round(Number(opts.intervalMs)) : 15000;
  const logger = opts.logger || null;
  const moduleName = opts.moduleName || 'sse';

  let stopped = false;
  /** @type {ReturnType<typeof setInterval> | null} */
  let timer = null;

  const stop = () => {
    if (stopped) return;
    stopped = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (typeof res?.off === 'function') {
      res.off('close', stop);
    }
  };

  if (!res || res.writableEnded || res.destroyed) {
    stopped = true;
    return stop;
  }

  timer = setInterval(() => {
    if (stopped || !res || res.writableEnded || res.destroyed) {
      stop();
      return;
    }
    try {
      res.write(': keepalive\n\n');
    } catch (err) {
      logger?.debug?.(moduleName, 'sse_keepalive_failed', { error: err?.message || String(err) });
      stop();
    }
  }, intervalMs);

  if (typeof timer.unref === 'function') {
    timer.unref();
  }

  if (typeof res.on === 'function') {
    res.on('close', stop);
  }

  return stop;
}

export default { SSE_HEADERS, attachSseHeartbeat };
