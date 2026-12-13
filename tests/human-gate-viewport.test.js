import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';
import http from 'node:http';
import { JSDOM } from 'jsdom';

import {
  createHumanGateViewport,
  isYad2ReadyUrl,
  normalizeViewportInputBatch,
  sanitizeViewportInputEvent
} from '../src/server/human-gate-viewport.js';
import {
  QUALITY_PROFILES,
  coalesceConsecutiveMoves,
  createAdaptiveQualityController,
  decodeViewportFrameBinary,
  encodeViewportFrameBinary,
  shouldEmitPointerMove
} from '../src/core/viewport-stream-policy.js';
import { acceptWebSocketUpgrade, rejectWebSocketUpgrade } from '../src/server/ws-lite.js';
import { createApiClient } from '../src/client/api-client.js';
import { createHumanGateModal } from '../src/client/human-gate-modal.js';

function createMockSseRes() {
  const emitter = new EventEmitter();
  const chunks = [];
  let statusCode = 0;
  let headers = {};
  const res = {
    writableEnded: false,
    destroyed: false,
    writableLength: 0,
    writeHead(code, hdrs) {
      statusCode = code;
      headers = hdrs || {};
    },
    flushHeaders() {},
    write(chunk) {
      chunks.push(String(chunk));
      return true;
    },
    end() {
      res.writableEnded = true;
    },
    on(evt, fn) {
      emitter.on(evt, fn);
    },
    closeFromClient() {
      emitter.emit('close');
    },
    getStatus: () => statusCode,
    getHeaders: () => headers,
    getChunks: () => chunks.join('')
  };
  return res;
}

function createMockPlaywrightPage(initialUrl = 'https://validate.perfdrive.com/challenge') {
  let currentUrl = initialUrl;
  const mainFrameObj = { url: () => currentUrl };
  const frameListeners = new Set();
  const calls = {
    screencastStart: [],
    screencastStop: 0,
    screenshot: 0,
    reload: 0,
    mouse: [],
    keyboard: []
  };
  let activeOnFrame = null;

  const page = {
    viewportSize: () => ({ width: 1440, height: 900 }),
    url: () => currentUrl,
    mainFrame: () => mainFrameObj,
    on(evt, fn) {
      if (evt === 'framenavigated') frameListeners.add(fn);
    },
    off(evt, fn) {
      if (evt === 'framenavigated') frameListeners.delete(fn);
    },
    async screenshot() {
      calls.screenshot++;
      return Buffer.from('initial-jpeg-bytes');
    },
    async reload() {
      calls.reload++;
    },
    screencast: {
      async start(opts) {
        calls.screencastStart.push({
          size: opts.size,
          quality: opts.quality,
          fps: opts.fps
        });
        activeOnFrame = opts.onFrame;
      },
      async stop() {
        calls.screencastStop++;
        activeOnFrame = null;
      }
    },
    mouse: {
      async move(x, y) {
        calls.mouse.push({ op: 'move', x, y });
      },
      async down(opts) {
        calls.mouse.push({ op: 'down', ...opts });
      },
      async up(opts) {
        calls.mouse.push({ op: 'up', ...opts });
      },
      async wheel(deltaX, deltaY) {
        calls.mouse.push({ op: 'wheel', deltaX, deltaY });
      }
    },
    keyboard: {
      async down(key) {
        calls.keyboard.push({ op: 'down', key });
      },
      async up(key) {
        calls.keyboard.push({ op: 'up', key });
      },
      async insertText(text) {
        calls.keyboard.push({ op: 'insertText', text });
      }
    },
    setCurrentUrlAndNavigate(nextUrl, isMain = true) {
      currentUrl = nextUrl;
      const frame = isMain ? mainFrameObj : { url: () => nextUrl };
      for (const fn of frameListeners) {
        fn(frame);
      }
    },
    emitScreencastFrame(dataBuf, viewportWidth = 1440, viewportHeight = 900) {
      if (!activeOnFrame) return;
      activeOnFrame({
        data: dataBuf,
        timestamp: 123456,
        viewportWidth,
        viewportHeight
      });
    }
  };

  return { page, calls, hasNavListeners: () => frameListeners.size > 0 };
}

