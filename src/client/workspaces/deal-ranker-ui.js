/**
 * src/client/workspaces/deal-ranker-ui.js
 * Workspace 3 UI Controller: Yad2 Passive Capture Sync, Search Slice Helper,
 * Tax Authority & GIS Enrichment Trigger, Conservative Ranker Table, Pass-2 & LLM Drawer.
 * Pure ES Module without inline event handlers or localStorage assumptions.
 */

const SEARCH_PRESETS = {
  rg_center_plus: 'https://www.yad2.co.il/realestate/forsale/tel-aviv-area?property=1&multiCity=8600&multiNeighborhood=1477%2C235&priceOnly=1&sort=price-asc',
  rg_center_only: 'https://www.yad2.co.il/realestate/forsale/tel-aviv-area?property=1&multiCity=8600&multiNeighborhood=1477&priceOnly=1&sort=price-asc',
  rg_all: 'https://www.yad2.co.il/realestate/forsale/tel-aviv-area?property=1&multiCity=8600&priceOnly=1&sort=price-asc'
};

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
 * @param {number|null|undefined} pct
 * @param {number} [decimals]
 */
function fmtPct(pct, decimals = 1) {
  if (pct === null || pct === undefined || Number.isNaN(Number(pct))) return '—';
  const num = Number(pct);
  const sign = num > 0 ? '+' : '';
  return `${sign}${num.toFixed(decimals)}%`;
}

/**
 * @param {object} [deps]
 */
