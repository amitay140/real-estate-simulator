/**
 * src/client/workspaces/market-ui.js
 * Workspace 2 UI Controller: Market & GIS Research + Parcel Inspector + 1-click Simulator Injection.
 * Pure ES Module without inline handlers or global window assumptions.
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
    lastParcelDossier: null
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

  function switchWs(target) {
    if (typeof deps.switchWorkspace === 'function') {
      deps.switchWorkspace(target);
    } else if (simulatorUI && typeof simulatorUI.switchWorkspace === 'function') {
      simulatorUI.switchWorkspace(target);
    }
  }

  /**
   * @param {'info'|'loading'|'warn'|'error'} type
   * @param {string} htmlMsg
   */
  function setStatus(type, htmlMsg) {
    const banner = getEl('me-status-banner');
    if (!banner) return;
    banner.classList.remove('hidden');
    const styles = {
      info: 'bg-indigo-500/10 border-indigo-500/30 text-indigo-200',
      loading: 'bg-[#13151c] border-indigo-500/40 text-indigo-200',
      warn: 'bg-amber-500/10 border-amber-500/35 text-amber-200',
      error: 'bg-rose-500/10 border-rose-500/35 text-rose-200'
    };
    banner.className = `rounded-xl px-4 py-3 text-xs border flex flex-wrap items-center justify-between gap-2 ${styles[type] || styles.info}`;
    banner.innerHTML = htmlMsg;
  }

  function clearStatus() {
    const banner = getEl('me-status-banner');
    if (banner) banner.classList.add('hidden');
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
   */
  function setSourceMode(mode) {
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
    switchWs('market');
    setSourceMode('inspector');
    if (city && getEl('me-insp-city')) getEl('me-insp-city').value = city;
    if (street && getEl('me-insp-street')) getEl('me-insp-street').value = street;
    if (number && getEl('me-insp-number')) getEl('me-insp-number').value = String(number);
    if (city && street && number) {
      void inspectByAddress();
    }
  }

  async function loadSettlementsDatalist() {
    if (!overApi || typeof overApi.getSettlements !== 'function') return;
    try {
      const res = await overApi.getSettlements();
      const datalist = getEl('me-cities-datalist');
      if (datalist && res?.ok && Array.isArray(res.data)) {
        const names = res.data
          .map((s) => (typeof s === 'string' ? s : (s.settlement || s.city || s.name || '')))
          .filter(Boolean);
        datalist.innerHTML = Array.from(new Set(names))
          .map((n) => `<option value="${escHtml(n)}">`)
          .join('');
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

    setStatus('loading', `שולף נתוני אמת עבור <strong>${escHtml(city)}${neighbourhood ? ' · ' + escHtml(neighbourhood) : ''}</strong>...`);
    if (btn) btn.disabled = true;

    try {
      void loadAreasForCity(city);
      const [dealsRes, seriesRes] = await Promise.all([
        overApi.searchDeals({
          settlement: city,
          neighbourhood: neighbourhood || undefined,
          date_from: `${minYear}-01-01`,
          sort: 'date_desc'
        }, { maxRows: 3000, pageSize: 200 }),
        overApi.getSeries({
          settlement: city,
          neighbourhood: neighbourhood || undefined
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
      clearStatus();
    } catch (err) {
      showOfflineFallback(err?.message || 'שגיאת חיבור');
    } finally {
      if (btn) btn.disabled = false;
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
      if (btnInject) btnInject.disabled = false;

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
      if (btnInject) btnInject.disabled = true;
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
      const rawCount = stats.rawRows ?? 0;
      const cleanCount = stats.cleanDeals ?? 0;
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
        { label: 'שנת בנייה חסרה', b: res.buckets.unknown, badge: 'ללא שנת בנייה' }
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
   * @param {{ gush: string, helka: string, resolvedAddress?: string|null }} opts
   */
  async function inspectParcelDossier({ gush, helka, resolvedAddress = null }) {
    if (!overApi || !marketEngine) return;
    const cleanGush = String(gush || '').trim();
    const cleanHelka = String(helka || '').trim();
    if (!cleanGush || !cleanHelka) return;

    setStatus('loading', `שולף תיק נכס מלא עבור גוש <strong>${escHtml(cleanGush)}</strong> חלקה <strong>${escHtml(cleanHelka)}</strong>...`);
    try {
      const [dossierRes, dealsRes] = await Promise.all([
        overApi.getParcelDossier(cleanGush, cleanHelka).catch((err) => {
          log('warn', 'fetch_parcel_info_failed', { gush: cleanGush, helka: cleanHelka, error: err?.message || String(err) });
          return { ok: false, data: null };
        }),
        overApi.getParcelDeals(cleanGush, cleanHelka, { limit: 200 })
      ]);

      const parcelMeta = dossierRes?.ok ? dossierRes.data : null;
      const rawDeals = dealsRes?.ok && Array.isArray(dealsRes.data) ? dealsRes.data : [];
      const summary = marketEngine.buildParcelSummary(parcelMeta, rawDeals);

      let gisMatches = { inside: [], nearby: [] };
      let gisLookupOk = false;
      const lat = summary.identity?.lat;
      const lon = summary.identity?.lon;
      if (Number.isFinite(lon) && Number.isFinite(lat)) {
        try {
          const fcRes = await overApi.getUrbanRenewalPolygons(lon, lat, { delta: 0.008 });
          if (fcRes?.ok && fcRes.data) {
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
        gisMatch: {
          matched: gisMatches.inside.length > 0 || gisMatches.nearby.length > 0,
          matchType: gisMatches.inside.length > 0 ? 'exact_polygon' : 'nearby',
          distanceMeters: gisComplex?.distanceMeters ?? 0,
          complex: gisComplex
        }
      };

      uiState.lastParcelDossier = dossier;
      renderParcelInspector(dossier);
      clearStatus();
    } catch (err) {
      setStatus('error', `לא ניתן לטעון תיק חלקה (${escHtml(cleanGush)}/${escHtml(cleanHelka)}): ${escHtml(err?.message || String(err))}`);
    }
  }

  async function inspectByAddress() {
    if (!overApi) return;
    const city = getEl('me-insp-city')?.value?.trim() || 'רמת גן';
    const street = getEl('me-insp-street')?.value?.trim() || '';
    const number = getEl('me-insp-number')?.value?.trim() || '';
    if (!street) {
      setStatus('warn', 'יש להזין שם רחוב (ומספר בית) לחיפוש כתובת.');
      return;
    }

    setStatus('loading', `מאתר גוש/חלקה לכתובת <strong>${escHtml(street)} ${escHtml(number)}, ${escHtml(city)}</strong>...`);
    try {
      const addrRes = await overApi.lookupAddress({ city, street, number });
      const first = addrRes?.ok ? (addrRes.first || addrRes.data?.[0]) : null;
      const gush = first?.gush ? String(first.gush) : '';
      const helka = first?.chelka || first?.helka ? String(first.chelka || first.helka) : '';
      if (!gush || !helka) {
        setStatus('warn', `לא נמצאה התאמת גוש/חלקה עבור "${escHtml(street)} ${escHtml(number)}, ${escHtml(city)}". נסה לחפש לפי גוש וחלקה.`);
        return;
      }
      if (getEl('me-insp-gush')) getEl('me-insp-gush').value = gush;
      if (getEl('me-insp-helka')) getEl('me-insp-helka').value = helka;
      await inspectParcelDossier({
        gush,
        helka,
        resolvedAddress: `${street} ${number}, ${city}`.trim()
      });
    } catch (err) {
      setStatus('error', `שגיאה באיתור הכתובת: ${escHtml(err?.message || String(err))}`);
    }
  }

  async function inspectByGushHelka() {
    const gush = getEl('me-insp-gush')?.value?.trim();
    const helka = getEl('me-insp-helka')?.value?.trim();
    if (!gush || !helka) {
      setStatus('warn', 'יש להזין מספר גוש ומספר חלקה.');
      return;
    }
    await inspectParcelDossier({ gush, helka });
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

    const id = d.identity || {};
    const gaz = d.gazetteer || {};
    const socio = d.socioEconomic || {};
    const sig = d.renewalSignals || {};
    const stats = d.dealsStats || {};
    const pricing = stats.recentPricing || {};
    const gisBanner = getEl('me-insp-gis-banner');

    if (gisBanner) {
      const gis = d.gisMatch || {};
      if (gis.matched && gis.complex) {
        const c = gis.complex;
        gisBanner.className = 'rounded-xl p-4 border bg-emerald-500/[0.08] border-emerald-500/40 flex flex-wrap items-center justify-between gap-3';
        gisBanner.innerHTML = `
          <div>
            <div class="text-xs font-bold text-emerald-300">נמצא במתחם התחדשות עירונית רשמי (GIS הממשלתי)</div>
            <div class="text-sm font-bold text-white mt-0.5">${escHtml(c.name)} <span class="text-xs font-normal text-slate-300">(${escHtml(c.track)}${c.subTrack ? ' · ' + escHtml(c.subTrack) : ''})</span></div>
            <div class="text-[11px] text-slate-300 mt-1">
              ${c.existingUnits ? 'יח״ד קיימות: ' + escHtml(c.existingUnits) + ' · ' : ''}
              ${c.proposedUnits ? 'יח״ד מתוכננות: ' + escHtml(c.proposedUnits) + ' · ' : ''}
              ${c.approvalDate ? 'תאריך הכרזה/תוקף: ' + escHtml(c.approvalDate) + ' · ' : ''}
              ${c.planName ? 'תב״ע: ' + escHtml(c.planName) : ''}
            </div>
          </div>
          <span class="px-2.5 py-1 rounded-md bg-emerald-500/20 text-emerald-200 border border-emerald-500/40 text-xs font-bold tnum">
            ${gis.matchType === 'exact_polygon' ? 'בתוך הפוליגון' : `קרוב (${gis.distanceMeters} מ׳)`}
          </span>
        `;
      } else if (!d.gisLookupOk) {
        gisBanner.className = 'rounded-xl p-4 border bg-amber-500/[0.06] border-amber-500/30';
        gisBanner.innerHTML = '<div class="text-xs font-semibold text-amber-300">לא ניתן לאמת קואורדינטות GIS עבור חלקה זו כרגע.</div>';
      } else {
        gisBanner.className = 'rounded-xl p-4 border bg-[#13151c] border-[#22252f]';
        gisBanner.innerHTML = '<div class="text-xs text-slate-300">החלקה אינה נמצאת בתוך פוליגון התחדשות עירונית מאושר במאגר GIS (נבדק ברדיוס 500 מ׳).</div>';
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
      dealsTbody.innerHTML = d.timeline.slice(0, 60).map((row) => `
        <tr class="hover:bg-white/[0.02] tnum">
          <td class="py-2 px-2.5 text-slate-300">${escHtml(row.dealDate || '—')}</td>
          <td class="py-2 px-2.5 text-slate-300">${escHtml(row.nature || '—')}</td>
          <td class="py-2 px-2.5 text-slate-300">${row.rooms || '—'}</td>
          <td class="py-2 px-2.5 text-slate-300">${row.areaSqm ? Math.round(row.areaSqm) + ' מ"ר' : '—'}</td>
          <td class="py-2 px-2.5 text-slate-300">${row.yearBuilt || '—'}</td>
          <td class="py-2 px-2.5 font-semibold text-white">${fmtILS(row.amount)}</td>
          <td class="py-2 px-2.5 text-indigo-300">${row.pricePerSqm ? fmtNum(row.pricePerSqm) + ' ₪' : '—'}</td>
        </tr>
      `).join('');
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

  function init() {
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
  }

  return {
    init,
    setOverApi,
    togglePanel,
    setSourceMode,
    clearNeighbourhood,
    openInspector,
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
    getUiState: () => uiState
  };
}

export default createMarketUI;
