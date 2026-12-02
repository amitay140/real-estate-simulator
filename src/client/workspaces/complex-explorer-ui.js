/**
 * src/client/workspaces/complex-explorer-ui.js
 * Workspace 4 UI Controller: GIS-First Pinui-Binui Complex Explorer.
 * Combines over.org.il Urban Renewal GIS polygons (`append_gis_urban_renewal_fbc765da_a225ac29`)
 * with tabular permit/execution status (`append/7224f67f-c7ea-467d-af2e-871c3334141a`),
 * cross-matches live Workspace 3 Yad2 ads, generates nationwide `?multiCity=` links,
 * and reveals exact cadastral parcels (`gush/helka` + street addresses) inside each polygon.
 */

import { createLiveStatusBanner, setButtonBusy } from '../status-progress.js';

function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtNum(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
  return Math.round(Number(n)).toLocaleString('en-US');
}

function fmtILS(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
  return '₪' + Math.round(Number(n)).toLocaleString('en-US');
}

/**
 * @param {object} [deps]
 */
export function createComplexExplorerUI(deps = {}) {
  const marketEngine = deps.marketEngine;
  let overApi = deps.overApi;
  const appStore = deps.appStore;
  const appLogger = deps.appLogger;
  const doc = deps.document || globalThis.document;
  const marketUI = deps.marketUI || null;
  const simulatorUI = deps.simulatorUI || null;
  const getListings = typeof deps.getListings === 'function'
    ? deps.getListings
    : (() => []);

  if (appStore && typeof appStore.registerWorkspace === 'function') {
    appStore.registerWorkspace('complexes');
  }

  /** @type {any} */
  const uiState = {
    city: 'רמת גן',
    stageFilter: 'all',
    showCompleted: false,
    allComplexes: [],
    counts: {
      totalAll: 0,
      total: 0,
      approvedPrePermitCount: 0,
      phasedExecutionCount: 0,
      inPlanningCount: 0,
      completedCount: 0,
      matchedListingsCount: 0
    },
    revealedParcelsByProject: {},
    loadingParcelsFor: null,
    isLoading: false
  };

  function getEl(id) {
    return doc ? doc.getElementById(id) : null;
  }

  function setOverApi(nextApi) {
    overApi = nextApi;
  }

  function log(level, event, meta) {
    if (appLogger && typeof appLogger.log === 'function') {
      appLogger.log(level, 'complex-explorer-ui', event, meta);
    }
  }

  const statusCtrl = createLiveStatusBanner({
    getBannerEl: () => getEl('cx-status-banner'),
    rolePrefix: 'complexes'
  });

  function setStatus(type, htmlMsg, loadingOpts = {}) {
    if (type === 'loading') {
      statusCtrl.setLoading(htmlMsg, loadingOpts);
      return;
    }
    statusCtrl.setFinal(type, htmlMsg);
  }

  function populateCitySelector() {
    const sel = getEl('cx-city');
    if (!sel || !marketEngine || !Array.isArray(marketEngine.CITY_CATALOG)) return;
    const prev = sel.value || uiState.city || 'רמת גן';
    sel.innerHTML = marketEngine.CITY_CATALOG
      .map((c) => `<option value="${escHtml(c.key)}" ${c.key === prev ? 'selected' : ''}>${escHtml(c.label)} (${escHtml(c.semelYeshuv)})</option>`)
      .join('');
    updateCityYad2Link();
  }

  function updateCityYad2Link() {
    const sel = getEl('cx-city');
    const cityKey = sel?.value || uiState.city || 'רמת גן';
    uiState.city = cityKey;
    const entry = marketEngine?.resolveCityCatalogEntry ? marketEngine.resolveCityCatalogEntry(cityKey) : null;
    const link = getEl('cx-yad2-city-link');
    if (link && entry && marketEngine?.buildNationalYad2SearchUrl) {
      link.href = marketEngine.buildNationalYad2SearchUrl(entry.semelYeshuv);
      link.textContent = `חפש ביד2 ב${entry.label} ↗`;
    }
  }

  function refreshWs3CrossMatches() {
    if (!marketEngine || uiState.allComplexes.length === 0) return;
    const listings = getListings() || [];
    let totalMatched = 0;
    uiState.allComplexes = uiState.allComplexes.map((cx) => {
      const matched = [];
      for (let i = 0; i < listings.length; i++) {
        const l = listings[i];
        if (!l || l.disqualified) continue;
        const g = l.gov || {};
        const inside = cx.geometry && Number.isFinite(g.lon) && Number.isFinite(g.lat)
          ? marketEngine.pointInPolygon(g.lon, g.lat, cx.geometry)
          : false;
        const sameProj = Boolean(cx.projectId && g.gisComplex?.projectId && String(g.gisComplex.projectId) === String(cx.projectId));
        if (inside || sameProj) {
          matched.push({
            canonicalId: l.canonicalId,
            displayAddress: l.displayAddress || l.street || l.canonicalId,
            price: l.price || 0,
            rooms: l.rooms || 0,
            sqm: l.sqm || 0,
            url: l.url || '',
            dealGrade: l.score?.dealGrade || null,
            pbIrrPct: l.score?.pbIrrPct ?? null
          });
        }
      }
      totalMatched += matched.length;
      return { ...cx, matchedListings: matched };
    });
    uiState.counts.matchedListingsCount = totalMatched;
    renderComplexes();
  }

  /**
   * @param {string} stageKey
   * @param {{ skipHistory?: boolean }} [opts]
   */
  function setStageFilter(stageKey, opts = {}) {
    uiState.stageFilter = stageKey || 'all';
    const stages = ['all', 'approved_pre_permit', 'phased_execution', 'in_planning', 'completed_or_fully_permitted'];
    stages.forEach((s) => {
      const btn = getEl(`cx-stage-${s}`);
      if (!btn) return;
      btn.className = s === uiState.stageFilter
        ? 'px-2.5 py-1 rounded-md text-xs font-semibold bg-[#232735] text-white transition'
        : 'px-2.5 py-1 rounded-md text-xs font-medium text-slate-400 hover:text-white transition';
    });
    renderComplexes();
    if (!opts?.skipHistory && typeof deps.onSubStateChanged === 'function') {
      deps.onSubStateChanged();
    }
  }

  function renderComplexes() {
    const setText = (id, txt) => {
      const el = getEl(id);
      if (el) el.textContent = txt;
    };
    const c = uiState.counts;
    setText('cx-kpi-total', String(c.total));
    setText('cx-kpi-pre-permit', String(c.approvedPrePermitCount));
    setText('cx-kpi-phased', String(c.phasedExecutionCount));
    setText('cx-kpi-planning', String(c.inPlanningCount));
    setText('cx-kpi-matched', String(c.matchedListingsCount));

    const grid = getEl('cx-complexes-grid');
    if (!grid) return;

    if (uiState.allComplexes.length === 0) {
      grid.innerHTML = `
        <div class="col-span-full terminal-card rounded-xl p-8 text-center text-slate-400 text-xs">
          בחר עיר ולחץ <strong>"טען מתחמי פינוי-בינוי"</strong> לסריקת פוליגוני GIS, היתרים והצלבה עם מודעות יד2.
        </div>
      `;
      return;
    }

    let list = uiState.allComplexes;
    if (uiState.stageFilter !== 'all') {
      list = list.filter((cx) => cx.stage === uiState.stageFilter);
    } else if (!uiState.showCompleted) {
      list = list.filter((cx) => cx.stage !== 'completed_or_fully_permitted');
    }

    if (list.length === 0) {
      grid.innerHTML = `
        <div class="col-span-full terminal-card rounded-xl p-6 text-center text-slate-400 text-xs">
          לא נמצאו מתחמים התואמים לשלב הסינון שנבחר.
        </div>
      `;
      return;
    }

    const stageBadgeStyles = {
      approved_pre_permit: 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300',
      phased_execution: 'bg-amber-500/15 border-amber-500/40 text-amber-200',
      in_planning: 'bg-indigo-500/15 border-indigo-500/40 text-indigo-200',
      completed_or_fully_permitted: 'bg-[#1a1d27] border-[#2d3242] text-slate-400'
    };

    grid.innerHTML = list.map((cx) => {
      const pid = cx.projectId || cx.name;
      const badgeCls = stageBadgeStyles[cx.stage] || stageBadgeStyles.in_planning;
      const multTxt = Number.isFinite(cx.unitMultiplier) ? `×${cx.unitMultiplier.toFixed(1)}` : '—';
      const unitsTxt = cx.existingUnits && cx.proposedUnits
        ? `${fmtNum(cx.existingUnits)} ← ${fmtNum(cx.proposedUnits)} יח״ד (${multTxt})`
        : (cx.proposedUnits ? `מוצע ${fmtNum(cx.proposedUnits)} יח״ד` : 'נתוני יח״ד חסרים');
      const permitsTxt = cx.permitsCount > 0 ? `${fmtNum(cx.permitsCount)} היתרים` : '0 היתרים';

      const ws3Html = Array.isArray(cx.matchedListings) && cx.matchedListings.length > 0
        ? `<div class="bg-emerald-500/10 border border-emerald-500/30 rounded-lg p-2 space-y-1">
             <div class="text-[11px] font-semibold text-emerald-300">${cx.matchedListings.length} מודעות פעילות בטאב 3 בתוך הפוליגון:</div>
             <div class="flex flex-wrap gap-1.5">
               ${cx.matchedListings.map((m) => `
                 <button type="button" data-action="ranker-load-sim" data-canonical-id="${escHtml(m.canonicalId)}"
                   class="px-2 py-0.5 rounded bg-[#0d0e12] hover:bg-indigo-500/20 border border-emerald-500/40 text-[10.5px] text-slate-200 tnum transition">
                   ${escHtml(m.displayAddress)} · ${fmtILS(m.price)}${m.dealGrade ? ' (' + escHtml(m.dealGrade) + ')' : ''}
                 </button>
               `).join('')}
             </div>
           </div>`
        : '';

      const revealed = uiState.revealedParcelsByProject[pid];
      const isLoadingParcels = uiState.loadingParcelsFor === pid;
      let parcelsHtml = '';
      if (isLoadingParcels) {
        parcelsHtml = '<div class="text-[11px] text-indigo-300 bg-[#0d0e12] border border-indigo-500/30 rounded-lg p-2">מאתר גושים, חלקות וכתובות בתוך הפוליגון...</div>';
      } else if (revealed) {
        if (revealed.error) {
          parcelsHtml = `<div class="text-[11px] text-amber-300 bg-amber-500/10 border border-amber-500/30 rounded-lg p-2">${escHtml(revealed.error)}</div>`;
        } else if (revealed.parcels.length === 0) {
          parcelsHtml = '<div class="text-[11px] text-slate-400 bg-[#0d0e12] border border-[#22252f] rounded-lg p-2">לא אותרו גושים/חלקות בתוך גבולות הפוליגון.</div>';
        } else {
          parcelsHtml = `
            <div class="bg-[#0d0e12] border border-[#262a36] rounded-lg p-2.5 space-y-1.5">
              <div class="text-[11px] font-semibold text-slate-200 tnum">אותרו ${revealed.parcels.length} חלקות במתחם:</div>
              <div class="space-y-1 max-h-40 overflow-y-auto">
                ${revealed.parcels.map((p) => `
                  <div class="flex flex-wrap items-center justify-between gap-2 text-[11px] border-b border-[#191c25] pb-1 last:border-b-0">
                    <div class="tnum">
                      <span class="font-semibold text-white">גוש ${escHtml(p.gush)} / חלקה ${escHtml(p.helka)}</span>
                      ${p.addresses && p.addresses.length > 0 ? `<span class="text-slate-400 mr-1.5">${escHtml(p.addresses.slice(0, 2).join(', '))}</span>` : ''}
                    </div>
                    <button type="button" data-action="complexes-inspect-parcel" data-gush="${escHtml(p.gush)}" data-helka="${escHtml(p.helka)}"
                      class="px-2 py-0.5 rounded bg-indigo-500/20 hover:bg-indigo-500/35 border border-indigo-500/40 text-indigo-200 text-[10px] font-semibold transition">
                      בדוק חלקה (Tab 2)
                    </button>
                  </div>
                `).join('')}
              </div>
            </div>
          `;
        }
      }

      return `
        <div class="terminal-card rounded-xl p-4 flex flex-col justify-between gap-3 text-xs">
          <div class="space-y-2">
            <div class="flex items-start justify-between gap-2">
              <div>
                <span class="inline-flex items-center px-2 py-0.5 rounded border text-[10px] font-semibold ${badgeCls}">${escHtml(cx.stageLabelHe)}</span>
                <h3 class="text-sm font-bold text-white mt-1.5">${escHtml(cx.name)}</h3>
                <div class="text-[11px] text-slate-400 tnum">
                  ${escHtml(cx.city)}${cx.planName ? ' · תכנית ' + escHtml(cx.planName) : ''}${cx.projectId ? ' · מתחם ' + escHtml(cx.projectId) : ''}
                </div>
              </div>
              <div class="text-left text-[11px] text-slate-400 tnum">
                <div>${cx.approvalYear ? 'תוקף ' + escHtml(cx.approvalYear) : (cx.declarationDate ? 'הכרזה ' + escHtml(cx.declarationDate) : 'טרם אושר')}</div>
                <div class="text-slate-300 font-semibold">${permitsTxt}</div>
              </div>
            </div>

            <div class="grid grid-cols-2 gap-2 bg-[#0a0b0f] border border-[#22252f] rounded-lg p-2 tnum">
              <div>
                <div class="text-[10px] text-slate-500">תכנית יחידות דיור</div>
                <div class="font-semibold text-white">${unitsTxt}</div>
              </div>
              <div>
                <div class="text-[10px] text-slate-500">מסלול וסטטוס רשמי</div>
                <div class="font-medium text-slate-300 truncate">${escHtml(cx.tabularStatus || cx.track || 'פינוי בינוי')}</div>
              </div>
            </div>

            ${ws3Html}
            ${parcelsHtml}
          </div>

          <div class="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-[#22252f]">
            <div class="flex flex-wrap items-center gap-2 text-[11px]">
              ${cx.mavatUrl ? `<a href="${escHtml(cx.mavatUrl)}" target="_blank" rel="noopener noreferrer" class="text-indigo-300 hover:underline">מבא"ת ↗</a>` : ''}
              ${cx.govMapUrl ? `<a href="${escHtml(cx.govMapUrl)}" target="_blank" rel="noopener noreferrer" class="text-slate-300 hover:underline">GovMap ↗</a>` : ''}
              ${cx.yad2SearchUrl ? `<a href="${escHtml(cx.yad2SearchUrl)}" target="_blank" rel="noopener noreferrer" class="text-emerald-300 hover:underline">יד2 בעיר ↗</a>` : ''}
            </div>
            <button type="button" data-action="complexes-reveal-parcels" data-project-id="${escHtml(pid)}"
              class="px-2.5 py-1 rounded-lg bg-[#181b24] hover:bg-[#222633] border border-indigo-500/40 text-indigo-200 font-semibold text-[11px] transition">
              חשוף גושים/חלקות וכתובות במתחם
            </button>
          </div>
        </div>
      `;
    }).join('');
  }

  async function loadComplexes(cityOverride) {
    if (!overApi || !marketEngine) return null;
    if (uiState.isLoading) return null;

    const cityInput = cityOverride || getEl('cx-city')?.value || uiState.city || 'רמת גן';
    const entry = marketEngine.resolveCityCatalogEntry(cityInput);
    if (!entry) {
      setStatus('warn', `העיר "${escHtml(cityInput)}" לא נמצאה בקטלוג הגיאוגרפי.`);
      return null;
    }
    uiState.city = entry.key;
    updateCityYad2Link();
    if (typeof deps.onSubStateChanged === 'function') {
      deps.onSubStateChanged();
    }

    const btn = getEl('cx-btn-load');
    uiState.isLoading = true;
    setButtonBusy(btn, true, 'טוען GIS...', 'טען מתחמי פינוי-בינוי');
    setStatus('loading', `שולף פוליגוני GIS וטבלת היתרים עבור <strong>${escHtml(entry.label)}</strong>...`, {
      stageBadge: 'GIS ארצי',
      resetClock: true
    });

    try {
      const [gisRes, tabRes] = await Promise.all([
        overApi.getUrbanRenewalPolygonsInBbox(
          entry.bbox.minLon,
          entry.bbox.minLat,
          entry.bbox.maxLon,
          entry.bbox.maxLat
        ),
        typeof overApi.getUrbanRenewalTabularRows === 'function'
          ? overApi.getUrbanRenewalTabularRows({ semelYeshuv: entry.semelYeshuv })
          : Promise.resolve({ ok: true, data: [] })
      ]);

      if (!gisRes || !gisRes.ok) {
        setStatus('error', `שגיאה בשליפת GIS: ${escHtml(gisRes?.error || 'שגיאת רשת')}`);
        return null;
      }

      const tabRows = tabRes?.ok && Array.isArray(tabRes.data) ? tabRes.data : [];
      const classified = marketEngine.enrichAndClassifyComplexes(gisRes.data, tabRows, {
        city: entry.key,
        semelYeshuv: entry.semelYeshuv,
        includeCompleted: true,
        listings: getListings() || []
      });

      uiState.allComplexes = classified.allComplexes || [];
      uiState.counts = {
        totalAll: classified.totalAll,
        total: uiState.showCompleted ? classified.totalAll : (classified.totalAll - classified.completedCount),
        approvedPrePermitCount: classified.approvedPrePermitCount,
        phasedExecutionCount: classified.phasedExecutionCount,
        inPlanningCount: classified.inPlanningCount,
        completedCount: classified.completedCount,
        matchedListingsCount: classified.matchedListingsCount
      };
      uiState.revealedParcelsByProject = {};
      renderComplexes();

      setStatus(
        'info',
        `נטענו <strong>${classified.totalAll}</strong> מתחמים ב<strong>${escHtml(entry.label)}</strong>: ${classified.approvedPrePermitCount} לפני היתר · ${classified.phasedExecutionCount} בביצוע שלבי · ${classified.inPlanningCount} בתכנון (${classified.completedCount} הושלמו/מוסתרים כברירת מחדל).`
      );
      log('info', 'complexes_loaded', {
        city: entry.key,
        total: classified.totalAll,
        prePermit: classified.approvedPrePermitCount,
        phased: classified.phasedExecutionCount
      });
      return classified;
    } catch (err) {
      setStatus('error', `שגיאה בטעינת מתחמים: ${escHtml(err?.message || String(err))}`);
      return null;
    } finally {
      uiState.isLoading = false;
      setButtonBusy(btn, false, 'טוען GIS...', 'טען מתחמי פינוי-בינוי');
    }
  }

  async function revealComplexParcels(projectId) {
    if (!overApi || !marketEngine || !projectId) return null;
    const cx = uiState.allComplexes.find((c) => (c.projectId || c.name) === projectId);
    if (!cx) return null;
    if (!cx.bbox || typeof overApi.getCadastralParcelsInBbox !== 'function') {
      uiState.revealedParcelsByProject[projectId] = {
        parcels: [],
        error: 'למתחם זה אין גבול פוליגון מדויק לשליפת חלקות.'
      };
      renderComplexes();
      return null;
    }

    uiState.loadingParcelsFor = projectId;
    renderComplexes();

    try {
      const pRes = await overApi.getCadastralParcelsInBbox(
        cx.bbox.minLon,
        cx.bbox.minLat,
        cx.bbox.maxLon,
        cx.bbox.maxLat
      );
      if (!pRes || !pRes.ok) {
        uiState.revealedParcelsByProject[projectId] = {
          parcels: [],
          error: pRes?.error || 'שגיאה בשליפת שכבת גושים/חלקות.'
        };
        return null;
      }

      const parcels = marketEngine.extractComplexParcels(pRes.data, cx.geometry);
      const topProbe = parcels.slice(0, 6);
      const dossiers = await Promise.all(
        topProbe.map((p) => (
          typeof overApi.getParcelDossier === 'function'
            ? overApi.getParcelDossier(p.gush, p.helka).catch((err) => {
                log('debug', 'parcel_probe_failed', { parcel: p.parcelKey, error: err?.message || String(err) });
                return null;
              })
            : Promise.resolve(null)
        ))
      );

      for (let i = 0; i < topProbe.length; i++) {
        const dos = dossiers[i];
        if (dos && dos.ok && dos.data) {
          const sum = marketEngine.buildParcelSummary(dos.data, []);
          topProbe[i].addresses = sum.identity?.addresses || [];
        }
      }

      uiState.revealedParcelsByProject[projectId] = { parcels, error: null };
      log('info', 'complex_parcels_revealed', { projectId, count: parcels.length });
      return parcels;
    } catch (err) {
      const errMsg = err?.message || String(err);
      uiState.revealedParcelsByProject[projectId] = {
        parcels: [],
        error: `שגיאה בחשיפת חלקות המתחם: ${errMsg}`
      };
      log('warn', 'reveal_complex_parcels_failed', { projectId, error: errMsg });
      return null;
    } finally {
      uiState.loadingParcelsFor = null;
      renderComplexes();
    }
  }

  function inspectComplexParcel(gush, helka) {
    if (!gush || !helka) return;
    if (marketUI && typeof marketUI.openParcelInspector === 'function') {
      return marketUI.openParcelInspector(gush, helka);
    }
    if (simulatorUI && typeof simulatorUI.switchWorkspace === 'function') {
      simulatorUI.switchWorkspace('market');
    }
  }

  function getRouteSnapshot() {
    return {
      complexCity: uiState.city || getEl('cx-city')?.value || 'רמת גן',
      complexStage: uiState.stageFilter || 'all',
      complexShowCompleted: Boolean(uiState.showCompleted)
    };
  }

  function applyRouteState(route = {}) {
    if (route.complexCity && marketEngine?.resolveCityCatalogEntry) {
      const entry = marketEngine.resolveCityCatalogEntry(route.complexCity);
      if (entry) {
        uiState.city = entry.key;
        const citySel = getEl('cx-city');
        if (citySel) citySel.value = entry.key;
        updateCityYad2Link();
      }
    }
    uiState.showCompleted = Boolean(route.complexShowCompleted);
    const showCompChk = getEl('cx-show-completed');
    if (showCompChk) showCompChk.checked = uiState.showCompleted;
    uiState.counts.total = uiState.showCompleted
      ? uiState.counts.totalAll
      : Math.max(0, uiState.counts.totalAll - uiState.counts.completedCount);
    setStageFilter(route.complexStage || 'all', { skipHistory: true });
  }

  function init() {
    populateCitySelector();
    renderComplexes();

    const citySel = getEl('cx-city');
    if (citySel) {
      citySel.addEventListener('change', () => {
        updateCityYad2Link();
        if (typeof deps.onSubStateChanged === 'function') {
          deps.onSubStateChanged();
        }
      });
    }

    const showCompChk = getEl('cx-show-completed');
    if (showCompChk) {
      showCompChk.addEventListener('change', () => {
        uiState.showCompleted = Boolean(showCompChk.checked);
        uiState.counts.total = uiState.showCompleted
          ? uiState.counts.totalAll
          : Math.max(0, uiState.counts.totalAll - uiState.counts.completedCount);
        renderComplexes();
        if (typeof deps.onSubStateChanged === 'function') {
          deps.onSubStateChanged();
        }
      });
    }

    if (appStore && typeof appStore.on === 'function') {
      appStore.on('ranker:updated', () => {
        refreshWs3CrossMatches();
      });
      appStore.on('workspace:changed', (ws) => {
        if (ws === 'complexes') {
          refreshWs3CrossMatches();
        }
      });
    }
  }

  return {
    init,
    setOverApi,
    getRouteSnapshot,
    applyRouteState,
    loadComplexes,
    setStageFilter,
    revealComplexParcels,
    inspectComplexParcel,
    refreshWs3CrossMatches,
    renderComplexes,
    destroy: () => statusCtrl.destroy(),
    getState: () => uiState
  };
}

export default createComplexExplorerUI;
