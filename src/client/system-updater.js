/**
 * src/client/system-updater.js
 * Polls `/api/health` for new local Git commits (`updateAvailable`) or out-of-band server restarts,
 * surfaces a non-intrusive header Hot Restart pill (`#hot-restart-pill`), handles active-job confirmation,
 * triggers `POST /api/system/restart`, waits for the new `bootId`, and reloads the browser tab.
 */

import { setButtonBusy } from './status-progress.js';

/**
 * @param {object} [options]
 */
export function createSystemUpdater(options = {}) {
  const opts = options || {};
  const apiClient = opts.apiClient || null;
  const doc = opts.document || (typeof document !== 'undefined' ? document : null);
  const win = opts.window || (typeof window !== 'undefined' ? window : null);
  const logger = opts.logger || null;
  const showToast = typeof opts.showToast === 'function' ? opts.showToast : null;
  const flushStateSave = typeof opts.flushStateSave === 'function' ? opts.flushStateSave : null;
  const pollIntervalMs = opts.pollIntervalMs !== undefined ? Number(opts.pollIntervalMs) : 15000;
  const restartPollMs = Math.max(5, Number(opts.restartPollMs) || 350);
  const restartTimeoutMs = Math.max(200, Number(opts.restartTimeoutMs) || 30000);
  const reloadFn = typeof opts.reloadPage === 'function'
    ? opts.reloadPage
    : () => {
        if (win?.location && typeof win.location.reload === 'function') {
          win.location.reload();
        }
      };

  /** @type {string | null} */
  let initialBootId = null;
  /** @type {any} */
  let latestHealth = null;
  /** @type {string | null} */
  let dismissedKey = null;
  let isRestarting = false;
  let destroyed = false;
  /** @type {ReturnType<typeof setInterval> | null} */
  let pollTimer = null;

  function getEls() {
    if (!doc) return { pill: null, label: null, btn: null, dismissBtn: null };
    return {
      pill: doc.getElementById('hot-restart-pill'),
      label: doc.getElementById('hot-restart-label'),
      btn: /** @type {HTMLButtonElement | null} */ (doc.getElementById('btn-hot-restart')),
      dismissBtn: doc.getElementById('btn-hot-restart-dismiss')
    };
  }

  /**
   * @param {any} health
   */
  function resolveUpdateState(health) {
    if (!health || typeof health !== 'object') {
      return { commitChanged: false, bootChanged: false, updateKey: null };
    }
    const commitChanged = Boolean(health.updateAvailable);
    const bootChanged = Boolean(
      initialBootId &&
      health.bootId &&
      health.bootId !== initialBootId &&
      !commitChanged
    );
    const updateKey = commitChanged
      ? (health.git?.headCommit || 'update')
      : (bootChanged ? `boot:${health.bootId}` : null);
    return { commitChanged, bootChanged, updateKey };
  }

  /**
   * @param {any} health
   */
  function renderFromHealth(health) {
    if (!health || isRestarting || destroyed) return;
    if (!initialBootId && health.bootId) {
      initialBootId = health.bootId;
    }

    const { pill, label, btn, dismissBtn } = getEls();
    if (!pill) return;

    const { commitChanged, bootChanged, updateKey } = resolveUpdateState(health);
    if (!updateKey || updateKey === dismissedKey || (!commitChanged && !bootChanged)) {
      pill.classList.add('hidden');
      pill.classList.remove('flex');
      return;
    }

    pill.classList.remove('hidden');
    pill.classList.add('flex');
    if (dismissBtn) dismissBtn.classList.remove('hidden');

    const shortSha = health.git?.headShortCommit || '';
    const subject = health.git?.headSubject || '';
    if (label) {
      label.textContent = commitChanged
        ? (shortSha ? `קומיט חדש (${shortSha})` : 'קומיט חדש זמין')
        : (shortSha ? `השרת התעדכן (${shortSha})` : 'השרת התעדכן');
    }

    const titleParts = [];
    if (shortSha || subject) {
      titleParts.push([shortSha, subject].filter(Boolean).join(': '));
    }
    if (health.activeJobs?.any) {
      titleParts.push('משימה פעילה ברקע');
    }
    pill.title = titleParts.join(' · ');

    if (btn) {
      const idleLabel = commitChanged ? 'הפעל מחדש' : 'טען מחדש';
      btn.textContent = idleLabel;
      btn.dataset.idleLabel = idleLabel;
    }
  }

  async function checkNow() {
    if (!apiClient || typeof apiClient.getHealth !== 'function' || isRestarting || destroyed) {
      return null;
    }
    try {
      const health = await apiClient.getHealth();
      if (destroyed) return null;
      latestHealth = health;
      renderFromHealth(health);
      return health;
    } catch (err) {
      logger?.log('debug', 'system-updater', 'health_poll_failed', { error: err?.message || String(err) });
      return null;
    }
  }

  function dismissCurrentUpdate() {
    const { updateKey } = resolveUpdateState(latestHealth);
    if (updateKey) {
      dismissedKey = updateKey;
    }
    const { pill } = getEls();
    if (pill) {
      pill.classList.add('hidden');
      pill.classList.remove('flex');
    }
  }

  /**
   * @param {number} ms
   */
  function sleep(ms) {
    return new Promise((resolve) => {
      const t = setTimeout(resolve, ms);
      t.unref?.();
    });
  }

  async function triggerHotRestart() {
    if (!apiClient || isRestarting || destroyed) return false;

    await flushStateSave?.();
    if (destroyed) return false;

    const { bootChanged } = resolveUpdateState(latestHealth);
    if (bootChanged) {
      reloadFn();
      return true;
    }

    if (typeof apiClient.restartServer !== 'function') return false;

    const { label, btn, dismissBtn } = getEls();
    isRestarting = true;
    setButtonBusy(btn, true, 'מפעיל מחדש...');
    if (dismissBtn) dismissBtn.classList.add('hidden');
    if (label) label.textContent = 'מפעיל שרת מחדש...';

    try {
      let restartResp;
      try {
        restartResp = await apiClient.restartServer({ force: false });
      } catch (err) {
        if (err && (err.status === 409 || err.code === 'ACTIVE_JOBS_RUNNING')) {
          const confirmed = typeof win?.confirm === 'function'
            ? win.confirm('קיימת משימה פעילה ברקע (סורק יד2 / אימות GIS / ניתוח agy). להפסיק אותה ולהפעיל מחדש כעת?')
            : false;
          if (!confirmed) {
            isRestarting = false;
            setButtonBusy(btn, false);
            if (dismissBtn) dismissBtn.classList.remove('hidden');
            renderFromHealth(latestHealth);
            return false;
          }
          restartResp = await apiClient.restartServer({ force: true });
        } else {
          throw err;
        }
      }

      if (destroyed) return false;
      const prevBootId = restartResp?.previousBootId || initialBootId;
      if (label) label.textContent = 'בונה ומפעיל מחדש...';

      const startedWaitAt = Date.now();
      while (!destroyed && Date.now() - startedWaitAt < restartTimeoutMs) {
        await sleep(restartPollMs);
        if (destroyed) return false;
        try {
          const h = await apiClient.getHealth();
          if (
            h &&
            h.ok &&
            !h.restarting &&
            ((prevBootId && h.bootId && h.bootId !== prevBootId) || (!prevBootId && !h.updateAvailable))
          ) {
            if (label) label.textContent = 'טוען מחדש...';
            logger?.log('info', 'system-updater', 'hot_restart_succeeded', {
              newBootId: h.bootId || null,
              commit: h.git?.bootShortCommit || null
            });
            reloadFn();
            return true;
          }
        } catch (pollErr) {
          logger?.log('debug', 'system-updater', 'restart_wait_poll_error', {
            error: pollErr?.message || String(pollErr)
          });
        }
      }

      throw new Error('השרת לא חזר לזמינות בזמן שהוקצב. בדוק את מסוף השרת.');
    } catch (err) {
      isRestarting = false;
      if (!destroyed) {
        setButtonBusy(btn, false);
        if (dismissBtn) dismissBtn.classList.remove('hidden');
        renderFromHealth(latestHealth);
        logger?.log('warn', 'system-updater', 'hot_restart_failed', { error: err?.message || String(err) });
        showToast?.(err?.message || 'הפעלה מחדש נכשלה');
      }
      return false;
    }
  }

  const onFocus = () => {
    void checkNow();
  };
  const onVisibilityChange = () => {
    if (doc?.visibilityState === 'visible') {
      void checkNow();
    }
  };

  if (apiClient && typeof apiClient.getHealth === 'function') {
    if (pollIntervalMs > 0) {
      pollTimer = setInterval(() => {
        if (doc?.visibilityState === 'hidden') return;
        void checkNow();
      }, pollIntervalMs);
      pollTimer.unref?.();
    }
    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('focus', onFocus);
    }
    if (doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('visibilitychange', onVisibilityChange);
    }
  }

  function destroy() {
    destroyed = true;
    if (pollTimer) {
      clearInterval(pollTimer);
      pollTimer = null;
    }
    if (win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('focus', onFocus);
    }
    if (doc && typeof doc.removeEventListener === 'function') {
      doc.removeEventListener('visibilitychange', onVisibilityChange);
    }
  }

  return {
    checkNow,
    dismissCurrentUpdate,
    triggerHotRestart,
    getState: () => ({
      initialBootId,
      latestHealth,
      dismissedKey,
      isRestarting
    }),
    destroy
  };
}

export default createSystemUpdater;
