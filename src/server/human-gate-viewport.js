/**
 * src/server/human-gate-viewport.js
 * Server-side adapter for human-in-the-loop gate resolution supporting:
 *  - Binary WebSocket streaming with strict 1-frame-in-flight ACK pacing (zero bufferbloat)
 *  - Direct CDP `Page.startScreencast` with adaptive quality/scale + `everyNthFrame`
 *    (graceful fallback to Playwright `page.screencast` when CDP is unavailable)
 *  - Exact-frame deduplication (`Buffer.compare`) & lazy base64 encoding for SSE fallback
 *  - Strictly allowlisted, bounds-clamped, move-coalesced pointer & keyboard relay
 *
 * Security & Domain Guarantees:
 *  - Only active and accepting input while `job.status === 'paused_human'`
 *  - Zero stealth, zero automatic CAPTCHA solving, zero empty catch blocks
 */

import { SSE_HEADERS, attachSseHeartbeat } from './sse-utils.js';
import {
  QUALITY_PROFILES,
  coalesceConsecutiveMoves,
  createAdaptiveQualityController,
  encodeViewportFrameBinary
} from '../core/viewport-stream-policy.js';

export const DEFAULT_VIEWPORT_WIDTH = 1280;
export const DEFAULT_VIEWPORT_HEIGHT = 800;
export const MAX_INPUT_BATCH = 50;
const SSE_MAX_BUFFERED_BYTES = 64 * 1024;
const WS_INFLIGHT_STALL_MS = 5000;
const STATS_EMIT_MIN_INTERVAL_MS = 450;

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
 * Normalizes a raw frame payload into a Node Buffer.
 * @param {unknown} rawData
 * @returns {Buffer | null}
 */
function toFrameBuffer(rawData) {
  if (!rawData) return null;
  if (Buffer.isBuffer(rawData)) return rawData.length > 0 ? rawData : null;
  if (rawData instanceof Uint8Array) {
    return rawData.byteLength > 0
      ? Buffer.from(rawData.buffer, rawData.byteOffset, rawData.byteLength)
      : null;
  }
  if (typeof rawData === 'string' && rawData.length > 0) {
    return Buffer.from(rawData, 'base64');
  }
  return null;
}

/**
 * Creates a live Playwright/CDP Screencast + Binary WebSocket/SSE + Input relay
 * attached to a single paused page.
 *
 * @param {{
 *   page: any,
 *   logger?: any,
 *   width?: number,
 *   height?: number,
 *   quality?: number,
 *   fps?: number,
 *   initialBlockedUrl?: string,
 *   initialQualityTier?: 'high'|'medium'|'low',
 *   nowMsFn?: () => number
 * }} opts
 */
