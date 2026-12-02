/**
 * src/client/status-progress.js
 * Reusable immediate feedback helpers for async UI operations:
 * - Instant button spinner + busy text (`setButtonBusy`)
 * - Animated status banner with live MM:SS elapsed timer, optional countdown timer,
 *   stage pill, percentage badge, and determinate / indeterminate progress bar.
 *
 * Pure client helper: zero emojis, zero empty catches, zero inline event handlers.
 */

/**
 * @param {unknown} str
 */
function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * Formats milliseconds into `MM:SS` (`tabular-nums` safe).
 * @param {number} elapsedMs
 */
export function formatElapsedClock(elapsedMs) {
  const totalSec = Math.max(0, Math.floor((Number(elapsedMs) || 0) / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

/**
 * Synchronously toggles a button into/out of a busy loading state with an inline CSS spinner.
 * @param {HTMLButtonElement | HTMLElement | null} btn
 * @param {boolean} busy
 * @param {string} [busyLabelHe]
 * @param {string} [idleLabelHe]
 */
export function setButtonBusy(btn, busy, busyLabelHe = 'מעבד...', idleLabelHe = '') {
  if (!btn) return;
  const isBusy = Boolean(busy);
  if ('disabled' in btn) {
    /** @type {HTMLButtonElement} */ (btn).disabled = isBusy;
  }
  btn.classList?.toggle('cursor-wait', isBusy);

  if (isBusy) {
    if (!btn.dataset.idleLabel) {
      btn.dataset.idleLabel = idleLabelHe || (btn.textContent || '').trim();
    }
    btn.innerHTML = `<span class="inline-flex items-center justify-center gap-1.5"><span class="ui-spinner-btn"></span><span>${escHtml(busyLabelHe)}</span></span>`;
  } else {
    const restore = idleLabelHe || btn.dataset.idleLabel || (btn.textContent || '').trim();
    btn.textContent = restore;
  }
}

/**
 * Creates a controller managing a status banner element with a live 1-second timer
 * and determinate/indeterminate progress bar.
 *
 * @param {{ getBannerEl: () => HTMLElement | null, rolePrefix?: string }} opts
 */
export function createLiveStatusBanner(opts) {
  const getBannerEl = opts?.getBannerEl;
  const rolePrefix = opts?.rolePrefix || 'ui';
  let startedAtMs = 0;
  let countdownEndMs = 0;
  let countdownTotalMs = 0;
  /** @type {ReturnType<typeof setInterval> | null} */
  let activeTimer = null;

  function stopTimer() {
    if (activeTimer) {
      clearInterval(activeTimer);
      activeTimer = null;
    }
  }

  function updateClockDom() {
    const banner = typeof getBannerEl === 'function' ? getBannerEl() : null;
    if (!banner || banner.classList.contains('hidden')) {
      stopTimer();
      return;
    }
    const clockEl = banner.querySelector(`[data-status-clock="${rolePrefix}"]`);
    if (clockEl && startedAtMs > 0) {
      clockEl.textContent = formatElapsedClock(Date.now() - startedAtMs);
    }
    if (countdownEndMs > 0) {
      const remainingMs = Math.max(0, countdownEndMs - Date.now());
      const remSec = Math.ceil(remainingMs / 1000);
      const cdEl = banner.querySelector(`[data-status-countdown="${rolePrefix}"]`);
      if (cdEl) {
        cdEl.textContent = remSec > 0 ? `נותרו ${remSec} שנ׳` : 'ממשיך...';
      }
      const barEl = /** @type {HTMLElement | null} */ (banner.querySelector(`[data-status-bar="${rolePrefix}"]`));
      if (barEl && countdownTotalMs > 0) {
        const donePct = Math.max(2, Math.min(100, Math.round(((countdownTotalMs - remainingMs) / countdownTotalMs) * 100)));
        barEl.style.width = `${donePct}%`;
      }
    }
  }

  function ensureTimer() {
    if (activeTimer) return;
    activeTimer = setInterval(updateClockDom, 1000);
    if (activeTimer && typeof /** @type {any} */ (activeTimer).unref === 'function') {
      /** @type {any} */ (activeTimer).unref();
    }
  }

  /**
   * Renders an animated loading state synchronously (<1ms) and starts elapsed timer.
   * @param {string} htmlMsg
   * @param {{ pct?: number | null, stageBadge?: string | null, subHtml?: string | null, countdownMs?: number | null, resetClock?: boolean }} [loadingOpts]
   */
  function setLoading(htmlMsg, loadingOpts = {}) {
    const banner = typeof getBannerEl === 'function' ? getBannerEl() : null;
    if (!banner) return;
    const o = loadingOpts || {};
    const now = Date.now();
    if (!startedAtMs || o.resetClock) {
      startedAtMs = now;
    }

    const hasCountdown = Number(o.countdownMs) > 0;
    if (hasCountdown) {
      countdownTotalMs = Math.max(1000, Number(o.countdownMs));
      countdownEndMs = now + countdownTotalMs;
    } else {
      countdownEndMs = 0;
      countdownTotalMs = 0;
    }

    const hasPct = o.pct !== null && o.pct !== undefined && Number.isFinite(Number(o.pct));
    const clampedPct = hasPct ? Math.max(2, Math.min(100, Math.round(Number(o.pct)))) : null;
    const initialCdSec = hasCountdown ? Math.max(1, Math.ceil(countdownTotalMs / 1000)) : 0;

    const stageBadgeHtml = o.stageBadge
      ? `<span class="px-2 py-0.5 rounded bg-indigo-500/20 border border-indigo-500/40 text-indigo-200 text-[10px] font-bold tnum">${escHtml(o.stageBadge)}</span>`
      : '';
    const pctHtml = clampedPct !== null
      ? `<span class="px-1.5 py-0.5 rounded bg-[#0a0b0f] border border-[#22252f] text-emerald-300 text-[10px] font-bold tnum">${clampedPct}%</span>`
      : '';
    const countdownHtml = hasCountdown
      ? `<span data-status-countdown="${escHtml(rolePrefix)}" class="px-1.5 py-0.5 rounded bg-indigo-500/15 border border-indigo-500/35 text-indigo-200 text-[10px] font-semibold tnum">נותרו ${initialCdSec} שנ׳</span>`
      : '';
    const clockHtml = `<span data-status-clock="${escHtml(rolePrefix)}" class="px-1.5 py-0.5 rounded bg-[#0a0b0f] border border-[#22252f] text-slate-400 text-[10px] tnum">${formatElapsedClock(now - startedAtMs)}</span>`;

    const trackHtml = (clampedPct !== null || hasCountdown)
      ? `<div class="ui-progress-track"><div data-status-bar="${escHtml(rolePrefix)}" class="ui-progress-bar" style="width: ${clampedPct !== null ? clampedPct : 4}%"></div></div>`
      : `<div class="ui-progress-track"><div class="ui-progress-indeterminate"></div></div>`;

    banner.classList.remove('hidden');
    banner.className = 'rounded-xl px-4 py-2.5 text-xs border bg-[#13151c] border-indigo-500/45 text-indigo-100 space-y-2 shadow-sm';
    banner.innerHTML = `
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="flex flex-wrap items-center gap-2 min-w-0">
          <span class="ui-spinner" aria-hidden="true"></span>
          ${stageBadgeHtml}
          <span class="font-medium leading-relaxed">${htmlMsg}</span>
        </div>
        <div class="flex items-center gap-1.5 shrink-0">
          ${countdownHtml}
          ${pctHtml}
          ${clockHtml}
        </div>
      </div>
      ${o.subHtml ? `<div class="text-[11px] text-slate-400">${o.subHtml}</div>` : ''}
      ${trackHtml}
    `;
    ensureTimer();
  }

  /**
   * Renders a terminal status (`info` | `warn` | `error`) and stops timers.
   * @param {'info'|'warn'|'error'} type
   * @param {string} htmlMsg
   */
  function setFinal(type, htmlMsg) {
    stopTimer();
    const elapsedSec = startedAtMs > 0 ? ((Date.now() - startedAtMs) / 1000) : 0;
    startedAtMs = 0;
    countdownEndMs = 0;
    countdownTotalMs = 0;

    const banner = typeof getBannerEl === 'function' ? getBannerEl() : null;
    if (!banner) return;
    banner.classList.remove('hidden');
    const styles = {
      info: 'bg-indigo-500/10 border-indigo-500/30 text-indigo-200',
      warn: 'bg-amber-500/10 border-amber-500/35 text-amber-200',
      error: 'bg-rose-500/10 border-rose-500/35 text-rose-200'
    };
    banner.className = `rounded-xl px-4 py-3 text-xs border flex flex-wrap items-center justify-between gap-2 ${styles[type] || styles.info}`;
    banner.innerHTML = elapsedSec >= 0.5
      ? `<span>${htmlMsg}</span><span class="text-[10px] text-slate-400 tnum">(${elapsedSec.toFixed(1)} שנ׳)</span>`
      : htmlMsg;
  }

  function clear() {
    stopTimer();
    startedAtMs = 0;
    countdownEndMs = 0;
    countdownTotalMs = 0;
    const banner = typeof getBannerEl === 'function' ? getBannerEl() : null;
    if (banner) banner.classList.add('hidden');
  }

  return {
    setLoading,
    setFinal,
    clear,
    destroy: () => {
      stopTimer();
      startedAtMs = 0;
      countdownEndMs = 0;
    }
  };
}
