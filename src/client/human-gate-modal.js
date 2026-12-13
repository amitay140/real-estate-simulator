/**
 * src/client/human-gate-modal.js
 * In-App Interactive Browser Modal for Yad2 Human Gate Resolution.
 * Renders ACK-paced binary JPEG frames (WebSocket primary, SSE fallback) onto
 * `<canvas id="dr-human-canvas">` using off-main-thread `createImageBitmap` when
 * available, and relays smart-throttled pointer/wheel/keyboard/paste events back
 * over the active WebSocket (or ordered POST batches in SSE fallback mode).
 */

import { shouldEmitPointerMove } from '../core/viewport-stream-policy.js';

/**
 * @param {number} button
 * @returns {'left'|'middle'|'right'}
 */
function mapMouseButton(button) {
  if (button === 1) return 'middle';
  if (button === 2) return 'right';
  return 'left';
}

/**
 * @param {object} [deps]
 */
export function createHumanGateModal(deps = {}) {
  const doc = deps.document || globalThis.document;
  const win = deps.window || globalThis;
  const logger = deps.logger || null;
  const nowMsFn = typeof deps.nowMsFn === 'function' ? deps.nowMsFn : () => Date.now();

  let activeJobId = null;
  let activePauseInfo = null;
  let modalOpen = false;
  let listenersBound = false;
  /** @type {{ close: () => void, sendInput?: (events: any[]) => boolean, sendAck?: (frameId: number) => boolean, getTransport?: () => string } | null} */
  let streamHandle = null;
  let logicalWidth = 1280;
  let logicalHeight = 800;
  let hasFirstFrame = false;
  let pendingFrameData = null;
  let rafHandle = null;
  let rafIsTimeout = false;
  let decodeInProgress = false;
  /** @type {any[]} */
  let pendingInputEvents = [];
  /** @type {ReturnType<typeof setTimeout> | null} */
  let flushTimer = null;
  let inFlightPost = false;
  let activePointerId = null;
  let isPointerDown = false;
  let inputStoppedByServer = false;
  /** @type {{ x: number, y: number, atMs: number } | null} */
  let lastMoveSent = null;
  /** @type {'ws'|'sse'|''} */
  let activeTransport = '';
  let latestRttMs = 0;
  /** @type {number | null} */
  let latestQuality = null;

  /** @param {string} id */
  function getEl(id) {
    return doc ? doc.getElementById(id) : null;
  }

  function setStreamPill(state, text) {
    const pill = getEl('dr-human-modal-stream-pill');
    if (!pill) return;
    pill.textContent = text;
    if (state === 'live') {
      pill.className = 'px-2 py-0.5 rounded border text-[10px] font-semibold bg-emerald-500/15 border-emerald-500/40 text-emerald-300 tnum';
    } else if (state === 'error') {
      pill.className = 'px-2 py-0.5 rounded border text-[10px] font-semibold bg-rose-500/15 border-rose-500/40 text-rose-300 tnum';
    } else {
      pill.className = 'px-2 py-0.5 rounded border text-[10px] font-semibold bg-amber-500/15 border-amber-500/40 text-amber-200 tnum';
    }
  }

  function formatLivePillText() {
    const dims = `${logicalWidth}x${logicalHeight}`;
    if (activeTransport === 'ws') {
      const extras = [];
      if (latestRttMs > 0) extras.push(`${latestRttMs}ms`);
      if (latestQuality !== null) extras.push(`Q${latestQuality}`);
      return extras.length > 0
        ? `שידור חי WS (${dims} | ${extras.join(' | ')})`
        : `שידור חי WS (${dims})`;
    }
    if (activeTransport === 'sse') {
      return `שידור חי SSE (${dims})`;
    }
    return `שידור חי פעיל (${dims})`;
  }

  function refreshLivePill() {
    if (!hasFirstFrame) return;
    setStreamPill('live', formatLivePillText());
  }

  function updateCanvasAspect() {
    const canvas = getEl('dr-human-canvas');
    if (!canvas) return;
    if (logicalWidth > 0 && logicalHeight > 0 && canvas.style) {
      canvas.style.aspectRatio = `${logicalWidth} / ${logicalHeight}`;
    }
  }

  function markFirstFrame() {
    if (hasFirstFrame) return;
    hasFirstFrame = true;
    const overlay = getEl('dr-human-canvas-overlay');
    if (overlay) overlay.classList.add('hidden');
    setStreamPill('live', formatLivePillText());
  }

  function updateUrlState(urlStr, isYad2Ready) {
    const urlEl = getEl('dr-human-modal-url');
    if (urlEl && typeof urlStr === 'string' && urlStr) {
      urlEl.textContent = urlStr;
    }
    const readyHint = getEl('dr-human-modal-ready-hint');
    if (readyHint) {
      readyHint.classList.toggle('hidden', !isYad2Ready);
    }
    const confirmBtn = getEl('dr-btn-human-modal-confirm');
    if (confirmBtn) {
      confirmBtn.classList.toggle('ring-2', Boolean(isYad2Ready));
      confirmBtn.classList.toggle('ring-emerald-300', Boolean(isYad2Ready));
    }
  }

  function ackFrame(frame) {
    if (!frame || frame._acked || typeof frame.ack !== 'function') return;
    frame._acked = true;
    try {
      frame.ack();
    } catch (err) {
      logger?.debug('human-gate-modal', 'frame_ack_failed', { error: err?.message || String(err) });
    }
  }

  function cancelPendingDraw() {
    if (pendingFrameData) {
      ackFrame(pendingFrameData);
      pendingFrameData = null;
    }
    if (rafHandle !== null) {
      if (rafIsTimeout) {
        clearTimeout(rafHandle);
      } else if (typeof win?.cancelAnimationFrame === 'function') {
        win.cancelAnimationFrame(rafHandle);
      }
      rafHandle = null;
    }
  }

  function finishDecode(frame) {
    decodeInProgress = false;
    ackFrame(frame);
    if (pendingFrameData && modalOpen) {
      scheduleDraw();
    }
  }

  function paintSourceToCanvas(canvas, ctx, src, nw, nh) {
    const w = Number(nw) || logicalWidth;
    const h = Number(nh) || logicalHeight;
    if (w > 0 && h > 0 && (canvas.width !== w || canvas.height !== h)) {
      canvas.width = w;
      canvas.height = h;
    }
    ctx.drawImage(src, 0, 0, canvas.width, canvas.height);
    markFirstFrame();
  }

  function drawFrameNow() {
    rafHandle = null;
    if (!modalOpen || decodeInProgress || !pendingFrameData) return;
    const frame = pendingFrameData;
    pendingFrameData = null;

    if (Number(frame.width) > 0 && Number(frame.height) > 0) {
      logicalWidth = Math.round(Number(frame.width));
      logicalHeight = Math.round(Number(frame.height));
      updateCanvasAspect();
    }

    const canvas = getEl('dr-human-canvas');
    const ctx = canvas && typeof canvas.getContext === 'function' ? canvas.getContext('2d') : null;
    if (!canvas || !ctx) {
      markFirstFrame();
      ackFrame(frame);
      if (pendingFrameData && modalOpen) scheduleDraw();
      return;
    }

    // Binary WebSocket frame path: off-main-thread GPU decode via createImageBitmap
    if (frame.isBinary && frame.jpegBytes) {
      const BlobCtor = win?.Blob || globalThis.Blob;
      const createBitmap = win?.createImageBitmap || globalThis.createImageBitmap;
      if (typeof BlobCtor === 'function' && typeof createBitmap === 'function') {
        decodeInProgress = true;
        const blob = new BlobCtor([frame.jpegBytes], { type: 'image/jpeg' });
        createBitmap(blob).then((bitmap) => {
          try {
            if (modalOpen) {
              paintSourceToCanvas(canvas, ctx, bitmap, bitmap.width, bitmap.height);
            }
          } finally {
            if (typeof bitmap?.close === 'function') {
              bitmap.close();
            }
            finishDecode(frame);
          }
        }).catch((err) => {
          logger?.debug('human-gate-modal', 'bitmap_decode_failed', { error: err?.message || String(err) });
          finishDecode(frame);
        });
        return;
      }

      const UrlApi = win?.URL || globalThis.URL;
      const ImgCtor = win?.Image || globalThis.Image;
      if (
        typeof BlobCtor === 'function' &&
        typeof UrlApi?.createObjectURL === 'function' &&
        typeof ImgCtor === 'function'
      ) {
        decodeInProgress = true;
        const blob = new BlobCtor([frame.jpegBytes], { type: 'image/jpeg' });
        const objectUrl = UrlApi.createObjectURL(blob);
        const img = new ImgCtor();
        const revoke = () => {
          try {
            UrlApi.revokeObjectURL?.(objectUrl);
          } catch (err) {
            logger?.debug('human-gate-modal', 'object_url_revoke_failed', { error: err?.message || String(err) });
          }
        };
        img.onload = () => {
          revoke();
          if (modalOpen) {
            paintSourceToCanvas(canvas, ctx, img, img.naturalWidth, img.naturalHeight);
          }
          finishDecode(frame);
        };
        img.onerror = () => {
          revoke();
          finishDecode(frame);
        };
        img.src = objectUrl;
        return;
      }

      markFirstFrame();
      ackFrame(frame);
      return;
    }

    // Base64 SSE fallback path
    const ImgCtor = win?.Image || globalThis.Image;
    if (typeof ImgCtor !== 'function' || !frame.data) {
      markFirstFrame();
      ackFrame(frame);
      return;
    }

    decodeInProgress = true;
    const img = new ImgCtor();
    img.onload = () => {
      if (modalOpen) {
        paintSourceToCanvas(canvas, ctx, img, img.naturalWidth, img.naturalHeight);
      }
      finishDecode(frame);
    };
    img.onerror = () => {
      finishDecode(frame);
    };
    img.src = `data:image/jpeg;base64,${frame.data}`;
  }

  function scheduleDraw() {
    if (rafHandle !== null || decodeInProgress || !pendingFrameData || !modalOpen) return;
    if (typeof win?.requestAnimationFrame === 'function') {
      rafIsTimeout = false;
      rafHandle = win.requestAnimationFrame(drawFrameNow);
    } else {
      rafIsTimeout = true;
      rafHandle = setTimeout(drawFrameNow, 0);
    }
  }

  /**
   * @param {MouseEvent|PointerEvent|WheelEvent} ev
   */
  function mapPointerToLogical(ev) {
    const canvas = getEl('dr-human-canvas');
    if (!canvas || typeof canvas.getBoundingClientRect !== 'function') {
      return { x: 0, y: 0 };
    }
    const rect = canvas.getBoundingClientRect();
    const w = rect.width > 0 ? rect.width : logicalWidth;
    const h = rect.height > 0 ? rect.height : logicalHeight;
    const relX = (Number(ev.clientX) - rect.left) / w;
    const relY = (Number(ev.clientY) - rect.top) / h;
    return {
      x: Math.max(0, Math.min(logicalWidth, Math.round(relX * logicalWidth))),
      y: Math.max(0, Math.min(logicalHeight, Math.round(relY * logicalHeight)))
    };
  }

  function clearInputQueue() {
    pendingInputEvents = [];
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  }

  function canDispatchInput() {
    return Boolean(
      modalOpen &&
      activeJobId &&
      !inputStoppedByServer &&
      (typeof streamHandle?.sendInput === 'function' || typeof deps.onSendInput === 'function')
    );
  }

  async function flushInputQueue() {
    if (pendingInputEvents.length === 0 || !canDispatchInput()) {
      return;
    }

    // Fast path: send directly over open WebSocket without waiting on HTTP POST RTT
    if (typeof streamHandle?.sendInput === 'function') {
      const batch = pendingInputEvents.slice(0, 50);
      if (streamHandle.sendInput(batch)) {
        pendingInputEvents.splice(0, batch.length);
        if (pendingInputEvents.length > 0 && modalOpen && !inputStoppedByServer) {
          void flushInputQueue();
        }
        return;
      }
    }

    // Fallback path: ordered HTTP POST batches (used during SSE fallback or unit mocks)
    if (inFlightPost || typeof deps.onSendInput !== 'function') {
      return;
    }
    const jobId = activeJobId;
    const batch = pendingInputEvents.splice(0, 50);
    inFlightPost = true;
    try {
      await deps.onSendInput(jobId, batch);
    } catch (err) {
      if (Number(err?.status) === 409) {
        inputStoppedByServer = true;
        pendingInputEvents = [];
      } else {
        logger?.debug('human-gate-modal', 'input_post_failed', {
          jobId,
          error: err?.message || String(err)
        });
      }
    } finally {
      inFlightPost = false;
      if (pendingInputEvents.length > 0 && modalOpen && !inputStoppedByServer) {
        void flushInputQueue();
      }
    }
  }

  function enqueueInput(ev, immediate = false) {
    if (!canDispatchInput()) return;
    const lastIdx = pendingInputEvents.length - 1;
    if (ev.type === 'move' && lastIdx >= 0 && pendingInputEvents[lastIdx].type === 'move') {
      pendingInputEvents[lastIdx] = ev;
    } else {
      pendingInputEvents.push(ev);
    }

    if (immediate) {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      void flushInputQueue();
    } else if (!flushTimer) {
      const delayMs = activeTransport === 'ws' ? 16 : 25;
      flushTimer = setTimeout(() => {
        flushTimer = null;
        void flushInputQueue();
      }, delayMs);
    }
  }

  function bindCanvasListeners() {
    if (listenersBound) return;
    const canvas = getEl('dr-human-canvas');
    if (!canvas) return;
    listenersBound = true;

    canvas.addEventListener('pointerdown', (ev) => {
      if (!modalOpen) return;
      ev.preventDefault?.();
      canvas.focus?.();
      isPointerDown = true;
      if (typeof canvas.setPointerCapture === 'function' && ev.pointerId !== undefined) {
        try {
          canvas.setPointerCapture(ev.pointerId);
          activePointerId = ev.pointerId;
        } catch (err) {
          logger?.debug('human-gate-modal', 'pointer_capture_failed', { error: err?.message || String(err) });
        }
      }
      const pt = mapPointerToLogical(ev);
      lastMoveSent = { x: pt.x, y: pt.y, atMs: nowMsFn() };
      enqueueInput({
        type: 'down',
        x: pt.x,
        y: pt.y,
        button: mapMouseButton(ev.button),
        clickCount: 1
      }, true);
    });

    canvas.addEventListener('pointermove', (ev) => {
      if (!modalOpen) return;
      const pt = mapPointerToLogical(ev);
      const nowMs = nowMsFn();
      const isDragging = isPointerDown || activePointerId !== null || (Number(ev.buttons) || 0) > 0;
      if (!shouldEmitPointerMove({
        x: pt.x,
        y: pt.y,
        nowMs,
        isDragging,
        rttMs: latestRttMs,
        lastSent: lastMoveSent
      })) {
        return;
      }
      lastMoveSent = { x: pt.x, y: pt.y, atMs: nowMs };
      enqueueInput({ type: 'move', x: pt.x, y: pt.y }, false);
    });

    const handlePointerUp = (ev) => {
      if (!modalOpen) return;
      isPointerDown = false;
      if (activePointerId !== null && typeof canvas.releasePointerCapture === 'function') {
        try {
          canvas.releasePointerCapture(activePointerId);
        } catch (err) {
          logger?.debug('human-gate-modal', 'pointer_release_failed', { error: err?.message || String(err) });
        }
        activePointerId = null;
      }
      const pt = mapPointerToLogical(ev);
      lastMoveSent = { x: pt.x, y: pt.y, atMs: nowMsFn() };
      enqueueInput({
        type: 'up',
        x: pt.x,
        y: pt.y,
        button: mapMouseButton(ev.button),
        clickCount: 1
      }, true);
    };
    canvas.addEventListener('pointerup', handlePointerUp);
    canvas.addEventListener('pointercancel', handlePointerUp);

    canvas.addEventListener('contextmenu', (ev) => {
      if (modalOpen) ev.preventDefault?.();
    });

    canvas.addEventListener('wheel', (ev) => {
      if (!modalOpen) return;
      ev.preventDefault?.();
      const pt = mapPointerToLogical(ev);
      enqueueInput({
        type: 'wheel',
        x: pt.x,
        y: pt.y,
        deltaX: Math.round(Number(ev.deltaX) || 0),
        deltaY: Math.round(Number(ev.deltaY) || 0)
      }, false);
    }, { passive: false });

    canvas.addEventListener('keydown', (ev) => {
      if (!modalOpen) return;
      const key = typeof ev.key === 'string' ? ev.key : '';
      if ((ev.ctrlKey || ev.metaKey) && key.toLowerCase() === 'v') {
        return;
      }
      ev.preventDefault?.();
      ev.stopPropagation?.();
      if (!key || key === 'Unidentified' || key === 'Process' || key === 'Dead') return;
      if (key.length === 1 && key.charCodeAt(0) > 127 && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        enqueueInput({ type: 'insertText', text: key }, true);
        return;
      }
      enqueueInput({ type: 'keydown', key }, true);
    });

    canvas.addEventListener('keyup', (ev) => {
      if (!modalOpen) return;
      const key = typeof ev.key === 'string' ? ev.key : '';
      if ((ev.ctrlKey || ev.metaKey) && key.toLowerCase() === 'v') {
        return;
      }
      if (key.length === 1 && key.charCodeAt(0) > 127 && !ev.ctrlKey && !ev.metaKey && !ev.altKey) {
        return;
      }
      ev.preventDefault?.();
      ev.stopPropagation?.();
      if (!key || key === 'Unidentified' || key === 'Process' || key === 'Dead') return;
      enqueueInput({ type: 'keyup', key }, true);
    });

    canvas.addEventListener('paste', (ev) => {
      if (!modalOpen) return;
      ev.preventDefault?.();
      const text = String(ev.clipboardData?.getData?.('text/plain') || '').slice(0, 500);
      if (text) {
        enqueueInput({ type: 'insertText', text }, true);
      }
    });
  }

  function disconnectStream() {
    if (streamHandle) {
      try {
        streamHandle.close();
      } catch (err) {
        logger?.debug('human-gate-modal', 'stream_close_failed', { error: err?.message || String(err) });
      }
      streamHandle = null;
    }
  }

  function syncPauseHeader(pauseInfo) {
    const titleEl = getEl('dr-human-modal-title');
    const reasonEl = getEl('dr-human-modal-reason');
    const escLocalBtn = getEl('dr-btn-human-open-local');
    if (titleEl && pauseInfo) {
      const phaseLbl = pauseInfo.phase === 'pass2'
        ? 'Pass 2 מודעה'
        : (pauseInfo.phase === 'resolving_locations' ? 'זיהוי שכונות' : 'Pass 1 חיפוש');
      titleEl.textContent = `אימות ידני נדרש (${phaseLbl})`;
    }
    if (reasonEl && pauseInfo) {
      const attemptsNote = pauseInfo.revalidationAttempts > 0
        ? ` (ניסיון אימות #${pauseInfo.revalidationAttempts} עדיין זיהה חסימה — השלם אימות ולחץ שוב)`
        : '';
      reasonEl.textContent = `${pauseInfo.reasonHe || 'נדרש אימות ידני.'}${attemptsNote}`;
    }
    if (escLocalBtn) {
      escLocalBtn.classList.toggle('hidden', !pauseInfo?.canEscalateLocalChrome);
    }
    if (pauseInfo?.viewport?.width > 0 && pauseInfo?.viewport?.height > 0) {
      logicalWidth = Math.round(Number(pauseInfo.viewport.width));
      logicalHeight = Math.round(Number(pauseInfo.viewport.height));
      updateCanvasAspect();
    }
    updateUrlState(pauseInfo?.url || '', Boolean(pauseInfo?.isYad2Ready));
  }

  function connectStream(jobId) {
    if (!jobId || typeof deps.onSubscribeViewport !== 'function') return;
    disconnectStream();
    activeTransport = '';
    latestRttMs = 0;
    latestQuality = null;
    setStreamPill('connecting', 'מתחבר לשידור חי...');
    streamHandle = deps.onSubscribeViewport(jobId, {
      onMeta: (meta) => {
        if (!modalOpen || activeJobId !== jobId) return;
        if (Number(meta?.width) > 0 && Number(meta?.height) > 0) {
          logicalWidth = Math.round(Number(meta.width));
          logicalHeight = Math.round(Number(meta.height));
          updateCanvasAspect();
        }
        if (meta?.transport === 'ws' || meta?.transport === 'sse') {
          activeTransport = meta.transport;
        }
        if (Number(meta?.quality) > 0) {
          latestQuality = Math.round(Number(meta.quality));
        }
        updateUrlState(meta?.url || '', Boolean(meta?.isYad2Ready));
        refreshLivePill();
      },
      onStats: (stats) => {
        if (!modalOpen || activeJobId !== jobId || !stats) return;
        if (Number.isFinite(Number(stats.emaRttMs)) && Number(stats.emaRttMs) >= 0) {
          latestRttMs = Math.round(Number(stats.emaRttMs));
        } else if (Number.isFinite(Number(stats.rttMs)) && Number(stats.rttMs) >= 0) {
          latestRttMs = Math.round(Number(stats.rttMs));
        }
        if (Number(stats.quality) > 0) {
          latestQuality = Math.round(Number(stats.quality));
        }
        refreshLivePill();
      },
      onFrame: (frame) => {
        if (!modalOpen || activeJobId !== jobId) {
          ackFrame(frame);
          return;
        }
        if (!frame || (!frame.data && !frame.jpegBytes)) {
          ackFrame(frame);
          return;
        }
        if (frame.isBinary && !activeTransport) {
          activeTransport = 'ws';
        }
        if (pendingFrameData && pendingFrameData !== frame) {
          ackFrame(pendingFrameData);
        }
        pendingFrameData = frame;
        scheduleDraw();
      },
      onUrl: (ev) => {
        if (!modalOpen || activeJobId !== jobId) return;
        updateUrlState(ev?.url || '', Boolean(ev?.isYad2Ready));
      },
      onClosed: () => {
        if (activeJobId === jobId) {
          streamHandle = null;
          setStreamPill('connecting', 'השידור נסגר');
        }
      },
      onError: () => {
        if (modalOpen && activeJobId === jobId) {
          setStreamPill('error', 'מנסה להתחבר מחדש...');
        }
      }
    });
  }

  function updatePauseInfo(jobId, pauseInfo) {
    if (jobId) activeJobId = jobId;
    activePauseInfo = pauseInfo || null;
    if (pauseInfo) {
      syncPauseHeader(pauseInfo);
    }
  }

  function open(jobId, pauseInfo) {
    bindCanvasListeners();
    const isSameJob = Boolean(jobId && activeJobId === jobId);
    const wasOpen = modalOpen;
    activeJobId = jobId || activeJobId;
    activePauseInfo = pauseInfo || activePauseInfo;
    inputStoppedByServer = false;
    modalOpen = true;

    syncPauseHeader(activePauseInfo);

    const modal = getEl('dr-human-gate-modal');
    if (modal) modal.classList.remove('hidden');

    if (!wasOpen || !isSameJob || !streamHandle) {
      hasFirstFrame = false;
      const overlay = getEl('dr-human-canvas-overlay');
      if (overlay) overlay.classList.remove('hidden');
      connectStream(activeJobId);
    }
  }

  function minimize() {
    modalOpen = false;
    disconnectStream();
    cancelPendingDraw();
    clearInputQueue();
    activePointerId = null;
    isPointerDown = false;
    lastMoveSent = null;
    const modal = getEl('dr-human-gate-modal');
    if (modal) modal.classList.add('hidden');
  }

  function close() {
    modalOpen = false;
    disconnectStream();
    cancelPendingDraw();
    clearInputQueue();
    activePointerId = null;
    isPointerDown = false;
    lastMoveSent = null;
    activeJobId = null;
    activePauseInfo = null;
    hasFirstFrame = false;
    inputStoppedByServer = false;
    activeTransport = '';
    latestRttMs = 0;
    latestQuality = null;
    const overlay = getEl('dr-human-canvas-overlay');
    if (overlay) overlay.classList.remove('hidden');
    const modal = getEl('dr-human-gate-modal');
    if (modal) modal.classList.add('hidden');
  }

  async function reload() {
    if (!activeJobId || typeof deps.onReloadViewport !== 'function') return null;
    setStreamPill('connecting', 'מרענן עמוד...');
    return deps.onReloadViewport(activeJobId);
  }

  function isCanvasFocused() {
    const canvas = getEl('dr-human-canvas');
    return Boolean(modalOpen && canvas && doc?.activeElement === canvas);
  }

  function destroy() {
    close();
  }

  return {
    init: bindCanvasListeners,
    open,
    updatePauseInfo,
    minimize,
    close,
    reload,
    isOpen: () => modalOpen,
    isCanvasFocused,
    destroy,
    getState: () => ({
      activeJobId,
      modalOpen,
      hasFirstFrame,
      logicalWidth,
      logicalHeight,
      activeTransport,
      latestRttMs,
      latestQuality,
      activePauseInfo
    })
  };
}

export default createHumanGateModal;
