/**
 * src/server/human-gate-viewport.js
 * Thin server-side adapter wrapping Playwright 1.65's public `page.screencast`,
 * `page.mouse`, and `page.keyboard` APIs for human-in-the-loop gate resolution.
 *
 * Security & Domain Guarantees:
 *  - Only active and accepting input while `job.status === 'paused_human'`
 *  - Strictly allowlists pointer & keyboard primitives and clamps coordinates
 *  - Zero stealth, zero automatic CAPTCHA solving, zero empty catch blocks
 */

export const DEFAULT_VIEWPORT_WIDTH = 1280;
export const DEFAULT_VIEWPORT_HEIGHT = 800;
export const MAX_INPUT_BATCH = 50;

const CHALLENGE_OR_LOGIN_URL_RE = /(?:captcha|challenge|shieldsquare|perfdrive|radware|\/cdn-cgi\/(?:l\/chk|challenge)|\/(?:login|signin|sign-in|auth\/login|account\/login)\b)/i;
const ALLOWED_INPUT_TYPES = new Set(['move', 'down', 'up', 'wheel', 'keydown', 'keyup', 'insertText']);
const ALLOWED_BUTTONS = new Set(['left', 'middle', 'right']);

/**
 * Checks whether a URL is back on a normal yad2.co.il page (not a known challenge/login endpoint).
 * @param {unknown} rawUrl
 * @returns {boolean}
 */
export function isYad2ReadyUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
    const host = u.hostname.toLowerCase();
    if (host !== 'yad2.co.il' && host !== 'www.yad2.co.il') return false;
    return !CHALLENGE_OR_LOGIN_URL_RE.test(trimmed);
  } catch (err) {
    void err;
    return false;
  }
}

/**
 * @param {unknown} rawVal
 * @param {number} minVal
 * @param {number} maxVal
 * @returns {number | null}
 */
function parseClampedNumber(rawVal, minVal, maxVal) {
  if (rawVal === null || rawVal === undefined || rawVal === '') return null;
  const num = Number(rawVal);
  if (!Number.isFinite(num)) return null;
  return Math.max(minVal, Math.min(maxVal, Math.round(num)));
}

/**
 * Validates, allowlists, and clamps a single viewport input event.
 * @param {any} raw
 * @param {{ width?: number, height?: number }} [bounds]
 */
export function sanitizeViewportInputEvent(raw, bounds = { width: DEFAULT_VIEWPORT_WIDTH, height: DEFAULT_VIEWPORT_HEIGHT }) {
  if (!raw || typeof raw !== 'object') return null;
  const type = typeof raw.type === 'string' ? raw.type : '';
  if (!ALLOWED_INPUT_TYPES.has(type)) return null;

  const maxW = Number(bounds?.width) > 0 ? Math.round(Number(bounds.width)) : DEFAULT_VIEWPORT_WIDTH;
  const maxH = Number(bounds?.height) > 0 ? Math.round(Number(bounds.height)) : DEFAULT_VIEWPORT_HEIGHT;

  if (type === 'move') {
    const x = parseClampedNumber(raw.x, 0, maxW);
    const y = parseClampedNumber(raw.y, 0, maxH);
    if (x === null || y === null) return null;
    return { type: 'move', x, y };
  }

  if (type === 'down' || type === 'up') {
    const x = parseClampedNumber(raw.x, 0, maxW);
    const y = parseClampedNumber(raw.y, 0, maxH);
    if (x === null || y === null) return null;
    const button = typeof raw.button === 'string' && ALLOWED_BUTTONS.has(raw.button) ? raw.button : 'left';
    const rawClicks = Number(raw.clickCount);
    const clickCount = Number.isFinite(rawClicks) ? Math.max(1, Math.min(3, Math.round(rawClicks))) : 1;
    return { type, x, y, button, clickCount };
  }

  if (type === 'wheel') {
    const hasDx = raw.deltaX !== null && raw.deltaX !== undefined && raw.deltaX !== '';
    const hasDy = raw.deltaY !== null && raw.deltaY !== undefined && raw.deltaY !== '';
    if (!hasDx && !hasDy) return null;
    const deltaX = hasDx ? parseClampedNumber(raw.deltaX, -2400, 2400) : 0;
    const deltaY = hasDy ? parseClampedNumber(raw.deltaY, -2400, 2400) : 0;
    if (deltaX === null || deltaY === null) return null;
    const x = parseClampedNumber(raw.x, 0, maxW);
    const y = parseClampedNumber(raw.y, 0, maxH);
    return x !== null && y !== null
      ? { type: 'wheel', deltaX, deltaY, x, y }
      : { type: 'wheel', deltaX, deltaY };
  }

  if (type === 'keydown' || type === 'keyup') {
    if (typeof raw.key !== 'string' || raw.key.length < 1 || raw.key.length > 32) return null;
    return { type, key: raw.key };
  }

  if (type === 'insertText') {
    if (typeof raw.text !== 'string' || raw.text.length < 1 || raw.text.length > 500) return null;
    return { type: 'insertText', text: raw.text };
  }

  return null;
}

