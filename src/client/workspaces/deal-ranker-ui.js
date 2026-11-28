/**
 * src/client/workspaces/deal-ranker-ui.js
 * Workspace 3 UI Controller: Yad2 Passive Capture Sync, Search Slice Helper,
 * Tax Authority & GIS Enrichment Trigger, Conservative Ranker Table, Pass-2 & LLM Drawer.
 * Pure ES Module without inline event handlers or localStorage assumptions.
 */

const SEARCH_PRESETS = {
  rg_center_only: {
    label: 'רמת גן — מרכז העיר א בלבד',
    cityCode: '8600',
    neighborhoods: '235'
  },
  rg_center_plus: {
    label: 'רמת גן — מרכז העיר א + סמוכה (1477,235)',
    cityCode: '8600',
    neighborhoods: '1477,235'
  },
  rg_all: {
    label: 'רמת גן — כלל העיר',
    cityCode: '8600',
    neighborhoods: ''
  },
  last_captured: {
    label: 'לפי החיפוש האחרון שלך ביד2',
    cityCode: '8600',
    neighborhoods: ''
  }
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
    pendingExtensionQueue: [],
    hydrated: Boolean(deps.startHydrated !== false)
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

  function getActiveYad2SearchUrl() {
    const presetKey = getEl('dr-search-preset')?.value || 'rg_center_only';
    const condition = getEl('dr-ub-condition')?.value || '2,3,5';
    const maxPrice = Number(getEl('dr-ub-max-price')?.value) || 2700000;
    const minRooms = Number(getEl('dr-ub-min-rooms')?.value) || 2.5;
    const maxRooms = Number(getEl('dr-ub-max-rooms')?.value) || 4;
    const maxFloor = Number(getEl('dr-ub-max-floor')?.value) || 4;

    if (presetKey === 'last_captured' && rankerState.lastCapturedSearchUrl && yad2Parser?.buildFilteredSearchUrl) {
      return yad2Parser.buildFilteredSearchUrl(rankerState.lastCapturedSearchUrl, {
        maxPrice,
        minRooms,
        maxRooms,
        maxFloor,
        condition
      });
    }

    const preset = SEARCH_PRESETS[presetKey] || SEARCH_PRESETS.rg_center_only;
    if (yad2Parser && typeof yad2Parser.buildFilteredSearchUrl === 'function') {
      return yad2Parser.buildFilteredSearchUrl({
        cityCode: preset.cityCode,
        neighborhoods: preset.neighborhoods,
        maxPrice,
        minRooms,
        maxRooms,
        maxFloor,
        condition
      });
    }
    return `https://www.yad2.co.il/realestate/forsale?city=${preset.cityCode}&price=-1-${maxPrice}`;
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
    const url = getActiveYad2SearchUrl();
    const searchKey = rankerState.lastSearchKey || (yad2Parser?.normalizeSearchKey ? yad2Parser.normalizeSearchKey(url) : '');
    const meta = (searchKey && rankerState.searchMeta && rankerState.searchMeta[searchKey]) || null;

    if (!meta || !meta.totalPages) {
      box.innerHTML = `
        <span class="text-slate-400">פתח את החיפוש ביד2 עם הפילטרים שלמעלה, דפדף בעמודים הראשונים ולחץ בתוסף על "סנכרן לסימולטור".</span>
        <button type="button" data-action="ranker-open-next-pages"
          class="px-2.5 py-1 rounded bg-[#181b24] hover:bg-[#222633] border border-[#272b38] text-indigo-300 font-medium transition">
          פתח 3 עמודים ראשונים ↗
        </button>
      `;
      return;
    }

    const captured = Array.isArray(meta.capturedPages) ? meta.capturedPages : [];
    const nextPages = yad2Parser?.pickNextPagesToOpen
      ? yad2Parser.pickNextPagesToOpen(meta.totalPages, captured, 3)
      : [];
    const pct = meta.totalPages > 0 ? Math.min(100, Math.round((captured.length / meta.totalPages) * 100)) : 0;

    box.innerHTML = `
      <div class="flex flex-wrap items-center gap-3 text-slate-300 tnum">
        <span>התקדמות סריקה: <strong class="text-white">${captured.length}/${meta.totalPages}</strong> עמודים (${pct}%)</span>
        <span class="text-slate-500">סה"כ ביד2: ${meta.totalResults || '—'} מודעות</span>
      </div>
      ${nextPages.length > 0 ? `
        <button type="button" data-action="ranker-open-next-pages"
          class="px-2.5 py-1 rounded bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-500/35 text-indigo-200 font-semibold transition">
          פתח ${nextPages.length} עמודים נוספים (${nextPages.join(',')}) ↗
        </button>
      ` : '<span class="text-emerald-400 font-medium">נסרקו כל העמודים הרלוונטיים</span>'}
    `;
  }

  function openNextPagesBatch() {
    const baseUrl = getActiveYad2SearchUrl();
    const searchKey = rankerState.lastSearchKey || (yad2Parser?.normalizeSearchKey ? yad2Parser.normalizeSearchKey(baseUrl) : '');
    const meta = (searchKey && rankerState.searchMeta && rankerState.searchMeta[searchKey]) || { totalPages: 0, capturedPages: [] };
    const nextPages = yad2Parser?.pickNextPagesToOpen
      ? yad2Parser.pickNextPagesToOpen(meta.totalPages, meta.capturedPages, 3)
      : [1, 2, 3];

    let opened = 0;
    nextPages.forEach((p) => {
      try {
        const u = new URL(baseUrl);
        u.searchParams.set('page', String(p));
        if (typeof win.open === 'function') {
          win.open(u.toString(), '_blank', 'noopener,noreferrer');
          opened++;
        }
      } catch (err) {
        log('warn', 'open_next_page_failed', { page: p, error: err?.message || String(err) });
      }
    });
    if (opened > 0) {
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
        if (inp) inp.value = String(Math.round(newPpsqm));
        rescoreAndRender();
        setStatus('info', `מדד חדש למ"ר עודכן ל-<strong>${Math.round(newPpsqm).toLocaleString('en-US')} ₪/מ"ר</strong>.`);
      } else {
        setStatus('warn', 'לא נמצאו מספיק דירות חדשות לחישוב מחיר למ"ר בשכונה זו.');
      }
    } catch (err) {
      setStatus('error', `שגיאה בשליפת מדד שכונה: ${escHtml(err?.message || String(err))}`);
    }
  }

  /**
   * @param {any[]} rawListings
   * @param {string} sourceLabel
   * @param {Record<string, any>} [searchMetaPatch]
   */
  function importRawListings(rawListings, sourceLabel = 'import', searchMetaPatch = null) {
    if (!dealRanker) return { addedCount: 0, updatedCount: 0, total: 0 };

    const incoming = Array.isArray(rawListings) ? rawListings : [];
    const mergeRes = dealRanker.mergeListingSnapshots(rankerState.listings, incoming);
    rankerState.listings = mergeRes.listings;

    if (searchMetaPatch && typeof searchMetaPatch === 'object') {
      const incomingMeta = Array.isArray(searchMetaPatch) ? searchMetaPatch : [searchMetaPatch];
      incomingMeta.forEach((m) => {
        if (!m || typeof m !== 'object') return;
        const key = m.searchKey || m.key;
        if (key) {
          rankerState.searchMeta[key] = m;
          rankerState.lastSearchKey = key;
        }
        if (m.lastUrl) rankerState.lastCapturedSearchUrl = m.lastUrl;
      });
    }

    rescoreAndRender();
    renderSearchProgress();

    if (typeof deps.onListingsImported === 'function') {
      deps.onListingsImported({
        listings: rankerState.listings,
        searchMeta: rankerState.searchMeta,
        source: sourceLabel,
        mergeRes
      });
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
    rankerState.listings = [];
    rankerState.scored = [];
    rankerState.searchMeta = {};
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

    setStatus('loading', `מנתח תיאורי ${active.length} מודעות עם ${escHtml(model)}...`);
    try {
      const results = await llmAdParser.analyzeListingsWithGeminiApi(active, { apiKey, model });
      const byId = new Map();
      (Array.isArray(results) ? results : []).forEach((r) => {
        if (r && r.canonicalId) byId.set(r.canonicalId, r);
      });
      rankerState.listings = rankerState.listings.map((item) => {
        const match = byId.get(item.canonicalId);
        return match ? { ...item, llm: match } : item;
      });
      if (typeof deps.onListingsImported === 'function') {
        deps.onListingsImported({ listings: rankerState.listings, source: 'gemini-browser' });
      }
      rescoreAndRender();
      setStatus('info', `נותחו בהצלחה ${byId.size} תיאורי מודעות.`);
    } catch (err) {
      setStatus('error', `שגיאה בניתוח Gemini: ${escHtml(err?.message || String(err))}`);
    }
  }

  async function runEnrichment(options = {}) {
    if (rankerState.isEnriching) return;
    if (rankerState.listings.length === 0) {
      setStatus('warn', 'אין מודעות לאימות. סנכרן מודעות מיד2 או טען JSON.');
      return;
    }

    rankerState.isEnriching = true;
    const btn = getEl('dr-btn-enrich');
    if (btn) btn.disabled = true;

    try {
      if (typeof deps.onVerifyRequested === 'function') {
        const res = await deps.onVerifyRequested({
          listings: rankerState.listings,
          retryFailed: Boolean(options.retryFailed),
          config: getUnderwritingConfig(),
          onProgress: (p) => {
            setStatus('loading', `מאמת כתובות ו-GIS (${p.completed}/${p.total})...`);
          }
        });
        if (res && Array.isArray(res.listings)) {
          rankerState.listings = res.listings;
        }
        rescoreAndRender();
        const sc = res?.scorecard;
        if (sc) {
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
        ? rankerState.listings.filter((l) => !l.gov || l.gov.status === 'unverified_address' || l.gov.status === 'error')
        : rankerState.listings;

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
    }
  }

  function enrichAndRankAll() {
    return runEnrichment({ retryFailed: false });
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
    const uplift = s.impliedPbUpliftPct !== undefined ? Number(Number(s.impliedPbUpliftPct).toFixed(1)) : 30;
    const pbYear = s.inferredPbYear || 6;

    if (simulatorBridge && typeof simulatorBridge.injectMarketParams === 'function') {
      simulatorBridge.injectMarketParams({
        propertyPrice: item.price,
        pbUplift: uplift,
        pbYear,
        label: item.displayAddress || item.street || item.canonicalId
      });
    } else if (appStore) {
      const state = appStore.getState();
      state.mode = 'yad2';
      state.noPb = Boolean(s.noPb);
      state.propertyPrice = Math.round(item.price || state.propertyPrice);
      state.pbYear = pbYear;
      state.advanced.pbUplift = Math.max(0, uplift);
      if (s.estimatedMonthlyRent) state.advanced.monthlyRent = s.estimatedMonthlyRent;
      if (s.estimatedBuyCosts) state.advanced.buyCosts = s.estimatedBuyCosts;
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

  function renderTable() {
    const scored = rankerState.scored;
    const setText = (id, txt) => {
      const el = getEl(id);
      if (el) el.textContent = txt;
    };

    const total = scored.length;
    const active = scored.filter((l) => !l.disqualified).length;
    const gisCount = scored.filter((l) => l.score?.isGisBacked).length;
    const winnersCount = scored.filter((l) => !l.disqualified && l.score?.irrSpreadPct !== null && l.score.irrSpreadPct >= 0).length;

    setText('dr-kpi-total', String(total));
    setText('dr-kpi-active', String(active));
    setText('dr-kpi-gis', String(gisCount));
    setText('dr-kpi-winners', String(winnersCount));

    const failedCount = scored.filter((l) => !l.gov || l.gov.status === 'unverified_address' || l.gov.status === 'error').length;
    const retryBtn = getEl('dr-btn-retry-failed');
    if (retryBtn) {
      retryBtn.classList.toggle('hidden', failedCount === 0);
      retryBtn.textContent = `נסה שוב כתובות שנכשלו (${failedCount})`;
    }

    const pass2Candidates = scored.filter((l) => !l.disqualified && (!l.description || l.description.trim().length < 20) && l.url);
    const pass2Btn = getEl('dr-btn-open-top-pass2');
    if (pass2Btn) {
      pass2Btn.classList.toggle('hidden', pass2Candidates.length === 0);
      pass2Btn.textContent = `פתח ${Math.min(5, pass2Candidates.length)} מובילות ללא תיאור ↗`;
    }

    let filtered = scored;
    if (rankerState.filter === 'old') {
      filtered = scored.filter((l) => l.gov?.ageClass === 'verified_old');
    } else if (rankerState.filter === 'gis') {
      filtered = scored.filter((l) => l.score?.isGisBacked);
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

    tbody.innerHTML = filtered.map((item) => {
      const s = item.score || {};
      const g = item.gov || {};
      const gradeCls = s.dealGrade === 'A'
        ? 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40'
        : (s.dealGrade === 'B'
          ? 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40'
          : (s.dealGrade === 'Disqualified'
            ? 'bg-rose-500/15 text-rose-400 border-rose-500/35'
            : 'bg-[#181b24] text-slate-300 border-[#272b38]'));

      const gisLabel = g.gisStatus === 'approved'
        ? '<span class="text-emerald-400 font-semibold">GIS מאושר</span>'
        : (g.gisStatus === 'declared_in_progress'
          ? '<span class="text-indigo-300 font-semibold">GIS בהליך</span>'
          : (g.gisStatus === 'combination_signal'
            ? '<span class="text-amber-300 font-semibold">קומבינציה</span>'
            : (g.status === 'verified' ? '<span class="text-slate-400">מחוץ ל-GIS</span>' : '<span class="text-amber-300">לא מאומת</span>')));

      const irrHtml = s.irrSpreadPct !== null && s.irrSpreadPct !== undefined
        ? `<div class="font-bold ${s.irrSpreadPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}">${s.pbIrrPct.toFixed(1)}% <span class="text-[10px] text-slate-400 font-normal">(מול ${s.stockIrrPct.toFixed(1)}%)</span></div>
           <div class="text-[10px] ${s.irrSpreadPct >= 0 ? 'text-emerald-300' : 'text-slate-400'}">${fmtPct(s.irrSpreadPct)} פער</div>`
        : `<span class="text-slate-500">${item.disqualifyReason ? escHtml(item.disqualifyReason) : '—'}</span>`;

      return `
        <tr class="hover:bg-white/[0.02] transition tnum">
          <td class="py-2.5 px-2.5">
            <span class="inline-flex items-center justify-center px-2 py-0.5 rounded border text-[11px] font-bold ${gradeCls}">${escHtml(s.dealGrade || '—')}</span>
          </td>
          <td class="py-2.5 px-2.5">
            <div class="font-semibold text-white">
              ${item.url ? `<a href="${escHtml(item.url)}" target="_blank" rel="noopener noreferrer" class="hover:text-indigo-300 underline-offset-2 hover:underline">${escHtml(item.displayAddress || item.street || item.canonicalId)}</a>` : escHtml(item.displayAddress || item.street || item.canonicalId)}
            </div>
            <div class="text-[10px] text-slate-500">${escHtml(item.neighbourhood || item.city || '')}${g.gush ? ` · גוש ${escHtml(g.gush)}/${escHtml(g.helka)}` : ''}</div>
          </td>
          <td class="py-2.5 px-2.5">
            <div class="font-semibold text-white">${fmtILS(item.price)}</div>
            ${item.hasPriceDrop ? `<div class="text-[10px] text-emerald-400">ירד ${fmtILS(Math.abs(item.priceDeltaIls || 0))}</div>` : ''}
          </td>
          <td class="py-2.5 px-2.5 text-slate-300">${item.sqm || '—'} מ"ר · ${item.rooms || '—'} חד׳</td>
          <td class="py-2.5 px-2.5">
            <div class="text-slate-200">${g.yearBuilt || '—'}</div>
            <div class="text-[10px]">${gisLabel}</div>
          </td>
          <td class="py-2.5 px-2.5">
            <div class="font-semibold text-indigo-300">${s.impliedPbUpliftPct !== undefined ? fmtPct(s.impliedPbUpliftPct) : '—'}</div>
            <div class="text-[10px] text-slate-500">${s.inferredPbYear ? `אופק ${s.inferredPbYear}ש` : 'ללא פ"ב'}</div>
          </td>
          <td class="py-2.5 px-2.5">${irrHtml}</td>
          <td class="py-2.5 px-2.5">
            <button type="button" data-action="ranker-load-sim" data-canonical-id="${escHtml(item.canonicalId)}"
              class="px-2.5 py-1 rounded bg-indigo-500/20 hover:bg-indigo-500/35 border border-indigo-500/40 text-indigo-200 font-semibold text-[11px] transition whitespace-nowrap">
              הרץ סימולציה
            </button>
          </td>
        </tr>
      `;
    }).join('');
  }

  function updateSyncBadge(totalStored) {
    const badge = getEl('dr-ext-sync-badge');
    if (!badge) return;
    badge.className = 'inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-semibold bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 tnum';
    badge.textContent = `מסונכרן מהתוסף · ${totalStored} מודעות`;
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

    const res = importRawListings(payload.listings || [], 'extension', payload.searchMeta || null);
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
        msgId,
        lastSyncAt: rankerState.extConnectedAt,
        acceptedCount: res.addedCount + res.updatedCount,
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

    updateSyncBadge(res.total);

    const replyTarget = (event.source && typeof /** @type {Window} */ (event.source).postMessage === 'function')
      ? /** @type {Window} */ (event.source)
      : win;
    if (replyTarget && typeof replyTarget.postMessage === 'function') {
      try {
        replyTarget.postMessage({
          type: 'RE_SIM_SYNC_ACK',
          protocolVersion: 2,
          ackMsgId: msgId,
          acceptedCount: Array.isArray(payload.listings) ? payload.listings.length : 0,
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
      rankerState.searchMeta = data.searchMeta;
    }
    rankerState.hydrated = true;

    rescoreAndRender();
    renderSearchProgress();

    if (rankerState.pendingExtensionQueue.length > 0) {
      const queued = rankerState.pendingExtensionQueue.splice(0);
      queued.forEach((evt) => handleExtensionSyncMessage(evt));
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

  function init() {
    updateYad2SearchHref();
    renderTable();

    ['dr-search-preset', 'dr-ub-condition', 'dr-ub-max-price', 'dr-ub-min-rooms', 'dr-ub-max-rooms', 'dr-ub-max-floor'].forEach((id) => {
      const el = getEl(id);
      if (el) el.addEventListener('change', () => updateYad2SearchHref());
    });

    ['dr-new-ppsqm', 'dr-extra-sqm', 'dr-conservative-zero'].forEach((id) => {
      const el = getEl(id);
      if (el) el.addEventListener('change', () => rescoreAndRender());
    });

    const fileInp = getEl('dr-file-input');
    if (fileInp) {
      fileInp.addEventListener('change', (e) => {
        const file = /** @type {HTMLInputElement} */ (e.target)?.files?.[0];
        if (file) handleFileUpload(file);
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
    enrichAndRankAll,
    retryFailedEnrichment,
    openTopAdsForPass2,
    rescoreAndRender,
    exportShortlistJson,
    loadListingIntoSimulator,
    renderTable,
    handleExtensionSyncMessage,
    requestExtensionSync,
    getState: () => rankerState
  };
}

export default createDealRankerUI;
