/**
 * src/client/workspaces/market-ui.js
 * Workspace 2 UI Controller: Market & GIS Research + Parcel Inspector + 1-click Simulator Injection.
 * Pure ES Module without inline handlers or global window assumptions.
 */

import {
  buildParcelTaintIndex,
  computeListingSpatialValuation,
  indexPointParcels,
  resolveSpatialBenchmarkForRadius
} from '../../core/spatial-valuation.js';
import { createLiveStatusBanner, setButtonBusy } from '../status-progress.js';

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
 * @param {number|null|undefined} n
 */
function fmtILS(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
  return '₪' + Math.round(Number(n)).toLocaleString('en-US');
}

/**
 * @param {number|null|undefined} n
 */
function fmtNum(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
  return Math.round(Number(n)).toLocaleString('en-US');
}

/**
 * @param {number|null|undefined} pct
 */
function fmtPct(pct) {
  if (pct === null || pct === undefined || Number.isNaN(Number(pct))) return '—';
  const num = Number(pct);
  const sign = num > 0 ? '+' : '';
  return `${sign}${num.toFixed(1)}%`;
}

const POPULAR_CITIES = [
  'רמת גן',
  'תל אביב -יפו',
  'גבעתיים',
  'חולון',
  'בת ים',
  'פתח תקווה',
  'ראשון לציון',
  'הרצליה',
  'ירושלים',
  'חיפה',
  'נתניה',
  'רעננה',
  'כפר סבא',
  'רחובות',
  'אשדוד',
  'באר שבע'
];

/**
 * @param {string} val
 */
function parseRoomOpt(val) {
  if (!val || val === 'all') return 'all';
  if (val === '5+') return '5+';
  const n = Number(val);
  return Number.isFinite(n) ? n : val;
}

/**
 * @param {object} [deps]
 */
