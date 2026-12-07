import { describe, it, expect } from 'vitest';
import { EventEmitter } from 'node:events';

import {
  createHumanGateViewport,
  isYad2ReadyUrl,
  normalizeViewportInputBatch,
  sanitizeViewportInputEvent
} from '../src/server/human-gate-viewport.js';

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
});
