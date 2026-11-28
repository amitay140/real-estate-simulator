/**
 * js/debug-ui.js
 * Hidden-by-default Quant Terminal Debug Drawer & Header Error Indicator.
 * Zero emojis, matte graphite palette (#0d0e12 / #13151c, 1px #22252f), tabular-nums.
 *
 * Entry points:
 *  - Subtle Header pill (#btn-debug-drawer) with red error badge ONLY when errors > 0
 *  - ?debug=1 URL query parameter (enables Debug Mode & opens drawer)
 *  - Keyboard shortcut: Ctrl+Shift+D (or Cmd+Shift+D)
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
  }
  root.DebugUI = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (globalRoot) {
  'use strict';

  const uiState = {
    open: false,
    levelFilter: 'all',
    moduleFilter: 'all',
    searchQuery: '',
    renderTimer: null
  };

  function getEl(id) {
    return typeof document !== 'undefined' ? document.getElementById(id) : null;
  }

  function escapeHtml(str) {
    return String(str === null || str === undefined ? '' : str)
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtTimeShort(iso) {
    if (!iso || typeof iso !== 'string') return '—';
    const t = iso.indexOf('T');
    return t >= 0 ? iso.slice(t + 1, t + 13) : iso.slice(0, 12);
  }

  function getLogger() {
    return globalRoot.AppLogger || null;
  }

  function toggleDrawer(forceOpen) {
    const panel = getEl('debug-drawer-panel');
    if (!panel) return;
    uiState.open = typeof forceOpen === 'boolean' ? forceOpen : !uiState.open;
    panel.classList.toggle('hidden', !uiState.open);
    if (uiState.open) {
      renderDrawer();
    }
    updateHeaderPill();
  }

  function toggleDebugMode() {
    const logger = getLogger();
    if (!logger) return;
    logger.setDebugMode(!logger.isDebugMode());
    renderDrawer();
    updateHeaderPill();
  }

  function updateHeaderPill() {
    const logger = getLogger();
    if (!logger) return;
    const stats = logger.getStats();
    const btn = getEl('btn-debug-drawer');
    const errBadge = getEl('dbg-hdr-error-badge');
    const modeDot = getEl('dbg-hdr-mode-dot');

    if (errBadge) {
      if (stats.errors > 0) {
        errBadge.textContent = String(stats.errors);
        errBadge.classList.remove('hidden');
      } else {
        errBadge.classList.add('hidden');
      }
    }
    if (modeDot) {
      modeDot.className = logger.isDebugMode()
        ? 'w-1.5 h-1.5 rounded-full bg-emerald-400'
        : (stats.errors > 0 ? 'w-1.5 h-1.5 rounded-full bg-rose-400' : 'w-1.5 h-1.5 rounded-full bg-slate-600');
    }
    if (btn) {
      btn.classList.toggle('border-indigo-500/60', uiState.open);
      btn.classList.toggle('border-rose-500/45', !uiState.open && stats.errors > 0);
    }
  }

  function renderScorecardAndSync() {
    const logger = getLogger();
    const scEl = getEl('dbg-scorecard-strip');
    const syncEl = getEl('dbg-sync-health');
    if (!logger) return;

    if (scEl) {
      const latest = logger.getLatestRun();
      if (!latest) {
        scEl.innerHTML = '<span class="text-[11px] text-slate-500">טרם הורצה צינורית אימות בסשן זה.</span>';
      } else {
        const statusCls = latest.status === 'completed'
          ? 'text-emerald-400 border-emerald-500/30 bg-emerald-500/10'
          : (latest.status === 'partial'
            ? 'text-amber-300 border-amber-500/30 bg-amber-500/10'
            : 'text-indigo-300 border-indigo-500/30 bg-indigo-500/10');
        scEl.innerHTML =
          '<span class="px-1.5 py-0.5 rounded border text-[10px] font-semibold ' + statusCls + '">' + escapeHtml(latest.type) + ' · ' + escapeHtml(latest.status) + '</span>' +
          '<span class="text-[11px] text-slate-300 tnum">אומתו: <strong class="text-white">' + latest.verified + '/' + latest.total + '</strong></span>' +
          '<span class="text-[11px] text-slate-300 tnum">Cache: <strong class="text-emerald-400">' + latest.cacheHitRate + '%</strong></span>' +
          '<span class="text-[11px] text-slate-300 tnum">GIS: <strong class="text-white">' + latest.gisInside + '</strong>' + (latest.gisCallMs !== null ? ' (' + latest.gisCallMs + 'ms)' : '') + '</span>' +
          '<span class="text-[11px] text-slate-300 tnum">שגיאות/Retries: <strong class="' + (latest.apiErrors > 0 ? 'text-rose-400' : 'text-slate-200') + '">' + latest.apiErrors + '</strong>/' + latest.retries + '</span>' +
          '<span class="text-[11px] text-slate-400 tnum">זמן: ' + latest.elapsedMs + 'ms</span>';
      }
    }

    if (syncEl) {
      const sh = logger.getSyncHealth();
      if (!sh.connected) {
        syncEl.innerHTML = '<span class="text-[11px] text-slate-500">תוסף: לא מחובר</span>';
      } else {
        syncEl.innerHTML =
          '<span class="text-[11px] text-emerald-400 tnum">תוסף v' + escapeHtml(sh.extVersion || '1.x') +
          ' (P' + escapeHtml(sh.protocolVersion) + ') · סונכרנו ' + sh.totalSynced +
          ' · ' + fmtTimeShort(sh.lastSyncAt) + '</span>';
      }
    }
  }

  function renderDrawer() {
    const logger = getLogger();
    if (!logger || !uiState.open) return;

    const modeBtn = getEl('dbg-btn-mode');
    if (modeBtn) {
      const isDbg = logger.isDebugMode();
      modeBtn.textContent = isDbg ? 'מצב: Debug (פעיל)' : 'מצב: Normal';
      modeBtn.className = isDbg
        ? 'px-2.5 py-1 rounded-md text-[11px] font-semibold bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 transition'
        : 'px-2.5 py-1 rounded-md text-[11px] font-medium bg-[#181b24] border border-[#272b38] text-slate-300 hover:text-white transition';
    }

    // Sync module filter dropdown options dynamically
    const modSel = getEl('dbg-filter-module');
    if (modSel) {
      const stats = logger.getStats();
      const curVal = uiState.moduleFilter;
      const existing = new Set(['all', ...stats.modules]);
      const opts = Array.from(existing).map(function (m) {
        return '<option value="' + escapeHtml(m) + '"' + (m === curVal ? ' selected' : '') + '>' + (m === 'all' ? 'כל המודולים' : escapeHtml(m)) + '</option>';
      }).join('');
      if (modSel.innerHTML !== opts) {
        modSel.innerHTML = opts;
      }
    }

    renderScorecardAndSync();

    const tbody = getEl('dbg-log-body');
    const countEl = getEl('dbg-log-count');
    if (!tbody) return;

    const filtered = logger.getLogs({
      level: uiState.levelFilter === 'all' ? null : uiState.levelFilter,
      module: uiState.moduleFilter,
      query: uiState.searchQuery
    });

    if (countEl) {
      const st = logger.getStats();
      countEl.textContent = filtered.length + ' / ' + st.total + ' אירועים (' + st.errors + ' שגיאות · ' + st.warns + ' אזהרות)';
    }

    if (filtered.length === 0) {
      tbody.innerHTML = '<tr><td colspan="5" class="py-6 text-center text-slate-500 text-xs">אין אירועים תואמים לסינון הנוכחי.</td></tr>';
      return;
    }

    const latestFirst = filtered.slice(-150).reverse();
    const levelStyles = {
      debug: 'text-slate-400 bg-slate-500/10 border-slate-500/20',
      info: 'text-sky-300 bg-sky-500/10 border-sky-500/25',
      warn: 'text-amber-300 bg-amber-500/10 border-amber-500/30',
      error: 'text-rose-300 bg-rose-500/15 border-rose-500/35'
    };

    tbody.innerHTML = latestFirst.map(function (entry) {
      const lCls = levelStyles[entry.level] || levelStyles.info;
      const metaJson = entry.meta !== null && entry.meta !== undefined ? JSON.stringify(entry.meta) : '';
      const metaPreview = metaJson.length > 140 ? metaJson.slice(0, 140) + '...' : metaJson;
      const durTxt = entry.durationMs !== null ? (entry.durationMs + 'ms') : '—';
      return (
        '<tr class="hover:bg-white/[0.02] border-b border-[#1c1f29] align-top">' +
          '<td class="py-1.5 px-2 text-slate-500 font-mono text-[10.5px] whitespace-nowrap tnum" dir="ltr">' + fmtTimeShort(entry.ts) + '</td>' +
          '<td class="py-1.5 px-2 whitespace-nowrap"><span class="px-1.5 py-0.5 rounded border font-mono text-[10px] uppercase ' + lCls + '">' + escapeHtml(entry.level) + '</span></td>' +
          '<td class="py-1.5 px-2 text-indigo-300 font-mono text-[11px] whitespace-nowrap" dir="ltr">' + escapeHtml(entry.module) + '</td>' +
          '<td class="py-1.5 px-2 text-slate-200 font-mono text-[11px] whitespace-nowrap" dir="ltr">' + escapeHtml(entry.event) + ' <span class="text-slate-500">' + escapeHtml(durTxt) + '</span></td>' +
          '<td class="py-1.5 px-2 text-slate-400 font-mono text-[10.5px] break-all" dir="ltr" title="' + escapeHtml(metaJson) + '">' + escapeHtml(metaPreview || '—') + '</td>' +
        '</tr>'
      );
    }).join('');
  }

  function scheduleRender() {
    updateHeaderPill();
    if (!uiState.open) return;
    if (uiState.renderTimer) return;
    uiState.renderTimer = setTimeout(function () {
      uiState.renderTimer = null;
      renderDrawer();
    }, 120);
  }

  function collectAppStateSnapshot() {
    const snap = {};
    if (globalRoot.SimulatorBridge && typeof globalRoot.SimulatorBridge.getState === 'function') {
      snap.simulator = globalRoot.SimulatorBridge.getState();
    }
    if (globalRoot.DealRankerUI && globalRoot.DealRankerUI.rankerState) {
      const rs = globalRoot.DealRankerUI.rankerState;
      snap.dealRanker = {
        listingsCount: Array.isArray(rs.listings) ? rs.listings.length : 0,
        rankedCount: Array.isArray(rs.ranked) ? rs.ranked.length : 0,
        filter: rs.filter,
        neighborhoodNewPpsqm: rs.neighborhoodNewPpsqm,
        searchPreset: rs.searchPreset,
        searchMetaKeys: rs.searchMeta ? Object.keys(rs.searchMeta) : []
      };
    }
    return snap;
  }

  function exportDebugBundle() {
    const logger = getLogger();
    if (!logger) return null;
    const cacheStats = {};
    if (globalRoot.DealRanker && typeof globalRoot.DealRanker.getParcelCacheStats === 'function') {
      cacheStats.parcelCache = globalRoot.DealRanker.getParcelCacheStats();
    }
    const bundle = logger.buildDebugBundle({
      stateSnapshot: collectAppStateSnapshot(),
      cacheStats
    });

    if (typeof Blob === 'function' && typeof document !== 'undefined' && typeof URL !== 'undefined') {
      const blob = new Blob([JSON.stringify(bundle, null, 2)], { type: 'application/json' });
      const a = document.createElement('a');
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      a.href = URL.createObjectURL(blob);
      a.download = 're-sim-debug-bundle-' + stamp + '.json';
      a.click();
      if (globalRoot.SimulatorBridge && typeof globalRoot.SimulatorBridge.showSimToast === 'function') {
        globalRoot.SimulatorBridge.showSimToast('חבילת אבחון יוצאה (Debug Bundle .json — מפתחות API מוסתרים)');
      }
    }
    return bundle;
  }

  function clearLogs() {
    const logger = getLogger();
    if (!logger) return;
    logger.clearLogs();
    renderDrawer();
    updateHeaderPill();
  }

  function clearAllCaches() {
    const logger = getLogger();
    if (globalRoot.OverAPI && typeof globalRoot.OverAPI.clearCache === 'function') {
      globalRoot.OverAPI.clearCache();
    }
    if (globalRoot.DealRanker && typeof globalRoot.DealRanker.clearParcelCache === 'function') {
      globalRoot.DealRanker.clearParcelCache();
    }
    if (logger) logger.info('debug-ui', 'caches_cleared', { scope: 'over-api + parcel-cache' });
    if (globalRoot.SimulatorBridge && typeof globalRoot.SimulatorBridge.showSimToast === 'function') {
      globalRoot.SimulatorBridge.showSimToast('ה-Cache של over.org.il ושל אימות חלקות נוקה.');
    }
    renderDrawer();
  }

  function init() {
    const logger = getLogger();
    if (!logger) return;

    const lvlSel = getEl('dbg-filter-level');
    if (lvlSel) {
      lvlSel.addEventListener('change', function () {
        uiState.levelFilter = lvlSel.value;
        renderDrawer();
      });
    }
    const modSel = getEl('dbg-filter-module');
    if (modSel) {
      modSel.addEventListener('change', function () {
        uiState.moduleFilter = modSel.value;
        renderDrawer();
      });
    }
    const searchInp = getEl('dbg-filter-search');
    if (searchInp) {
      searchInp.addEventListener('input', function () {
        uiState.searchQuery = searchInp.value;
        renderDrawer();
      });
    }

    // Keyboard shortcut: Ctrl+Shift+D or Cmd+Shift+D
    if (typeof globalRoot.addEventListener === 'function') {
      globalRoot.addEventListener('keydown', function (e) {
        if ((e.ctrlKey || e.metaKey) && e.shiftKey && (e.key === 'D' || e.key === 'd')) {
          e.preventDefault();
          toggleDrawer();
        }
      });
    }

    logger.subscribe(scheduleRender);
    updateHeaderPill();

    // Auto-open drawer when URL explicitly has ?debug=1
    if (globalRoot.location && /[?&]debug=(?:1|true)/i.test(globalRoot.location.search || '')) {
      toggleDrawer(true);
    }

    logger.info('app', 'simulator_initialized', { debugMode: logger.isDebugMode() });
  }

  if (typeof globalRoot.addEventListener === 'function') {
    globalRoot.addEventListener('DOMContentLoaded', init);
  }

  return {
    uiState,
    toggleDrawer,
    toggleDebugMode,
    exportDebugBundle,
    clearLogs,
    clearAllCaches,
    renderDrawer,
    updateHeaderPill,
    init
  };
});
