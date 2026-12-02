/**
 * src/client/workspaces/debug-ui.js
 * Hidden-by-default Quant Terminal Debug Drawer (Ctrl+Shift+D or ?debug=1).
 * Pure ES Module without inline event handlers or localStorage assumptions.
 */

const LEVEL_RANK = { debug: 0, info: 1, warn: 2, error: 3 };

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
 * @param {object} [deps]
 */
export function createDebugUI(deps = {}) {
  const appLogger = deps.appLogger;
  const appStore = deps.appStore;
  const overApi = deps.overApi;
  const doc = deps.document || globalThis.document;
  const win = deps.window || globalThis;

  /** @type {any} */
  const uiState = {
    open: false,
    levelFilter: 'all',
    moduleFilter: 'all',
    searchQuery: '',
    serverLogs: [],
    unsubscribe: null
  };

  /**
   * @param {string} id
   * @returns {any}
   */
  function getEl(id) {
    return doc ? doc.getElementById(id) : null;
  }

  function log(level, event, meta) {
    if (appLogger && typeof appLogger.log === 'function') {
      appLogger.log(level, 'debug-ui', event, meta);
    }
  }

  function updateHeaderPill() {
    if (!appLogger) return;
    const stats = appLogger.getStats();
    const isDebug = appLogger.isDebugMode();
    const btn = getEl('btn-debug-drawer');

    const dot = getEl('dbg-hdr-mode-dot');
    if (dot) {
      dot.className = isDebug
        ? 'w-1.5 h-1.5 rounded-full bg-emerald-400'
        : ((stats.errors || 0) > 0 ? 'w-1.5 h-1.5 rounded-full bg-rose-400' : 'w-1.5 h-1.5 rounded-full bg-slate-600');
    }

    const badge = getEl('dbg-hdr-error-badge');
    if (badge) {
      const errCount = stats.errors || 0;
      badge.textContent = String(errCount);
      badge.classList.toggle('hidden', errCount === 0);
    }

    if (btn) {
      btn.classList.toggle('border-indigo-500/60', uiState.open);
      btn.classList.toggle('border-rose-500/45', !uiState.open && (stats.errors || 0) > 0);
    }

    const modeBtn = getEl('dbg-btn-mode');
    if (modeBtn) {
      modeBtn.textContent = `מצב: ${isDebug ? 'Debug (Verbose)' : 'Normal'}`;
      modeBtn.className = isDebug
        ? 'px-2.5 py-1 rounded-md text-[11px] font-semibold bg-indigo-500/20 border border-indigo-500/40 text-indigo-200 transition'
        : 'px-2.5 py-1 rounded-md text-[11px] font-medium bg-[#181b24] border border-[#272b38] text-slate-300 hover:text-white transition';
    }
  }

  function renderScorecardAndSync() {
    if (!appLogger) return;
    const strip = getEl('dbg-scorecard-strip');
    const syncEl = getEl('dbg-sync-health');

    if (syncEl) {
      const ch = appLogger.getCollectorHealth ? appLogger.getCollectorHealth() : null;
      if (ch && ch.status && ch.status !== 'idle') {
        const badgeCls = ch.status === 'paused_human'
          ? 'bg-amber-500/15 border-amber-500/35 text-amber-300'
          : (ch.status === 'running'
              ? 'bg-indigo-500/15 border-indigo-500/35 text-indigo-300'
              : 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300');
        const total = ch.totalStored ?? 0;
        syncEl.innerHTML = `<span class="px-2 py-0.5 rounded border ${badgeCls} text-[10.5px] tnum">סורק יד2 (${escHtml(ch.status)}) · חיפוש ${ch.searchPagesToday ?? 0} · מודעות ${ch.adPagesToday ?? 0} · מאוחסנות ${total}</span>`;
      } else {
        const total = ch?.totalStored ?? 0;
        syncEl.innerHTML = total > 0
          ? `<span class="text-[10.5px] text-slate-400 tnum">סורק יד2 מוכן · ${total} מודעות ב-SQLite</span>`
          : '<span class="text-[10.5px] text-slate-500">סורק יד2 מוכן (ממתין להרצה ידנית)</span>';
      }
    }

    if (strip) {
      const latest = appLogger.getLatestRun();
      const sc = latest ? (latest.scorecard || latest) : null;
      if (!sc || !sc.runId) {
        strip.innerHTML = '<span class="text-[11px] text-slate-500">טרם הורצה צינורית אימות בסשן זה.</span>';
      } else {
        strip.innerHTML = `
          <span class="text-[11px] font-semibold text-indigo-300">ריצה אחרונה (${escHtml(sc.runId)}):</span>
          <span class="text-[11px] text-slate-300 tnum">מאומתות ${sc.verified ?? 0}/${sc.total ?? 0}</span>
          <span class="text-[11px] text-emerald-300 tnum">GIS: ${sc.gisInside ?? 0}</span>
          <span class="text-[11px] text-slate-300 tnum">Cache: ${sc.cacheHitRate ?? 0}%</span>
          <span class="text-[11px] ${(sc.apiErrors || 0) > 0 ? 'text-rose-400 font-semibold' : 'text-slate-400'} tnum">שגיאות API: ${sc.apiErrors ?? 0}</span>
          <span class="text-[11px] text-slate-400 tnum">זמן: ${sc.elapsedMs ?? 0}ms</span>
        `;
      }
    }
  }

  function getCombinedLogs() {
    const clientLogs = appLogger ? appLogger.getLogs() : [];
    const srvLogs = Array.isArray(uiState.serverLogs) ? uiState.serverLogs : [];
    const seen = new Set();
    const combined = [];
    for (const entry of clientLogs.concat(srvLogs)) {
      if (!entry || typeof entry !== 'object') continue;
      const key = `${entry.ts || ''}|${entry.level || ''}|${entry.module || ''}|${entry.event || ''}|${entry.runId || ''}`;
      if (seen.has(key)) continue;
      seen.add(key);
      combined.push(entry);
    }
    combined.sort((a, b) => {
      const aTs = String(a.ts || '');
      const bTs = String(b.ts || '');
      return aTs < bTs ? -1 : aTs > bTs ? 1 : 0;
    });
    return combined;
  }

  async function refreshServerLogs() {
    if (typeof deps.onFetchServerLogs !== 'function') return [];
    try {
      const res = await deps.onFetchServerLogs({ limit: 150 });
      const rows = Array.isArray(res) ? res : (Array.isArray(res?.entries) ? res.entries : (Array.isArray(res?.logs) ? res.logs : []));
      uiState.serverLogs = rows.filter((entry) => entry && typeof entry === 'object');
      renderDrawer();
      return uiState.serverLogs;
    } catch (err) {
      if (appLogger && typeof appLogger.warn === 'function') {
        appLogger.warn('debug-ui', 'refresh_server_logs_failed', { error: err?.message || String(err) });
      }
      return uiState.serverLogs;
    }
  }

  function renderDrawer() {
    updateHeaderPill();
    renderScorecardAndSync();
    if (!appLogger) return;

    const logs = getCombinedLogs();
    const countEl = getEl('dbg-log-count');
    if (countEl) countEl.textContent = `${logs.length} אירועים`;

    const modSel = getEl('dbg-filter-module');
    if (modSel) {
      const modules = Array.from(new Set(logs.map((l) => l.module).filter(Boolean))).sort();
      const prev = modSel.value || 'all';
      modSel.innerHTML = '<option value="all">כל המודולים</option>'
        + modules.map((m) => `<option value="${escHtml(m)}">${escHtml(m)}</option>`).join('');
      modSel.value = modules.includes(prev) ? prev : 'all';
      uiState.moduleFilter = modSel.value;
    }

    const minRank = uiState.levelFilter === 'all' ? 0 : (LEVEL_RANK[uiState.levelFilter] ?? 0);
    const q = (uiState.searchQuery || '').toLowerCase();

    const filtered = logs
      .filter((l) => (LEVEL_RANK[l.level] ?? 1) >= minRank)
      .filter((l) => uiState.moduleFilter === 'all' || l.module === uiState.moduleFilter)
      .filter((l) => {
        if (!q) return true;
        return String(l.event || '').toLowerCase().includes(q)
          || String(l.module || '').toLowerCase().includes(q)
          || JSON.stringify(l.meta || {}).toLowerCase().includes(q);
      })
      .slice(-150)
      .reverse();

    const tbody = getEl('dbg-log-body');
    if (!tbody) return;
    tbody.innerHTML = filtered.map((entry) => {
      const cls = entry.level === 'error'
        ? 'text-rose-400 font-semibold'
        : (entry.level === 'warn' ? 'text-amber-300' : (entry.level === 'debug' ? 'text-slate-500' : 'text-emerald-300'));
      const time = String(entry.ts || '').slice(11, 19);
      const metaStr = entry.meta ? JSON.stringify(entry.meta) : '';
      return `
        <tr class="border-b border-[#191c25] hover:bg-white/[0.02] text-[11px] tnum">
          <td class="py-1 px-2 text-slate-500">${escHtml(time)}</td>
          <td class="py-1 px-2 ${cls}">${escHtml(entry.level)}</td>
          <td class="py-1 px-2 text-slate-300">${escHtml(entry.module)}</td>
          <td class="py-1 px-2 text-white font-medium">${escHtml(entry.event)}</td>
          <td class="py-1 px-2 text-slate-400 font-mono text-[10px] max-w-md truncate">${escHtml(metaStr)}</td>
        </tr>
      `;
    }).join('');
  }

  function toggleDrawer(forceOpen) {
    const panel = getEl('debug-drawer-panel');
    if (!panel) return;
    const nextOpen = forceOpen !== undefined ? Boolean(forceOpen) : !uiState.open;
    uiState.open = nextOpen;
    panel.classList.toggle('hidden', !nextOpen);
    if (nextOpen) {
      renderDrawer();
      if (typeof deps.onFetchServerLogs === 'function') {
        void refreshServerLogs();
      }
    } else updateHeaderPill();
  }

  function toggleDebugMode() {
    if (!appLogger) return;
    appLogger.setDebugMode(!appLogger.isDebugMode());
    renderDrawer();
  }

  function collectAppStateSnapshot() {
    return {
      simulator: appStore ? appStore.getState() : null,
      market: deps.getMarketState ? deps.getMarketState() : null,
      ranker: deps.getRankerState ? deps.getRankerState() : null,
      complexes: deps.getComplexesState ? deps.getComplexesState() : null
    };
  }

  function exportDebugBundle() {
    if (!appLogger) return null;
    const bundle = appLogger.buildDebugBundle({ stateSnapshot: collectAppStateSnapshot() });
    if (doc && win.Blob && win.URL?.createObjectURL) {
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
      const url = win.URL.createObjectURL(blob);
      const a = doc.createElement('a');
      a.href = url;
      a.download = `re-simulator-debug-${new Date().toISOString().slice(0, 19).replace(/[:T]/g, '-')}.json`;
      doc.body.appendChild(a);
      a.click();
      doc.body.removeChild(a);
      win.URL.revokeObjectURL(url);
    }
    return bundle;
  }

  function clearLogs() {
    uiState.serverLogs = [];
    if (!appLogger) {
      renderDrawer();
      return;
    }
    appLogger.clearLogs();
    renderDrawer();
  }

  async function clearAllCaches() {
    if (overApi && typeof overApi.clearCache === 'function') {
      overApi.clearCache();
    }
    if (typeof deps.onClearCaches === 'function') {
      await deps.onClearCaches();
    }
    log('info', 'debug_caches_cleared', {});
    if (typeof deps.showSimToast === 'function') {
      deps.showSimToast('ה-Cache של over.org.il ושל אימות חלקות נוקה.');
    }
    renderDrawer();
  }

  function init() {
    const levelSel = getEl('dbg-filter-level');
    if (levelSel) {
      levelSel.addEventListener('change', () => {
        uiState.levelFilter = levelSel.value || 'all';
        renderDrawer();
      });
    }
    const modSel = getEl('dbg-filter-module');
    if (modSel) {
      modSel.addEventListener('change', () => {
        uiState.moduleFilter = modSel.value || 'all';
        renderDrawer();
      });
    }
    const searchInp = getEl('dbg-filter-search');
    if (searchInp) {
      searchInp.addEventListener('input', () => {
        uiState.searchQuery = searchInp.value || '';
        renderDrawer();
      });
    }

    if (doc && typeof doc.addEventListener === 'function') {
      doc.addEventListener('keydown', (e) => {
        if ((e.ctrlKey || e.metaKey) && e.shiftKey && String(e.key).toLowerCase() === 'd') {
          e.preventDefault();
          toggleDrawer();
        }
      });
    }

    if (appLogger && typeof appLogger.subscribe === 'function') {
      uiState.unsubscribe = appLogger.subscribe(() => {
        updateHeaderPill();
        if (uiState.open) renderDrawer();
      });
    }

    updateHeaderPill();
    if (win.location?.search?.includes('debug=1')) {
      if (appLogger) appLogger.setDebugMode(true);
      toggleDrawer(true);
    }
  }

  return {
    init,
    toggleDrawer,
    toggleDebugMode,
    updateHeaderPill,
    renderDrawer,
    refreshServerLogs,
    collectAppStateSnapshot,
    exportDebugBundle,
    clearLogs,
    clearAllCaches
  };
}

export default createDebugUI;
