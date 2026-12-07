/**
 * src/client/human-gate-modal.js
 * In-App Interactive Browser Modal for Yad2 Human Gate Resolution.
 * Renders streamed JPEG frames onto `<canvas id="dr-human-canvas">` and relays
 * normalized pointer/wheel/keyboard/paste events back via ordered POST batches.
 */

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

  let activeJobId = null;
  let activePauseInfo = null;
  let modalOpen = false;
  let listenersBound = false;
  /** @type {{ close: () => void } | null} */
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
  let inputStoppedByServer = false;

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
    setStreamPill('live', `שידור חי פעיל (${logicalWidth}x${logicalHeight})`);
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

  function cancelPendingDraw() {
    pendingFrameData = null;
    if (rafHandle !== null) {
      if (rafIsTimeout) {
        clearTimeout(rafHandle);
      } else if (typeof win?.cancelAnimationFrame === 'function') {
        win.cancelAnimationFrame(rafHandle);
      }
      rafHandle = null;
    }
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
    const ImgCtor = win?.Image || globalThis.Image;
    if (!canvas || !ctx || typeof ImgCtor !== 'function') {
      markFirstFrame();
      return;
    }

    decodeInProgress = true;
    const img = new ImgCtor();
    img.onload = () => {
      decodeInProgress = false;
      if (!modalOpen) return;
      const nw = Number(img.naturalWidth) || logicalWidth;
      const nh = Number(img.naturalHeight) || logicalHeight;
      if (nw > 0 && nh > 0 && (canvas.width !== nw || canvas.height !== nh)) {
        canvas.width = nw;
        canvas.height = nh;
      }
      ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
      markFirstFrame();
      if (pendingFrameData) scheduleDraw();
    };
    img.onerror = () => {
      decodeInProgress = false;
      if (pendingFrameData && modalOpen) scheduleDraw();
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

  async function flushInputQueue() {
    if (
      inFlightPost ||
      pendingInputEvents.length === 0 ||
      !activeJobId ||
      inputStoppedByServer ||
      typeof deps.onSendInput !== 'function'
    ) {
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
    if (!modalOpen || !activeJobId || inputStoppedByServer || typeof deps.onSendInput !== 'function') return;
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
      flushTimer = setTimeout(() => {
        flushTimer = null;
        void flushInputQueue();
      }, 20);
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
      if (typeof canvas.setPointerCapture === 'function' && ev.pointerId !== undefined) {
        try {
          canvas.setPointerCapture(ev.pointerId);
          activePointerId = ev.pointerId;
        } catch (err) {
          logger?.debug('human-gate-modal', 'pointer_capture_failed', { error: err?.message || String(err) });
        }
      }
      const pt = mapPointerToLogical(ev);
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
      enqueueInput({ type: 'move', x: pt.x, y: pt.y }, false);
    });

    const handlePointerUp = (ev) => {
      if (!modalOpen) return;
      if (activePointerId !== null && typeof canvas.releasePointerCapture === 'function') {
        try {
          canvas.releasePointerCapture(activePointerId);
        } catch (err) {
          logger?.debug('human-gate-modal', 'pointer_release_failed', { error: err?.message || String(err) });
        }
        activePointerId = null;
      }
      const pt = mapPointerToLogical(ev);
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
    setStreamPill('connecting', 'מתחבר לשידור חי...');
    streamHandle = deps.onSubscribeViewport(jobId, {
      onMeta: (meta) => {
        if (!modalOpen || activeJobId !== jobId) return;
        if (Number(meta?.width) > 0 && Number(meta?.height) > 0) {
          logicalWidth = Math.round(Number(meta.width));
          logicalHeight = Math.round(Number(meta.height));
          updateCanvasAspect();
        }
        updateUrlState(meta?.url || '', Boolean(meta?.isYad2Ready));
        if (hasFirstFrame) {
          setStreamPill('live', `שידור חי פעיל (${logicalWidth}x${logicalHeight})`);
        }
      },
      onFrame: (frame) => {
        if (!modalOpen || activeJobId !== jobId || !frame?.data) return;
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
    const modal = getEl('dr-human-gate-modal');
    if (modal) modal.classList.add('hidden');
  }

  function close() {
    modalOpen = false;
    disconnectStream();
    cancelPendingDraw();
    clearInputQueue();
    activePointerId = null;
    activeJobId = null;
    activePauseInfo = null;
    hasFirstFrame = false;
    inputStoppedByServer = false;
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
      activePauseInfo
    })
  };
}

export default createHumanGateModal;