export function createMarketUI(deps = {}) {
  const marketEngine = deps.marketEngine;
  let overApi = deps.overApi;
  const appStore = deps.appStore;
  const appLogger = deps.appLogger;
  const doc = deps.document || globalThis.document;
  const simulatorUI = deps.simulatorUI || null;
  const simulatorBridge = deps.simulatorBridge || null;

  /** @type {any} */
  const uiState = {
    sourceMode: 'live',
    loadedDeals: null,
    loadedSourceLabel: '',
    loadedCagr: null,
    lastResult: null,
    settlementsLoaded: false,
    loadedCityForAreas: '',
    selectedPercentile: 'p50',
    lastParcelDossier: null,
    lastInspectedParcelKey: '',
    lastInspectedAddressKey: ''
  };

  /**
   * @param {string} id
   * @returns {any}
   */
  function getEl(id) {
    return doc ? doc.getElementById(id) : null;
  }

  function setOverApi(nextApi) {
    overApi = nextApi;
  }

  function log(level, event, meta) {
    if (appLogger && typeof appLogger.log === 'function') {
      appLogger.log(level, 'market-ui', event, meta);
    }
  }

  function showToast(msg, isError = false) {
    if (typeof deps.showSimToast === 'function') {
      deps.showSimToast(msg, isError);
    } else if (simulatorUI && typeof simulatorUI.showSimToast === 'function') {
      simulatorUI.showSimToast(msg, isError);
    }
  }

  function switchWs(target, opts) {
    if (typeof deps.switchWorkspace === 'function') {
      deps.switchWorkspace(target, opts);
    } else if (simulatorUI && typeof simulatorUI.switchWorkspace === 'function') {
      simulatorUI.switchWorkspace(target, opts);
    }
  }

  const statusCtrl = createLiveStatusBanner({
    getBannerEl: () => getEl('me-status-banner'),
    rolePrefix: 'market'
  });

  /**
   * @param {'info'|'loading'|'warn'|'error'} type
   * @param {string} htmlMsg
   * @param {any} [loadingOpts]
   */
  function setStatus(type, htmlMsg, loadingOpts = {}) {
    if (type === 'loading') {
      statusCtrl.setLoading(htmlMsg, loadingOpts);
      return;
    }
    statusCtrl.setFinal(type, htmlMsg);
  }

  function clearStatus() {
    statusCtrl.clear();
  }

  function showOfflineFallback(reasonText) {
    setStatus(
      'warn',
      `<div class="flex flex-wrap items-center justify-between gap-3 w-full">
        <div>
          <strong class="font-semibold text-amber-200">שליפת הנתונים הישירה נכשלה או נחסמה:</strong>
          <span class="text-slate-300 mr-1">${escHtml(reasonText || 'שגיאת רשת')}</span>
        </div>
        <button type="button" data-action="market-open-csv"
          class="px-3 py-1.5 rounded-lg bg-white text-slate-950 font-semibold text-xs hover:bg-slate-200 transition whitespace-nowrap">
          עבור לטעינת CSV מקומי
        </button>
      </div>`
    );
  }

  /**
   * @param {boolean} [forceState]
   */
  function togglePanel(forceState) {
    switchWs(forceState !== false ? 'market' : 'simulator');
  }

  /**
   * @param {'live'|'csv'|'inspector'} mode
   * @param {{ skipHistory?: boolean }} [opts]
   */
  function setSourceMode(mode, opts = {}) {
    const prevMode = uiState.sourceMode;
    uiState.sourceMode = mode;
    const isLive = mode === 'live';
    const isCsv = mode === 'csv';
    const isInsp = mode === 'inspector';

    const liveControls = getEl('me-live-controls');
    const csvControls = getEl('me-csv-controls');
    const inspControls = getEl('me-inspector-controls');
    const sharedFilters = getEl('me-shared-filters');
    const resultsArea = getEl('me-results-area');
    const inspResults = getEl('me-inspector-results');

    if (liveControls) liveControls.classList.toggle('hidden', !isLive);
    if (csvControls) csvControls.classList.toggle('hidden', !isCsv);
    if (inspControls) inspControls.classList.toggle('hidden', !isInsp);
    if (sharedFilters) sharedFilters.classList.toggle('hidden', isInsp);
    if (resultsArea) resultsArea.classList.toggle('hidden', isInsp || !uiState.lastResult);
    if (inspResults) inspResults.classList.toggle('hidden', !isInsp || !uiState.lastParcelDossier);

    const activeCls = 'px-3 py-1.5 rounded-md font-semibold transition bg-[#232735] text-white shadow-sm';
    const idleCls = 'px-3 py-1.5 rounded-md font-medium transition text-slate-400 hover:text-slate-200';

    const btnLive = getEl('me-btn-mode-live');
    const btnCsv = getEl('me-btn-mode-csv');
    const btnInsp = getEl('me-btn-mode-inspector');
    if (btnLive) btnLive.className = isLive ? activeCls : idleCls;
    if (btnCsv) btnCsv.className = isCsv ? activeCls : idleCls;
    if (btnInsp) btnInsp.className = isInsp ? activeCls : idleCls;

    clearStatus();
    if (!opts?.skipHistory && prevMode !== mode && typeof deps.onRoutePush === 'function') {
      deps.onRoutePush({ workspace: 'market', marketMode: mode });
    }
    if ((isLive || isInsp) && !uiState.settlementsLoaded) {
      void loadSettlementsDatalist();
    }
  }

  function clearNeighbourhood() {
    const el = getEl('me-neighbourhood');
    if (el) {
      el.value = '';
      el.focus();
    }
  }

  function openInspector(city, street, number) {
    switchWs('market', { skipHistory: true });
    setSourceMode('inspector', { skipHistory: true });
    if (city && getEl('me-insp-city')) getEl('me-insp-city').value = city;
    if (street && getEl('me-insp-street')) getEl('me-insp-street').value = street;
    if (number && getEl('me-insp-number')) getEl('me-insp-number').value = String(number);
    if (typeof deps.onRoutePush === 'function') {
      deps.onRoutePush({
        workspace: 'market',
        marketMode: 'inspector',
        inspCity: city || '',
        inspStreet: street || '',
        inspNumber: number !== undefined && number !== null ? String(number) : ''
      }, { scrollToTop: true });
    }
    if (city && street && number) {
      void inspectByAddress({ skipHistory: true });
    }
  }

  function openParcelInspector(gush, helka) {
    switchWs('market', { skipHistory: true });
    setSourceMode('inspector', { skipHistory: true });
    if (gush && getEl('me-insp-gush')) getEl('me-insp-gush').value = String(gush);
    if (helka && getEl('me-insp-helka')) getEl('me-insp-helka').value = String(helka);
    if (typeof deps.onRoutePush === 'function') {
      deps.onRoutePush({
        workspace: 'market',
        marketMode: 'inspector',
        gush: String(gush || ''),
        helka: String(helka || '')
      }, { scrollToTop: true });
    }
    if (gush && helka) {
      return inspectByGushHelka({ skipHistory: true });
    }
    return Promise.resolve();
  }

  function populateCitiesDatalist(cities) {
    const datalist = getEl('me-cities-datalist');
    if (!datalist) return;
    const names = (Array.isArray(cities) ? cities : [])
      .map((s) => (typeof s === 'string' ? s : (s?.settlement || s?.city || s?.name || '')))
      .filter(Boolean);
    datalist.innerHTML = Array.from(new Set(names))
      .map((n) => `<option value="${escHtml(n)}">`)
      .join('');
  }

  async function loadSettlementsDatalist() {
    populateCitiesDatalist(POPULAR_CITIES);
    if (!overApi || typeof overApi.getSettlements !== 'function') return;
    try {
      const res = await overApi.getSettlements();
      if (res?.ok && Array.isArray(res.data) && res.data.length > 0) {
        populateCitiesDatalist(POPULAR_CITIES.concat(res.data.slice(0, 250)));
        uiState.settlementsLoaded = true;
      }
      const curCity = getEl('me-city')?.value?.trim() || 'רמת גן';
      await loadAreasForCity(curCity);
    } catch (err) {
      log('warn', 'load_settlements_failed', { error: err?.message || String(err) });
    }
  }

  /**
   * @param {string} city
   */
  async function loadAreasForCity(city) {
    if (!city || city === uiState.loadedCityForAreas) return;
    if (!overApi || typeof overApi.getAreas !== 'function') return;
    try {
      const res = await overApi.getAreas(city);
      const datalist = getEl('me-neighbourhoods-datalist');
      const list = res?.ok ? res.data?.neighbourhoods : [];
      if (datalist && Array.isArray(list)) {
        const names = list
          .map((a) => (typeof a === 'string' ? a : (a.neighbourhood || a.name || '')))
          .filter((x) => typeof x === 'string' && x.trim() !== '');
        datalist.innerHTML = Array.from(new Set(names))
          .map((n) => `<option value="${escHtml(n)}">`)
          .join('');
        uiState.loadedCityForAreas = city;
      }
    } catch (err) {
      log('warn', 'load_areas_failed', { city, error: err?.message || String(err) });
    }
  }

  function getAnalysisOptionsFromUI() {
    const yearsVal = getEl('me-years')?.value || '3';
    const minYear = yearsVal === 'all' ? null : (new Date().getFullYear() - Number(yearsVal) + 1);
    const oldRooms = parseRoomOpt(getEl('me-old-rooms')?.value || '3');
    const newRooms = parseRoomOpt(getEl('me-new-rooms')?.value || '4');
    const excludePartial = Boolean(getEl('me-chk-exclude-partial')?.checked);
    const includeResidentialLegacy = Boolean(getEl('me-chk-legacy')?.checked);
    const extraInteriorSqm = Number(getEl('me-pb-extra-sqm')?.value) || 0;
    const offPlanDiscountPct = Number(getEl('me-pb-offplan-discount')?.value) || 0;
    return {
      minYear,
      oldRooms,
      newRooms,
      excludePartial,
      includeResidentialLegacy,
      extraInteriorSqm,
      offPlanDiscountPct
    };
  }

  async function runLiveAnalysis() {
    if (!overApi || !marketEngine) return;
    const city = getEl('me-city')?.value?.trim() || 'רמת גן';
    const neighbourhood = getEl('me-neighbourhood')?.value?.trim() || '';
    const yearsVal = getEl('me-years')?.value || '3';
    const yearsNum = yearsVal === 'all' ? 6 : Number(yearsVal);
    const minYear = Math.max(2015, new Date().getFullYear() - yearsNum + 1);
    const btn = getEl('me-btn-analyze');

    setStatus('loading', `שולף נתוני אמת עבור <strong>${escHtml(city)}${neighbourhood ? ' · ' + escHtml(neighbourhood) : ''}</strong>...`, {
      stageBadge: 'נתוני שוק',
      subHtml: 'מאחזר עסקאות נקיות מ-over.org.il וממטמון השרת',
      resetClock: true
    });
    setButtonBusy(btn, true, 'שולף נתונים...', 'נתח עסקאות');

    try {
      void loadAreasForCity(city);
      const [dealsRes, seriesRes] = await Promise.all([
        overApi.searchDeals({
          settlement: city,
          neighbourhood: neighbourhood || undefined,
          date_from: yearsVal === 'all' ? undefined : `${minYear}-01-01`,
          sort: 'date_desc'
        }, {
          maxRows: 1000,
          pageSize: 200,
          onProgress: (p) => {
            const pct = p.total > 0 ? Math.min(95, Math.round((p.fetched / p.total) * 100)) : null;
            setStatus('loading', `נשלפו ${p.fetched} מתוך ${p.total} עסקאות (עמוד ${p.page})...`, {
              stageBadge: 'שליפת עסקאות',
              pct
            });
          }
        }),
        overApi.getSeries({
          settlement: city,
          neighbourhood: neighbourhood || undefined,
          nature: marketEngine.PRIMARY_APT_NATURE
        }).catch((err) => {
          log('warn', 'fetch_series_failed', { city, error: err?.message || String(err) });
          return { ok: false, data: [] };
        })
      ]);

      if (!dealsRes || !dealsRes.ok) {
        showOfflineFallback(dealsRes?.error || 'שגיאת חיבור ל-over.org.il');
        return;
      }

      const deals = Array.isArray(dealsRes.data) ? dealsRes.data : [];
      if (deals.length === 0) {
        setStatus('warn', `לא נמצאו עסקאות עבור "${escHtml(city)}${neighbourhood ? ' / ' + escHtml(neighbourhood) : ''}". נסה לנקות את שם השכונה או להעלות CSV.`);
        return;
      }

      uiState.loadedDeals = deals;
      uiState.loadedSourceLabel = `${city}${neighbourhood ? ' · ' + neighbourhood : ' (כלל העיר)'} — ${deals.length.toLocaleString('en-US')} עסקאות גולמיות`;
      const seriesObj = seriesRes?.ok && Array.isArray(seriesRes.data)
        ? marketEngine.computeSeriesCagr(seriesRes.data, { preferredSpanYears: Math.min(10, Math.max(3, yearsNum)) })
        : null;
      uiState.loadedCagr = seriesObj ? seriesObj.cagrPct : null;

      reanalyzeLoadedData();
      if (typeof deps.onSubStateChanged === 'function') {
        deps.onSubStateChanged();
      }
    } catch (err) {
      showOfflineFallback(err?.message || 'שגיאת חיבור');
    } finally {
      setButtonBusy(btn, false, 'שולף נתונים...', 'נתח עסקאות');
    }
  }

  function openCsvPicker() {
    setSourceMode('csv');
    const inp = getEl('me-csv-input');
    if (inp) inp.click();
  }

  /**
   * @param {File} file
   */
  async function handleCsvFile(file) {
    if (!file || !marketEngine) return;
    const nameLbl = getEl('me-csv-filename');
    if (nameLbl) nameLbl.textContent = `טוען ${file.name}...`;
    setStatus('loading', `מנתח קובץ מקומי <strong>${escHtml(file.name)}</strong>...`);

    try {
      const text = await file.text();
      const rawRows = marketEngine.parseCSV(text);
      if (rawRows.length === 0) {
        setStatus('error', 'הקובץ ריק או בפורמט CSV לא תקין.');
        return;
      }
      uiState.loadedDeals = rawRows;
      uiState.loadedSourceLabel = `קובץ מקומי: ${file.name} (${rawRows.length.toLocaleString('en-US')} שורות)`;
      uiState.loadedCagr = null;
      if (nameLbl) nameLbl.textContent = `${file.name} (${rawRows.length.toLocaleString('en-US')} שורות)`;

      reanalyzeLoadedData();
      clearStatus();
    } catch (err) {
      setStatus('error', `שגיאה בקריאת הקובץ: ${escHtml(err?.message || String(err))}`);
    }
  }

  function reanalyzeLoadedData() {
    if (!uiState.loadedDeals || !marketEngine) return;
    const opts = getAnalysisOptionsFromUI();
    const cleaned = marketEngine.cleanDeals(uiState.loadedDeals, {
      minYear: opts.minYear,
      excludePartial: opts.excludePartial,
      includeResidentialLegacy: opts.includeResidentialLegacy
    });
    const analysis = marketEngine.analyzeMarket(cleaned.deals, {
      oldRooms: opts.oldRooms,
      newRooms: opts.newRooms,
      extraInteriorSqm: opts.extraInteriorSqm,
      offPlanDiscountPct: opts.offPlanDiscountPct
    });
    const res = {
      cleaningStats: cleaned.stats,
      buckets: analysis.buckets,
      pbComparison: analysis.pbComparison,
      opts
    };
    uiState.lastResult = res;
    renderResults(res);
    const rawTotal = cleaned.stats?.raw ?? cleaned.stats?.rawRows ?? 0;
    const cleanTotal = cleaned.stats?.clean ?? cleaned.stats?.cleanDeals ?? 0;
    setStatus(
      'info',
      `הושלם ניתוח עבור <strong>${escHtml(uiState.loadedSourceLabel || 'השוק')}</strong> — ${fmtNum(cleanTotal)} עסקאות נקיות מתוך ${fmtNum(rawTotal)} גולמיות.`
    );
  }

  function setExtraSqm(sqm) {
    const inp = getEl('me-pb-extra-sqm');
    if (inp) inp.value = String(sqm);
    [12, 20, 25].forEach((preset) => {
      const btn = getEl(`me-btn-sqm-${preset}`);
      if (!btn) return;
      btn.className = Number(sqm) === preset
        ? 'px-2 py-0.5 rounded text-[11px] font-semibold bg-indigo-500 text-white transition tnum'
        : 'px-2 py-0.5 rounded text-[11px] font-medium text-slate-400 hover:text-white transition tnum';
    });
    reanalyzeLoadedData();
  }

  function selectPercentile(pct) {
    uiState.selectedPercentile = pct === 'p25' ? 'p25' : 'p50';
    const sel = getEl('me-pb-inject-percentile');
    if (sel) sel.value = uiState.selectedPercentile;
    if (uiState.lastResult) renderResults(uiState.lastResult);
  }

  /**
   * @param {any} res
   */
  function renderResults(res) {
    const area = getEl('me-results-area');
    if (!area || !res) return;
    area.classList.remove('hidden');

    const pb = res.pbComparison || {};
    const realistic = pb.realistic || {};
    const stats = res.cleaningStats || {};
    const sel = getEl('me-pb-inject-percentile');
    const selectedPct = sel ? sel.value : uiState.selectedPercentile;
    uiState.selectedPercentile = selectedPct;

    const upliftEl = getEl('me-pb-uplift');
    const upliftMetaEl = getEl('me-pb-uplift-meta');
    const oldPriceEl = getEl('me-pb-old-price');
    const oldMetaEl = getEl('me-pb-old-meta');
    const newPriceEl = getEl('me-pb-new-price');
    const newMetaEl = getEl('me-pb-new-meta');
    const pctGrid = getEl('me-pb-percentiles');
    const warningsEl = getEl('me-pb-warnings');
    const btnInject = getEl('me-btn-inject');

    const hasEnough = Boolean(pb.old?.count && pb.new?.count && realistic.p50 !== null);
    const oldPrice = realistic.matchedOldPrice || pb.old?.medianPrice || null;
    const oldArea = realistic.matchedOldArea || pb.old?.medianArea || 0;
    const newPpsqm = realistic.effectiveNewPpsqm || realistic.matchedNewPpsqm || pb.new?.medianPricePerSqm || 0;
    const targetSqm = oldArea ? Math.round(oldArea + (realistic.extraInteriorSqm || 0)) : 0;

    if (hasEnough && oldPrice) {
      const p25Uplift = realistic.p25 ?? pb.upliftPct;
      const p50Uplift = realistic.p50 ?? pb.upliftPct;
      const p75Uplift = realistic.p75 ?? pb.upliftPct;
      const activeUplift = selectedPct === 'p25' ? p25Uplift : p50Uplift;
      const activeTargetPrice = selectedPct === 'p25'
        ? (realistic.expectedNewValueP25 || oldPrice * (1 + p25Uplift / 100))
        : (realistic.expectedNewValueP50 || oldPrice * (1 + p50Uplift / 100));

      if (upliftEl) {
        upliftEl.textContent = fmtPct(activeUplift);
        upliftEl.className = `text-xl font-bold tnum ${activeUplift >= 0 ? 'text-indigo-300' : 'text-rose-400'}`;
      }
      if (upliftMetaEl) {
        const discountTxt = realistic.offPlanDiscountPct > 0 ? ` · אחרי הנחת 20/80 (${realistic.offPlanDiscountPct}%)` : '';
        upliftMetaEl.textContent = `${pb.oldRooms === 'all' ? 'כל החד׳' : pb.oldRooms + ' חד׳'} ← +${realistic.extraInteriorSqm} מ"ר (${selectedPct.toUpperCase()}${discountTxt})`;
      }
      if (oldPriceEl) oldPriceEl.textContent = fmtILS(oldPrice);
      if (oldMetaEl) oldMetaEl.textContent = `${Math.round(oldArea)} מ"ר חציוני · ${fmtNum(pb.old.medianPricePerSqm)} ₪/מ"ר (n=${pb.old.count})`;
      if (newPriceEl) newPriceEl.textContent = fmtILS(activeTargetPrice);
      if (newMetaEl) newMetaEl.textContent = `${targetSqm} מ"ר תמורה · ${fmtNum(newPpsqm)} ₪/מ"ר (n=${pb.new.count})`;
      if (btnInject) {
        btnInject.disabled = false;
        const previewPrice = Math.round(oldPrice / 10000) * 10000;
        btnInject.textContent = `העבר לסימולטור (${fmtILS(previewPrice)} · ${fmtPct(activeUplift)})`;
      }

      if (pctGrid) {
        pctGrid.classList.remove('hidden');
        const t25 = realistic.expectedNewValueP25 || oldPrice * (1 + p25Uplift / 100);
        const t50 = realistic.expectedNewValueP50 || oldPrice * (1 + p50Uplift / 100);
        const t75 = realistic.expectedNewValueP75 || oldPrice * (1 + p75Uplift / 100);
        pctGrid.innerHTML = `
          <button type="button" data-action="market-select-percentile" data-pct="p25"
            class="text-right p-2.5 rounded-lg border transition ${selectedPct === 'p25' ? 'bg-indigo-500/15 border-indigo-400/70' : 'bg-[#0a0b0f] border-[#22252f] hover:border-[#343a4c]'}">
            <div class="flex items-center justify-between text-[11px]"><span class="text-slate-400">שמרני (P25)</span><span class="text-indigo-300 font-semibold tnum">${fmtPct(p25Uplift)}</span></div>
            <div class="text-xs font-bold text-white mt-0.5 tnum">${fmtNum(newPpsqm)} ₪/מ"ר</div>
            <div class="text-[10px] text-slate-500 tnum">תמורה: ${fmtILS(t25)}</div>
          </button>
          <button type="button" data-action="market-select-percentile" data-pct="p50"
            class="text-right p-2.5 rounded-lg border transition ${selectedPct === 'p50' ? 'bg-indigo-500/15 border-indigo-400/70' : 'bg-[#0a0b0f] border-[#22252f] hover:border-[#343a4c]'}">
            <div class="flex items-center justify-between text-[11px]"><span class="text-slate-400">חציון (P50)</span><span class="text-emerald-400 font-semibold tnum">${fmtPct(p50Uplift)}</span></div>
            <div class="text-xs font-bold text-white mt-0.5 tnum">${fmtNum(newPpsqm)} ₪/מ"ר</div>
            <div class="text-[10px] text-slate-500 tnum">תמורה: ${fmtILS(t50)}</div>
          </button>
          <div class="text-right p-2.5 rounded-lg border bg-[#0a0b0f] border-[#22252f] opacity-85">
            <div class="flex items-center justify-between text-[11px]"><span class="text-slate-400">פרימיום (P75)</span><span class="text-amber-300 font-semibold tnum">${fmtPct(p75Uplift)}</span></div>
            <div class="text-xs font-bold text-white mt-0.5 tnum">${fmtNum(newPpsqm)} ₪/מ"ר</div>
            <div class="text-[10px] text-slate-500 tnum">תמורה: ${fmtILS(t75)}</div>
          </div>`;
      }
    } else {
      if (upliftEl) {
        upliftEl.textContent = 'אין מספיק נתונים';
        upliftEl.className = 'text-base font-bold text-amber-300';
      }
      if (upliftMetaEl) upliftMetaEl.textContent = 'לא נמצאו עסקאות ישנות וחדשות מספיקות לחישוב השוואה';
      if (oldPriceEl) oldPriceEl.textContent = oldPrice ? fmtILS(oldPrice) : '—';
      if (oldMetaEl) oldMetaEl.textContent = pb.old?.count ? `n=${pb.old.count}` : '—';
      if (newPriceEl) newPriceEl.textContent = '—';
      if (newMetaEl) newMetaEl.textContent = pb.new?.count ? `n=${pb.new.count}` : '—';
      if (pctGrid) pctGrid.classList.add('hidden');
      if (btnInject) {
        btnInject.disabled = true;
        btnInject.textContent = 'העבר לסימולטור (תקן 21)';
      }
    }

    if (warningsEl) {
      const warnMsgs = Array.isArray(pb.warnings)
        ? pb.warnings.map((w) => {
            if (typeof w === 'string') return w;
            if (w.code === 'area_gap_inflation') return `פערי שטח משמעותיים (+${w.rawAreaDiff} מ"ר גולמי מול +${w.extraSqm} מ"ר תמורה)`;
            if (w.code === 'high_offplan_share') return `${w.offPlanPct}% מהעסקאות החדשות הן קבלן על-הנייר`;
            if (w.code === 'year_skew') return `הפרש שנים בין קבוצת הישנות (${w.oldMedYear || '—'}) לחדשות (${w.newMedYear || '—'})`;
            if (w.code === 'hope_value_spread') return `שונות גבוהה במחיר למ"ר ישן (פי ${w.ratio})`;
            return w.code || '';
          }).filter(Boolean)
        : [];
      if (hasEnough && warnMsgs.length > 0) {
        warningsEl.classList.remove('hidden');
        warningsEl.innerHTML = warnMsgs.map((w) => `<span class="text-amber-300">- ${escHtml(w)}</span>`).join('');
      } else {
        warningsEl.classList.add('hidden');
        warningsEl.innerHTML = '';
      }
    }

    const tBar = getEl('me-transparency-bar');
    if (tBar) {
      const rawCount = stats.raw ?? stats.rawRows ?? 0;
      const cleanCount = stats.clean ?? stats.cleanDeals ?? 0;
      const mergedCount = stats.mergedSplits ?? 0;
      const filteredOut = Math.max(0, rawCount - cleanCount);
      const combText = stats.combinationDeals ? `<span class="text-indigo-300">${fmtNum(stats.combinationDeals)} קומבינציה</span>` : '';
      tBar.innerHTML = `
        <div class="bg-[#0a0b0f] border border-[#22252f] rounded-md px-2.5 py-1.5">
          <span class="text-slate-500">גולמיות:</span> <strong class="text-white tnum">${fmtNum(rawCount)}</strong>
        </div>
        <div class="bg-[#0a0b0f] border border-[#22252f] rounded-md px-2.5 py-1.5">
          <span class="text-slate-500">נקיות:</span> <strong class="text-emerald-400 tnum">${fmtNum(cleanCount)}</strong>
        </div>
        <div class="bg-[#0a0b0f] border border-[#22252f] rounded-md px-2.5 py-1.5">
          <span class="text-slate-500">פוצלו ואוחדו:</span> <strong class="text-indigo-300 tnum">${fmtNum(mergedCount)}</strong>
        </div>
        <div class="bg-[#0a0b0f] border border-[#22252f] rounded-md px-2.5 py-1.5">
          <span class="text-slate-500">סוננו:</span> <strong class="text-slate-300 tnum">${fmtNum(filteredOut)}</strong>
        </div>
        ${combText ? `<div class="col-span-2 bg-[#0a0b0f] border border-[#22252f] rounded-md px-2.5 py-1.5 tnum">${combText} · מולאו ${fmtNum(stats.inferredYearBuilt || 0)} שנות בנייה</div>` : ''}
      `;
    }

    const cagrEl = getEl('me-series-cagr');
    if (cagrEl) {
      cagrEl.textContent = uiState.loadedCagr !== null && uiState.loadedCagr !== undefined
        ? `${uiState.loadedCagr.toFixed(2)}% / שנה`
        : '— (לא זמין)';
    }

    const tbody = getEl('me-comparison-tbody');
    if (tbody && res.buckets) {
      const rows = [
        { label: 'ישן (עד 1980)', b: res.buckets.old, badge: 'בניין ישן לפ"ב' },
        { label: 'ביניים (1981–2014)', b: res.buckets.mid, badge: 'ביניים / תמ"א 38' },
        { label: 'חדש (יד2 · 2015+)', b: res.buckets.new_yad2, badge: 'בנייה חדשה' },
        { label: 'חדש מקבלן (על-הנייר)', b: res.buckets.off_plan, badge: 'פריסייל / קבלן' },
        { label: 'שנת בנייה חסרה', b: res.buckets.unknown, badge: 'ללא שנת בנייה' },
        { label: 'סה"כ עסקאות נקיות', b: res.buckets.all, badge: 'מדגם נקי כולל' }
      ].filter((r) => r.b && r.b.count > 0);

      tbody.innerHTML = rows.map(({ label, b, badge }) => `
        <tr class="hover:bg-white/[0.02] transition tnum">
          <td class="py-2.5 px-3 font-medium text-white">${escHtml(label)} <span class="text-[11px] text-slate-500 mr-1">(${badge})</span></td>
          <td class="py-2.5 px-3 text-slate-300">${fmtNum(b.count)}</td>
          <td class="py-2.5 px-3 font-semibold text-white">${fmtILS(b.medianPrice)}</td>
          <td class="py-2.5 px-3 text-slate-300">${b.medianArea ? Math.round(b.medianArea) + ' מ"ר' : '—'}</td>
          <td class="py-2.5 px-3 font-semibold text-indigo-300">${b.medianPricePerSqm ? fmtNum(b.medianPricePerSqm) + ' ₪' : '—'}</td>
        </tr>
      `).join('');
    }
  }

  /**
   * @param {{ propertyPrice?: number, pbUplift?: number, injectAppreciation?: boolean, appreciation?: number|null, pbYear?: number, label?: string }} params
   * @param {any} [overrides]
   */
  function injectIntoSimulator(params, overrides = null) {
    if (!params) return { injected: false };

    const roundedPrice = params.propertyPrice
      ? Math.round(Number(params.propertyPrice) / 10000) * 10000
      : null;
    const roundedUplift = params.pbUplift !== undefined && params.pbUplift !== null
      ? Number(Number(params.pbUplift).toFixed(1))
      : null;
    const shouldInjectApp = params.injectAppreciation !== undefined
      ? Boolean(params.injectAppreciation)
      : (params.appreciation !== null && params.appreciation !== undefined);
    const roundedApp = (shouldInjectApp && params.appreciation !== null && params.appreciation !== undefined)
      ? Math.round(Number(params.appreciation) * 4) / 4
      : null;

    if (overrides && overrides.state) {
      const targetState = overrides.state;
      targetState.mode = 'yad2';
      targetState.noPb = false;
      if (roundedPrice) targetState.propertyPrice = roundedPrice;
      if (roundedUplift !== null && targetState.advanced) targetState.advanced.pbUplift = roundedUplift;
      if (params.pbYear) targetState.pbYear = Number(params.pbYear);
      if (roundedApp !== null && targetState.advanced) targetState.advanced.appreciation = roundedApp;
      if (typeof overrides.syncDefaultEquityToRequired === 'function') overrides.syncDefaultEquityToRequired();
      if (typeof overrides.syncInputsFromState === 'function') overrides.syncInputsFromState();
      if (typeof overrides.recalculateAndRender === 'function') overrides.recalculateAndRender();
      return { injected: true, propertyPrice: roundedPrice, pbUplift: roundedUplift, appreciation: roundedApp };
    }

    if (simulatorBridge && typeof simulatorBridge.injectMarketParams === 'function') {
      simulatorBridge.injectMarketParams({
        ...params,
        propertyPrice: roundedPrice ?? params.propertyPrice,
        pbUplift: roundedUplift ?? params.pbUplift,
        appreciation: roundedApp
      });
    } else if (appStore) {
      const state = appStore.getState();
      state.mode = 'yad2';
      state.noPb = false;
      if (roundedPrice) state.propertyPrice = roundedPrice;
      if (roundedUplift !== null) state.advanced.pbUplift = roundedUplift;
      if (params.pbYear) state.pbYear = Number(params.pbYear);
      if (roundedApp !== null) state.advanced.appreciation = roundedApp;
      if (simulatorUI) {
        simulatorUI.syncDefaultEquityToRequired();
        simulatorUI.syncInputsFromState();
        simulatorUI.recalculateAndRender();
      }
      appStore.save();
    }

    switchWs('simulator');
    const summary = params.label || `מחיר ${fmtILS(roundedPrice || params.propertyPrice)}`;
    showToast(`הוזרק לסימולטור: ${summary}`);
    return { injected: true, propertyPrice: roundedPrice, pbUplift: roundedUplift, appreciation: roundedApp };
  }

  function injectCurrentResults() {
    const res = uiState.lastResult;
    const pb = res?.pbComparison;
    const realistic = pb?.realistic || {};
    const oldPrice = realistic.matchedOldPrice || pb?.old?.medianPrice;
    if (!oldPrice) return;

    const sel = getEl('me-pb-inject-percentile');
    const selectedPct = sel ? sel.value : uiState.selectedPercentile;
    const uplift = Number(((selectedPct === 'p25' ? realistic.p25 : realistic.p50) ?? pb.upliftPct ?? 0).toFixed(1));
    const applyAppreciation = Boolean(getEl('me-chk-inject-appreciation')?.checked);

    injectIntoSimulator({
      propertyPrice: oldPrice,
      pbUplift: uplift,
      injectAppreciation: applyAppreciation && uiState.loadedCagr !== null,
      appreciation: (applyAppreciation && uiState.loadedCagr !== null)
        ? Number(uiState.loadedCagr.toFixed(2))
        : null,
      label: `${fmtILS(oldPrice)} · פ"ב ${fmtPct(uplift)} (${selectedPct.toUpperCase()})`
    });
  }

  /**
   * @param {{ gush?: string|number, helka?: string|number, dossier?: any, resolvedAddress?: string|null, identity?: any, skipHistory?: boolean }} opts
   */
  async function inspectParcelDossier(opts = {}) {
    if (!overApi || !marketEngine) return;
    const preloaded = opts && opts.identity ? opts : (opts?.dossier && opts.dossier.identity ? opts.dossier : null);
    const cleanGush = String(preloaded?.identity?.gush ?? opts.gush ?? '').trim();
    const cleanHelka = String(preloaded?.identity?.helka ?? opts.helka ?? '').trim();
    const resolvedAddress = opts.resolvedAddress || null;
    if (!cleanGush || !cleanHelka) return;

    setStatus('loading', `שולף תיק נכס מלא עבור גוש <strong>${escHtml(cleanGush)}</strong> חלקה <strong>${escHtml(cleanHelka)}</strong>...`, {
      stageBadge: 'מפקח חלקה',
      subHtml: 'שולף עסקאות, שנת בנייה, זיהוי מיקרו-סביבה ומתחמי GIS',
      resetClock: true
    });
    const inspParcelBtn = getEl('me-insp-btn-parcel');
    setButtonBusy(inspParcelBtn, true, 'בודק...', 'בדוק חלקה');
    try {
      let parcelMeta = preloaded;
      let dealsRes;
      if (parcelMeta) {
        dealsRes = await overApi.getParcelDeals(cleanGush, cleanHelka, { limit: 200 });
      } else {
        const [dossierRes, pDealsRes] = await Promise.all([
          overApi.getParcelDossier(cleanGush, cleanHelka),
          overApi.getParcelDeals(cleanGush, cleanHelka, { limit: 200 })
        ]);
        if (!dossierRes?.ok) {
          if (dossierRes?.status === 404) {
            setStatus('warn', `לא נמצאה חלקה ${escHtml(cleanGush)}/${escHtml(cleanHelka)}.`);
            return;
          }
          showOfflineFallback(dossierRes?.error || `לא ניתן לשלוף תיק חלקה ${cleanGush}/${cleanHelka}`);
          return;
        }
        if (!dossierRes.data) {
          setStatus('warn', `לא נמצאה חלקה ${escHtml(cleanGush)}/${escHtml(cleanHelka)}.`);
          return;
        }
        parcelMeta = dossierRes.data;
        dealsRes = pDealsRes;
      }

      const rawDeals = dealsRes?.ok && Array.isArray(dealsRes.data) ? dealsRes.data : [];
      const summary = marketEngine.buildParcelSummary(parcelMeta, rawDeals);

      let gisMatches = { inside: [], nearby: [], totalChecked: 0 };
      let gisLookupOk = false;
      let loadedGisFc = null;
      const lat = summary.identity?.lat;
      const lon = summary.identity?.lon;
      if (Number.isFinite(lon) && Number.isFinite(lat)) {
        try {
          const fcRes = await overApi.getUrbanRenewalPolygons(lon, lat, { delta: 0.008 });
          if (fcRes?.ok && fcRes.data) {
            loadedGisFc = fcRes.data;
            gisMatches = marketEngine.findUrbanRenewalMatches(lon, lat, fcRes.data);
            gisLookupOk = true;
          }
        } catch (err) {
          log('warn', 'fetch_gis_failed', { gush: cleanGush, helka: cleanHelka, error: err?.message || String(err) });
          gisLookupOk = false;
        }
      }

      const gisComplex = gisMatches.inside.length > 0
        ? gisMatches.inside[0]
        : (gisMatches.nearby.length > 0 ? gisMatches.nearby[0] : null);
      const dossier = {
        ...summary,
        resolvedAddress,
        gisLookupOk,
        gisMatches,
        gisMatch: {
          matched: gisMatches.inside.length > 0 || gisMatches.nearby.length > 0,
          matchType: gisMatches.inside.length > 0 ? 'exact_polygon' : 'nearby',
          distanceMeters: gisComplex?.distanceMeters ?? 0,
          complex: gisComplex
        }
      };

      if (getEl('me-insp-gush') && summary.identity?.gush) getEl('me-insp-gush').value = summary.identity.gush;
      if (getEl('me-insp-helka') && summary.identity?.helka) getEl('me-insp-helka').value = summary.identity.helka;

      const currentParcelKey = `${summary.identity?.gush || cleanGush}/${summary.identity?.helka || cleanHelka}`;
      uiState.lastParcelDossier = dossier;
      uiState.lastInspectedParcelKey = currentParcelKey;
      renderParcelInspector(dossier);
      if (!opts?.skipHistory && typeof deps.onSubStateChanged === 'function') {
        deps.onSubStateChanged();
      }
      const pbTag = gisMatches.inside.length > 0 ? ' · בתוך מתחם פינוי-בינוי מוכרז' : '';
      setStatus(
        'info',
        `הושלמה בדיקת חלקה <strong>${escHtml(summary.identity.parcelKey)}</strong> (${escHtml(summary.identity.settlement || '')}) · ${summary.dealsStats.totalRaw} עסקאות היסטוריות${pbTag}`
      );

      if (Number.isFinite(lon) && Number.isFinite(lat) && typeof overApi.getParcelsAroundPoint === 'function') {
        void (async () => {
          try {
            const ptRes = await overApi.getParcelsAroundPoint({ lat, lon, radiusMeters: 550, limit: 200, deals: true, statArea: true });
            if (uiState.lastInspectedParcelKey !== currentParcelKey || !ptRes?.ok) return;
            const parcelsByKey = indexPointParcels(ptRes.data || []);
            parcelsByKey.set(currentParcelKey, {
              parcelKey: currentParcelKey,
              gush: String(cleanGush),
              helka: String(cleanHelka),
              lon,
              lat,
              buildingYearMin: summary.gazetteer?.buildingYearMin || null,
              statAreaCode: summary.socioEconomic?.statAreaCode || null,
              streets: (summary.identity?.streets || []).map((st) => String(st || '').trim()).filter(Boolean)
            });

            const gushes = Array.from(new Set([String(cleanGush), ...Array.from(parcelsByKey.values()).map((x) => x.gush).filter(Boolean)])).slice(0, 5);
            const mergedRaw = rawDeals.map((d) => ({ gush: cleanGush, helka: cleanHelka, ...d }));
            if (typeof overApi.searchDeals === 'function') {
              const gDeals = await Promise.all(gushes.map((gNum) =>
                overApi.searchDeals({ gush: Number(gNum) || gNum, sort: 'date_desc' }, { maxRows: 250, pageSize: 200 }).catch((gErr) => {
                  log('debug', 'inspector_gush_deals_err', { gush: gNum, error: gErr?.message || String(gErr) });
                  return { ok: false, data: [] };
                })
              ));
              for (let i = 0; i < gDeals.length; i++) {
                if (gDeals[i]?.ok && Array.isArray(gDeals[i].data)) mergedRaw.push(...gDeals[i].data);
              }
            }
            if (uiState.lastInspectedParcelKey !== currentParcelKey) return;

            const cleaned = marketEngine.cleanDeals(mergedRaw, { includeResidentialLegacy: true, applyIqrFilter: false });
            const taintIndex = buildParcelTaintIndex({ parcelsByKey, gisFeatureCollection: loadedGisFc, rawDeals: mergedRaw });
            const sp = computeListingSpatialValuation({
              targetLon: lon,
              targetLat: lat,
              targetParcelKey: currentParcelKey,
              targetStreet: summary.identity?.streets?.[0] || '',
              targetRooms: 3,
              targetStatArea: summary.socioEconomic?.statAreaCode || null,
              gush: cleanGush,
              helka: cleanHelka,
              parcelsByKey,
              cleanedDeals: cleaned.deals,
              taintIndex
            });
            const resolved = resolveSpatialBenchmarkForRadius(sp, 300);
            const spCard = getEl('me-insp-spatial-card');
            if (spCard && resolved.ok && uiState.lastInspectedParcelKey === currentParcelKey) {
              spCard.classList.remove('hidden');
              spCard.innerHTML = `
                <div class="flex flex-wrap items-center justify-between gap-2 border-b border-[#22252f] pb-2">
                  <span class="font-bold text-white">שמאות מיקרו-סביבתית וניקוי פ"ב (רדיוס ${resolved.radiusUsedMeters} מ׳${resolved.expandedRing ? ' מורחב' : ''})</span>
                  <span class="text-[11px] text-indigo-300 tnum">מקדם מיקום lambda_loc: x${resolved.lambdaLoc} (${fmtPct(resolved.microLocationPct)})</span>
                </div>
                <div class="grid grid-cols-2 md:grid-cols-4 gap-3 tnum">
                  <div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg p-2.5">
                    <div class="text-[10px] text-slate-500">שווי ישן נקי מפ"ב (מותאם)</div>
                    <div class="text-sm font-bold text-emerald-400 mt-0.5">${resolved.pureOldLocPpsqm ? fmtNum(resolved.pureOldLocPpsqm) + ' ₪/מ"ר' : '—'}</div>
                    <div class="text-[10px] text-slate-500">n=${resolved.pureOldCount} (N_eff=${resolved.pureOldNeff})</div>
                  </div>
                  <div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg p-2.5">
                    <div class="text-[10px] text-slate-500">עסקאות ישנות בפ"ב שסוננו</div>
                    <div class="text-sm font-bold text-amber-300 mt-0.5">${resolved.pbTaintedCount} עסקאות</div>
                    <div class="text-[10px] text-slate-500">${resolved.pbTaintedOldPpsqm ? fmtNum(resolved.pbTaintedOldPpsqm) + ' ₪/מ"ר' : 'אין זיהום בטבעת'}</div>
                  </div>
                  <div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg p-2.5">
                    <div class="text-[10px] text-slate-500">מדד חדש בסביבה (מותאם 65%)</div>
                    <div class="text-sm font-bold text-white mt-0.5">${resolved.newLocPpsqm ? fmtNum(resolved.newLocPpsqm) + ' ₪/מ"ר' : '—'}</div>
                    <div class="text-[10px] text-slate-500">n=${resolved.newCount}</div>
                  </div>
                  <div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg p-2.5">
                    <div class="text-[10px] text-slate-500">עסקאות עבר בחלקה/ברחוב</div>
                    <div class="text-sm font-bold text-indigo-300 mt-0.5">${resolved.microDealCount} עסקאות נקיות</div>
                    <div class="text-[10px] text-slate-500">גולמי x${resolved.lambdaRaw} -> מכווץ x${resolved.lambdaLoc}</div>
                  </div>
                </div>
              `;
            }
          } catch (spErr) {
            log('debug', 'inspector_spatial_failed', { parcelKey: currentParcelKey, error: spErr?.message || String(spErr) });
          }
        })();
      }
    } catch (err) {
      setStatus('error', `לא ניתן לטעון תיק חלקה (${escHtml(cleanGush)}/${escHtml(cleanHelka)}): ${escHtml(err?.message || String(err))}`);
    } finally {
      setButtonBusy(inspParcelBtn, false, 'בודק...', 'בדוק חלקה');
    }
  }

  /**
   * @param {{ skipHistory?: boolean }} [opts]
   */
  async function inspectByAddress(opts = {}) {
    if (!overApi) return;
    const city = getEl('me-insp-city')?.value?.trim() || 'רמת גן';
    const street = getEl('me-insp-street')?.value?.trim() || '';
    const number = getEl('me-insp-number')?.value?.trim() || '';
    if (!street) {
      setStatus('warn', 'יש להזין שם רחוב (ומספר בית) לחיפוש כתובת.');
      return;
    }

    const btn = getEl('me-insp-btn-address');
    setButtonBusy(btn, true, 'מחפש...', 'חפש כתובת');
    setStatus('loading', `מאתר גוש/חלקה לכתובת <strong>${escHtml(street)} ${escHtml(number)}, ${escHtml(city)}</strong>...`, {
      stageBadge: 'איתור כתובת',
      resetClock: true
    });
    try {
      uiState.lastInspectedAddressKey = `${city}|${street}|${number}`;
      const addrRes = await overApi.lookupAddress({ city, street, number });
      if (!addrRes?.ok) {
        showOfflineFallback(addrRes?.error || 'שגיאה בחיפוש כתובת');
        return;
      }
      const first = addrRes.first || addrRes.data?.[0] || null;
      const gush = first?.identity?.gush !== undefined ? String(first.identity.gush) : (first?.gush ? String(first.gush) : '');
      const helkaVal = first?.identity?.helka ?? first?.chelka ?? first?.helka;
      const helka = helkaVal !== undefined && helkaVal !== null ? String(helkaVal) : '';
      if (!gush || !helka) {
        setStatus('warn', `לא נמצאה התאמת גוש/חלקה עבור "${escHtml(street)} ${escHtml(number)}, ${escHtml(city)}". נסה לחפש לפי גוש וחלקה.`);
        return;
      }
      if (getEl('me-insp-gush')) getEl('me-insp-gush').value = gush;
      if (getEl('me-insp-helka')) getEl('me-insp-helka').value = helka;
      await inspectParcelDossier({
        gush,
        helka,
        dossier: first?.identity ? first : null,
        resolvedAddress: `${street} ${number}, ${city}`.trim(),
        skipHistory: Boolean(opts?.skipHistory)
      });
    } catch (err) {
      setStatus('error', `שגיאה באיתור הכתובת: ${escHtml(err?.message || String(err))}`);
    } finally {
      setButtonBusy(btn, false, 'מחפש...', 'חפש כתובת');
    }
  }

  /**
   * @param {{ skipHistory?: boolean }} [opts]
   */
  async function inspectByGushHelka(opts = {}) {
    const gush = getEl('me-insp-gush')?.value?.trim();
    const helka = getEl('me-insp-helka')?.value?.trim();
    if (!gush || !helka) {
      setStatus('warn', 'יש להזין מספר גוש ומספר חלקה.');
      return;
    }
    await inspectParcelDossier({ gush, helka, skipHistory: Boolean(opts?.skipHistory) });
  }

  function runInspectorSample(kind) {
    if (kind === 'pb') {
      if (getEl('me-insp-gush')) getEl('me-insp-gush').value = '6204';
      if (getEl('me-insp-helka')) getEl('me-insp-helka').value = '410';
      void inspectParcelDossier({ gush: '6204', helka: '410', resolvedAddress: 'שדרות ירושלים 39, רמת גן' });
    } else if (kind === 'renewed') {
      if (getEl('me-insp-gush')) getEl('me-insp-gush').value = '6203';
      if (getEl('me-insp-helka')) getEl('me-insp-helka').value = '138';
      void inspectParcelDossier({ gush: '6203', helka: '138', resolvedAddress: 'עוזיאל 36, רמת גן' });
    } else {
      if (getEl('me-insp-city')) getEl('me-insp-city').value = 'רמת גן';
      if (getEl('me-insp-street')) getEl('me-insp-street').value = 'ביאליק';
      if (getEl('me-insp-number')) getEl('me-insp-number').value = '10';
      void inspectByAddress();
    }
  }

  /**
   * @param {any} d
   */
  function renderParcelInspector(d) {
    const root = getEl('me-inspector-results');
    if (!root || !d) return;
    root.classList.remove('hidden');
    const spCardReset = getEl('me-insp-spatial-card');
    if (spCardReset) spCardReset.classList.add('hidden');

    const id = d.identity || {};
    const gaz = d.gazetteer || {};
    const socio = d.socioEconomic || {};
    const sig = d.renewalSignals || {};
    const stats = d.dealsStats || {};
    const pricing = stats.recentPricing || {};
    const gisBanner = getEl('me-insp-gis-banner');

    if (gisBanner) {
      const gm = d.gisMatches || {};
      const inside = Array.isArray(gm.inside) && gm.inside.length > 0
        ? gm.inside
        : (d.gisMatch?.matched && d.gisMatch?.matchType === 'exact_polygon' && d.gisMatch.complex ? [d.gisMatch.complex] : []);
      const nearby = Array.isArray(gm.nearby) ? gm.nearby : [];

      if (inside.length > 0) {
        gisBanner.className = 'space-y-2';
        gisBanner.innerHTML = inside.map((c) => {
          const mult = c.unitMultiplier ? '×' + c.unitMultiplier.toFixed(2) : '—';
          const unitsTxt = c.existingUnits && c.proposedUnits
            ? `${fmtNum(c.existingUnits)} ← ${fmtNum(c.proposedUnits)} יח״ד (+${fmtNum(c.addedUnits || (c.proposedUnits - c.existingUnits))}, מכפיל ${mult})`
            : 'נתוני יח״ד לא דווחו';
          const mavatBtn = c.mavatUrl
            ? `<a href="${escHtml(c.mavatUrl)}" target="_blank" rel="noopener noreferrer" class="px-2.5 py-1 rounded-md bg-white text-slate-950 hover:bg-slate-200 font-semibold transition">תכנית במבא״ת ↗</a>`
            : '';
          const govBtn = id.govMapUrl
            ? `<a href="${escHtml(id.govMapUrl)}" target="_blank" rel="noopener noreferrer" class="px-2.5 py-1 rounded-md bg-[#1a1d27] hover:bg-[#242836] text-slate-200 border border-[#2e3344] font-medium transition">GovMap ↗</a>`
            : '';
          return `
            <div class="rounded-xl p-4 border bg-emerald-500/[0.08] border-emerald-500/40 flex flex-wrap items-center justify-between gap-3">
              <div>
                <div class="text-xs font-bold text-emerald-300">נמצא במתחם התחדשות עירונית מוכרז (GIS הממשלתי)</div>
                <div class="text-sm font-bold text-white mt-0.5">${escHtml(c.name)} <span class="text-xs font-normal text-slate-300">(${escHtml(c.track)}${c.subTrack ? ' · ' + escHtml(c.subTrack) : ''})</span></div>
                <div class="text-[11px] text-slate-300 mt-1 tnum">
                  ${unitsTxt}
                  ${c.approvalDate ? ' · תאריך תוקף: ' + escHtml(c.approvalDate) : ''}
                  ${c.planName ? ' · תב״ע: ' + escHtml(c.planName) : ''}
                </div>
              </div>
              <div class="flex items-center gap-2 text-xs">
                <span class="px-2.5 py-1 rounded-md bg-emerald-500/20 text-emerald-200 border border-emerald-500/40 font-bold tnum">בתוך הפוליגון</span>
                ${mavatBtn}${govBtn}
              </div>
            </div>
          `;
        }).join('');
      } else if (!d.gisLookupOk) {
        gisBanner.className = 'rounded-xl p-4 border bg-amber-500/[0.06] border-amber-500/30';
        gisBanner.innerHTML = '<div class="text-xs font-semibold text-amber-300">לא ניתן לאמת קואורדינטות GIS עבור חלקה זו כרגע.</div>';
      } else {
        const nearbyHtml = nearby.length > 0
          ? `<div class="mt-2 pt-2 border-t border-[#22252f] text-[11px] text-slate-400 flex flex-wrap items-center gap-2"><span>מתחמי פ״ב מוכרזים בטווח 500 מ׳:</span>${nearby.map((n) => {
              const mult = n.unitMultiplier ? ` (×${n.unitMultiplier.toFixed(1)})` : '';
              return `<span class="px-2 py-0.5 rounded bg-[#0a0b0f] border border-[#262a36] text-slate-300 tnum">${escHtml(n.name)}${mult} · ~${n.distanceMeters} מ׳${n.mavatUrl ? ` <a href="${escHtml(n.mavatUrl)}" target="_blank" rel="noopener noreferrer" class="text-indigo-400 hover:underline mr-1">מבא״ת ↗</a>` : ''}</span>`;
            }).join('')}</div>`
          : '';
        gisBanner.className = 'rounded-xl p-4 border bg-[#13151c] border-[#22252f]';
        gisBanner.innerHTML = `
          <div class="flex flex-wrap items-center justify-between gap-2 text-xs text-slate-300">
            <span>החלקה אינה נמצאת בתוך פוליגון התחדשות עירונית מאושר במאגר GIS (נבדקו ${gm.totalChecked || 0} מתחמים ברדיוס 500 מ׳).</span>
            ${id.govMapUrl ? `<a href="${escHtml(id.govMapUrl)}" target="_blank" rel="noopener noreferrer" class="px-2.5 py-1 rounded-md bg-[#1a1d27] hover:bg-[#242836] text-slate-200 border border-[#2e3344] font-medium">GovMap ↗</a>` : ''}
          </div>
          ${nearbyHtml}
        `;
      }
    }

    const sigBox = getEl('me-insp-renewal-signals');
    if (sigBox) {
      const badges = [];
      if (sig.combinationCount > 0) {
        badges.push(`<span class="px-2 py-0.5 rounded bg-indigo-500/15 text-indigo-300 border border-indigo-500/35">${sig.combinationCount} עסקאות קומבינציה בבניין</span>`);
      }
      if (sig.isMixedEra) {
        badges.push('<span class="px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/35">נרשמו דורות בנייה חדשים בחלקה (בניין שהתחדש)</span>');
      }
      if (sig.minYearBuilt) {
        badges.push(`<span class="px-2 py-0.5 rounded bg-[#181b24] text-slate-300 border border-[#272b38]">שנת בנייה בעסקאות: ${sig.minYearBuilt}</span>`);
      }
      if (badges.length > 0) {
        sigBox.classList.remove('hidden');
        sigBox.innerHTML = badges.join('');
      } else {
        sigBox.classList.add('hidden');
        sigBox.innerHTML = '';
      }
    }

    const setText = (elId, txt) => {
      const el = getEl(elId);
      if (el) el.textContent = txt;
    };

    setText('me-insp-identity-val', `גוש ${id.gush} / חלקה ${id.helka}`);
    setText('me-insp-identity-meta', id.addresses && id.addresses.length > 0 ? id.addresses.slice(0, 2).join(' · ') : (d.resolvedAddress || '—'));

    const govLink = getEl('me-insp-govmap-link');
    if (govLink) {
      if (id.govMapUrl) {
        govLink.href = id.govMapUrl;
        govLink.classList.remove('hidden');
      } else {
        govLink.classList.add('hidden');
      }
    }

    const yrVal = gaz.buildingYearMin || sig.minYearBuilt;
    setText('me-insp-gaz-val', yrVal ? `בנייה ${yrVal}` : 'לא ידוע');
    setText('me-insp-gaz-meta', `${gaz.floorsMax ? gaz.floorsMax + ' קומות · ' : ''}${gaz.dwellings ? gaz.dwellings + ' יח״ד' : 'ללא פירוט מבנה'}`);

    setText('me-insp-socio-val', socio.eshkol ? `אשכול ${socio.eshkol}/10` : '—');
    setText('me-insp-socio-meta', id.settlement || (socio.statAreaCode ? `אזור ${socio.statAreaCode}` : '—'));

    setText('me-insp-price-val', pricing.medianPrice ? fmtILS(pricing.medianPrice) : '—');
    setText('me-insp-price-meta', pricing.medianPricePerSqm ? `${fmtNum(pricing.medianPricePerSqm)} ₪/מ"ר (n=${pricing.count || 0})` : `${stats.totalCleanApt || 0} עסקאות נקיות`);

    const btnPriceInject = getEl('me-insp-btn-inject-price');
    if (btnPriceInject) {
      btnPriceInject.classList.toggle('hidden', !pricing.medianPrice);
    }

    setText('me-insp-deals-count', `(${stats.totalCleanApt || 0} נקיות מתוך ${stats.totalRaw || 0} גולמיות)`);
    const dealsTbody = getEl('me-insp-deals-tbody');
    if (dealsTbody && Array.isArray(d.timeline)) {
      if (d.timeline.length === 0) {
        dealsTbody.innerHTML = '<tr><td colspan="7" class="py-4 text-center text-slate-500">אין היסטוריית עסקאות רשומה לחלקה זו</td></tr>';
      } else {
        dealsTbody.innerHTML = d.timeline.slice(0, 60).map((row) => {
          const isComb = marketEngine && row.nature === marketEngine.COMBINATION_NATURE;
          const rowCls = isComb ? 'bg-amber-500/[0.06] tnum' : 'hover:bg-white/[0.02] tnum';
          const natureBadge = isComb
            ? '<span class="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30 font-medium">קומבינציה</span>'
            : escHtml(row.nature || '—');
          const partialTag = row.portion > 0 && row.portion < 0.95
            ? ` <span class="text-[10px] text-amber-400">(${Math.round(row.portion * 100)}%)</span>`
            : '';
          return `
            <tr class="${rowCls}">
              <td class="py-2 px-2.5 text-slate-300 whitespace-nowrap">${escHtml(row.dateIso || row.dealDate || '—')}</td>
              <td class="py-2 px-2.5 text-slate-300">${natureBadge}${partialTag}</td>
              <td class="py-2 px-2.5 text-slate-300">${row.rooms > 0 ? row.rooms : '—'}</td>
              <td class="py-2 px-2.5 text-slate-300">${row.areaSqm > 0 ? Math.round(row.areaSqm) + ' מ"ר' : '—'}</td>
              <td class="py-2 px-2.5 text-slate-300">${row.yearBuilt > 0 ? row.yearBuilt : '—'}</td>
              <td class="py-2 px-2.5 font-semibold text-white">${fmtILS(row.amount)}</td>
              <td class="py-2 px-2.5 text-indigo-300">${row.pricePerSqm > 0 ? fmtNum(row.pricePerSqm) + ' ₪' : '—'}</td>
            </tr>
          `;
        }).join('');
      }
    }
  }

  function injectParcelPrice() {
    const d = uiState.lastParcelDossier;
    const medianPrice = d?.dealsStats?.recentPricing?.medianPrice;
    if (!medianPrice) return;
    injectIntoSimulator({
      propertyPrice: medianPrice,
      label: `שווי חלקה ${d.identity?.gush}/${d.identity?.helka}: ${fmtILS(medianPrice)}`
    });
  }

  function getRouteSnapshot() {
    return {
      marketMode: uiState.sourceMode || 'live',
      marketCity: getEl('me-city')?.value?.trim() || '',
      marketNeighbourhood: getEl('me-neighbourhood')?.value?.trim() || '',
      gush: getEl('me-insp-gush')?.value?.trim() || '',
      helka: getEl('me-insp-helka')?.value?.trim() || '',
      inspCity: getEl('me-insp-city')?.value?.trim() || '',
      inspStreet: getEl('me-insp-street')?.value?.trim() || '',
      inspNumber: getEl('me-insp-number')?.value?.trim() || ''
    };
  }

  function applyRouteState(route = {}) {
    const targetMode = route.marketMode || 'live';
    setSourceMode(targetMode, { skipHistory: true });

    if (targetMode === 'inspector') {
      if (route.gush && route.helka) {
        if (getEl('me-insp-gush')) getEl('me-insp-gush').value = route.gush;
        if (getEl('me-insp-helka')) getEl('me-insp-helka').value = route.helka;
        if (uiState.lastInspectedParcelKey !== `${route.gush}/${route.helka}`) {
          void inspectByGushHelka({ skipHistory: true });
        }
      } else if (route.inspStreet) {
        if (route.inspCity && getEl('me-insp-city')) getEl('me-insp-city').value = route.inspCity;
        if (getEl('me-insp-street')) getEl('me-insp-street').value = route.inspStreet;
        if (route.inspNumber !== undefined && getEl('me-insp-number')) getEl('me-insp-number').value = route.inspNumber;
        const addrKey = `${route.inspCity || ''}|${route.inspStreet}|${route.inspNumber || ''}`;
        if (uiState.lastInspectedAddressKey !== addrKey) {
          void inspectByAddress({ skipHistory: true });
        }
      }
    } else if (targetMode === 'live') {
      if (route.marketCity && getEl('me-city')) getEl('me-city').value = route.marketCity;
      if (route.marketNeighbourhood && getEl('me-neighbourhood')) getEl('me-neighbourhood').value = route.marketNeighbourhood;
    }
  }

  function init() {
    populateCitiesDatalist(POPULAR_CITIES);
    const cityInp = getEl('me-city');
    if (cityInp) {
      cityInp.addEventListener('change', () => { void loadAreasForCity(cityInp.value.trim()); });
    }
    const csvInp = getEl('me-csv-input');
    if (csvInp) {
      csvInp.addEventListener('change', (e) => {
        const file = /** @type {HTMLInputElement} */ (e.target)?.files?.[0];
        if (file) void handleCsvFile(file);
      });
    }
    ['me-years', 'me-old-rooms', 'me-new-rooms', 'me-chk-exclude-partial', 'me-chk-legacy', 'me-pb-extra-sqm', 'me-pb-offplan-discount', 'me-pb-inject-percentile'].forEach((id) => {
      const el = getEl(id);
      if (el) {
        el.addEventListener('change', () => reanalyzeLoadedData());
      }
    });
    if (appStore && typeof appStore.on === 'function') {
      appStore.on('workspace:changed', (ws) => {
        if (ws === 'market' && !uiState.settlementsLoaded) {
          void loadSettlementsDatalist();
        }
      });
    }
  }

  return {
    init,
    setOverApi,
    getRouteSnapshot,
    applyRouteState,
    togglePanel,
    setSourceMode,
    clearNeighbourhood,
    openInspector,
    openParcelInspector,
    loadAreasForCity,
    runLiveAnalysis,
    openCsvPicker,
    handleCsvFile,
    reanalyzeLoadedData,
    renderResults,
    setExtraSqm,
    selectPercentile,
    injectIntoSimulator,
    injectCurrentResults,
    inspectParcelDossier,
    inspectByAddress,
    inspectByGushHelka,
    runInspectorSample,
    renderParcelInspector,
    injectParcelPrice,
    destroy: () => statusCtrl.destroy(),
    getUiState: () => uiState
  };
}

export default createMarketUI;
