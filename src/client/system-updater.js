/**
 * src/client/system-updater.js
 * Polls `/api/health` for new local or remote Git commits (`updateAvailable`) or out-of-band server restarts,
 * supports manual `POST /api/system/check-update` (`git fetch`), surfaces a non-intrusive header Hot Restart
 * pill (`#hot-restart-pill`), handles active-job confirmation, triggers `POST /api/system/restart` (with
 * `{ pull: true }` when remote updates are pending), waits for the new `bootId`, and reloads the browser tab.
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
  const restartTimeoutMs = Math.max(200, Number(opts.restartTimeoutMs) || 90000);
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
  let isCheckingUpdates = false;
  let destroyed = false;
  /** @type {ReturnType<typeof setInterval> | null} */
  let pollTimer = null;

  function getEls() {
    if (!doc) {
      return {
        pill: null,
        label: null,
        btn: null,
        dismissBtn: null,
        checkBtn: null,
        checkIcon: null
      };
    }
    return {
      pill: doc.getElementById('hot-restart-pill'),
      label: doc.getElementById('hot-restart-label'),
      btn: /** @type {HTMLButtonElement | null} */ (doc.getElementById('btn-hot-restart')),
      dismissBtn: doc.getElementById('btn-hot-restart-dismiss'),
      checkBtn: /** @type {HTMLButtonElement | null} */ (doc.getElementById('btn-check-updates')),
      checkIcon: doc.getElementById('icon-check-updates')
    };
  }

  /**
   * @param {any} health
   */
  function resolveUpdateState(health) {
    if (!health || typeof health !== 'object') {
      return {
        remoteChanged: false,
        localChanged: false,
        commitChanged: false,
        bootChanged: false,
        updateKey: null
      };
    }
    const remoteChanged = Boolean(health.git?.remoteUpdateAvailable);
    const localChanged = Boolean(
      health.git?.localUpdateAvailable !== undefined
        ? health.git.localUpdateAvailable
        : (health.updateAvailable && !remoteChanged)
    );
    const commitChanged = Boolean(remoteChanged || localChanged || health.updateAvailable);
    const bootChanged = Boolean(
      initialBootId &&
      health.bootId &&
      health.bootId !== initialBootId &&
      !commitChanged
    );
    let updateKey = null;
    if (remoteChanged) {
      updateKey = `remote:${health.git?.remoteCommit || 'update'}`;
    } else if (commitChanged) {
      updateKey = health.git?.headCommit || 'update';
    } else if (bootChanged) {
      updateKey = `boot:${health.bootId}`;
    }
    return { remoteChanged, localChanged, commitChanged, bootChanged, updateKey };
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

    const { remoteChanged, commitChanged, bootChanged, updateKey } = resolveUpdateState(health);
    if (!updateKey || updateKey === dismissedKey || (!commitChanged && !bootChanged)) {
      pill.classList.add('hidden');
      pill.classList.remove('flex');
      return;
    }

    pill.classList.remove('hidden');
    pill.classList.add('flex');
    if (dismissBtn) dismissBtn.classList.remove('hidden');

    const shortSha = remoteChanged
      ? (health.git?.remoteShortCommit || health.git?.headShortCommit || '')
      : (health.git?.headShortCommit || '');
    const subject = remoteChanged
      ? (health.git?.remoteSubject || health.git?.headSubject || '')
      : (health.git?.headSubject || '');
    const behindCount = Number(health.git?.behindCount) || 0;

    if (label) {
      if (remoteChanged) {
        if (behindCount > 1) {
          label.textContent = shortSha
            ? `${behindCount} עדכונים ב-Git (${shortSha})`
            : `${behindCount} עדכונים זמינים ב-Git`;
        } else {
          label.textContent = shortSha
            ? `עדכון ב-Git (${shortSha})`
            : 'עדכון זמין ב-Git';
        }
      } else if (commitChanged) {
        label.textContent = shortSha ? `קומיט חדש (${shortSha})` : 'קומיט חדש זמין';
      } else {
        label.textContent = shortSha ? `השרת התעדכן (${shortSha})` : 'השרת התעדכן';
      }
    }

    const titleParts = [];
    if (remoteChanged && health.git?.upstream) {
      titleParts.push(health.git.upstream);
    }
    if (shortSha || subject) {
      titleParts.push([shortSha, subject].filter(Boolean).join(': '));
    }
    if (health.activeJobs?.any) {
      titleParts.push('משימה פעילה ברקע');
    }
    pill.title = titleParts.join(' · ');

    if (btn) {
      const idleLabel = remoteChanged
        ? 'משוך והפעל מחדש'
        : (commitChanged ? 'הפעל מחדש' : 'טען מחדש');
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

  async function checkForUpdates() {
    if (!apiClient || isCheckingUpdates || isRestarting || destroyed) {
      return null;
    }
    if (typeof apiClient.checkForUpdates !== 'function') {
      return checkNow();
    }

    const { checkBtn, checkIcon } = getEls();
    isCheckingUpdates = true;
    if (checkBtn) {
      checkBtn.disabled = true;
      checkBtn.classList.add('opacity-60', 'cursor-wait');
    }
    if (checkIcon) {
      checkIcon.classList.add('animate-spin');
    }

    try {
      const resp = await apiClient.checkForUpdates();
      if (destroyed) return null;

      const mergedHealth = {
        ...(latestHealth || {}),
        ok: true,
        bootId: resp?.bootId || latestHealth?.bootId || initialBootId,
        git: resp?.git || latestHealth?.git || null,
        updateAvailable: Boolean(resp?.updateAvailable ?? resp?.git?.updateAvailable)
      };
      latestHealth = mergedHealth;
      if (mergedHealth.updateAvailable) {
        dismissedKey = null;
      }
      renderFromHealth(mergedHealth);

      const git = mergedHealth.git || {};
      if (git.remoteUpdateAvailable) {
        const count = Number(git.behindCount) || 1;
        const sha = git.remoteShortCommit || '';
        const msg = count > 1
          ? `נמצאו ${count} עדכונים חדשים ב-Git${sha ? ` (${sha})` : ''}`
          : `נמצא עדכון חדש ב-Git${sha ? ` (${sha})` : ''}`;
        showToast?.(msg);
      } else if (git.localUpdateAvailable || mergedHealth.updateAvailable) {
        const sha = git.headShortCommit || '';
        showToast?.(`זוהתה גרסה חדשה מקומית${sha ? ` (${sha})` : ''}`);
      } else if (resp?.skipped && resp?.reason === 'no_upstream') {
        showToast?.('לא מוגדר ענף Git מרוחק (upstream) לבדיקת עדכונים');
      } else {
        const sha = git.headShortCommit || git.bootShortCommit || '';
        showToast?.(`השרת מעודכן${sha ? ` (${sha})` : ''}`);
      }

      logger?.log('info', 'system-updater', 'manual_update_check_completed', {
        fetched: Boolean(resp?.fetched),
        updateAvailable: Boolean(mergedHealth.updateAvailable),
        remoteUpdateAvailable: Boolean(git.remoteUpdateAvailable),
        behindCount: Number(git.behindCount) || 0
      });
      return mergedHealth;
    } catch (err) {
      logger?.log('warn', 'system-updater', 'manual_update_check_failed', { error: err?.message || String(err) });
      showToast?.(err?.message || 'בדיקת עדכונים מ-Git נכשלה');
      return null;
    } finally {
      isCheckingUpdates = false;
      if (!destroyed) {
        if (checkBtn) {
          checkBtn.disabled = false;
          checkBtn.classList.remove('opacity-60', 'cursor-wait');
        }
        if (checkIcon) {
          checkIcon.classList.remove('animate-spin');
        }
      }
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

    const { remoteChanged, bootChanged } = resolveUpdateState(latestHealth);
    if (bootChanged) {
      reloadFn();
      return true;
    }

    if (typeof apiClient.restartServer !== 'function') return false;

    const shouldPull = Boolean(remoteChanged);
    const { label, btn, dismissBtn } = getEls();
    isRestarting = true;
    setButtonBusy(btn, true, shouldPull ? 'מושך ומפעיל...' : 'מפעיל מחדש...');
    if (dismissBtn) dismissBtn.classList.add('hidden');
    if (label) label.textContent = shouldPull ? 'מושך עדכונים מ-Git...' : 'מפעיל שרת מחדש...';

    try {
      let restartResp;
      const firstPayload = shouldPull ? { force: false, pull: true } : { force: false };
      try {
        restartResp = await apiClient.restartServer(firstPayload);
      } catch (err) {
        if (err && (err.status === 409 || err.code === 'ACTIVE_JOBS_RUNNING')) {
          if (err.code && err.code !== 'ACTIVE_JOBS_RUNNING') {
            throw err;
          }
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
          const forcePayload = shouldPull ? { force: true, pull: true } : { force: true };
          restartResp = await apiClient.restartServer(forcePayload);
        } else {
          throw err;
        }
      }

      if (destroyed) return false;
      const prevBootId = restartResp?.previousBootId || initialBootId;
      if (label) {
        label.textContent = restartResp?.depsChanged
          ? 'מתקין חבילות ובונה מחדש...'
          : 'בונה ומפעיל מחדש...';
      }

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
              commit: h.git?.bootShortCommit || null,
              pulled: Boolean(restartResp?.pulled)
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
    checkForUpdates,
    dismissCurrentUpdate,
    triggerHotRestart,
    getState: () => ({
      initialBootId,
      latestHealth,
      dismissedKey,
      isRestarting,
      isCheckingUpdates
    }),
    destroy
  };
}

export default createSystemUpdater;