export function createHumanGateViewport(opts) {
  const page = opts?.page;
  const logger = opts?.logger || null;
  const nowMsFn = typeof opts?.nowMsFn === 'function' ? opts.nowMsFn : () => Date.now();
  const adaptiveQuality = createAdaptiveQualityController({
    initialTier: opts?.initialQualityTier || 'medium'
  });

  const explicitQuality = Number(opts?.quality) > 0
    ? Math.max(20, Math.min(100, Math.round(Number(opts.quality))))
    : null;
  const explicitWidth = Number(opts?.width) > 0 ? Math.round(Number(opts.width)) : null;
  const explicitHeight = Number(opts?.height) > 0 ? Math.round(Number(opts.height)) : null;
  const fps = Number(opts?.fps) > 0 ? Math.max(1, Math.min(30, Math.round(Number(opts.fps)))) : 12;
  const initialBlockedUrl = typeof opts?.initialBlockedUrl === 'string' ? opts.initialBlockedUrl : '';

  let active = false;
  let acceptingInput = false;
  let screencastStarted = false;
  let cdpScreencastActive = false;
  let disposed = false;
  let viewportSize = {
    width: explicitWidth || DEFAULT_VIEWPORT_WIDTH,
    height: explicitHeight || DEFAULT_VIEWPORT_HEIGHT
  };
  let frameSeq = 0;
  /** @type {{ id: number, buffer: Buffer, base64: string | null, timestamp: number, width: number, height: number } | null} */
  let latestFrame = null;
  let currentUrl = (typeof page?.url === 'function' ? String(page.url() || '') : '') || initialBlockedUrl || '';
  /** @type {any} */
  let cdpSession = null;
  /** @type {((ev: any) => void) | null} */
  let cdpFrameHandler = null;
  let cdpProfileApplyInFlight = false;
  let cdpProfileApplyPending = false;

  /** @type {Set<import('node:http').ServerResponse>} */
  const sseSubscribers = new Set();
  /** @type {Set<() => void>} */
  const heartbeatStops = new Set();
  /**
   * @type {Set<{
   *   ws: any,
   *   inFlightFrameId: number,
   *   inFlightSentAtMs: number,
   *   lastSentFrameId: number,
   *   lastStatsAtMs: number,
   *   stallTimer: ReturnType<typeof setTimeout> | null,
   *   onMessage: (data: any, isBinary: boolean) => void,
   *   onClose: () => void
   * }>}
   */
  const wsClients = new Set();
  /** @type {Promise<void>} */
  let inputChain = Promise.resolve();

  function getActiveCaptureParams() {
    const profile = adaptiveQuality.getProfile();
    return {
      tier: profile.tier,
      quality: explicitQuality ?? profile.quality,
      maxWidth: explicitWidth ?? profile.maxWidth,
      maxHeight: explicitHeight ?? profile.maxHeight,
      everyNthFrame: profile.everyNthFrame
    };
  }

  function computeIsYad2Ready(urlStr) {
    return Boolean(isYad2ReadyUrl(urlStr) && (!initialBlockedUrl || urlStr !== initialBlockedUrl));
  }

  function getLatestFrameSsePayload() {
    if (!latestFrame) return null;
    if (latestFrame.base64 === null) {
      latestFrame.base64 = latestFrame.buffer.toString('base64');
    }
    return {
      data: latestFrame.base64,
      timestamp: latestFrame.timestamp,
      width: latestFrame.width,
      height: latestFrame.height
    };
  }

  function broadcastSse(eventName, payload) {
    if (sseSubscribers.size === 0) return;
    const chunk = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    for (const res of Array.from(sseSubscribers)) {
      if (!res || res.writableEnded || res.destroyed) {
        sseSubscribers.delete(res);
        continue;
      }
      if (eventName === 'frame' && Number(res.writableLength) > SSE_MAX_BUFFERED_BYTES) {
        continue;
      }
      try {
        res.write(chunk);
      } catch (err) {
        logger?.debug('human-gate-viewport', 'sse_write_failed', { error: err?.message || String(err) });
        sseSubscribers.delete(res);
      }
    }
  }

  function broadcastWsControl(payload) {
    if (wsClients.size === 0) return;
    const text = JSON.stringify(payload);
    for (const client of Array.from(wsClients)) {
      if (!client.ws.isOpen()) {
        cleanupWsClient(client);
        continue;
      }
      if (!client.ws.sendText(text)) {
        cleanupWsClient(client);
      }
    }
  }

  function clearClientStallTimer(client) {
    if (client.stallTimer) {
      clearTimeout(client.stallTimer);
      client.stallTimer = null;
    }
  }

  function cleanupWsClient(client) {
    if (!wsClients.has(client)) return;
    clearClientStallTimer(client);
    wsClients.delete(client);
    try {
      client.ws.off?.('message', client.onMessage);
      client.ws.off?.('close', client.onClose);
    } catch (err) {
      logger?.debug('human-gate-viewport', 'ws_listener_cleanup_failed', { error: err?.message || String(err) });
    }
  }

  function flushFrameToWsClient(client) {
    if (!active || disposed || !latestFrame) return;
    if (!client.ws.isOpen()) {
      cleanupWsClient(client);
      return;
    }
    if (client.inFlightFrameId !== 0) return;
    if (latestFrame.id <= client.lastSentFrameId) return;

    const sentAtMs = nowMsFn();
    const packet = encodeViewportFrameBinary({
      frameId: latestFrame.id,
      width: latestFrame.width,
      height: latestFrame.height,
      timestamp: sentAtMs,
      jpegBytes: latestFrame.buffer
    });

    client.inFlightFrameId = latestFrame.id;
    client.inFlightSentAtMs = sentAtMs;
    client.lastSentFrameId = latestFrame.id;

    clearClientStallTimer(client);
    client.stallTimer = setTimeout(() => {
      client.stallTimer = null;
      if (client.inFlightFrameId !== 0) {
        logger?.debug('human-gate-viewport', 'ws_frame_ack_timeout', {
          frameId: client.inFlightFrameId
        });
        client.inFlightFrameId = 0;
        flushFrameToWsClient(client);
      }
    }, WS_INFLIGHT_STALL_MS);
    if (typeof client.stallTimer.unref === 'function') {
      client.stallTimer.unref();
    }

    const ok = client.ws.sendBinary(packet);
    if (!ok) {
      cleanupWsClient(client);
    }
  }

  function handleCapturedFrame(buf, timestamp) {
    if (!active || disposed || !buf || buf.length === 0) return;
    if (
      latestFrame &&
      latestFrame.buffer.length === buf.length &&
      Buffer.compare(latestFrame.buffer, buf) === 0
    ) {
      return;
    }

    frameSeq++;
    latestFrame = {
      id: frameSeq,
      buffer: buf,
      base64: null,
      timestamp: Number(timestamp) || nowMsFn(),
      width: viewportSize.width,
      height: viewportSize.height
    };

    if (wsClients.size > 0) {
      for (const client of Array.from(wsClients)) {
        flushFrameToWsClient(client);
      }
    }

    if (sseSubscribers.size > 0) {
      const ssePayload = getLatestFrameSsePayload();
      if (ssePayload) {
        broadcastSse('frame', ssePayload);
      }
    }
  }

  async function applyCdpScreencastProfile() {
    if (!active || disposed || !cdpSession || !cdpScreencastActive) return;
    if (cdpProfileApplyInFlight) {
      cdpProfileApplyPending = true;
      return;
    }
    cdpProfileApplyInFlight = true;
    try {
      const params = getActiveCaptureParams();
      await cdpSession.send('Page.startScreencast', {
        format: 'jpeg',
        quality: params.quality,
        maxWidth: params.maxWidth,
        maxHeight: params.maxHeight,
        everyNthFrame: params.everyNthFrame
      });
      logger?.debug('human-gate-viewport', 'cdp_screencast_profile_updated', {
        tier: params.tier,
        quality: params.quality,
        maxWidth: params.maxWidth,
        maxHeight: params.maxHeight,
        everyNthFrame: params.everyNthFrame
      });
    } catch (err) {
      logger?.debug('human-gate-viewport', 'cdp_screencast_reconfigure_failed', {
        error: err?.message || String(err)
      });
    } finally {
      cdpProfileApplyInFlight = false;
      if (cdpProfileApplyPending && active && !disposed) {
        cdpProfileApplyPending = false;
        void applyCdpScreencastProfile();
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
      const urlPayload = {
        url: currentUrl,
        isYad2Ready: computeIsYad2Ready(currentUrl)
      };
      broadcastSse('url', urlPayload);
      broadcastWsControl({ type: 'url', ...urlPayload });
    }
  }

  async function captureInitialFrame() {
    if (!active || disposed || typeof page?.screenshot !== 'function') return;
    try {
      const params = getActiveCaptureParams();
      const buf = await page.screenshot({ type: 'jpeg', quality: params.quality });
      if (!active || disposed || !buf) return;
      const frameBuf = toFrameBuffer(buf);
      if (!frameBuf) return;
      handleCapturedFrame(frameBuf, nowMsFn());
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

    const captureParams = getActiveCaptureParams();

    // Prefer direct CDP Page.startScreencast when available so we control `everyNthFrame`
    // and can dynamically adjust quality/resolution on slow links without restarting the page.
    const ctx = typeof page?.context === 'function' ? page.context() : null;
    if (ctx && typeof ctx.newCDPSession === 'function') {
      try {
        cdpSession = await ctx.newCDPSession(page);
        cdpFrameHandler = (event) => {
          if (!active || disposed || !event) return;
          const sid = event.sessionId;
          if (sid !== undefined && cdpSession) {
            cdpSession.send('Page.screencastFrameAck', { sessionId: sid }).catch((ackErr) => {
              logger?.debug('human-gate-viewport', 'cdp_screencast_ack_failed', {
                error: ackErr?.message || String(ackErr)
              });
            });
          }
          const metaW = Number(event.metadata?.deviceWidth);
          const metaH = Number(event.metadata?.deviceHeight);
          if (metaW > 0 && metaH > 0) {
            viewportSize = { width: Math.round(metaW), height: Math.round(metaH) };
          }
          const frameBuf = toFrameBuffer(event.data);
          if (!frameBuf) return;
          const tsMs = Number(event.metadata?.timestamp) > 0
            ? Math.round(Number(event.metadata.timestamp) * 1000)
            : nowMsFn();
          handleCapturedFrame(frameBuf, tsMs);
        };
        cdpSession.on('Page.screencastFrame', cdpFrameHandler);
        await cdpSession.send('Page.startScreencast', {
          format: 'jpeg',
          quality: captureParams.quality,
          maxWidth: captureParams.maxWidth,
          maxHeight: captureParams.maxHeight,
          everyNthFrame: captureParams.everyNthFrame
        });
        cdpScreencastActive = true;
      } catch (err) {
        logger?.warn('human-gate-viewport', 'cdp_screencast_start_failed', {
          error: err?.message || String(err)
        });
        if (cdpSession && cdpFrameHandler && typeof cdpSession.off === 'function') {
          cdpSession.off('Page.screencastFrame', cdpFrameHandler);
        }
        if (cdpSession && typeof cdpSession.detach === 'function') {
          try {
            await cdpSession.detach();
          } catch (detachErr) {
            logger?.debug('human-gate-viewport', 'cdp_detach_after_fail_error', {
              error: detachErr?.message || String(detachErr)
            });
          }
        }
        cdpSession = null;
        cdpFrameHandler = null;
        cdpScreencastActive = false;
      }
    }

    if (!cdpScreencastActive && page?.screencast && typeof page.screencast.start === 'function') {
      try {
        await page.screencast.start({
          size: { width: captureParams.maxWidth, height: captureParams.maxHeight },
          quality: captureParams.quality,
          fps,
          onFrame: (frame) => {
            if (!active || disposed || !frame) return;
            const frameBuf = toFrameBuffer(frame.data);
            if (!frameBuf) return;
            if (Number(frame.viewportWidth) > 0 && Number(frame.viewportHeight) > 0) {
              viewportSize = {
                width: Math.round(Number(frame.viewportWidth)),
                height: Math.round(Number(frame.viewportHeight))
              };
            }
            handleCapturedFrame(frameBuf, Number(frame.timestamp) || nowMsFn());
          }
        });
        screencastStarted = true;
      } catch (err) {
        logger?.warn('human-gate-viewport', 'screencast_start_failed', { error: err?.message || String(err) });
      }
    }

    await captureInitialFrame();
  }

  /**
   * Subscribes a WebSocket client for ACK-paced binary JPEG streaming and
   * low-latency upstream input dispatch.
   * @param {any} ws
   * @returns {boolean}
   */
  function subscribeWebSocket(ws) {
    if (!active || disposed || !ws || !ws.isOpen()) return false;

    const client = {
      ws,
      inFlightFrameId: 0,
      inFlightSentAtMs: 0,
      lastSentFrameId: 0,
      lastStatsAtMs: 0,
      stallTimer: null,
      onMessage: () => {},
      onClose: () => {}
    };

    client.onMessage = (rawData, isBinary) => {
      if (isBinary || typeof rawData !== 'string') return;
      /** @type {any} */
      let msg = null;
      try {
        msg = JSON.parse(rawData);
      } catch (err) {
        logger?.debug('human-gate-viewport', 'ws_client_json_invalid', {
          error: err?.message || String(err)
        });
        return;
      }
      if (!msg || typeof msg !== 'object') return;

      if (msg.type === 'ack') {
        const ackId = Number(msg.frameId) || 0;
        const now = nowMsFn();
        if (client.inFlightFrameId !== 0 && (ackId === 0 || ackId >= client.inFlightFrameId)) {
          const rttMs = Math.max(0, now - client.inFlightSentAtMs);
          client.inFlightFrameId = 0;
          clearClientStallTimer(client);

          const adj = adaptiveQuality.recordAck(rttMs, now);
          if (adj.changed && cdpScreencastActive && explicitQuality === null) {
            void applyCdpScreencastProfile();
          }
          if (adj.changed || (now - client.lastStatsAtMs) >= STATS_EMIT_MIN_INTERVAL_MS) {
            client.lastStatsAtMs = now;
            const activeParams = getActiveCaptureParams();
            ws.sendText(JSON.stringify({
              type: 'stats',
              rttMs: Math.round(rttMs),
              emaRttMs: adj.emaRttMs,
              tier: activeParams.tier,
              quality: activeParams.quality,
              frameBytes: latestFrame ? latestFrame.buffer.length : 0
            }));
          }
        }
        flushFrameToWsClient(client);
        return;
      }

      if (msg.type === 'input') {
        void dispatchInput(msg).catch((err) => {
          logger?.debug('human-gate-viewport', 'ws_input_dispatch_failed', {
            statusCode: err?.statusCode || null,
            error: err?.message || String(err)
          });
          if (Number(err?.statusCode) === 409 && ws.isOpen()) {
            ws.sendText(JSON.stringify({ type: 'closed', reason: 'not_accepting_input' }));
          }
        });
        return;
      }

      if (msg.type === 'reload') {
        void reloadPage().catch((err) => {
          logger?.debug('human-gate-viewport', 'ws_reload_failed', {
            error: err?.message || String(err)
          });
        });
      }
    };

    client.onClose = () => {
      cleanupWsClient(client);
    };

    ws.on('message', client.onMessage);
    ws.on('close', client.onClose);
    wsClients.add(client);

    const activeParams = getActiveCaptureParams();
    ws.sendText(JSON.stringify({
      type: 'meta',
      width: viewportSize.width,
      height: viewportSize.height,
      url: currentUrl,
      isYad2Ready: computeIsYad2Ready(currentUrl),
      transport: 'ws',
      tier: activeParams.tier,
      quality: activeParams.quality
    }));

    flushFrameToWsClient(client);
    return true;
  }

  /**
   * @param {import('node:http').ServerResponse} res
   */
  function subscribeStream(res) {
    if (!active || disposed || !res) return false;
    res.writeHead(200, SSE_HEADERS);
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }
    const activeParams = getActiveCaptureParams();
    const metaPayload = {
      width: viewportSize.width,
      height: viewportSize.height,
      url: currentUrl,
      isYad2Ready: computeIsYad2Ready(currentUrl),
      transport: 'sse',
      tier: activeParams.tier,
      quality: activeParams.quality
    };
    res.write(`event: meta\ndata: ${JSON.stringify(metaPayload)}\n\n`);
    if (latestFrame && !res.writableEnded) {
      const ssePayload = getLatestFrameSsePayload();
      if (ssePayload) {
        res.write(`event: frame\ndata: ${JSON.stringify(ssePayload)}\n\n`);
      }
    }
    sseSubscribers.add(res);
    const stopHeartbeat = attachSseHeartbeat(res, { logger, moduleName: 'human-gate-viewport' });
    heartbeatStops.add(stopHeartbeat);
    res.on('close', () => {
      stopHeartbeat();
      heartbeatStops.delete(stopHeartbeat);
      sseSubscribers.delete(res);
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
    const rawEvents = normalizeViewportInputBatch(payload, viewportSize);
    const events = coalesceConsecutiveMoves(rawEvents);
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
    const urlPayload = { url: currentUrl, isYad2Ready: ready };
    broadcastSse('url', urlPayload);
    broadcastWsControl({ type: 'url', ...urlPayload });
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
    if (disposed && !active && !screencastStarted && !cdpScreencastActive) return;
    acceptingInput = false;
    active = false;
    disposed = true;

    for (const stopHeartbeat of Array.from(heartbeatStops)) {
      stopHeartbeat();
    }
    heartbeatStops.clear();

    if (typeof page?.off === 'function') {
      page.off('framenavigated', onFrameNavigated);
    }

    if (cdpSession) {
      if (cdpFrameHandler && typeof cdpSession.off === 'function') {
        cdpSession.off('Page.screencastFrame', cdpFrameHandler);
      }
      if (cdpScreencastActive) {
        try {
          await cdpSession.send('Page.stopScreencast');
        } catch (err) {
          logger?.debug('human-gate-viewport', 'cdp_screencast_stop_failed', {
            error: err?.message || String(err)
          });
        }
      }
      if (typeof cdpSession.detach === 'function') {
        try {
          await cdpSession.detach();
        } catch (err) {
          logger?.debug('human-gate-viewport', 'cdp_session_detach_failed', {
            error: err?.message || String(err)
          });
        }
      }
      cdpSession = null;
      cdpFrameHandler = null;
      cdpScreencastActive = false;
    }

    if (screencastStarted && page?.screencast && typeof page.screencast.stop === 'function') {
      try {
        await page.screencast.stop();
      } catch (err) {
        logger?.debug('human-gate-viewport', 'screencast_stop_failed', { error: err?.message || String(err) });
      }
    }
    screencastStarted = false;

    broadcastWsControl({ type: 'closed', reason: 'closed' });
    for (const client of Array.from(wsClients)) {
      clearClientStallTimer(client);
      try {
        client.ws.close(1000, 'viewport_closed');
      } catch (err) {
        logger?.debug('human-gate-viewport', 'ws_close_failed', { error: err?.message || String(err) });
      }
      cleanupWsClient(client);
    }
    wsClients.clear();

    broadcastSse('closed', { reason: 'closed' });
    for (const res of Array.from(sseSubscribers)) {
      try {
        if (res && !res.writableEnded) res.end();
      } catch (err) {
        logger?.debug('human-gate-viewport', 'sse_end_failed', { error: err?.message || String(err) });
      }
    }
    sseSubscribers.clear();
  }

  function getMeta() {
    const activeParams = getActiveCaptureParams();
    return {
      active,
      width: viewportSize.width,
      height: viewportSize.height,
      url: currentUrl,
      isYad2Ready: computeIsYad2Ready(currentUrl),
      tier: activeParams.tier,
      quality: activeParams.quality,
      wsClientCount: wsClients.size,
      sseClientCount: sseSubscribers.size
    };
  }

  return {
    start,
    stop,
    subscribeStream,
    subscribeWebSocket,
    dispatchInput,
    reloadPage,
    setAcceptingInput,
    getMeta,
    getQualityProfile: () => QUALITY_PROFILES[adaptiveQuality.getState().tier]
  };
}

export default createHumanGateViewport;