describe('Human Gate Viewport (Playwright Screencast + Input Relay)', () => {
  it('isYad2ReadyUrl validates yad2.co.il pages while excluding challenge/login routes', () => {
    expect(isYad2ReadyUrl('https://www.yad2.co.il/realestate/forsale?multiCity=8600')).toBe(true);
    expect(isYad2ReadyUrl('https://yad2.co.il/realestate/item/abc123')).toBe(true);

    expect(isYad2ReadyUrl('https://validate.perfdrive.com/abc')).toBe(false);
    expect(isYad2ReadyUrl('https://www.yad2.co.il/login')).toBe(false);
    expect(isYad2ReadyUrl('https://www.yad2.co.il/captcha')).toBe(false);
    expect(isYad2ReadyUrl('https://evil.example/yad2')).toBe(false);
    expect(isYad2ReadyUrl('')).toBe(false);
    expect(isYad2ReadyUrl(null)).toBe(false);
  });

  it('sanitizeViewportInputEvent & normalizeViewportInputBatch enforce allowlist, bounds clamping, and 50-event batch cap', () => {
    const bounds = { width: 1280, height: 800 };

    expect(sanitizeViewportInputEvent({ type: 'move', x: -50, y: 9999 }, bounds)).toEqual({
      type: 'move',
      x: 0,
      y: 800
    });
    expect(sanitizeViewportInputEvent({ type: 'down', x: 100, y: 200, button: 'right', clickCount: 9 }, bounds)).toEqual({
      type: 'down',
      x: 100,
      y: 200,
      button: 'right',
      clickCount: 3
    });
    expect(sanitizeViewportInputEvent({ type: 'wheel', x: 500, y: 400, deltaX: 50, deltaY: 5000 }, bounds)).toEqual({
      type: 'wheel',
      x: 500,
      y: 400,
      deltaX: 50,
      deltaY: 2400
    });
    expect(sanitizeViewportInputEvent({ type: 'keydown', key: ' ' }, bounds)).toEqual({ type: 'keydown', key: ' ' });
    expect(sanitizeViewportInputEvent({ type: 'insertText', text: 'שלום עולם' }, bounds)).toEqual({
      type: 'insertText',
      text: 'שלום עולם'
    });

    // Reject disallowed / malformed events
    expect(sanitizeViewportInputEvent({ type: 'evaluate', script: 'alert(1)' }, bounds)).toBeNull();
    expect(sanitizeViewportInputEvent({ type: 'move', x: null, y: 100 }, bounds)).toBeNull();
    expect(sanitizeViewportInputEvent({ type: 'keydown', key: '' }, bounds)).toBeNull();
    expect(sanitizeViewportInputEvent({ type: 'insertText', text: 'x'.repeat(501) }, bounds)).toBeNull();

    const noisyBatch = Array.from({ length: 65 }, (_, i) => ({ type: 'move', x: i * 10, y: 20 }));
    const normalized = normalizeViewportInputBatch({ events: noisyBatch }, bounds);
    expect(normalized).toHaveLength(50);
  });

  it('createHumanGateViewport streams initial screenshot + screencast frames, tracks URL readiness, dispatches ordered input, reloads, and cleans up on stop', async () => {
    const { page, calls, hasNavListeners } = createMockPlaywrightPage('https://validate.perfdrive.com/abc');
    const viewport = createHumanGateViewport({
      page,
      initialBlockedUrl: 'https://validate.perfdrive.com/abc'
    });

    await viewport.start();
    expect(calls.screencastStart).toHaveLength(1);
    expect(calls.screenshot).toBe(1);
    expect(hasNavListeners()).toBe(true);

    const res = createMockSseRes();
    expect(viewport.subscribeStream(/** @type {any} */ (res))).toBe(true);
    expect(res.getStatus()).toBe(200);
    expect(res.getChunks()).toContain('event: meta');
    expect(res.getChunks()).toContain('event: frame');
    expect(res.getChunks()).toContain(Buffer.from('initial-jpeg-bytes').toString('base64'));

    // Live frame from Playwright screencast
    page.emitScreencastFrame(Buffer.from('live-frame-2'), 1440, 900);
    expect(res.getChunks()).toContain(Buffer.from('live-frame-2').toString('base64'));

    // Navigate back onto yad2.co.il -> emits url event with isYad2Ready: true
    page.setCurrentUrlAndNavigate('https://www.yad2.co.il/realestate/forsale?multiCity=8600', true);
    expect(res.getChunks()).toContain('event: url');
    expect(res.getChunks()).toContain('"isYad2Ready":true');
    expect(viewport.getMeta().isYad2Ready).toBe(true);

    // Ordered input dispatch
    const dispRes = await viewport.dispatchInput({
      events: [
        { type: 'down', x: 300, y: 400, button: 'left' },
        { type: 'move', x: 450, y: 400 },
        { type: 'up', x: 450, y: 400, button: 'left' },
        { type: 'wheel', x: 450, y: 400, deltaY: -120 },
        { type: 'keydown', key: 'Backspace' },
        { type: 'keyup', key: 'Backspace' },
        { type: 'insertText', text: 'רמת גן' }
      ]
    });
    expect(dispRes).toEqual({ ok: true, dispatched: 7 });
    expect(calls.mouse).toEqual([
      { op: 'move', x: 300, y: 400 },
      { op: 'down', button: 'left', clickCount: 1 },
      { op: 'move', x: 450, y: 400 },
      { op: 'move', x: 450, y: 400 },
      { op: 'up', button: 'left', clickCount: 1 },
      { op: 'move', x: 450, y: 400 },
      { op: 'wheel', deltaX: 0, deltaY: -120 }
    ]);
    expect(calls.keyboard).toEqual([
      { op: 'down', key: 'Backspace' },
      { op: 'up', key: 'Backspace' },
      { op: 'insertText', text: 'רמת גן' }
    ]);

    // Explicit manual reload
    const reloadRes = await viewport.reloadPage();
    expect(reloadRes.ok).toBe(true);
    expect(calls.reload).toBe(1);
    expect(calls.screenshot).toBe(2);

    // Stop tears down screencast, listeners, and SSE response, and rejects subsequent input with 409
    await viewport.stop();
    expect(calls.screencastStop).toBe(1);
    expect(hasNavListeners()).toBe(false);
    expect(res.writableEnded).toBe(true);
    expect(res.getChunks()).toContain('event: closed');

    await expect(viewport.dispatchInput({ type: 'move', x: 10, y: 10 })).rejects.toMatchObject({ statusCode: 409 });
    await expect(viewport.reloadPage()).rejects.toMatchObject({ statusCode: 409 });
  });

  it('viewport-stream-policy encodes/decodes binary frames, adapts quality with hysteresis, throttles hover vs drag moves, and coalesces moves', () => {
    const jpeg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);
    const encoded = encodeViewportFrameBinary({
      frameId: 42,
      width: 1440,
      height: 900,
      timestamp: 1700000123456,
      jpegBytes: jpeg
    });
    const decoded = decodeViewportFrameBinary(encoded);
    expect(decoded).not.toBeNull();
    expect(decoded?.frameId).toBe(42);
    expect(decoded?.width).toBe(1440);
    expect(decoded?.height).toBe(900);
    expect(decoded?.timestamp).toBe(1700000123456);
    expect(Array.from(decoded?.jpegBytes || [])).toEqual(Array.from(jpeg));
    expect(decodeViewportFrameBinary(new Uint8Array(10))).toBeNull();

    // Adaptive quality starts at medium, upgrades after 3 fast ACKs, downgrades on slow ACKs
    const ctrl = createAdaptiveQualityController({ initialTier: 'medium', cooldownMs: 1000 });
    expect(ctrl.getProfile().tier).toBe('medium');
    expect(ctrl.recordAck(50, 1000).changed).toBe(false);
    expect(ctrl.recordAck(55, 1100).changed).toBe(false);
    const up = ctrl.recordAck(45, 1200);
    expect(up.changed).toBe(true);
    expect(up.tier).toBe('high');
    expect(up.profile).toEqual(QUALITY_PROFILES.high);

    // Cooldown prevents instant thrashing
    expect(ctrl.recordAck(700, 1500).changed).toBe(false);
    // Once cooldown elapses, severe RTT drops straight to low
    const down = ctrl.recordAck(680, 2300);
    expect(down.changed).toBe(true);
    expect(down.tier).toBe('low');

    // Hover vs drag pointermove throttling
    const last = { x: 100, y: 100, atMs: 1000 };
    // Rapid small hover move -> suppressed
    expect(shouldEmitPointerMove({ x: 105, y: 102, nowMs: 1050, isDragging: false, rttMs: 50, lastSent: last })).toBe(false);
    // Hover move after interval + distance -> emitted
    expect(shouldEmitPointerMove({ x: 120, y: 100, nowMs: 1150, isDragging: false, rttMs: 50, lastSent: last })).toBe(true);
    // On high RTT (350ms), hover requires >= 240ms and >= 22px
    expect(shouldEmitPointerMove({ x: 120, y: 100, nowMs: 1180, isDragging: false, rttMs: 350, lastSent: last })).toBe(false);
    expect(shouldEmitPointerMove({ x: 130, y: 100, nowMs: 1260, isDragging: false, rttMs: 350, lastSent: last })).toBe(true);
    // Active drag stays smooth even at 30ms & 5px
    expect(shouldEmitPointerMove({ x: 105, y: 100, nowMs: 1030, isDragging: true, rttMs: 50, lastSent: last })).toBe(true);

    // Coalesce consecutive moves while preserving click/key ordering
    const coalesced = coalesceConsecutiveMoves([
      { type: 'move', x: 1, y: 1 },
      { type: 'move', x: 2, y: 2 },
      { type: 'move', x: 3, y: 3 },
      { type: 'down', x: 3, y: 3 },
      { type: 'move', x: 10, y: 10 },
      { type: 'move', x: 20, y: 20 },
      { type: 'up', x: 20, y: 20 }
    ]);
    expect(coalesced).toEqual([
      { type: 'move', x: 3, y: 3 },
      { type: 'down', x: 3, y: 3 },
      { type: 'move', x: 20, y: 20 },
      { type: 'up', x: 20, y: 20 }
    ]);
  });

  it('enforces 1-frame-in-flight ACK pacing, skips stale frames, deduplicates identical buffers, and reconfigures CDP quality dynamically', async () => {
    let nowMs = 1000;
    const cdpSends = [];
    const cdpListeners = new Map();
    const cdpSession = {
      on(evt, fn) {
        cdpListeners.set(evt, fn);
      },
      off(evt) {
        cdpListeners.delete(evt);
      },
      async send(method, params) {
        cdpSends.push({ method, params });
      },
      async detach() {
        cdpSends.push({ method: 'detach' });
      }
    };

    const { page, calls } = createMockPlaywrightPage('https://validate.perfdrive.com/abc');
    /** @type {any} */ (page).context = () => ({
      async newCDPSession() {
        return cdpSession;
      }
    });

    const viewport = createHumanGateViewport({
      page,
      initialBlockedUrl: 'https://validate.perfdrive.com/abc',
      nowMsFn: () => nowMs
    });
    await viewport.start();

    // Direct CDP screencast started with medium profile + everyNthFrame
    const startCalls = cdpSends.filter((c) => c.method === 'Page.startScreencast');
    expect(startCalls).toHaveLength(1);
    expect(startCalls[0].params).toMatchObject({
      format: 'jpeg',
      quality: QUALITY_PROFILES.medium.quality,
      maxWidth: QUALITY_PROFILES.medium.maxWidth,
      everyNthFrame: QUALITY_PROFILES.medium.everyNthFrame
    });

    // Attach mock WS client
    const wsEmitter = new EventEmitter();
    const sentTexts = [];
    const sentBinaries = [];
    let wsOpen = true;
    const mockWs = {
      isOpen: () => wsOpen,
      sendText: (t) => { sentTexts.push(JSON.parse(t)); return true; },
      sendBinary: (b) => { sentBinaries.push(Buffer.from(b)); return true; },
      close: () => { wsOpen = false; wsEmitter.emit('close'); },
      on: (e, fn) => wsEmitter.on(e, fn),
      off: (e, fn) => wsEmitter.off(e, fn)
    };

    expect(viewport.subscribeWebSocket(mockWs)).toBe(true);
    expect(sentTexts[0]).toMatchObject({ type: 'meta', transport: 'ws', tier: 'medium' });
    // Initial screenshot delivered immediately as frame #1
    expect(sentBinaries).toHaveLength(1);
    const frame1 = decodeViewportFrameBinary(sentBinaries[0]);
    expect(frame1?.frameId).toBe(1);

    // Emit duplicate frame bytes -> deduplicated (no new frameId)
    const emitCdp = (str, sessionId) => {
      cdpListeners.get('Page.screencastFrame')?.({
        data: Buffer.from(str).toString('base64'),
        sessionId,
        metadata: { deviceWidth: 1440, deviceHeight: 900, timestamp: nowMs / 1000 }
      });
    };
    emitCdp('initial-jpeg-bytes', 101);
    // Emit 3 distinct frames while frame #1 is STILL unacked -> ZERO frames pushed (no bufferbloat!)
    emitCdp('stale-frame-2', 102);
    emitCdp('stale-frame-3', 103);
    emitCdp('fresh-frame-4', 104);
    expect(sentBinaries).toHaveLength(1);
    expect(cdpSends.filter((c) => c.method === 'Page.screencastFrameAck')).toHaveLength(4);

    // Client ACKs frame #1 after 800ms (slow link) -> server immediately flushes ONLY latest frame #4 & downgrades CDP to low!
    nowMs += 800;
    wsEmitter.emit('message', JSON.stringify({ type: 'ack', frameId: 1 }), false);
    expect(sentBinaries).toHaveLength(2);
    const latestDecoded = decodeViewportFrameBinary(sentBinaries[1]);
    expect(latestDecoded?.frameId).toBe(4);
    expect(Buffer.from(latestDecoded?.jpegBytes || []).toString('utf8')).toBe('fresh-frame-4');

    await new Promise((r) => setTimeout(r, 10));
    const updatedStarts = cdpSends.filter((c) => c.method === 'Page.startScreencast');
    expect(updatedStarts).toHaveLength(2);
    expect(updatedStarts[1].params).toMatchObject({
      quality: QUALITY_PROFILES.low.quality,
      maxWidth: QUALITY_PROFILES.low.maxWidth,
      everyNthFrame: QUALITY_PROFILES.low.everyNthFrame
    });

    // Upstream input over WS with consecutive moves coalesced
    wsEmitter.emit('message', JSON.stringify({
      type: 'input',
      events: [
        { type: 'move', x: 10, y: 10 },
        { type: 'move', x: 20, y: 20 },
        { type: 'down', x: 20, y: 20, button: 'left' }
      ]
    }), false);
    await new Promise((r) => setTimeout(r, 15));
    expect(calls.mouse).toEqual([
      { op: 'move', x: 20, y: 20 },
      { op: 'move', x: 20, y: 20 },
      { op: 'down', button: 'left', clickCount: 1 }
    ]);

    await viewport.stop();
    expect(cdpSends.some((c) => c.method === 'Page.stopScreencast')).toBe(true);
    expect(cdpSends.some((c) => c.method === 'detach')).toBe(true);
  });

  it('ws-lite + api-client stream real binary WebSocket frames (>64KB payload) end-to-end and fall back to SSE when WS is unavailable', async () => {
    const { page, calls } = createMockPlaywrightPage('https://validate.perfdrive.com/challenge');
    const viewport = createHumanGateViewport({
      page,
      initialBlockedUrl: 'https://validate.perfdrive.com/challenge'
    });
    await viewport.start();

    const server = http.createServer((req, res) => {
      if (req.url === '/api/yad2/jobs/job_ws_1/viewport/stream') {
        viewport.subscribeStream(res);
        return;
      }
      res.writeHead(404);
      res.end();
    });
    server.on('upgrade', (req, socket, head) => {
      if (req.url === '/api/yad2/jobs/job_ws_1/viewport/ws') {
        const ws = acceptWebSocketUpgrade(req, /** @type {any} */ (socket), head, { pingIntervalMs: 0 });
        if (ws) viewport.subscribeWebSocket(ws);
        return;
      }
      rejectWebSocketUpgrade(socket, 404, 'Not Found');
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(undefined)));
    const addr = /** @type {any} */ (server.address());
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const apiClient = createApiClient({
        baseUrl,
        WebSocketImpl: globalThis.WebSocket,
        EventSourceImpl: null
      });

      const receivedFrames = [];
      const receivedMetas = [];
      const receivedStats = [];

      const handle = apiClient.subscribeYad2Viewport('job_ws_1', {
        onMeta: (m) => receivedMetas.push(m),
        onStats: (s) => receivedStats.push(s),
        onFrame: (f) => {
          receivedFrames.push(f);
          f.ack?.();
        }
      });

      // Wait for initial meta + binary frame #1
      await new Promise((r) => setTimeout(r, 80));
      expect(receivedMetas.length).toBeGreaterThanOrEqual(1);
      expect(receivedMetas[0].transport).toBe('ws');
      expect(receivedFrames).toHaveLength(1);
      expect(receivedFrames[0].isBinary).toBe(true);
      expect(Buffer.from(receivedFrames[0].jpegBytes).toString('utf8')).toBe('initial-jpeg-bytes');

      // Emit a >70KB binary frame to verify 64-bit RFC 6455 frame length encoding end-to-end
      const largeBuf = Buffer.alloc(70000, 0x5a);
      page.emitScreencastFrame(largeBuf, 1440, 900);
      await new Promise((r) => setTimeout(r, 80));
      expect(receivedFrames).toHaveLength(2);
      expect(receivedFrames[1].jpegBytes.byteLength).toBe(70000);
      expect(receivedFrames[1].jpegBytes[0]).toBe(0x5a);
      expect(receivedFrames[1].jpegBytes[69999]).toBe(0x5a);

      // Send input directly over WS
      expect(handle?.sendInput?.([{ type: 'keydown', key: 'Enter' }])).toBe(true);
      await new Promise((r) => setTimeout(r, 50));
      expect(calls.keyboard).toEqual([{ op: 'down', key: 'Enter' }]);

      handle?.close();

      // Verify automatic fallback to SSE when WS upgrade returns 404/fails before open
      const fallbackSseUrls = [];
      class MockEventSource extends EventEmitter {
        constructor(url) {
          super();
          fallbackSseUrls.push(url);
        }
        addEventListener(type, fn) {
          this.on(type, fn);
        }
        close() {}
      }
      const fallbackClient = createApiClient({
        baseUrl,
        WebSocketImpl: globalThis.WebSocket,
        EventSourceImpl: MockEventSource
      });
      const fbHandle = fallbackClient.subscribeYad2Viewport('missing_ws_job', {});
      await new Promise((r) => setTimeout(r, 120));
      expect(fallbackSseUrls).toEqual([`${baseUrl}/api/yad2/jobs/missing_ws_job/viewport/stream`]);
      expect(fbHandle?.getTransport?.()).toBe('sse');
      fbHandle?.close();
    } finally {
      await viewport.stop();
      await new Promise((resolve) => {
        server.close(() => resolve(undefined));
        server.closeAllConnections?.();
      });
    }
  });

  it('human-gate-modal decodes binary frames via createImageBitmap, ACKs after paint, throttles hover moves, and sends input over WS without HTTP POSTs', async () => {
    const dom = new JSDOM(`<!doctype html><html><body>
      <div id="dr-human-gate-modal" class="hidden">
        <span id="dr-human-modal-title"></span>
        <span id="dr-human-modal-stream-pill"></span>
        <div id="dr-human-modal-reason"></div>
        <button id="dr-btn-human-open-local" class="hidden"></button>
        <span id="dr-human-modal-url"></span>
        <div id="dr-human-modal-ready-hint" class="hidden"></div>
        <button id="dr-btn-human-modal-confirm"></button>
        <canvas id="dr-human-canvas" tabindex="0"></canvas>
        <div id="dr-human-canvas-overlay"></div>
      </div>
    </body></html>`);

    const doc = dom.window.document;
    const canvas = /** @type {any} */ (doc.getElementById('dr-human-canvas'));
    const drawCalls = [];
    canvas.getContext = () => ({
      drawImage: (src, x, y, w, h) => drawCalls.push({ src, x, y, w, h })
    });
    canvas.getBoundingClientRect = () => ({
      left: 0,
      top: 0,
      width: 640,
      height: 400
    });

    let bitmapClosed = 0;
    const fakeWin = {
      requestAnimationFrame: (fn) => setTimeout(fn, 0),
      cancelAnimationFrame: (id) => clearTimeout(id),
      Blob: globalThis.Blob,
      createImageBitmap: async () => ({
        width: 800,
        height: 500,
        close: () => { bitmapClosed++; }
      })
    };

    let nowMs = 5000;
    const wsSentBatches = [];
    const postCalls = [];
    /** @type {any} */
    let streamHandlers = null;
    const modal = createHumanGateModal({
      document: doc,
      window: fakeWin,
      nowMsFn: () => nowMs,
      onSubscribeViewport: (_jobId, handlers) => {
        streamHandlers = handlers;
        return {
          sendInput: (events) => {
            wsSentBatches.push(events);
            return true;
          },
          close: () => {}
        };
      },
      onSendInput: async (jobId, events) => {
        postCalls.push({ jobId, events });
        return { ok: true };
      }
    });

    modal.open('job_modal_ws', {
      phase: 'pass1',
      reasonHe: 'CAPTCHA',
      url: 'https://validate.perfdrive.com/abc',
      viewport: { width: 1280, height: 800 }
    });

    let acked = 0;
    streamHandlers.onMeta({ width: 1280, height: 800, transport: 'ws', quality: 48, url: 'https://validate.perfdrive.com/abc', isYad2Ready: false });
    streamHandlers.onFrame({
      frameId: 1,
      width: 1280,
      height: 800,
      isBinary: true,
      jpegBytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
      ack: () => { acked++; }
    });
    await new Promise((r) => setTimeout(r, 30));

    expect(drawCalls).toHaveLength(1);
    expect(bitmapClosed).toBe(1);
    expect(acked).toBe(1);

    streamHandlers.onStats({ emaRttMs: 65, quality: 65, tier: 'high' });
    expect(doc.getElementById('dr-human-modal-stream-pill')?.textContent).toContain('WS');
    expect(doc.getElementById('dr-human-modal-stream-pill')?.textContent).toContain('65ms');
    expect(doc.getElementById('dr-human-modal-stream-pill')?.textContent).toContain('Q65');

    // Burst of 10 rapid hover moves within 50ms -> only first hover is emitted!
    const mkEvt = (type, props = {}) => {
      const ev = new dom.window.Event(type, { bubbles: true, cancelable: true });
      Object.assign(ev, props);
      return ev;
    };
    for (let i = 0; i < 10; i++) {
      nowMs += 5;
      canvas.dispatchEvent(mkEvt('pointermove', { clientX: 100 + i * 3, clientY: 100, buttons: 0 }));
    }
    // Dragging (pointerdown + moves 35ms apart) -> drag moves flushed smoothly over WS!
    nowMs += 10;
    canvas.dispatchEvent(mkEvt('pointerdown', { clientX: 200, clientY: 200, button: 0, pointerId: 1 }));
    nowMs += 35;
    canvas.dispatchEvent(mkEvt('pointermove', { clientX: 240, clientY: 200, buttons: 1, pointerId: 1 }));
    await new Promise((r) => setTimeout(r, 25));
    nowMs += 35;
    canvas.dispatchEvent(mkEvt('pointermove', { clientX: 280, clientY: 200, buttons: 1, pointerId: 1 }));
    await new Promise((r) => setTimeout(r, 25));
    nowMs += 10;
    canvas.dispatchEvent(mkEvt('pointerup', { clientX: 280, clientY: 200, button: 0, pointerId: 1 }));
    await new Promise((r) => setTimeout(r, 40));

    // Zero HTTP POSTs — everything went over WS!
    expect(postCalls).toHaveLength(0);
    const allWsEvents = wsSentBatches.flat();
    const hoverMoves = allWsEvents.filter((e) => e.type === 'move' && e.y === 200);
    const dragMoves = allWsEvents.filter((e) => e.type === 'move' && e.y === 400);
    expect(hoverMoves).toHaveLength(1);
    expect(dragMoves.length).toBeGreaterThanOrEqual(2);
    expect(allWsEvents.some((e) => e.type === 'down')).toBe(true);
    expect(allWsEvents.some((e) => e.type === 'up')).toBe(true);

    modal.destroy();
  });
});