/**
 * Normalizes a request payload (`{ events: [...] }` or single event) up to MAX_INPUT_BATCH.
 * @param {any} payload
 * @param {{ width?: number, height?: number }} [bounds]
 */
export function normalizeViewportInputBatch(payload, bounds) {
  const list = Array.isArray(payload?.events)
    ? payload.events
    : (Array.isArray(payload) ? payload : (payload && typeof payload === 'object' ? [payload] : []));
  const sliced = list.slice(0, MAX_INPUT_BATCH);
  const out = [];
  for (let i = 0; i < sliced.length; i++) {
    const clean = sanitizeViewportInputEvent(sliced[i], bounds);
    if (clean) out.push(clean);
  }
  return out;
}

/**
 * Creates a live Playwright Screencast + Input relay attached to a single paused page.
 * @param {{ page: any, logger?: any, width?: number, height?: number, quality?: number, fps?: number, initialBlockedUrl?: string }} opts
 */
export function createHumanGateViewport(opts) {
  const page = opts?.page;
  const logger = opts?.logger || null;
  const baseWidth = Number(opts?.width) > 0 ? Math.round(Number(opts.width)) : DEFAULT_VIEWPORT_WIDTH;
  const baseHeight = Number(opts?.height) > 0 ? Math.round(Number(opts.height)) : DEFAULT_VIEWPORT_HEIGHT;
  const quality = Number(opts?.quality) > 0 ? Math.max(20, Math.min(100, Math.round(Number(opts.quality)))) : 75;
  const fps = Number(opts?.fps) > 0 ? Math.max(1, Math.min(30, Math.round(Number(opts.fps)))) : 12;
  const initialBlockedUrl = typeof opts?.initialBlockedUrl === 'string' ? opts.initialBlockedUrl : '';

  let active = false;
  let acceptingInput = false;
  let screencastStarted = false;
  let disposed = false;
  let viewportSize = { width: baseWidth, height: baseHeight };
  /** @type {{ data: string, timestamp: number, width: number, height: number } | null} */
  let latestFrame = null;
  let currentUrl = (typeof page?.url === 'function' ? String(page.url() || '') : '') || initialBlockedUrl || '';
  /** @type {Set<import('node:http').ServerResponse>} */
  const subscribers = new Set();
  /** @type {Promise<void>} */
  let inputChain = Promise.resolve();
  /** @type {ReturnType<typeof setInterval> | null} */
  let pingTimer = null;

  function computeIsYad2Ready(urlStr) {
    return Boolean(isYad2ReadyUrl(urlStr) && (!initialBlockedUrl || urlStr !== initialBlockedUrl));
  }

  function broadcastSse(eventName, payload) {
    const chunk = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of Array.from(subscribers)) {
      if (!res || res.writableEnded || res.destroyed) {
        subscribers.delete(res);
        continue;
      }
      if (eventName === 'frame' && Number(res.writableLength) > 512 * 1024) {
        continue;
      }
      try {
        res.write(chunk);
      } catch (err) {
        logger?.debug('human-gate-viewport', 'sse_write_failed', { error: err?.message || String(err) });
        subscribers.delete(res);
      }
    }
  }

  function onFrameNavigated(frame) {
    if (!active || disposed) return;
    const mainFrame = typeof page?.mainFrame === 'function' ? page.mainFrame() : null;
    if (mainFrame && frame && frame !== mainFrame) return;
    const nextUrl = (typeof page?.url === 'function' ? String(page.url() || '') : '')
      || (typeof frame?.url === 'function' ? String(frame.url() || '') : '');
    if (nextUrl && nextUrl !== currentUrl) {
      currentUrl = nextUrl;
      broadcastSse('url', {
        url: currentUrl,
        isYad2Ready: computeIsYad2Ready(currentUrl)
      });
    }
  }

  async function captureInitialFrame() {
    if (!active || disposed || typeof page?.screenshot !== 'function') return;
    try {
      const buf = await page.screenshot({ type: 'jpeg', quality });
      if (!active || disposed || !buf) return;
      const b64 = Buffer.isBuffer(buf) ? buf.toString('base64') : String(buf || '');
      if (!b64) return;
      latestFrame = {
        data: b64,
        timestamp: Date.now(),
        width: viewportSize.width,
        height: viewportSize.height
      };
      broadcastSse('frame', latestFrame);
    } catch (err) {
      logger?.debug('human-gate-viewport', 'initial_screenshot_failed', { error: err?.message || String(err) });
    }
  }

  async function start() {
    if (active || disposed) return;
    active = true;
    acceptingInput = true;

    const vp = typeof page?.viewportSize === 'function' ? page.viewportSize() : null;
    if (vp && Number(vp.width) > 0 && Number(vp.height) > 0) {
      viewportSize = { width: Math.round(Number(vp.width)), height: Math.round(Number(vp.height)) };
    } else if (typeof page?.evaluate === 'function') {
      try {
        const winSize = await page.evaluate(() => ({ width: window.innerWidth, height: window.innerHeight }));
        if (winSize && Number(winSize.width) > 0 && Number(winSize.height) > 0) {
          viewportSize = { width: Math.round(Number(winSize.width)), height: Math.round(Number(winSize.height)) };
        }
      } catch (err) {
        logger?.debug('human-gate-viewport', 'window_size_probe_failed', { error: err?.message || String(err) });
      }
    }
    const pageUrl = typeof page?.url === 'function' ? String(page.url() || '') : '';
    if (pageUrl) {
      currentUrl = pageUrl;
    }

    if (typeof page?.on === 'function') {
      page.on('framenavigated', onFrameNavigated);
    }

    if (page?.screencast && typeof page.screencast.start === 'function') {
      try {
        await page.screencast.start({
          size: { width: baseWidth, height: baseHeight },
          quality,
          fps,
          onFrame: (frame) => {
            if (!active || disposed || !frame) return;
            const rawData = frame.data;
            const b64 = Buffer.isBuffer(rawData)
              ? rawData.toString('base64')
              : (rawData instanceof Uint8Array ? Buffer.from(rawData).toString('base64') : String(rawData || ''));
            if (!b64) return;
            if (Number(frame.viewportWidth) > 0 && Number(frame.viewportHeight) > 0) {
              viewportSize = {
                width: Math.round(Number(frame.viewportWidth)),
                height: Math.round(Number(frame.viewportHeight))
              };
            }
            latestFrame = {
              data: b64,
              timestamp: Number(frame.timestamp) || Date.now(),
              width: viewportSize.width,
              height: viewportSize.height
            };
            broadcastSse('frame', latestFrame);
          }
        });
        screencastStarted = true;
      } catch (err) {
        logger?.warn('human-gate-viewport', 'screencast_start_failed', { error: err?.message || String(err) });
      }
    }

    await captureInitialFrame();

    pingTimer = setInterval(() => {
      if (!active || disposed) return;
      for (const res of Array.from(subscribers)) {
        if (!res || res.writableEnded || res.destroyed) {
          subscribers.delete(res);
          continue;
        }
        try {
          res.write(': ping\n\n');
        } catch (err) {
          logger?.debug('human-gate-viewport', 'sse_ping_failed', { error: err?.message || String(err) });
          subscribers.delete(res);
        }
      }
    }, 15000);
    if (typeof pingTimer.unref === 'function') {
      pingTimer.unref();
    }
  }

  /**
   * @param {import('node:http').ServerResponse} res
   */
  function subscribeStream(res) {
    if (!active || disposed || !res) return false;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no'
    });
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }
    const metaPayload = {
      width: viewportSize.width,
      height: viewportSize.height,
      url: currentUrl,
      isYad2Ready: computeIsYad2Ready(currentUrl)
    };
    res.write(`event: meta\ndata: ${JSON.stringify(metaPayload)}\n\n`);
    if (latestFrame && !res.writableEnded) {
      res.write(`event: frame\ndata: ${JSON.stringify(latestFrame)}\n\n`);
    }
    subscribers.add(res);
    res.on('close', () => {
      subscribers.delete(res);
    });
    return true;
  }

  /**
   * @param {any} payload
   */
  function dispatchInput(payload) {
    if (!active || !acceptingInput || disposed) {
      return Promise.reject(
        Object.assign(new Error('שידור האימות אינו פעיל לקבלת קלט כרגע.'), { statusCode: 409 })
      );
    }
    const events = normalizeViewportInputBatch(payload, viewportSize);
    if (events.length === 0) {
      return Promise.resolve({ ok: true, dispatched: 0 });
    }

    const runBatch = async () => {
      let dispatched = 0;
      for (let i = 0; i < events.length; i++) {
        if (!active || !acceptingInput || disposed) break;
        const ev = events[i];
        try {
          if (ev.type === 'move') {
            await page?.mouse?.move?.(ev.x, ev.y);
          } else if (ev.type === 'down') {
            await page?.mouse?.move?.(ev.x, ev.y);
            await page?.mouse?.down?.({ button: ev.button, clickCount: ev.clickCount });
          } else if (ev.type === 'up') {
            await page?.mouse?.move?.(ev.x, ev.y);
            await page?.mouse?.up?.({ button: ev.button, clickCount: ev.clickCount });
          } else if (ev.type === 'wheel') {
            if (ev.x !== undefined && ev.y !== undefined) {
              await page?.mouse?.move?.(ev.x, ev.y);
            }
            await page?.mouse?.wheel?.(ev.deltaX, ev.deltaY);
          } else if (ev.type === 'keydown') {
            await page?.keyboard?.down?.(ev.key);
          } else if (ev.type === 'keyup') {
            await page?.keyboard?.up?.(ev.key);
          } else if (ev.type === 'insertText') {
            await page?.keyboard?.insertText?.(ev.text);
          }
          dispatched++;
        } catch (err) {
          logger?.debug('human-gate-viewport', 'input_dispatch_error', {
            type: ev.type,
            error: err?.message || String(err)
          });
        }
      }
      return { ok: true, dispatched };
    };

    const queued = inputChain.then(runBatch, runBatch);
    inputChain = queued.then(
      () => undefined,
      () => undefined
    );
    return queued;
  }

  async function reloadPage() {
    if (!active || !acceptingInput || disposed) {
      throw Object.assign(new Error('שידור האימות אינו פעיל לרענון כרגע.'), { statusCode: 409 });
    }
    if (typeof page?.reload === 'function') {
      await page.reload({ waitUntil: 'domcontentloaded', timeout: 20000 });
    }
    const nextUrl = typeof page?.url === 'function' ? String(page.url() || '') : '';
    if (nextUrl) {
      currentUrl = nextUrl;
    }
    const ready = computeIsYad2Ready(currentUrl);
    broadcastSse('url', { url: currentUrl, isYad2Ready: ready });
    await captureInitialFrame();
    return { ok: true, url: currentUrl, isYad2Ready: ready };
  }

  /**
   * @param {boolean} flag
   */
  function setAcceptingInput(flag) {
    acceptingInput = Boolean(flag) && active && !disposed;
  }

  async function stop() {
    if (disposed && !active && !screencastStarted) return;
    acceptingInput = false;
    active = false;
    disposed = true;

    if (pingTimer) {
      clearInterval(pingTimer);
      pingTimer = null;
    }

    if (typeof page?.off === 'function') {
      page.off('framenavigated', onFrameNavigated);
    }

    if (screencastStarted && page?.screencast && typeof page.screencast.stop === 'function') {
      try {
        await page.screencast.stop();
      } catch (err) {
        logger?.debug('human-gate-viewport', 'screencast_stop_failed', { error: err?.message || String(err) });
      }
    }
    screencastStarted = false;

    broadcastSse('closed', { reason: 'closed' });
    for (const res of Array.from(subscribers)) {
      try {
        if (res && !res.writableEnded) res.end();
      } catch (err) {
        logger?.debug('human-gate-viewport', 'sse_end_failed', { error: err?.message || String(err) });
      }
    }
    subscribers.clear();
  }

  function getMeta() {
    return {
      active,
      width: viewportSize.width,
      height: viewportSize.height,
      url: currentUrl,
      isYad2Ready: computeIsYad2Ready(currentUrl)
    };
  }

  return {
    start,
    stop,
    subscribeStream,
    dispatchInput,
    reloadPage,
    setAcceptingInput,
    getMeta
  };
}

export default createHumanGateViewport;
