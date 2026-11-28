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
 * @param {object} [deps]
 */
export function createMarketUI(deps = {}) {
  const marketEngine = deps.marketEngine;
  const overApi = deps.overApi;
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
    if (forceState !== false) {
      switchWs('market');
    } else {
      switchWs('simulator');
    }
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
      loadSettlementsDatalist();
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
      inspectByAddress();
    }
  }

  async function loadSettlementsDatalist() {
    if (!overApi || typeof overApi.fetchSettlements !== 'function') return;
    try {
      const list = await overApi.fetchSettlements();
      const datalist = getEl('me-cities-datalist');
      if (datalist && Array.isArray(list)) {
        datalist.innerHTML = list
          .map((s) => `<option value="${escHtml(s.city || s.name || s)}">`)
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
    if (!overApi || typeof overApi.fetchAreas !== 'function') return;
    try {
      const areas = await overApi.fetchAreas(city);
      const datalist = getEl('me-neighbourhoods-datalist');
      if (datalist && Array.isArray(areas)) {
        const names = areas
          .map((a) => a.neighbourhood || a.name || a)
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
    const maxAgeYears = yearsVal === 'all' ? null : Number(yearsVal);
    const oldRooms = getEl('me-old-rooms')?.value || '3';
    const newRooms = getEl('me-new-rooms')?.value || '4';
    const excludePartial = Boolean(getEl('me-chk-exclude-partial')?.checked);
    const allowLegacyNature = Boolean(getEl('me-chk-legacy')?.checked);
    const extraSqm = Number(getEl('me-pb-extra-sqm')?.value) || 0;
    const offPlanDiscountPct = Number(getEl('me-pb-offplan-discount')?.value) || 0;
    return {
      maxAgeYears,
      oldRoomsFilter: oldRooms,
      newRoomsFilter: newRooms,
      excludePartial,
      allowLegacyNature,
      extraSqm,
      offPlanDiscountPct
    };
  }

  async function runLiveAnalysis() {
    const city = getEl('me-city')?.value?.trim() || 'רמת גן';
    const neighbourhood = getEl('me-neighbourhood')?.value?.trim() || '';
    const yearsVal = getEl('me-years')?.value || '3';
    const yearsNum = yearsVal === 'all' ? 6 : Number(yearsVal);
    const minYear = Math.max(2015, new Date().getFullYear() - yearsNum + 1);
    const btn = getEl('me-btn-analyze');

    setStatus('loading', `שולף נתוני אמת מ-over.org.il עבור <strong>${escHtml(city)}${neighbourhood ? ' · ' + escHtml(neighbourhood) : ''}</strong>...`);
    if (btn) btn.disabled = true;

    try {
      loadAreasForCity(city);
      const [deals, series] = await Promise.all([
        overApi.fetchDeals({ city, neighbourhood: neighbourhood || undefined, minYear, limit: 3000 }),
        overApi.fetchSeries({ city, neighbourhood: neighbourhood || undefined }).catch((err) => {
          log('warn', 'fetch_series_failed', { city, error: err?.message || String(err) });
          return [];
        })
      ]);

      if (!Array.isArray(deals) || deals.length === 0) {
        setStatus('warn', `לא נמצאו עסקאות ב-over.org.il עבור "${escHtml(city)}${neighbourhood ? ' / ' + escHtml(neighbourhood) : ''}". נסה לנקות את שם השכונה או להעלות CSV.`);
        if (btn) btn.disabled = false;
        return;
      }

      uiState.loadedDeals = deals;
      uiState.loadedSourceLabel = `${city}${neighbourhood ? ' · ' + neighbourhood : ' (כלל העיר)'} — ${deals.length.toLocaleString('en-US')} עסקאות גולמיות`;
      uiState.loadedCagr = marketEngine.computeSeriesCagr(series, Math.min(5, yearsNum));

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
    if (!file) return;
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
    const res = marketEngine.analyzeMarket(uiState.loadedDeals, opts);
    uiState.lastResult = res;
    renderResults(res);
  }

  function setExtraSqm(sqm) {
    const inp = getEl('me-pb-extra-sqm');
    if (inp) inp.value = String(sqm);
    [12, 20, 25].forEach((preset) => {
      const btn = getEl(`me-btn-sqm-${preset}`);
      if (!btn) return;
      if (Number(sqm) === preset) {
        btn.className = 'px-2 py-0.5 rounded text-[11px] font-semibold bg-indigo-500 text-white transition tnum';
      } else {
        btn.className = 'px-2 py-0.5 rounded text-[11px] font-medium text-slate-400 hover:text-white transition tnum';
      }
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

    const pb = res.pbEstimate;
    const tr = res.cleaningReport;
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

    if (pb && pb.sufficient) {
      const activePctObj = pb.percentiles ? (pb.percentiles[selectedPct] || pb.percentiles.p50) : null;
      const activeUplift = activePctObj ? activePctObj.upliftPct : pb.upliftPct;
      const activeTargetPrice = activePctObj ? activePctObj.targetPrice : pb.newReplacementPrice;

      if (upliftEl) {
        upliftEl.textContent = fmtPct(activeUplift);
        upliftEl.className = `text-xl font-bold tnum ${activeUplift >= 0 ? 'text-indigo-300' : 'text-rose-400'}`;
      }
      if (upliftMetaEl) {
        const discountTxt = pb.offPlanDiscountPct > 0 ? ` · אחרי הנחת 20/80 (${pb.offPlanDiscountPct}%)` : '';
        upliftMetaEl.textContent = `${pb.oldLabel} ← +${pb.extraSqm} מ"ר (${selectedPct.toUpperCase()}${discountTxt})`;
      }
      if (oldPriceEl) oldPriceEl.textContent = fmtILS(pb.oldPrice);
      if (oldMetaEl) oldMetaEl.textContent = `${pb.oldSqm} מ"ר חציוני · ${fmtNum(pb.oldPricePerSqm)} ₪/מ"ר (n=${pb.oldCount})`;
      if (newPriceEl) newPriceEl.textContent = fmtILS(activeTargetPrice);
      if (newMetaEl) newMetaEl.textContent = `${pb.targetSqm} מ"ר תמורה · ${fmtNum(activePctObj ? activePctObj.pricePerSqm : pb.newPricePerSqm)} ₪/מ"ר (n=${pb.newCount})`;
      if (btnInject) btnInject.disabled = false;

      if (pctGrid && pb.percentiles) {
        pctGrid.classList.remove('hidden');
        const p25 = pb.percentiles.p25;
        const p50 = pb.percentiles.p50;
        const p75 = pb.percentiles.p75;
        pctGrid.innerHTML = `
          <button type="button" data-action="market-select-percentile" data-pct="p25"
            class="text-right p-2.5 rounded-lg border transition ${selectedPct === 'p25' ? 'bg-indigo-500/15 border-indigo-400/70' : 'bg-[#0a0b0f] border-[#22252f] hover:border-[#343a4c]'}">
            <div class="flex items-center justify-between text-[11px]"><span class="text-slate-400">שמרני (P25)</span><span class="text-indigo-300 font-semibold tnum">${fmtPct(p25.upliftPct)}</span></div>
            <div class="text-xs font-bold text-white mt-0.5 tnum">${fmtNum(p25.pricePerSqm)} ₪/מ"ר</div>
            <div class="text-[10px] text-slate-500 tnum">תמורה: ${fmtILS(p25.targetPrice)}</div>
          </button>
          <button type="button" data-action="market-select-percentile" data-pct="p50"
            class="text-right p-2.5 rounded-lg border transition ${selectedPct === 'p50' ? 'bg-indigo-500/15 border-indigo-400/70' : 'bg-[#0a0b0f] border-[#22252f] hover:border-[#343a4c]'}">
            <div class="flex items-center justify-between text-[11px]"><span class="text-slate-400">חציון (P50)</span><span class="text-emerald-400 font-semibold tnum">${fmtPct(p50.upliftPct)}</span></div>
            <div class="text-xs font-bold text-white mt-0.5 tnum">${fmtNum(p50.pricePerSqm)} ₪/מ"ר</div>
            <div class="text-[10px] text-slate-500 tnum">תמורה: ${fmtILS(p50.targetPrice)}</div>
          </button>
          <div class="text-right p-2.5 rounded-lg border bg-[#0a0b0f] border-[#22252f] opacity-85">
            <div class="flex items-center justify-between text-[11px]"><span class="text-slate-400">פרימיום (P75)</span><span class="text-amber-300 font-semibold tnum">${fmtPct(p75.upliftPct)}</span></div>
            <div class="text-xs font-bold text-white mt-0.5 tnum">${fmtNum(p75.pricePerSqm)} ₪/מ"ר</div>
            <div class="text-[10px] text-slate-500 tnum">תמורה: ${fmtILS(p75.targetPrice)}</div>
          </div>`;
      }
    } else {
      if (upliftEl) {
        upliftEl.textContent = 'אין מספיק נתונים';
        upliftEl.className = 'text-base font-bold text-amber-300';
      }
      if (upliftMetaEl) upliftMetaEl.textContent = pb ? pb.reason : 'לא נמצאו עסקאות ישנות וחדשות מספיקות';
      if (oldPriceEl) oldPriceEl.textContent = pb && pb.oldPrice ? fmtILS(pb.oldPrice) : '—';
      if (oldMetaEl) oldMetaEl.textContent = pb && pb.oldCount ? `n=${pb.oldCount}` : '—';
      if (newPriceEl) newPriceEl.textContent = '—';
      if (newMetaEl) newMetaEl.textContent = pb && pb.newCount ? `n=${pb.newCount}` : '—';
      if (pctGrid) pctGrid.classList.add('hidden');
      if (btnInject) btnInject.disabled = true;
    }

    if (warningsEl) {
      if (pb && pb.sufficient && pb.warnings && pb.warnings.length > 0) {
        warningsEl.classList.remove('hidden');
        warningsEl.innerHTML = pb.warnings.map((w) => `<span class="text-amber-300">- ${escHtml(w)}</span>`).join('');
      } else {
        warningsEl.classList.add('hidden');
        warningsEl.innerHTML = '';
      }
    }

    const tBar = getEl('me-transparency-bar');
    if (tBar && tr) {
      const combText = tr.keptCombination ? `<span class="text-indigo-300">${fmtNum(tr.keptCombination)} קומבינציה</span>` : '';
      tBar.innerHTML = `
        <div class="bg-[#0a0b0f] border border-[#22252f] rounded-md px-2.5 py-1.5">
          <span class="text-slate-500">גולמיות:</span> <strong class="text-white tnum">${fmtNum(tr.rawCount)}</strong>
        </div>
        <div class="bg-[#0a0b0f] border border-[#22252f] rounded-md px-2.5 py-1.5">
          <span class="text-slate-500">נקיות:</span> <strong class="text-emerald-400 tnum">${fmtNum(tr.cleanCount)}</strong>
        </div>
        <div class="bg-[#0a0b0f] border border-[#22252f] rounded-md px-2.5 py-1.5">
          <span class="text-slate-500">פוצלו ואוחדו:</span> <strong class="text-indigo-300 tnum">${fmtNum(tr.mergedSplitCount)}</strong>
        </div>
        <div class="bg-[#0a0b0f] border border-[#22252f] rounded-md px-2.5 py-1.5">
          <span class="text-slate-500">סוננו:</span> <strong class="text-slate-300 tnum">${fmtNum(tr.filteredOutTotal)}</strong>
        </div>
        ${combText ? `<div class="col-span-2 bg-[#0a0b0f] border border-[#22252f] rounded-md px-2.5 py-1.5 tnum">${combText} · מולאו ${fmtNum(tr.filledYearBuilt)} שנות בנייה</div>` : ''}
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
        { key: 'old', b: res.buckets.old, badge: 'בניין ישן לפ"ב' },
        { key: 'mid', b: res.buckets.mid, badge: 'ביניים / תמ"א 38' },
        { key: 'new', b: res.buckets.new, badge: 'בנייה חדשה' },
        { key: 'unknown', b: res.buckets.unknown, badge: 'שנת בנייה חסרה' }
      ].filter((r) => r.b && r.b.count > 0);

      tbody.innerHTML = rows.map(({ b, badge }) => `
        <tr class="hover:bg-white/[0.02] transition tnum">
          <td class="py-2.5 px-3 font-medium text-white">${escHtml(b.label)} <span class="text-[11px] text-slate-500 mr-1">(${badge})</span></td>
          <td class="py-2.5 px-3 text-slate-300">${fmtNum(b.count)}</td>
          <td class="py-2.5 px-3 font-semibold text-white">${fmtILS(b.medianPrice)}</td>
          <td class="py-2.5 px-3 text-slate-300">${b.medianSqm ? Math.round(b.medianSqm) + ' מ"ר' : '—'}</td>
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
    if (!res || !res.pbEstimate || !res.pbEstimate.sufficient) return;

    const pb = res.pbEstimate;
    const sel = getEl('me-pb-inject-percentile');
    const selectedPct = sel ? sel.value : uiState.selectedPercentile;
    const activePctObj = pb.percentiles ? (pb.percentiles[selectedPct] || pb.percentiles.p50) : null;
    const uplift = Number((activePctObj ? activePctObj.upliftPct : pb.upliftPct).toFixed(1));
    const applyAppreciation = Boolean(getEl('me-chk-inject-appreciation')?.checked);

    injectIntoSimulator({
      propertyPrice: pb.oldPrice,
      pbUplift: uplift,
      injectAppreciation: applyAppreciation && uiState.loadedCagr !== null,
      appreciation: (applyAppreciation && uiState.loadedCagr !== null)
        ? Number(uiState.loadedCagr.toFixed(2))
        : null,
      label: `${fmtILS(pb.oldPrice)} · פ"ב ${fmtPct(uplift)} (${selectedPct.toUpperCase()})`
    });
  }

  /**
   * @param {{ gush: string, helka: string, resolvedAddress?: string|null }} opts
   */
  async function inspectParcelDossier({ gush, helka, resolvedAddress = null }) {
    const cleanGush = String(gush || '').trim();
    const cleanHelka = String(helka || '').trim();
    if (!cleanGush || !cleanHelka) return;

    setStatus('loading', `שולף תיק נכס מלא עבור גוש <strong>${escHtml(cleanGush)}</strong> חלקה <strong>${escHtml(cleanHelka)}</strong>...`);
    try {
      const [parcelMeta, rawDeals] = await Promise.all([
        overApi.fetchParcelInfo(cleanGush, cleanHelka).catch((err) => {
          log('warn', 'fetch_parcel_info_failed', { gush: cleanGush, helka: cleanHelka, error: err?.message || String(err) });
          return null;
        }),
        overApi.fetchParcelDeals(cleanGush, cleanHelka)
      ]);

      const coords = marketEngine.extractParcelCoords(parcelMeta, rawDeals);
      let gisFeatures = [];
      let gisLookupOk = false;
      if (coords) {
        try {
          const fc = await overApi.fetchUrbanRenewalFeatures({
            bbox: marketEngine.buildBboxAround(coords.lat, coords.lon, 0.008)
          });
          gisFeatures = fc && Array.isArray(fc.features) ? fc.features : [];
          gisLookupOk = true;
        } catch (err) {
          log('warn', 'fetch_gis_failed', { gush: cleanGush, helka: cleanHelka, error: err?.message || String(err) });
          gisLookupOk = false;
        }
      }

      const dossier = marketEngine.buildParcelSummary({
        gush: cleanGush,
        helka: cleanHelka,
        parcelMeta,
        rawDeals,
        gisFeatures,
        gisLookupOk,
        resolvedAddress
      });

      uiState.lastParcelDossier = dossier;
      renderParcelInspector(dossier);
      clearStatus();
    } catch (err) {
      setStatus('error', `לא ניתן לטעון תיק חלקה (${escHtml(cleanGush)}/${escHtml(cleanHelka)}): ${escHtml(err?.message || String(err))}`);
    }
  }

  async function inspectByAddress() {
    const city = getEl('me-insp-city')?.value?.trim() || 'רמת גן';
    const street = getEl('me-insp-street')?.value?.trim() || '';
    const number = getEl('me-insp-number')?.value?.trim() || '';
    if (!street) {
      setStatus('warn', 'יש להזין שם רחוב (ומספר בית) לחיפוש כתובת.');
      return;
    }

    setStatus('loading', `מאתר גוש/חלקה לכתובת <strong>${escHtml(street)} ${escHtml(number)}, ${escHtml(city)}</strong>...`);
    try {
      const addrData = await overApi.resolveAddress({ city, street, number });
      const gh = marketEngine.extractGushHelkaFromAddress(addrData);
      if (!gh) {
        setStatus('warn', `לא נמצאה התאמת גוש/חלקה עבור "${escHtml(street)} ${escHtml(number)}, ${escHtml(city)}". נסה לחפש לפי גוש וחלקה.`);
        return;
      }
      if (getEl('me-insp-gush')) getEl('me-insp-gush').value = gh.gush;
      if (getEl('me-insp-helka')) getEl('me-insp-helka').value = gh.helka;
      await inspectParcelDossier({
        gush: gh.gush,
        helka: gh.helka,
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
      inspectParcelDossier({ gush: '6204', helka: '410', resolvedAddress: 'שדרות ירושלים 39, רמת גן' });
    } else if (kind === 'renewed') {
      if (getEl('me-insp-gush')) getEl('me-insp-gush').value = '6203';
      if (getEl('me-insp-helka')) getEl('me-insp-helka').value = '138';
      inspectParcelDossier({ gush: '6203', helka: '138', resolvedAddress: 'עוזיאל 36, רמת גן' });
    } else {
      if (getEl('me-insp-city')) getEl('me-insp-city').value = 'רמת גן';
      if (getEl('me-insp-street')) getEl('me-insp-street').value = 'ביאליק';
      if (getEl('me-insp-number')) getEl('me-insp-number').value = '10';
      inspectByAddress();
    }
  }

  /**
   * @param {any} d
   */
  function renderParcelInspector(d) {
    const root = getEl('me-inspector-results');
    if (!root || !d) return;
    root.classList.remove('hidden');

    const gisBanner = getEl('me-insp-gis-banner');
    if (gisBanner) {
      const gis = d.gisMatch || {};
      if (gis.matched && gis.complex) {
        const c = gis.complex;
        gisBanner.className = 'rounded-xl p-4 border bg-emerald-500/[0.08] border-emerald-500/40 flex flex-wrap items-center justify-between gap-3';
        gisBanner.innerHTML = `
          <div>
            <div class="text-xs font-bold text-emerald-300">נמצא במתחם התחדשות עירונית רשמי (GIS הממשלתי)</div>
            <div class="text-sm font-bold text-white mt-0.5">${escHtml(c.complexName)} <span class="text-xs font-normal text-slate-300">(${escHtml(c.track)}${c.status ? ' · ' + escHtml(c.status) : ''})</span></div>
            <div class="text-[11px] text-slate-300 mt-1">
              ${c.existingUnits ? 'יח״ד קיימות: ' + escHtml(c.existingUnits) + ' · ' : ''}
              ${c.plannedUnits ? 'יח״ד מתוכננות: ' + escHtml(c.plannedUnits) + ' · ' : ''}
              ${c.authorizationYear ? 'שנת הכרזה: ' + escHtml(c.authorizationYear) + ' · ' : ''}
              ${c.inPlan ? 'מצב תב״ע: ' + escHtml(c.inPlan) : ''}
            </div>
          </div>
          <span class="px-2.5 py-1 rounded-md bg-emerald-500/20 text-emerald-200 border border-emerald-500/40 text-xs font-bold tnum">
            ${gis.matchType === 'exact_polygon' ? 'בתוך הפוליגון' : `קרוב (${gis.distanceMeters} מ׳)`}
          </span>
        `;
      } else if (!d.gisLookupOk) {
        gisBanner.className = 'rounded-xl p-4 border bg-amber-500/[0.06] border-amber-500/30';
        gisBanner.innerHTML = `<div class="text-xs font-semibold text-amber-300">לא ניתן לאמת קואורדינטות GIS עבור חלקה זו כרגע.</div>`;
      } else {
        gisBanner.className = 'rounded-xl p-4 border bg-[#13151c] border-[#22252f]';
        gisBanner.innerHTML = `<div class="text-xs text-slate-300">החלקה אינה נמצאת בתוך פוליגון התחדשות עירונית מאושר במאגר GIS (נבדק ברדיוס 250 מ׳).</div>`;
      }
    }

    const sigBox = getEl('me-insp-renewal-signals');
    if (sigBox) {
      const badges = [];
      if (d.combinationDealsCount > 0) {
        badges.push(`<span class="px-2 py-0.5 rounded bg-indigo-500/15 text-indigo-300 border border-indigo-500/35">${d.combinationDealsCount} עסקאות קומבינציה בבניין</span>`);
      }
      if (d.hasMixedGenerations) {
        badges.push(`<span class="px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/35">נרשמו דורות בנייה חדשים בחלקה (בניין שהתחדש)</span>`);
      }
      if (d.inferredYearBuilt) {
        badges.push(`<span class="px-2 py-0.5 rounded bg-[#181b24] text-slate-300 border border-[#272b38]">שנת בנייה משוערת: ${d.inferredYearBuilt}</span>`);
      }
      if (badges.length > 0) {
        sigBox.classList.remove('hidden');
        sigBox.innerHTML = badges.join('');
      } else {
        sigBox.classList.add('hidden');
        sigBox.innerHTML = '';
      }
    }

    const setText = (id, txt) => {
      const el = getEl(id);
      if (el) el.textContent = txt;
    };

    setText('me-insp-identity-val', `גוש ${d.gush} / חלקה ${d.helka}`);
    setText('me-insp-identity-meta', d.addresses && d.addresses.length > 0 ? d.addresses.slice(0, 2).join(' · ') : (d.resolvedAddress || '—'));

    const govLink = getEl('me-insp-govmap-link');
    if (govLink) {
      if (d.coords) {
        govLink.href = `https://www.govmap.gov.il/?q=${d.coords.lat},${d.coords.lon}&z=16`;
        govLink.classList.remove('hidden');
      } else {
        govLink.classList.add('hidden');
      }
    }

    const gaz = d.gazetteer || {};
    setText('me-insp-gaz-val', gaz.yearBuilt ? `בנייה ${gaz.yearBuilt}` : (d.inferredYearBuilt ? `~${d.inferredYearBuilt}` : 'לא ידוע'));
    setText('me-insp-gaz-meta', `${gaz.floors ? gaz.floors + ' קומות · ' : ''}${gaz.units ? gaz.units + ' יח״ד' : 'ללא פירוט מבנה'}`);

    const socio = d.socioEconomic || {};
    setText('me-insp-socio-val', socio.cluster ? `אשכול ${socio.cluster}/10` : '—');
    setText('me-insp-socio-meta', socio.neighbourhood || (d.subArea ? `אזור ${d.subArea}` : '—'));

    setText('me-insp-price-val', d.latestMedianPrice ? fmtILS(d.latestMedianPrice) : '—');
    setText('me-insp-price-meta', d.latestMedianPricePerSqm ? `${fmtNum(d.latestMedianPricePerSqm)} ₪/מ"ר (n=${d.cleanDealsCount})` : `${d.cleanDealsCount} עסקאות נקיות`);

    const btnPriceInject = getEl('me-insp-btn-inject-price');
    if (btnPriceInject) {
      btnPriceInject.classList.toggle('hidden', !d.latestMedianPrice);
    }

    setText('me-insp-deals-count', `(${d.cleanDealsCount} מתוך ${d.rawDealsCount} גולמיות)`);
    const dealsTbody = getEl('me-insp-deals-tbody');
    if (dealsTbody && Array.isArray(d.deals)) {
      dealsTbody.innerHTML = d.deals.slice(0, 60).map((row) => `
        <tr class="hover:bg-white/[0.02] tnum">
          <td class="py-2 px-2.5 text-slate-300">${escHtml(row.dealDate || '—')}</td>
          <td class="py-2 px-2.5 text-slate-300">${escHtml(row.dealNature || '—')}</td>
          <td class="py-2 px-2.5 text-slate-300">${row.rooms ?? '—'}</td>
          <td class="py-2 px-2.5 text-slate-300">${row.sqm ? Math.round(row.sqm) + ' מ"ר' : '—'}</td>
          <td class="py-2 px-2.5 text-slate-300">${row.yearBuilt || '—'}</td>
          <td class="py-2 px-2.5 font-semibold text-white">${fmtILS(row.price)}</td>
          <td class="py-2 px-2.5 text-indigo-300">${row.pricePerSqm ? fmtNum(row.pricePerSqm) + ' ₪' : '—'}</td>
        </tr>
      `).join('');
    }
  }

  function injectParcelPrice() {
    const d = uiState.lastParcelDossier;
    if (!d || !d.latestMedianPrice) return;
    injectIntoSimulator({
      propertyPrice: d.latestMedianPrice,
      label: `שווי חלקה ${d.gush}/${d.helka}: ${fmtILS(d.latestMedianPrice)}`
    });
  }

  function init() {
    const cityInp = getEl('me-city');
    if (cityInp) {
      cityInp.addEventListener('change', () => loadAreasForCity(cityInp.value.trim()));
    }
    const csvInp = getEl('me-csv-input');
    if (csvInp) {
      csvInp.addEventListener('change', (e) => {
        const file = /** @type {HTMLInputElement} */ (e.target)?.files?.[0];
        if (file) handleCsvFile(file);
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