export function createDealRankerUI(deps = {}) {
  const dealRanker = deps.dealRanker;
  const yad2Parser = deps.yad2Parser;
  const llmAdParser = deps.llmAdParser;
  const marketEngine = deps.marketEngine;
  let overApi = deps.overApi;
  const simEngine = deps.simEngine;
  const appStore = deps.appStore;
  const appLogger = deps.appLogger;
  const doc = deps.document || globalThis.document;
  const win = deps.window || globalThis;
  const simulatorUI = deps.simulatorUI || null;
  const simulatorBridge = deps.simulatorBridge || null;

  function setOverApi(nextApi) {
    overApi = nextApi;
  }

  /** @type {any} */
  const rankerState = {
    listings: [],
    scored: [],
    filter: 'all',
    searchMeta: {},
    lastCapturedSearchUrl: '',
    lastSearchKey: '',
    extConnectedAt: null,
    lastSyncPayloadMeta: null,
    isEnriching: false,
    pendingAutoVerify: false,
    isAgyRunning: false,
    activeAgyJobId: null,
    agyAvailable: null,
    pendingImportPromise: null,
    clearSeq: 0,
    pendingExtensionQueue: [],
    hydrated: Boolean(deps.startHydrated !== false)
  };

  let autoVerifyTimer = null;
  let autoLlmTimer = null;
  const autoVerifyDebounceMs = Math.max(0, Number(deps.autoVerifyDebounceMs ?? 2000));
  const autoLlmDebounceMs = Math.max(0, Number(deps.autoLlmDebounceMs ?? 4000));

  function needsDeltaVerify(l) {
    return Boolean(l && (!l.gov || (l.gov.status === 'unverified_address' && Boolean(l.hasExactAddress))));
  }

  function isAutoVerifyEnabled() {
    const chk = getEl('dr-auto-verify');
    return chk ? Boolean(chk.checked) : true;
  }

  function isAutoLlmEnabled() {
    return Boolean(getEl('dr-auto-llm')?.checked);
  }

  function clearAutoTimers() {
    if (autoVerifyTimer) {
      clearTimeout(autoVerifyTimer);
      autoVerifyTimer = null;
    }
    if (autoLlmTimer) {
      clearTimeout(autoLlmTimer);
      autoLlmTimer = null;
    }
  }

  /**
   * @param {string} id
   * @returns {any}
   */
  function getEl(id) {
    return doc ? doc.getElementById(id) : null;
  }

  function log(level, event, meta) {
    if (appLogger && typeof appLogger.log === 'function') {
      appLogger.log(level, 'deal-ranker-ui', event, meta);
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

  function setStatus(type, htmlMsg) {
    const banner = getEl('dr-status-banner');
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
    const banner = getEl('dr-status-banner');
    if (banner) banner.classList.add('hidden');
  }

  function getUnderwritingConfig() {
    const simState = appStore ? appStore.getState() : {};
    const adv = simState.advanced || {};
    const conservativeZero = getEl('dr-conservative-zero')?.checked !== false;
    return {
      runSimulation: simEngine ? simEngine.runSimulation : null,
      calcIsraeliPurchaseTax: simEngine ? simEngine.calcIsraeliPurchaseTax : undefined,
      neighborhoodNewPpsqm: Number(getEl('dr-new-ppsqm')?.value) || 42000,
      extraInteriorSqm: Number(getEl('dr-extra-sqm')?.value) || 12,
      offPlanDiscountPct: 0,
      conservativeAppreciation: conservativeZero ? 0 : (Number(adv.appreciation) || 2.0),
      equityPct: Number(simState.equityPct) || 25,
      mortgageRate: Number(simState.mortgageRate) || 3.75,
      stockReturn: Number(simState.stockReturn) || 10.0,
      taxProfile: adv.taxProfile || 'single',
      sellingCostPct: adv.sellingCostPct ?? 2.0,
      exitFee: adv.exitFee ?? 18000,
      stockTax: adv.stockTax ?? 25,
      cashflowDca: adv.cashflowDca !== false
    };
  }

  function fmtM(val) {
    if (!Number.isFinite(val) || val <= 0) return '—';
    return '₪' + (val / 1000000).toFixed(2) + 'M';
  }

  function getActiveYad2SearchUrl() {
    const presetKey = getEl('dr-search-preset')?.value || 'rg_center_only';
    const condition = getEl('dr-ub-condition')?.value || '2,3,5';
    const maxPrice = Number(getEl('dr-ub-max-price')?.value) || 2700000;
    const minRooms = Number(getEl('dr-ub-min-rooms')?.value) || 2.5;
    const maxRooms = Number(getEl('dr-ub-max-rooms')?.value) || 4;
    const maxFloorEl = getEl('dr-ub-max-floor');
    const maxFloorRaw = maxFloorEl ? maxFloorEl.value : '4';
    const maxFloor = maxFloorRaw !== '' ? Number(maxFloorRaw) : null;

    const baseTemplate = presetKey === 'last_captured'
      ? (rankerState.lastCapturedSearchUrl || SEARCH_PRESETS.rg_center_only)
      : (SEARCH_PRESETS[presetKey] || SEARCH_PRESETS.rg_center_only);

    if (yad2Parser && typeof yad2Parser.buildFilteredSearchUrl === 'function') {
      return yad2Parser.buildFilteredSearchUrl(baseTemplate, {
        property: '1',
        propertyCondition: condition,
        priceOnly: 1,
        sort: 'price-asc',
        maxPrice,
        minRooms,
        maxRooms,
        maxFloor
      });
    }
    return baseTemplate;
  }

  function resolveActiveSearchMeta(activeUrl) {
    const metaMap = rankerState.searchMeta || {};
    const activeKey = (activeUrl && yad2Parser?.normalizeSearchKey)
      ? yad2Parser.normalizeSearchKey(activeUrl)
      : '';
    if (activeKey && metaMap[activeKey]) return metaMap[activeKey];
    if (rankerState.lastSearchKey && metaMap[rankerState.lastSearchKey]) {
      return metaMap[rankerState.lastSearchKey];
    }
    const entries = Object.values(metaMap).filter(Boolean);
    if (entries.length === 0) return null;
    entries.sort((a, b) => (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0));
    return entries[0];
  }

  function updateYad2SearchHref() {
    const url = getActiveYad2SearchUrl();
    const link = getEl('dr-btn-open-yad2');
    if (link) link.href = url;
    renderSearchProgress();
    return url;
  }

  function renderSearchProgress() {
    const box = getEl('dr-search-progress');
    if (!box) return;
    const activeUrl = getActiveYad2SearchUrl();
    const link = getEl('dr-btn-open-yad2');
    if (link && activeUrl) link.href = activeUrl;

    const cfg = getUnderwritingConfig();
    const ceiling = yad2Parser?.computeSearchBreakEvenCeiling
      ? yad2Parser.computeSearchBreakEvenCeiling(cfg.neighborhoodNewPpsqm, {
          refSqm: 68,
          extraInteriorSqm: cfg.extraInteriorSqm,
          minUpliftPct: 25
        })
      : null;
    const ceilingHtml = ceiling
      ? `<span class="text-slate-400 tnum">תקרת כדאיות (0% עליית ערך, ~68 מ"ר): <strong class="text-slate-200">${fmtM(ceiling.maxAskingPrice)}</strong></span>`
      : '';

    const meta = resolveActiveSearchMeta(activeUrl);
    if (!meta || !meta.totalPages) {
      const starterPages = yad2Parser?.pickNextPagesToOpen ? yad2Parser.pickNextPagesToOpen(0, [], 3) : [1, 2, 3];
      const starterLabel = starterPages.length > 1
        ? `פתח עמודים ${starterPages[0]}–${starterPages[starterPages.length - 1]} במקביל`
        : 'פתח עמוד 1';
      box.innerHTML = `
        <div class="flex flex-wrap items-center gap-2 text-slate-400">
          <button type="button" data-action="ranker-open-next-pages"
            class="px-2.5 py-1 rounded-md bg-indigo-500/20 hover:bg-indigo-500/35 border border-indigo-500/40 text-indigo-200 font-semibold transition">
            ${starterLabel} ↗
          </button>
          <span>פתח עם Play פעיל בתוסף — מספר הדפים והתוצאות ייקלטו אוטומטית.</span>
        </div>
        <div>${ceilingHtml}</div>
      `;
      return;
    }

    const captured = Array.isArray(meta.capturedPages) ? meta.capturedPages : [];
    const capturedSet = new Set(captured.map(Number));
    const nextPages = yad2Parser?.pickNextPagesToOpen
      ? yad2Parser.pickNextPagesToOpen(meta.totalPages, Array.from(capturedSet), 5)
      : [];
    const nextBatchBtn = nextPages.length > 0
      ? `<button type="button" data-action="ranker-open-next-pages" class="px-2.5 py-0.5 rounded bg-indigo-500 hover:bg-indigo-400 text-white font-semibold transition tnum">פתח ${nextPages.length} עמודים הבאים (${nextPages.join(', ')}) ↗</button>`
      : '<span class="text-emerald-400 font-semibold">כל העמודים הוקלטו</span>';

    const visiblePages = Math.min(Math.max(meta.totalPages, 1), 10);
    const pageChips = [];
    for (let p = 1; p <= visiblePages; p++) {
      const pUrl = (p === 1 || !yad2Parser?.buildFilteredSearchUrl)
        ? activeUrl
        : yad2Parser.buildFilteredSearchUrl(activeUrl, { extraParams: { page: p } });
      const done = capturedSet.has(p);
      const cls = done
        ? 'px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 font-semibold tnum'
        : 'px-2 py-0.5 rounded bg-[#13151c] hover:bg-indigo-500/20 border border-[#262a36] hover:border-indigo-500/40 text-slate-300 font-medium tnum';
      pageChips.push(`<a href="${escHtml(pUrl)}" target="_blank" rel="noopener noreferrer" class="${cls}">עמ׳ ${p}${done ? ' (הוקלט)' : ''}</a>`);
    }

    let stopBadge = '';
    if (ceiling && meta.highestCapturedPrice > 0) {
      if (meta.highestCapturedPrice >= ceiling.maxAskingPrice) {
        stopBadge = `<span class="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 font-semibold tnum">חצית תקרת כדאיות (${fmtM(meta.highestCapturedPrice)} ≥ ${fmtM(ceiling.maxAskingPrice)}) — אפשר לעצור</span>`;
      } else {
        stopBadge = `<span class="px-2 py-0.5 rounded bg-amber-500/10 border border-amber-500/35 text-amber-200 font-medium tnum">שיא שנקלט ${fmtM(meta.highestCapturedPrice)} (מתחת לתקרה ${fmtM(ceiling.maxAskingPrice)} — כדאי להמשיך)</span>`;
      }
    }

    box.innerHTML = `
      <div class="flex flex-wrap items-center gap-1.5">
        ${nextBatchBtn}
        <span class="text-slate-300 font-semibold tnum mr-1">
          ${meta.totalResults ? `${meta.totalResults} תוצאות · ` : ''}${capturedSet.size} / ${meta.totalPages} עמודים:
        </span>
        ${pageChips.join('')}
        ${meta.totalPages > 10 ? `<span class="text-slate-500 tnum">... (${meta.totalPages})</span>` : ''}
      </div>
      <div class="flex flex-wrap items-center gap-2">${stopBadge || ceilingHtml}</div>
    `;
  }

  function openNextPagesBatch() {
    const baseUrl = getActiveYad2SearchUrl();
    if (!baseUrl) return;
    const meta = resolveActiveSearchMeta(baseUrl) || { totalPages: 0, capturedPages: [] };
    const totalPages = meta.totalPages ? Number(meta.totalPages) : 0;
    const capturedPages = Array.isArray(meta.capturedPages) ? meta.capturedPages : [];
    const nextPages = yad2Parser?.pickNextPagesToOpen
      ? yad2Parser.pickNextPagesToOpen(totalPages, capturedPages, totalPages > 0 ? 5 : 3)
      : [1, 2, 3];

    if (nextPages.length === 0) {
      setStatus('info', 'כל העמודים בחיפוש זה כבר הוקלטו.');
      return;
    }

    let opened = 0;
    let blocked = 0;
    nextPages.forEach((p) => {
      try {
        const pUrl = (p === 1 || !yad2Parser?.buildFilteredSearchUrl)
          ? baseUrl
          : yad2Parser.buildFilteredSearchUrl(baseUrl, { extraParams: { page: p } });
        if (typeof win.open === 'function') {
          const handle = win.open(pUrl, '_blank', 'noopener,noreferrer');
          if (handle) opened++;
          else blocked++;
        }
      } catch (err) {
        log('warn', 'open_next_page_failed', { page: p, error: err?.message || String(err) });
      }
    });
    if (blocked > 0) {
      setStatus('warn', `כרום חסם ${blocked} חלונות קופצים — אשר חלונות קופצים בשורת הכתובת ולחץ שוב.`);
    } else if (opened > 0) {
      showToast(`נפתחו ${opened} טאבים ביד2 לסריקה פסיבית`);
    }
  }

  function setExtraSqm(sqm) {
    const inp = getEl('dr-extra-sqm');
    if (inp) inp.value = String(sqm);
    [12, 20, 25].forEach((p) => {
      const btn = getEl(`dr-btn-sqm-${p}`);
      if (!btn) return;
      btn.className = Number(sqm) === p
        ? 'px-2 py-0.5 rounded text-[11px] font-semibold bg-indigo-500 text-white tnum'
        : 'px-2 py-0.5 rounded text-[11px] font-medium text-slate-400 hover:text-white tnum';
    });
    rescoreAndRender();
  }

  function setFilter(filterKey) {
    rankerState.filter = filterKey || 'all';
    const keys = ['all', 'old', 'gis', 'winners', 'drops'];
    keys.forEach((k) => {
      const btn = getEl(`dr-flt-${k}`);
      if (!btn) return;
      btn.className = k === rankerState.filter
        ? 'px-2.5 py-1 rounded-md text-xs font-semibold bg-[#232735] text-white transition'
        : 'px-2.5 py-1 rounded-md text-xs font-medium text-slate-400 hover:text-white transition';
    });
    renderTable();
  }

  function toggleUnderwritingDrawer(forceOpen) {
    const drawer = getEl('dr-underwriting-drawer');
    if (!drawer) return;
    const isHidden = drawer.classList.contains('hidden');
    const shouldOpen = forceOpen !== undefined ? Boolean(forceOpen) : isHidden;
    drawer.classList.toggle('hidden', !shouldOpen);
  }

  function toggleLlmDrawer(forceOpen) {
    const drawer = getEl('dr-llm-drawer');
    if (!drawer) return;
    const isHidden = drawer.classList.contains('hidden');
    const shouldOpen = forceOpen !== undefined ? Boolean(forceOpen) : isHidden;
    drawer.classList.toggle('hidden', !shouldOpen);
  }

  async function fetchNeighborhoodBenchmark() {
    if (!overApi || !marketEngine) return;
    const city = getEl('dr-city')?.value?.trim() || 'רמת גן';
    const neighbourhood = getEl('dr-neighbourhood')?.value?.trim() || '';
    const minYear = new Date().getFullYear() - 2;
    setStatus('loading', `שולף מדד מחיר חדש למ"ר מ-over.org.il עבור <strong>${escHtml(city)}${neighbourhood ? ' · ' + escHtml(neighbourhood) : ''}</strong>...`);
    try {
      const dealsRes = await overApi.searchDeals({
        settlement: city,
        neighbourhood: neighbourhood || undefined,
        date_from: `${minYear}-01-01`,
        sort: 'date_desc'
      }, { maxRows: 400, pageSize: 200 });
      const deals = dealsRes?.ok && Array.isArray(dealsRes.data) ? dealsRes.data : [];
      if (deals.length === 0) {
        setStatus('warn', `לא נמצאו מספיק עסקאות עבור "${escHtml(city)}${neighbourhood ? ' · ' + escHtml(neighbourhood) : ''}".`);
        return;
      }
      const cleaned = marketEngine.cleanDeals(deals, { minYear });
      const analysis = marketEngine.analyzeMarket(cleaned.deals, { oldRooms: 'all', newRooms: 'all' });
      const newPpsqm = analysis?.buckets?.new_all?.medianPricePerSqm || analysis?.pbComparison?.new?.medianPricePerSqm;
      if (newPpsqm) {
        const inp = getEl('dr-new-ppsqm');
        const rounded = Math.round(newPpsqm);
        if (inp) inp.value = String(rounded);
        if (typeof deps.onMetaChanged === 'function') {
          deps.onMetaChanged({ neighborhoodNewPpsqm: rounded, city, neighbourhood });
        }
        rescoreAndRender();
        renderSearchProgress();
        setStatus('info', `מדד חדש למ"ר עודכן ל-<strong>${rounded.toLocaleString('en-US')} ₪/מ"ר</strong>.`);
      } else {
        setStatus('warn', 'לא נמצאו מספיק דירות חדשות לחישוב מחיר למ"ר בשכונה זו.');
      }
    } catch (err) {
      setStatus('error', `שגיאה בשליפת מדד שכונה: ${escHtml(err?.message || String(err))}`);
    }
  }

  function mergeSearchMetaPatch(searchMetaPatch) {
    if (!searchMetaPatch || typeof searchMetaPatch !== 'object') return false;
    let changed = false;
    const applyEntry = (keyHint, entry) => {
      if (!entry || typeof entry !== 'object') return;
      const key = entry.searchKey || entry.key || keyHint;
      if (!key) return;
      rankerState.searchMeta[key] = entry;
      rankerState.lastSearchKey = key;
      const candidateUrl = entry.url || entry.lastUrl;
      if (candidateUrl) rankerState.lastCapturedSearchUrl = candidateUrl;
      changed = true;
    };

    const items = Array.isArray(searchMetaPatch) ? searchMetaPatch : [searchMetaPatch];
    items.forEach((m) => {
      if (!m || typeof m !== 'object') return;
      if (m.searchKey || m.key) {
        applyEntry(null, m);
      } else {
        Object.entries(m).forEach(([k, v]) => {
          if (v && typeof v === 'object') applyEntry(k, v);
        });
      }
    });
    return changed;
  }

  /**
   * @param {any[]} rawListings
   * @param {string} sourceLabel
   * @param {Record<string, any>} [searchMetaPatch]
   */
  function importRawListings(rawListings, sourceLabel = 'import', searchMetaPatch = null) {
    if (!dealRanker) return { addedCount: 0, updatedCount: 0, total: 0 };

    const incoming = Array.isArray(rawListings) ? rawListings : [];
    const defaultCity = getEl('dr-city')?.value?.trim() || 'רמת גן';
    const defaultNeighbourhood = getEl('dr-neighbourhood')?.value?.trim() || '';
    const mergeRes = dealRanker.mergeListingSnapshots(rankerState.listings, incoming, {
      defaultCity,
      defaultNeighbourhood
    });
    rankerState.listings = mergeRes.listings;

    mergeSearchMetaPatch(searchMetaPatch);

    rescoreAndRender();
    renderSearchProgress();

    if (typeof deps.onListingsImported === 'function') {
      const p = Promise.resolve(deps.onListingsImported({
        listings: rankerState.listings,
        searchMeta: rankerState.searchMeta,
        source: sourceLabel,
        mergeRes
      })).catch((err) => {
        log('warn', 'on_listings_imported_failed', { source: sourceLabel, error: err?.message || String(err) });
      }).finally(() => {
        if (rankerState.pendingImportPromise === p) {
          rankerState.pendingImportPromise = null;
        }
      });
      rankerState.pendingImportPromise = p;
    }

    const isImportSource = sourceLabel === 'extension' || String(sourceLabel).startsWith('json:');
    if (isImportSource && incoming.length > 0) {
      scheduleAutoVerify();
      scheduleAutoLlm();
    }

    log('info', 'listings_imported', {
      source: sourceLabel,
      incoming: incoming.length,
      added: mergeRes.addedCount,
      updated: mergeRes.updatedCount,
      total: rankerState.listings.length
    });

    return {
      addedCount: mergeRes.addedCount,
      updatedCount: mergeRes.updatedCount,
      total: rankerState.listings.length
    };
  }

  /**
   * @param {File} file
   */
  async function handleFileUpload(file) {
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      const list = Array.isArray(parsed)
        ? parsed
        : (Array.isArray(parsed.listings) ? parsed.listings : (Array.isArray(parsed.results) ? parsed.results : []));
      if (list.length === 0) {
        setStatus('warn', 'קובץ ה-JSON אינו מכיל רשימת מודעות.');
        return;
      }
      const res = importRawListings(list, `json:${file.name}`, parsed.searchMeta || null);
      setStatus('info', `נטענו ${res.total} מודעות מקובץ <strong>${escHtml(file.name)}</strong> (+${res.addedCount} חדשות).`);
    } catch (err) {
      setStatus('error', `שגיאה בקריאת JSON: ${escHtml(err?.message || String(err))}`);
    }
  }

  function clearAllListings() {
    clearAutoTimers();
    rankerState.pendingAutoVerify = false;
    rankerState.clearSeq++;
    if (rankerState.activeAgyJobId) {
      void cancelAgyAnalysis();
    }
    rankerState.listings = [];
    rankerState.scored = [];
    rankerState.searchMeta = {};
    rankerState.lastCapturedSearchUrl = '';
    rankerState.lastSearchKey = '';
    if (typeof deps.onClearListings === 'function') {
      deps.onClearListings();
    }
    if (win && typeof win.postMessage === 'function') {
      try {
        win.postMessage({
          type: 'RE_SIM_CLEAR_EXTENSION_BATCH',
          protocolVersion: 2,
          requestId: 'clr_' + Date.now().toString(36)
        }, '*');
      } catch (err) {
        log('warn', 'clear_extension_postmessage_failed', { error: err?.message || String(err) });
      }
    }
    rescoreAndRender();
    renderSearchProgress();
    setStatus('info', 'רשימת המודעות נוקתה.');
  }

  function copyAgyCliCommand() {
    const code = getEl('dr-agy-cmd')?.textContent || '';
    if (!code) return;
    if (win.navigator?.clipboard?.writeText) {
      win.navigator.clipboard.writeText(code)
        .then(() => showToast('הפקודה הועתקה ללוח'))
        .catch((err) => log('warn', 'clipboard_copy_failed', { error: err?.message || String(err) }));
    }
  }

  async function runBrowserGeminiAnalysis() {
    if (!llmAdParser) return;
    const keyInp = getEl('dr-gemini-key');
    const modelSel = getEl('dr-gemini-model');
    const apiKey = keyInp?.value?.trim() || llmAdParser.getSessionApiKey?.() || '';
    const model = modelSel?.value || 'gemini-2.5-flash';

    if (!apiKey) {
      setStatus('warn', 'יש להזין Gemini API Key לפני הרצת הניתוח.');
      return;
    }
    if (typeof llmAdParser.setSessionApiKey === 'function') {
      llmAdParser.setSessionApiKey(apiKey);
    }

    const active = (rankerState.scored.length > 0 ? rankerState.scored : rankerState.listings)
      .filter((l) => l && !l.disqualified && l.description && l.description.trim().length > 15)
      .slice(0, 10);

    if (active.length === 0) {
      setStatus('warn', 'אין מודעות פעילות עם תיאור מלא (Pass 2) לניתוח.');
      return;
    }

    const btn = getEl('dr-btn-run-gemini');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'מנתח תיאורים...';
    }
    setStatus('loading', `מנתח תיאורי ${active.length} מודעות עם ${escHtml(model)}...`);
    try {
      const res = await llmAdParser.analyzeListingsWithGeminiApi(active, { apiKey, model });
      if (!res || res.ok === false) {
        setStatus('error', escHtml(res?.error || 'הניתוח נכשל.'));
        return;
      }
      const enrichedMap = res.enrichedByCanonicalId || {};
      let updated = 0;
      rankerState.listings = rankerState.listings.map((item) => {
        const match = enrichedMap[item.canonicalId];
        if (!match) return item;
        updated++;
        const descHash = llmAdParser.computeDescriptionHash
          ? llmAdParser.computeDescriptionHash(item.description)
          : '';
        return {
          ...item,
          llm: {
            ...match,
            ...(descHash ? { descriptionHash: descHash } : {}),
            model,
            analyzedAt: new Date().toISOString()
          }
        };
      });
      if (typeof deps.onListingsImported === 'function') {
        deps.onListingsImported({ listings: rankerState.listings, source: 'gemini-browser' });
      }
      rescoreAndRender();
      setStatus('info', `נותחו בהצלחה ${updated} תיאורי מודעות.`);
    } catch (err) {
      setStatus('error', `שגיאה בניתוח Gemini: ${escHtml(err?.message || String(err))}`);
    } finally {
      if (btn) {
        btn.disabled = false;
        btn.textContent = 'נתח תיאורים עכשיו';
      }
    }
  }

  function recordScorecardInLogger(sc) {
    if (!sc || !appLogger || typeof appLogger.startRun !== 'function') return;
    const rid = appLogger.startRun(sc.type || 'deal-ranker', { source: 'server-verify' });
    appLogger.endRun(rid, {
      status: sc.status || ((sc.apiErrors || 0) > 0 ? 'partial' : 'completed'),
      total: sc.total ?? 0,
      verified: sc.verified ?? 0,
      unverified: sc.unverified ?? 0,
      apiErrors: sc.apiErrors ?? 0,
      retries: sc.retries ?? 0,
      cacheHits: sc.cacheHits ?? 0,
      cacheMisses: sc.cacheMisses ?? 0,
      cacheHitRate: sc.cacheHitRate ?? 0,
      gisCallMs: sc.gisCallMs ?? null,
      gisFeatures: sc.gisFeatures ?? 0,
      gisInside: sc.gisInside ?? 0,
      benchmarksLoaded: sc.benchmarksLoaded ?? 0,
      elapsedMs: sc.elapsedMs ?? 0
    });
  }

  function scheduleAutoVerify() {
    if (!rankerState.hydrated || !isAutoVerifyEnabled()) return;
    if (!deps.onVerifyRequested && (!overApi || !dealRanker || !marketEngine)) return;
    if (!rankerState.listings.some(needsDeltaVerify)) return;
    if (rankerState.isEnriching) {
      rankerState.pendingAutoVerify = true;
      return;
    }
    if (autoVerifyTimer) clearTimeout(autoVerifyTimer);
    autoVerifyTimer = setTimeout(() => {
      autoVerifyTimer = null;
      if (!rankerState.hydrated || !isAutoVerifyEnabled()) return;
      if (!rankerState.listings.some(needsDeltaVerify)) return;
      void runEnrichment({ retryFailed: false, forceAll: false, isAuto: true });
    }, autoVerifyDebounceMs);
  }

  function getTopLlmCandidates(limit = 10) {
    const pool = rankerState.scored.length > 0 ? rankerState.scored : rankerState.listings;
    return pool
      .filter((l) => l && !l.disqualified && String(l.description || '').trim().length >= 5)
      .slice(0, limit);
  }

  function scheduleAutoLlm() {
    if (!rankerState.hydrated || !isAutoLlmEnabled() || rankerState.agyAvailable === false) return;
    if (!deps.onRunAgy) return;
    if (rankerState.isAgyRunning) return;
    const candidates = getTopLlmCandidates(10);
    const needsLlm = candidates.some((item) => {
      const h = llmAdParser?.computeDescriptionHash ? llmAdParser.computeDescriptionHash(item.description) : '';
      return !item.llm || (h && item.llm.descriptionHash !== h);
    });
    if (!needsLlm) return;

    if (autoLlmTimer) clearTimeout(autoLlmTimer);
    autoLlmTimer = setTimeout(() => {
      autoLlmTimer = null;
      if (!rankerState.hydrated || !isAutoLlmEnabled() || rankerState.isAgyRunning) return;
      void runAgyAnalysis({ auto: true });
    }, autoLlmDebounceMs);
  }

  async function refreshAgyStatus() {
    const pill = getEl('dr-agy-status-pill');
    if (typeof deps.onAgyStatus !== 'function') {
      if (pill) {
        pill.textContent = 'agy: זמין בשרת מקומי';
      }
      return null;
    }
    try {
      const st = await deps.onAgyStatus();
      rankerState.agyAvailable = Boolean(st?.available);
      if (pill) {
        if (st?.available) {
          pill.className = 'px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-[10px] text-emerald-300 tnum';
          pill.textContent = `agy זמין · ${st.defaultConcurrency || 4} workers`;
        } else {
          pill.className = 'px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/40 text-[10px] text-amber-200 tnum';
          pill.textContent = 'agy לא מותקן';
        }
      }
      return st;
    } catch (err) {
      log('warn', 'agy_status_check_failed', { error: err?.message || String(err) });
      if (pill) pill.textContent = 'agy: לא זמין';
      return null;
    }
  }

  async function runAgyAnalysis(options = {}) {
    if (rankerState.isAgyRunning) return null;
    if (rankerState.pendingImportPromise) {
      try {
        await rankerState.pendingImportPromise;
      } catch (err) {
        log('warn', 'agy_wait_import_failed', { error: err?.message || String(err) });
      }
    }

    const candidates = getTopLlmCandidates(10);
    if (candidates.length === 0) {
      if (!options.auto) {
        setStatus('warn', 'אין מודעות מובילות עם תיאור מלא (Pass 2) לניתוח עם agy.');
      }
      return null;
    }
    if (typeof deps.onRunAgy !== 'function') {
      if (!options.auto) {
        setStatus('warn', 'ניתוח agy אוטומטי זמין רק כשהאפליקציה רצה דרך השרת המקומי (npm start).');
      }
      return null;
    }

    const model = getEl('dr-agy-model')?.value || 'gemini-3.8-flash-low';
    const runBtn = getEl('dr-btn-run-agy');
    const cancelBtn = getEl('dr-btn-cancel-agy');
    const startClearSeq = rankerState.clearSeq;

    rankerState.isAgyRunning = true;
    rankerState.activeAgyJobId = null;
    if (runBtn) {
      runBtn.disabled = true;
      runBtn.textContent = 'מנתח עם agy...';
    }
    if (cancelBtn) cancelBtn.classList.remove('hidden');

    setStatus('loading', `מפעיל agy (${escHtml(model)}) על ${candidates.length} מודעות מובילות...`);

    try {
      const res = await deps.onRunAgy({
        canonicalIds: candidates.map((c) => c.canonicalId),
        model,
        force: Boolean(options.force),
        onStarted: (started) => {
          rankerState.activeAgyJobId = started?.jobId || null;
          if (started?.totalQueued === 0) {
            setStatus('info', `כל ${started.cachedSkipped || 0} המודעות המובילות כבר מנותחות (descriptionHash תואם).`);
          } else {
            setStatus('loading', `agy מנתח ${started?.totalQueued || candidates.length} מודעות (דולגו ${started?.cachedSkipped || 0} שמורות)...`);
          }
        },
        onItem: (ev) => {
          if (rankerState.clearSeq !== startClearSeq) return;
          if (ev?.canonicalId && ev?.llm) {
            rankerState.listings = rankerState.listings.map((item) => (
              item.canonicalId === ev.canonicalId ? { ...item, llm: ev.llm } : item
            ));
            rescoreAndRender();
          }
          setStatus('loading', `agy מנתח תיאורים (${ev?.completed || 0}/${ev?.totalQueued || candidates.length})...`);
        },
        onProgress: (p) => {
          if (rankerState.clearSeq !== startClearSeq) return;
          setStatus('loading', `agy מנתח תיאורים (${p?.completed || 0}/${p?.totalQueued || p?.total || candidates.length})...`);
        },
        onCancelled: () => {
          setStatus('warn', 'ניתוח agy הופסק לבקשתך (תוצאות חלקיות נשמרו).');
        }
      });

      if (rankerState.clearSeq !== startClearSeq) return res;
      if (res && Array.isArray(res.listings)) {
        const localById = new Map(rankerState.listings.map((item) => [item.canonicalId, item]));
        const serverById = new Map(res.listings.map((item) => [item.canonicalId, item]));
        const merged = res.listings.map((srvItem) => {
          const localItem = localById.get(srvItem.canonicalId);
          if (!localItem) return srvItem;
          return {
            ...localItem,
            ...srvItem,
            gov: srvItem.gov || localItem.gov,
            llm: srvItem.llm || localItem.llm
          };
        });
        for (let i = 0; i < rankerState.listings.length; i++) {
          const localItem = rankerState.listings[i];
          if (localItem && !serverById.has(localItem.canonicalId)) {
            merged.push(localItem);
          }
        }
        rankerState.listings = merged;
        rescoreAndRender();
      }
      if (res?.scorecard) {
        recordScorecardInLogger(res.scorecard);
      }
      if (res?.cancelled) {
        setStatus('warn', 'ניתוח agy הופסק לבקשתך.');
      } else if (res?.totalQueued === 0) {
        setStatus('info', `כל ${res.cachedSkipped || candidates.length} המודעות המובילות כבר מנותחות (ללא שימוש במכסה).`);
      } else {
        const sc = res?.scorecard || {};
        setStatus('info', `ניתוח agy הושלם: ${sc.verified ?? candidates.length} נותחו · ${sc.cachedSkipped ?? res?.cachedSkipped ?? 0} דולגו מהמטמון.`);
      }
      return res;
    } catch (err) {
      setStatus('error', `שגיאה בניתוח agy: ${escHtml(err?.message || String(err))}`);
      return null;
    } finally {
      rankerState.isAgyRunning = false;
      rankerState.activeAgyJobId = null;
      if (runBtn) {
        runBtn.disabled = false;
        runBtn.textContent = 'נתח Top 10 עם agy';
      }
      if (cancelBtn) cancelBtn.classList.add('hidden');
    }
  }

  async function cancelAgyAnalysis() {
    if (!rankerState.activeAgyJobId || typeof deps.onCancelAgy !== 'function') return null;
    try {
      const res = await deps.onCancelAgy(rankerState.activeAgyJobId);
      setStatus('warn', 'שולח בקשת עצירה ל-agy...');
      return res;
    } catch (err) {
      log('warn', 'cancel_agy_failed', { jobId: rankerState.activeAgyJobId, error: err?.message || String(err) });
      return null;
    }
  }

  async function runEnrichment(options = {}) {
    if (rankerState.isEnriching) {
      if (options.isAuto) rankerState.pendingAutoVerify = true;
      return;
    }
    if (rankerState.pendingImportPromise) {
      try {
        await rankerState.pendingImportPromise;
      } catch (err) {
        log('warn', 'enrich_wait_import_failed', { error: err?.message || String(err) });
      }
    }
    if (rankerState.listings.length === 0) {
      if (!options.isAuto) {
        setStatus('warn', 'אין מודעות לאימות. סנכרן מודעות מיד2 או טען JSON.');
      }
      return;
    }
    if (options.isAuto && !rankerState.listings.some(needsDeltaVerify)) {
      return;
    }

    rankerState.isEnriching = true;
    const startClearSeq = rankerState.clearSeq;
    const btn = getEl('dr-btn-enrich');
    if (btn) btn.disabled = true;

    try {
      if (typeof deps.onVerifyRequested === 'function') {
        const res = await deps.onVerifyRequested({
          listings: rankerState.listings,
          retryFailed: Boolean(options.retryFailed),
          forceAll: Boolean(options.forceAll),
          config: getUnderwritingConfig(),
          onProgress: (p) => {
            setStatus('loading', `מאמת כתובות ו-GIS (${p.completed}/${p.total})...`);
          }
        });
        if (rankerState.clearSeq !== startClearSeq) return;
        if (res && Array.isArray(res.listings)) {
          const localById = new Map(rankerState.listings.map((item) => [item.canonicalId, item]));
          const serverById = new Map(res.listings.map((item) => [item.canonicalId, item]));
          const merged = res.listings.map((srvItem) => {
            const localItem = localById.get(srvItem.canonicalId);
            if (!localItem) return srvItem;
            return {
              ...localItem,
              ...srvItem,
              gov: srvItem.gov || localItem.gov,
              llm: srvItem.llm || localItem.llm
            };
          });
          for (let i = 0; i < rankerState.listings.length; i++) {
            const localItem = rankerState.listings[i];
            if (localItem && !serverById.has(localItem.canonicalId)) {
              merged.push(localItem);
            }
          }
          rankerState.listings = merged;
        }
        rescoreAndRender();
        const sc = res?.scorecard;
        if (sc) {
          recordScorecardInLogger(sc);
          setStatus('info', `אימות הושלם: ${sc.verified}/${sc.total} מאומתות · ${sc.gisInside || 0} בפוליגון GIS · cache hit ${sc.cacheHitRate || 0}%`);
        } else {
          clearStatus();
        }
        return;
      }

      if (!dealRanker || !overApi || !marketEngine) {
        setStatus('error', 'מודולי האימות אינם זמינים.');
        return;
      }

      const city = getEl('dr-city')?.value?.trim() || 'רמת גן';
      const cityBbox = dealRanker.getCanonicalCityBbox ? dealRanker.getCanonicalCityBbox(city) : null;
      const toProcess = options.retryFailed
        ? rankerState.listings.filter((l) => !l.gov || l.gov.status === 'api_error' || l.gov.status === 'address_not_found' || l.gov.status === 'error' || l.gov.gisStatus === 'gis_error' || (l.gov.status === 'unverified_address' && l.hasExactAddress))
        : (options.forceAll ? rankerState.listings : rankerState.listings.filter(needsDeltaVerify));

      if (toProcess.length === 0) {
        if (!options.isAuto) {
          setStatus('info', 'כל המודעות כבר מאומתות.');
        }
        return;
      }

      setStatus('loading', `מאמת ${toProcess.length} מודעות מול רשות המסים ו-GIS...`);
      const enrichedSubset = await dealRanker.enrichListingsWithGovData(toProcess, {
        overApi,
        marketEngine,
        city,
        cityBbox,
        bypassParcelCache: Boolean(options.retryFailed),
        onProgress: (p) => {
          setStatus('loading', `מאמת מול רשות המסים ו-GIS (${p.completed}/${p.total})...`);
        }
      });

      if (rankerState.clearSeq !== startClearSeq) return;
      const byId = new Map(enrichedSubset.map((item) => [item.canonicalId, item]));
      rankerState.listings = rankerState.listings.map((item) => byId.get(item.canonicalId) || item);
      rescoreAndRender();
      const sc = enrichedSubset.scorecard;
      if (sc) {
        setStatus('info', `אימות הושלם: ${sc.verified}/${sc.total} מאומתות · ${sc.gisInside || 0} בפוליגון GIS · cache hit ${sc.cacheHitRate || 0}%`);
      } else {
        clearStatus();
      }
    } catch (err) {
      setStatus('error', `שגיאה באימות המודעות: ${escHtml(err?.message || String(err))}`);
    } finally {
      rankerState.isEnriching = false;
      if (btn) btn.disabled = false;
      if (rankerState.pendingAutoVerify) {
        rankerState.pendingAutoVerify = false;
        if (isAutoVerifyEnabled() && rankerState.listings.some(needsDeltaVerify)) {
          void runEnrichment({ retryFailed: false, forceAll: false, isAuto: true });
        }
      } else if (isAutoLlmEnabled()) {
        scheduleAutoLlm();
      }
    }
  }

  function enrichAndRankAll() {
    const hasDelta = rankerState.listings.some(needsDeltaVerify);
    return runEnrichment({ retryFailed: false, forceAll: !hasDelta });
  }

  function retryFailedEnrichment() {
    return runEnrichment({ retryFailed: true });
  }

  /**
   * @param {number} [limit]
   */
  function openTopAdsForPass2(limit = 5) {
    const cap = Math.max(1, Number(limit) || 5);
    const pool = rankerState.scored.length > 0 ? rankerState.scored : rankerState.listings;
    const candidates = pool
      .filter((item) => item && !item.disqualified && (!item.description || item.description.trim().length < 20) && item.url)
      .slice(0, cap);

    if (candidates.length === 0) {
      setStatus('info', 'לכל המודעות הפעילות המובילות כבר קיים תיאור מלא.');
      return { opened: 0, candidates: [] };
    }

    let opened = 0;
    candidates.forEach((item) => {
      try {
        if (typeof win.open === 'function') {
          win.open(item.url, '_blank', 'noopener,noreferrer');
          opened++;
        }
      } catch (err) {
        log('warn', 'open_pass2_tab_failed', { canonicalId: item.canonicalId, error: err?.message || String(err) });
      }
    });

    setStatus('info', `נפתחו ${opened} מודעות מובילות לטאבים (Pass 2). סנכרן שוב בתוסף לאחר הטעינה.`);
    return { opened, candidates };
  }

  function rescoreAndRender() {
    if (!dealRanker) return;
    const cfg = getUnderwritingConfig();
    rankerState.scored = dealRanker.scoreAndRankListings(rankerState.listings, cfg);
    renderTable();
    if (appStore && typeof appStore.emit === 'function') {
      appStore.emit('ranker:updated', {
        listings: rankerState.scored,
        count: rankerState.scored.length
      });
    }
  }

  function exportShortlistJson() {
    const pool = rankerState.scored.length > 0 ? rankerState.scored : rankerState.listings;
    const withDesc = pool.filter((l) => l && !l.disqualified && l.description);
    const top = (withDesc.length > 0 ? withDesc : pool.filter((l) => l && !l.disqualified)).slice(0, 25);
    const payload = {
      exportedAt: new Date().toISOString(),
      searchMeta: rankerState.searchMeta,
      listings: top.map((l) => ({
        canonicalId: l.canonicalId,
        sourceId: l.sourceId,
        url: l.url,
        street: l.street,
        houseNumber: l.houseNumber,
        displayAddress: l.displayAddress || `${l.street || ''} ${l.houseNumber || ''}`.trim(),
        address: l.displayAddress || `${l.street || ''} ${l.houseNumber || ''}`.trim(),
        city: l.city,
        neighbourhood: l.neighbourhood,
        price: l.price,
        rooms: l.rooms,
        sqm: l.sqm,
        floor: l.floor,
        description: l.description || '',
        gov: l.gov || null,
        llm: l.llm || null
      }))
    };

    if (doc && win.Blob && win.URL?.createObjectURL) {
      const blob = new Blob([JSON.stringify(payload, null, 2)], { type: 'application/json' });
      const url = win.URL.createObjectURL(blob);
      const a = doc.createElement('a');
      a.href = url;
      a.download = 'shortlist-for-llm.json';
      doc.body.appendChild(a);
      a.click();
      doc.body.removeChild(a);
      win.URL.revokeObjectURL(url);
    }
    return payload;
  }

  /**
   * @param {string} canonicalId
   */
  function loadListingIntoSimulator(canonicalId) {
    const item = rankerState.scored.find((x) => x.canonicalId === canonicalId)
      || rankerState.listings.find((x) => x.canonicalId === canonicalId);
    if (!item) return;

    const s = item.score || {};
    const roundedPrice = Math.round((Number(item.price) || 0) / 10000) * 10000;
    const uplift = Number.isFinite(s.impliedPbUpliftPct)
      ? Math.max(0, Math.min(150, Number(Number(s.impliedPbUpliftPct).toFixed(1))))
      : 30;
    const pbYear = s.inferredPbYear || 6;
    const evalHorizon = s.evalYear || s.inferredPbYear || undefined;
    const conservativeZero = getEl('dr-conservative-zero')?.checked !== false;

    if (simulatorBridge && typeof simulatorBridge.injectMarketParams === 'function') {
      simulatorBridge.injectMarketParams({
        propertyPrice: roundedPrice || item.price,
        noPb: Boolean(s.noPb),
        pbUplift: uplift,
        pbYear,
        horizon: evalHorizon,
        monthlyRent: s.estimatedMonthlyRent || undefined,
        buyCosts: s.estimatedBuyCosts || undefined,
        appreciation: conservativeZero ? 0 : undefined,
        label: item.displayAddress || item.street || item.canonicalId
      });
    } else if (appStore) {
      const state = appStore.getState();
      state.mode = 'yad2';
      state.noPb = Boolean(s.noPb);
      state.propertyPrice = roundedPrice || Math.round(item.price || state.propertyPrice);
      state.pbYear = pbYear;
      if (evalHorizon) state.horizon = evalHorizon;
      state.advanced.pbUplift = uplift;
      if (s.estimatedMonthlyRent) state.advanced.monthlyRent = s.estimatedMonthlyRent;
      if (s.estimatedBuyCosts) state.advanced.buyCosts = s.estimatedBuyCosts;
      if (conservativeZero) state.advanced.appreciation = 0;
      if (simulatorUI) {
        simulatorUI.syncDefaultEquityToRequired();
        simulatorUI.syncInputsFromState();
        simulatorUI.recalculateAndRender();
      }
      appStore.save();
    }
    switchWs('simulator');
    showToast(`נטענה עסקה לסימולטור: ${item.displayAddress || fmtILS(item.price)}`);
  }

  function renderExecutiveVerdict(scored) {
    const card = getEl('dr-verdict-card');
    if (!card) return;
    if (!Array.isArray(scored) || scored.length === 0 || !dealRanker || typeof dealRanker.buildExecutiveVerdict !== 'function') {
      card.classList.add('hidden');
      card.innerHTML = '';
      return;
    }

    const verdict = dealRanker.buildExecutiveVerdict(scored, { maxPicks: 3 });
    const c = verdict.counts || {};
    card.classList.remove('hidden');

    const kpiBadges = `
      <div class="flex flex-wrap items-center gap-1.5 tnum">
        <span class="px-2 py-0.5 rounded bg-[#0a0b0f] border border-[#22252f] text-slate-300">סה"כ <strong class="text-white">${c.total ?? 0}</strong></span>
        <span class="px-2 py-0.5 rounded bg-[#0a0b0f] border border-[#22252f] text-slate-300">מאומתות <strong class="text-white">${c.verified ?? 0}</strong></span>
        <span class="px-2 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/35 text-emerald-300">אלפא שקטה GIS <strong>${c.silentAlphaCount ?? 0}</strong></span>
        <span class="px-2 py-0.5 rounded ${c.contradictionsCount > 0 ? 'bg-rose-500/15 border-rose-500/40 text-rose-300' : 'bg-[#0a0b0f] border-[#22252f] text-slate-400'} border">סתירות GIS <strong>${c.contradictionsCount ?? 0}</strong></span>
        <span class="px-2 py-0.5 rounded ${c.severeFlagsCount > 0 ? 'bg-amber-500/15 border-amber-500/40 text-amber-300' : 'bg-[#0a0b0f] border-[#22252f] text-slate-400'} border">דגלים חמורים <strong>${c.severeFlagsCount ?? 0}</strong></span>
        <span class="px-2 py-0.5 rounded bg-[#0a0b0f] border border-[#22252f] text-slate-400">כפילויות <strong class="text-slate-200">${c.duplicatesCount ?? 0}</strong></span>
      </div>
    `;

    const picksHtml = verdict.topPicks.length === 0
      ? '<div class="rounded-lg bg-[#0a0b0f] border border-[#22252f] p-3 text-slate-400">אין עדיין מועמדות נקיות מדרג 0–1 (לאחר סינון פסולות, מחיר חריג, כפילויות ודגלים אדומים חמורים).</div>'
      : `<div class="grid grid-cols-1 md:grid-cols-3 gap-3">
          ${verdict.topPicks.map((pick, idx) => {
            const s = pick.score || {};
            const g = pick.gov || {};
            const irrTxt = s.pbIrrPct !== null && s.pbIrrPct !== undefined
              ? `${s.pbIrrPct.toFixed(1)}% <span class="text-slate-400 font-normal">(מול ${s.stockIrrPct.toFixed(1)}%)</span>`
              : '—';
            const risksHtml = Array.isArray(pick.risks) && pick.risks.length > 0
              ? `<ul class="list-disc list-inside text-[11px] text-amber-200/90 space-y-0.5">${pick.risks.slice(0, 3).map((r) => `<li>${escHtml(r)}</li>`).join('')}</ul>`
              : '<div class="text-[11px] text-emerald-300">ללא דגלי סיכון מיוחדים</div>';
            const links = [
              pick.url ? `<a href="${escHtml(pick.url)}" target="_blank" rel="noopener noreferrer" class="text-slate-300 hover:text-white underline">יד2 ↗</a>` : '',
              g.govMapUrl ? `<a href="${escHtml(g.govMapUrl)}" target="_blank" rel="noopener noreferrer" class="text-indigo-300 hover:underline">GovMap ↗</a>` : '',
              g.gisComplex?.mavatUrl ? `<a href="${escHtml(g.gisComplex.mavatUrl)}" target="_blank" rel="noopener noreferrer" class="text-emerald-300 hover:underline">מבא"ת ↗</a>` : ''
            ].filter(Boolean).join(' · ');

            return `
              <div class="bg-[#0a0b0f] border border-[#262a36] rounded-lg p-3 flex flex-col justify-between gap-2.5">
                <div class="space-y-1.5">
                  <div class="flex items-start justify-between gap-2">
                    <div>
                      <div class="flex flex-wrap items-center gap-1.5">
                        <span class="px-1.5 py-0.5 rounded bg-indigo-500/20 border border-indigo-500/40 text-indigo-200 font-bold text-[10px] tnum">#${idx + 1} · ציון ${escHtml(s.dealGrade || '—')}</span>
                        ${pick.isSilentGisAlpha ? '<span class="px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 font-semibold text-[10px]">אלפא שקטה GIS</span>' : ''}
                      </div>
                      <div class="font-bold text-white mt-1">${escHtml(pick.displayAddress || pick.street || pick.canonicalId)}</div>
                    </div>
                    <div class="text-left tnum">
                      <div class="font-bold text-white">${fmtILS(pick.price)}</div>
                      <div class="text-[10px] text-slate-400">${pick.sqm || '—'} מ"ר · ${pick.rooms || '—'} חד׳</div>
                    </div>
                  </div>
                  <div class="flex flex-wrap items-center justify-between gap-2 px-2 py-1 rounded bg-[#13151c] border border-[#22252f] tnum">
                    <span class="font-semibold ${s.irrSpreadPct >= 0 ? 'text-emerald-400' : 'text-amber-300'}">IRR: ${irrTxt}</span>
                    <span class="text-[10px] text-slate-400">${s.inferredPbYear ? `אופק ${s.inferredPbYear} ש׳` : 'ללא פ"ב'} · ${s.impliedPbUpliftPct !== undefined ? fmtPct(s.impliedPbUpliftPct) : '—'}</span>
                  </div>
                  <div>
                    <div class="text-[10px] text-slate-500 mb-0.5">סיכונים לבדיקה:</div>
                    ${risksHtml}
                  </div>
                  <div class="text-[11px] text-indigo-200 bg-indigo-500/10 border border-indigo-500/25 rounded px-2 py-1">
                    <span class="text-slate-400">צעד הבא:</span> ${escHtml(pick.nextStepHe || '')}
                  </div>
                </div>
                <div class="flex items-center justify-between gap-2 pt-1 border-t border-[#1d202a]">
                  <div class="text-[10px] space-x-1 space-x-reverse">${links || '<span class="text-slate-500">—</span>'}</div>
                  <button type="button" data-action="ranker-load-sim" data-canonical-id="${escHtml(pick.canonicalId)}"
                    class="px-2.5 py-1 rounded bg-indigo-500 hover:bg-indigo-400 text-white font-semibold text-[11px] transition whitespace-nowrap">
                    טען לסימולטור
                  </button>
                </div>
              </div>
            `;
          }).join('')}
        </div>`;

    card.innerHTML = `
      <div class="flex flex-wrap items-center justify-between gap-2 border-b border-[#22252f] pb-2">
        <div>
          <span class="font-bold text-white text-sm">פסק דין מנהלים — Top-3 Executive Verdict</span>
          <span class="text-slate-400 mr-2 text-[11px]">מועמדות מובילות ב-0% עליית ערך לאחר הצלבת GIS, ניקוי כפילויות ודגלי סיכון</span>
        </div>
        ${kpiBadges}
      </div>
      ${picksHtml}
    `;
  }

  function renderTable() {
    const scored = rankerState.scored;
    renderExecutiveVerdict(scored);
    const setText = (id, txt) => {
      const el = getEl(id);
      if (el) el.textContent = txt;
    };

    const total = scored.length;
    const active = scored.filter((l) => !l.disqualified).length;
    const gisCount = scored.filter((l) => !l.disqualified && l.score?.isGisBacked).length;
    const winnersCount = scored.filter((l) => !l.disqualified && l.score?.irrSpreadPct !== null && l.score.irrSpreadPct >= 0).length;

    setText('dr-kpi-total', String(total));
    setText('dr-kpi-active', String(active));
    setText('dr-kpi-gis', String(gisCount));
    setText('dr-kpi-winners', String(winnersCount));

    const failedCount = scored.filter((l) => {
      if (!l.gov) return false;
      return l.gov.status === 'api_error' || l.gov.status === 'address_not_found' || l.gov.status === 'error' || l.gov.gisStatus === 'gis_error';
    }).length;
    const retryBtn = getEl('dr-btn-retry-failed');
    if (retryBtn) {
      retryBtn.classList.toggle('hidden', failedCount === 0);
      retryBtn.textContent = `נסה שוב כתובות שנכשלו (${failedCount})`;
    }

    const topActive = scored.filter((l) => !l.disqualified && l.url).slice(0, 10);
    const missingPass2 = topActive.filter((l) => !l.description || l.description.trim().length < 10);
    const pass2Btn = getEl('dr-btn-open-top-pass2');
    if (pass2Btn) {
      pass2Btn.classList.toggle('hidden', topActive.length === 0);
      if (missingPass2.length === 0 && topActive.length > 0) {
        pass2Btn.textContent = `${topActive.length}/${topActive.length} מובילות עם תיאור`;
        pass2Btn.className = 'px-3 py-2 rounded-lg bg-emerald-500/10 border border-emerald-500/35 text-emerald-300 font-semibold transition tnum';
      } else {
        const nextCount = Math.min(5, missingPass2.length);
        pass2Btn.textContent = `פתח ${nextCount} מובילות ללא תיאור (${topActive.length - missingPass2.length}/${topActive.length}) ↗`;
        pass2Btn.className = 'px-3 py-2 rounded-lg bg-[#181b24] hover:bg-[#222633] border border-indigo-500/40 text-indigo-200 font-semibold transition tnum';
      }
    }

    let filtered = scored;
    if (rankerState.filter === 'old') {
      filtered = scored.filter((l) => !l.disqualified && l.gov?.ageClass === 'verified_old');
    } else if (rankerState.filter === 'gis') {
      filtered = scored.filter((l) => !l.disqualified && l.score?.isGisBacked);
    } else if (rankerState.filter === 'winners') {
      filtered = scored.filter((l) => !l.disqualified && l.score?.irrSpreadPct !== null && l.score.irrSpreadPct >= 0);
    } else if (rankerState.filter === 'drops') {
      filtered = scored.filter((l) => l.hasPriceDrop);
    }

    const tbody = getEl('dr-table-body');
    if (!tbody) return;

    if (filtered.length === 0) {
      tbody.innerHTML = `
        <tr>
          <td colspan="8" class="py-8 text-center text-slate-500">
            ${total === 0 ? 'טרם נטענו מודעות מיד2. פתח את יד2, הפעל את התוסף ולחץ סנכרן.' : 'אין מודעות התואמות לסינון שנבחר.'}
          </td>
        </tr>
      `;
      return;
    }

    const gradeStyles = {
      A: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40',
      B: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40',
      C: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
      D: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
      Disqualified: 'bg-[#1a1d27] text-slate-500 border-[#272b38]'
    };

    tbody.innerHTML = filtered.map((item) => {
      const s = item.score || {};
      const g = item.gov || {};
      const gradeLabel = s.dealGrade === 'Disqualified' ? 'פסול' : (s.dealGrade || '—');
      const gradeCls = gradeStyles[s.dealGrade] || gradeStyles.D;

      const parcelMeta = g.parcelKey
        ? `<span class="text-slate-500 tnum">גוש/חלקה ${escHtml(g.parcelKey)}</span>${g.govMapUrl ? ` · <a href="${escHtml(g.govMapUrl)}" target="_blank" rel="noopener noreferrer" class="text-indigo-400 hover:underline">GovMap</a>` : ''}`
        : (g.gush ? `<span class="text-slate-500 tnum">גוש ${escHtml(g.gush)}/${escHtml(g.helka)}</span>` : '<span class="text-slate-500">טרם אומת</span>');

      const adLink = item.url
        ? ` <a href="${escHtml(item.url)}" target="_blank" rel="noopener noreferrer" class="text-slate-400 hover:text-white underline text-[10px] mr-1">יד2 ↗</a>`
        : '';

      const snapInfo = Array.isArray(item.snapshots) && item.snapshots.length > 1
        ? `<div class="text-[10px] text-slate-500 tnum">${item.snapshots.length} צילומים · ${item.daysOnMarket || 0} ימים בלוח</div>`
        : '';

      const priceDropHtml = item.hasPriceDrop
        ? `<div class="text-[10px] text-emerald-400 font-semibold tnum">ירד ${fmtILS(Math.abs(item.priceDeltaIls || 0))}${Number.isFinite(item.priceDeltaPct) ? ` (${item.priceDeltaPct.toFixed(1)}%)` : ''}</div>`
        : '';

      const compsHtml = g.askingVsCompsPct !== null && g.askingVsCompsPct !== undefined
        ? `<div class="text-[10px] tnum ${g.askingVsCompsPct <= 0 ? 'text-emerald-400' : 'text-amber-300'}">${fmtPct(g.askingVsCompsPct)} מול עסקאות</div>`
        : '';

      let gisLabel = '<span class="text-slate-500">ממתין לאימות</span>';
      if (g.status === 'verified') {
        const yrTxt = g.buildingYearMin ? `בנייה ${g.buildingYearMin}` : 'שנה לא ידועה';
        if (g.ageClass === 'already_new_or_renewed') {
          gisLabel = `<span class="text-rose-400 font-medium">${escHtml(item.disqualifyReason || 'חדש/התחדש')}</span>`;
        } else if (g.gisStatus === 'approved') {
          gisLabel = `<div class="text-emerald-400 font-semibold">GIS מאושר${g.gisComplex?.name ? `: ${escHtml(g.gisComplex.name)}` : ''}</div><div class="text-[10px] text-slate-400 tnum">${yrTxt}</div>`;
        } else if (g.gisStatus === 'declared_in_progress') {
          gisLabel = `<div class="text-indigo-300 font-semibold">GIS בהליך${g.gisComplex?.name ? `: ${escHtml(g.gisComplex.name)}` : ''}</div><div class="text-[10px] text-slate-400 tnum">${yrTxt}</div>`;
        } else if (g.gisStatus === 'combination_signal') {
          gisLabel = `<div class="text-amber-300 font-semibold">אות קומבינציה (${g.combinationCount || 1})</div><div class="text-[10px] text-slate-400 tnum">${yrTxt}</div>`;
        } else if (g.gisStatus === 'gis_error') {
          gisLabel = `<div class="text-amber-300">${yrTxt}</div><div class="text-[10px] text-amber-300/80">שגיאת GIS — לחץ אמת שוב</div>`;
        } else {
          gisLabel = `<div class="text-slate-300">${yrTxt}</div><div class="text-[10px] text-slate-500">מחוץ לפוליגון GIS</div>`;
        }
      } else if (g.status === 'unverified_address') {
        gisLabel = '<span class="text-amber-300/80">כתובת חלקית (ללא מס׳ בית)</span>';
      } else if (g.status === 'api_error' || g.status === 'address_not_found' || g.status === 'error') {
        gisLabel = `<span class="text-amber-300">${g.status === 'address_not_found' ? 'כתובת לא אותרה במרשם' : 'שגיאת רשת — נסה שוב'}</span>`;
      }

      const dqWarns = Array.isArray(item.dataQualityWarnings) && item.dataQualityWarnings.length > 0
        ? item.dataQualityWarnings.map((w) => `<div class="text-[10px] text-amber-300 mt-0.5">${escHtml(w)}</div>`).join('')
        : '';

      const credEval = llmAdParser?.evaluateCredibility ? llmAdParser.evaluateCredibility(item) : null;
      const effectiveCredWarn = item.credibilityWarning || credEval?.warning || null;
      const credWarn = effectiveCredWarn
        ? `<div class="text-[10px] text-rose-400 mt-0.5">${escHtml(effectiveCredWarn)}</div>`
        : '';

      let llmTag = '';
      if (item.llm) {
        const stageLbl = (llmAdParser?.STAGE_LABELS_HE?.[item.llm.pb_stage_claimed]) || item.llm.pb_stage_claimed || '';
        const condLbl = (llmAdParser?.CONDITION_LABELS_HE && item.llm.condition && item.llm.condition !== 'unknown' && llmAdParser.CONDITION_LABELS_HE[item.llm.condition]) || '';
        const metaBits = [];
        if (item.llm.pb_stage_claimed && item.llm.pb_stage_claimed !== 'none') metaBits.push(stageLbl);
        if (item.llm.claimed_extra_sqm) metaBits.push(`+${item.llm.claimed_extra_sqm} מ"ר`);
        if (item.llm.claimed_developer) metaBits.push(item.llm.claimed_developer);
        if (condLbl) metaBits.push(condLbl);
        const flagsHtml = Array.isArray(item.llm.red_flags) && item.llm.red_flags.length > 0
          ? `<div class="text-[10px] text-amber-300/90 mt-0.5">דגלים: ${escHtml(item.llm.red_flags.join(' · '))}</div>`
          : '';
        const summaryHtml = item.llm.summary_he
          ? `<div class="text-[10px] text-slate-400 mt-0.5">${escHtml(item.llm.summary_he)}</div>`
          : '';
        if (metaBits.length > 0 || flagsHtml || summaryHtml) {
          llmTag = `${metaBits.length > 0 ? `<div class="text-[10px] text-indigo-300 mt-0.5">LLM: ${escHtml(metaBits.join(' · '))}</div>` : ''}${flagsHtml}${summaryHtml}`;
        }
      }

      const upliftHtml = item.disqualified
        ? '<span class="text-slate-600">—</span>'
        : `<div class="font-semibold text-white">${s.impliedPbUpliftPct !== undefined ? fmtPct(s.impliedPbUpliftPct) : '—'}</div>
           <div class="text-[10px] text-slate-500">${s.expectedNewValue ? `${fmtILS(s.expectedNewValue)} (${s.effectiveSqm || item.sqm}+${s.usedExtraSqm || 12} מ"ר @ ${s.usedNewPpsqm ? '₪' + (s.usedNewPpsqm / 1000).toFixed(1) + 'k' : '—'})` : (s.inferredPbYear ? `אופק ${s.inferredPbYear}ש` : 'ללא פ"ב')}</div>`;

      const irrHtml = item.disqualified || s.pbIrrPct === null || s.pbIrrPct === undefined
        ? `<span class="text-slate-500">${item.disqualifyReason ? escHtml(item.disqualifyReason) : '—'}</span>`
        : `<div class="font-bold ${s.irrSpreadPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}">${s.pbIrrPct.toFixed(1)}% <span class="text-[10px] text-slate-400 font-normal">(מול ${s.stockIrrPct.toFixed(1)}%)</span></div>
           <div class="text-[10px] text-slate-500">אופק ${s.evalYear || '—'} ש׳ · ללא פ"ב: ${s.noPbIrrPct !== null && s.noPbIrrPct !== undefined ? s.noPbIrrPct.toFixed(1) + '%' : '—'}</div>`;

      return `
        <tr class="hover:bg-white/[0.02] transition tnum ${item.disqualified ? 'opacity-55' : ((item.isSuspiciousPrice || item.isLikelyDuplicate || item.hasSevereRedFlag) ? 'opacity-75' : '')}">
          <td class="py-2.5 px-2.5">
            <span class="inline-flex items-center justify-center px-2 py-0.5 rounded border text-[11px] font-bold ${gradeCls}">${escHtml(gradeLabel)}</span>
            ${item.isSilentGisAlpha ? '<div class="mt-1 text-[10px] text-emerald-300 font-semibold">אלפא שקטה</div>' : ''}
          </td>
          <td class="py-2.5 px-2.5">
            <div class="font-semibold text-white">
              ${escHtml(item.displayAddress || item.street || item.canonicalId)}${adLink}
            </div>
            <div class="text-[10px] text-slate-500">${escHtml(item.neighbourhood || item.city || '')} · ${parcelMeta}</div>
            ${snapInfo}
          </td>
          <td class="py-2.5 px-2.5">
            <div class="font-semibold text-white">${fmtILS(item.price)}</div>
            ${priceDropHtml}
            ${compsHtml}
          </td>
          <td class="py-2.5 px-2.5 text-slate-300">
            <div>${item.sqm || '—'} מ"ר · ${item.rooms || '—'} חד׳</div>
            ${item.floor !== null && item.floor !== undefined ? `<div class="text-[10px] text-slate-500">קומה ${item.floor}</div>` : ''}
          </td>
          <td class="py-2.5 px-2.5 text-xs">${gisLabel}${dqWarns}${credWarn}${llmTag}</td>
          <td class="py-2.5 px-2.5">${upliftHtml}</td>
          <td class="py-2.5 px-2.5">${irrHtml}</td>
          <td class="py-2.5 px-2.5">
            ${item.disqualified
              ? '<span class="text-[10px] text-slate-500">לא מועמד</span>'
              : `<button type="button" data-action="ranker-load-sim" data-canonical-id="${escHtml(item.canonicalId)}"
                  class="px-2.5 py-1 rounded bg-indigo-500/20 hover:bg-indigo-500/35 border border-indigo-500/40 text-indigo-200 font-semibold text-[11px] transition whitespace-nowrap">
                  הרץ סימולציה
                </button>`}
          </td>
        </tr>
      `;
    }).join('');
  }

  function updateSyncBadge(totalStored, info = {}) {
    const badge = getEl('dr-ext-sync-badge');
    if (!badge) return;
    badge.className = 'inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-semibold bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 tnum';
    const verTag = info.extVersion ? ` v${info.extVersion}` : '';
    const modeTag = info.recording ? ' · הקלטה חיה' : '';
    badge.textContent = `מחובר לתוסף${verTag}${modeTag} · ${totalStored} מודעות`;
  }

  /**
   * Handles postMessage payloads from Yad2 Chrome Extension (`RE_SIM_PROTOCOL_V2`).
   * @param {MessageEvent} event
   */
  function handleExtensionSyncMessage(event) {
    const data = event?.data;
    if (!data || typeof data !== 'object') return false;

    if (data.type === 'RE_SIM_CLEAR_ACK') {
      log('info', 'extension_clear_acked', {
        requestId: data.requestId || null,
        removedCount: data.removedCount ?? 0
      });
      return true;
    }

    if (data.type !== 'RE_SIM_EXTENSION_SYNC') {
      return false;
    }

    if (!rankerState.hydrated) {
      rankerState.pendingExtensionQueue.push(event);
      log('info', 'ext_sync_queued_until_hydrated', {
        msgId: data.msgId || data.syncId || null,
        count: Array.isArray(data.listings) ? data.listings.length : 0
      });
      return true;
    }

    const payload = data;
    const msgId = payload.msgId || payload.syncId || null;
    if (Array.isArray(payload.extLogs) && appLogger?.ingestExtensionLogs) {
      appLogger.ingestExtensionLogs(payload.extLogs);
    }

    if (Array.isArray(payload.capturedSearches) && payload.capturedSearches[0]?.url) {
      rankerState.lastCapturedSearchUrl = payload.capturedSearches[0].url;
    }

    const incomingListings = Array.isArray(payload.listings) ? payload.listings : [];
    const hasMeta = Boolean(payload.searchMeta && typeof payload.searchMeta === 'object' && Object.keys(payload.searchMeta).length > 0);
    let res = { addedCount: 0, updatedCount: 0, total: rankerState.listings.length };
    if (incomingListings.length > 0 || hasMeta) {
      res = importRawListings(incomingListings, 'extension', payload.searchMeta || null);
    }

    rankerState.extConnectedAt = new Date().toISOString();
    rankerState.lastSyncPayloadMeta = {
      protocolVersion: payload.protocolVersion || 2,
      extVersion: payload.extVersion || null,
      msgId,
      receivedAt: rankerState.extConnectedAt
    };

    if (appLogger?.updateSyncHealth) {
      appLogger.updateSyncHealth({
        connected: true,
        protocolVersion: payload.protocolVersion || 2,
        extVersion: payload.extVersion || null,
        recording: Boolean(payload.recording),
        msgId,
        lastSyncAt: rankerState.extConnectedAt,
        acceptedCount: res.addedCount + res.updatedCount,
        totalSynced: incomingListings.length,
        totalStored: res.total
      });
    }

    if (appStore && typeof appStore.emit === 'function') {
      appStore.emit('extension:synced', {
        msgId,
        totalStored: res.total,
        addedCount: res.addedCount,
        updatedCount: res.updatedCount
      });
    }

    updateSyncBadge(res.total, {
      extVersion: payload.extVersion || null,
      recording: Boolean(payload.recording)
    });

    const replyTarget = (event.source && typeof /** @type {Window} */ (event.source).postMessage === 'function')
      ? /** @type {Window} */ (event.source)
      : win;
    if (replyTarget && typeof replyTarget.postMessage === 'function') {
      try {
        replyTarget.postMessage({
          type: 'RE_SIM_SYNC_ACK',
          protocolVersion: 2,
          ackMsgId: msgId,
          acceptedCount: incomingListings.length,
          addedCount: res.addedCount,
          updatedCount: res.updatedCount,
          totalStored: res.total,
          ok: true
        }, '*');
      } catch (err) {
        log('warn', 'ext_sync_ack_failed', { error: err?.message || String(err) });
      }
    }

    return true;
  }

  function hydrate(data = {}) {
    if (Array.isArray(data.listings)) {
      rankerState.listings = data.listings;
    }
    if (data.searchMeta && typeof data.searchMeta === 'object') {
      mergeSearchMetaPatch(data.searchMeta);
    }
    if (data.rankerMeta && typeof data.rankerMeta === 'object') {
      const rm = data.rankerMeta;
      if (rm.searchMeta && typeof rm.searchMeta === 'object') {
        mergeSearchMetaPatch(rm.searchMeta);
      }
      if (Number(rm.neighborhoodNewPpsqm) > 0 && getEl('dr-new-ppsqm')) {
        getEl('dr-new-ppsqm').value = String(Math.round(Number(rm.neighborhoodNewPpsqm)));
      }
      if (typeof rm.searchPreset === 'string' && rm.searchPreset && getEl('dr-search-preset')) {
        getEl('dr-search-preset').value = rm.searchPreset;
      }
      if (typeof rm.lastCapturedSearchUrl === 'string' && rm.lastCapturedSearchUrl) {
        rankerState.lastCapturedSearchUrl = rm.lastCapturedSearchUrl;
      }
      if (typeof rm.city === 'string' && rm.city && getEl('dr-city')) {
        getEl('dr-city').value = rm.city;
      }
      if (typeof rm.neighbourhood === 'string' && getEl('dr-neighbourhood')) {
        getEl('dr-neighbourhood').value = rm.neighbourhood;
      }
      if (typeof rm.autoVerify === 'boolean' && getEl('dr-auto-verify')) {
        getEl('dr-auto-verify').checked = rm.autoVerify;
      }
      if (typeof rm.autoLlm === 'boolean' && getEl('dr-auto-llm')) {
        getEl('dr-auto-llm').checked = rm.autoLlm;
      }
      if (typeof rm.agyModel === 'string' && rm.agyModel && getEl('dr-agy-model')) {
        getEl('dr-agy-model').value = rm.agyModel;
      }
    }
    rankerState.hydrated = true;

    updateYad2SearchHref();
    rescoreAndRender();
    renderSearchProgress();

    if (rankerState.pendingExtensionQueue.length > 0) {
      const queued = rankerState.pendingExtensionQueue.splice(0);
      queued.forEach((evt) => handleExtensionSyncMessage(evt));
    }
    if (isAutoVerifyEnabled() && rankerState.listings.some(needsDeltaVerify)) {
      scheduleAutoVerify();
    }
  }

  function requestExtensionSync() {
    if (!win || typeof win.postMessage !== 'function') return;
    try {
      win.postMessage({ type: 'RE_SIM_REQUEST_SYNC', protocolVersion: 2 }, '*');
    } catch (err) {
      log('warn', 'request_extension_sync_failed', { error: err?.message || String(err) });
    }
  }

  function emitMetaChanged() {
    if (typeof deps.onMetaChanged !== 'function') return;
    deps.onMetaChanged({
      searchPreset: getEl('dr-search-preset')?.value || 'rg_center_only',
      neighborhoodNewPpsqm: Number(getEl('dr-new-ppsqm')?.value) || 42000,
      lastCapturedSearchUrl: rankerState.lastCapturedSearchUrl || '',
      city: getEl('dr-city')?.value?.trim() || 'רמת גן',
      neighbourhood: getEl('dr-neighbourhood')?.value?.trim() || '',
      autoVerify: isAutoVerifyEnabled(),
      autoLlm: isAutoLlmEnabled(),
      agyModel: getEl('dr-agy-model')?.value || 'gemini-3.8-flash-low'
    });
  }

  function init() {
    updateYad2SearchHref();
    renderTable();
    void refreshAgyStatus();

    const keyInp = getEl('dr-gemini-key');
    if (keyInp && llmAdParser?.getSessionApiKey) {
      const savedSessionKey = llmAdParser.getSessionApiKey();
      if (savedSessionKey) keyInp.value = savedSessionKey;
    }

    ['dr-search-preset', 'dr-ub-condition', 'dr-ub-max-price', 'dr-ub-min-rooms', 'dr-ub-max-rooms', 'dr-ub-max-floor'].forEach((id) => {
      const el = getEl(id);
      if (!el) return;
      const evtName = el.tagName === 'SELECT' ? 'change' : 'input';
      el.addEventListener(evtName, () => {
        updateYad2SearchHref();
        if (id === 'dr-search-preset') emitMetaChanged();
      });
    });

    ['dr-new-ppsqm', 'dr-extra-sqm', 'dr-conservative-zero', 'dr-city', 'dr-neighbourhood'].forEach((id) => {
      const el = getEl(id);
      if (!el) return;
      el.addEventListener('change', () => {
        rescoreAndRender();
        renderSearchProgress();
        if (id === 'dr-new-ppsqm' || id === 'dr-city' || id === 'dr-neighbourhood') {
          emitMetaChanged();
        }
      });
    });

    const autoVerifyChk = getEl('dr-auto-verify');
    if (autoVerifyChk) {
      autoVerifyChk.addEventListener('change', () => {
        emitMetaChanged();
        if (autoVerifyChk.checked) {
          scheduleAutoVerify();
        } else if (autoVerifyTimer) {
          clearTimeout(autoVerifyTimer);
          autoVerifyTimer = null;
        }
      });
    }

    const autoLlmChk = getEl('dr-auto-llm');
    if (autoLlmChk) {
      autoLlmChk.addEventListener('change', () => {
        emitMetaChanged();
        if (autoLlmChk.checked) {
          scheduleAutoLlm();
        } else if (autoLlmTimer) {
          clearTimeout(autoLlmTimer);
          autoLlmTimer = null;
        }
      });
    }

    const agyModelSel = getEl('dr-agy-model');
    if (agyModelSel) {
      agyModelSel.addEventListener('change', () => emitMetaChanged());
    }

    const fileInp = getEl('dr-file-input');
    if (fileInp) {
      fileInp.addEventListener('change', (e) => {
        const file = /** @type {HTMLInputElement} */ (e.target)?.files?.[0];
        if (file) void handleFileUpload(file);
        fileInp.value = '';
      });
    }

    if (win && typeof win.addEventListener === 'function') {
      win.addEventListener('message', handleExtensionSyncMessage);
    }
    requestExtensionSync();
  }

  return {
    init,
    setOverApi,
    hydrate,
    setExtraSqm,
    setFilter,
    toggleUnderwritingDrawer,
    toggleLlmDrawer,
    getActiveYad2SearchUrl,
    renderSearchProgress,
    openNextPagesBatch,
    fetchNeighborhoodBenchmark,
    importRawListings,
    handleFileUpload,
    clearAllListings,
    copyAgyCliCommand,
    runBrowserGeminiAnalysis,
    refreshAgyStatus,
    runAgyAnalysis,
    cancelAgyAnalysis,
    enrichAndRankAll,
    retryFailedEnrichment,
    openTopAdsForPass2,
    rescoreAndRender,
    exportShortlistJson,
    loadListingIntoSimulator,
    renderTable,
    handleExtensionSyncMessage,
    requestExtensionSync,
    destroy: clearAutoTimers,
    getState: () => rankerState
  };
}

export default createDealRankerUI;
