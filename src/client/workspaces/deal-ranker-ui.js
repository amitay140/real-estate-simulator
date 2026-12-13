/**
 * src/client/workspaces/deal-ranker-ui.js
 * Workspace 3 UI Controller: Headed Playwright Yad2 Collector, Saved Searches,
 * Tax Authority & GIS Enrichment Trigger, Conservative Ranker Table, Pass-2 & LLM Drawer.
 * Pure ES Module without inline event handlers or localStorage assumptions.
 */

import { createLiveStatusBanner, setButtonBusy } from '../status-progress.js';
import { createHumanGateModal } from '../human-gate-modal.js';
import { getCitySyncStatus, getCityUnmappedOverNames } from '../../core/yad2-locations.js';
import {
  buildListingFromManualDraft,
  dryRunManualExtract,
  findPotentialDuplicates,
  normalizeManualIntakeDraft
} from '../../core/manual-ad-intake.js';

const DEFAULT_SEARCH_URL = 'https://www.yad2.co.il/realestate/forsale?property=1&multiNeighborhood=1477&priceOnly=1';

/** Known Yad2 neighbourhood IDs (city CBS code -> name -> Yad2 ID); extended automatically from scans. */
const SEED_NEIGHBOURHOOD_CATALOG = { '8600': { 'מרכז העיר א': 1477 } };

const SEED_CITY_CODES = {
  'רמת גן': 8600,
  'תל אביב -יפו': 5000,
  'גבעתיים': 6300,
  'ירושלים': 3000,
  'חיפה': 4000,
  'פתח תקווה': 7900,
  'בני ברק': 6100,
  'חולון': 6600,
  'בת ים': 6200,
  'ראשון לציון': 8300,
  'הרצליה': 6400,
  'כפר סבא': 6900,
  'רעננה': 8700,
  'נתניה': 7400
};

const DEFAULT_UI_AGY_MODEL = 'gemini-4-hydrogen-low';
const LEGACY_UI_AGY_MODELS = {
  'gemini-3.8-flash-low': 'gemini-4-hydrogen-low',
  'gemini-3.8-flash-medium': 'gemini-4-hydrogen-medium',
  'gemini-3.8-flash-high': 'gemini-4-hydrogen-high'
};

function normalizeUiAgyModel(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return DEFAULT_UI_AGY_MODEL;
  return LEGACY_UI_AGY_MODELS[trimmed] || trimmed;
}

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
    savedSearches: [],
    collectorConfig: {
      headless: true,
      stopAtThresholdPrice: false,
      thresholdPrice: 0,
      smallSearchFullSweepMaxPages: 6,
      watermarkConsecutiveSeenPages: 2,
      pass2SkipOverpricedRatio: 1.15,
      watchlistRefreshEnabled: true,
      watchlistStaleDays: 4,
      watchlistMaxPerRun: 15,
      minDelayMs: 8000,
      maxDelayMs: 20000,
      maxSearchPagesPerRun: 30,
      maxAdPagesPerRun: 60,
      maxSearchPagesPerDay: 30,
      maxAdPagesPerDay: 60,
      includePass2: true
    },
    dailyQuota: {
      dayKey: '',
      searchPagesVisited: 0,
      adPagesVisited: 0,
      runsCount: 0
    },
    lastCapturedSearchUrl: '',
    searchSource: 'picker',
    searchCity: 'רמת גן',
    searchCityCode: 8600,
    searchNeighbourhoods: ['מרכז העיר א'],
    cityCodes: { ...SEED_CITY_CODES },
    overNeighbourhoods: [],
    availableNeighbourhoods: [],
    neighbourhoodCatalog: { '8600': { ...SEED_NEIGHBOURHOOD_CATALOG['8600'] } },
    locationsCities: {},
    viewScope: 'active',
    cityBenchmarks: { 'רמת גן': 42000 },
    autoBenchmarkFetchedCities: new Set(),
    lastSearchKey: '',
    isCollecting: false,
    activeCollectJobId: null,
    activePauseInfo: null,
    humanModalMinimized: false,
    isEnriching: false,
    pendingAutoVerify: false,
    valuationMode: 'spatial',
    compRadiusMeters: 300,
    activeExplainCanonicalId: null,
    activeExplainModeOverride: null,
    isAgyRunning: false,
    activeAgyJobId: null,
    agyAvailable: null,
    pendingImportPromise: null,
    clearSeq: 0,
    hydrated: Boolean(deps.startHydrated !== false),
    tableSearchQuery: '',
    sortCol: 'score',
    sortDir: 'desc',
    selectedCanonicalId: null,
    searchBuilderOpen: true,
    searchBuilderUserToggled: false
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

  function switchWs(target, opts) {
    if (typeof deps.switchWorkspace === 'function') {
      deps.switchWorkspace(target, opts);
    } else if (simulatorUI && typeof simulatorUI.switchWorkspace === 'function') {
      simulatorUI.switchWorkspace(target, opts);
    }
  }

  const statusCtrl = createLiveStatusBanner({
    getBannerEl: () => getEl('dr-status-banner'),
    rolePrefix: 'ranker'
  });

  const humanGateModal = createHumanGateModal({
    document: doc,
    window: win,
    logger: appLogger,
    onSubscribeViewport: deps.onSubscribeYad2Viewport,
    onSendInput: deps.onSendYad2ViewportInput,
    onReloadViewport: deps.onReloadYad2Viewport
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

  function getUnderwritingConfig() {
    const simState = appStore ? appStore.getState() : {};
    const adv = simState.advanced || {};
    const conservativeZero = getEl('dr-conservative-zero')?.checked !== false;
    return {
      runSimulation: simEngine ? simEngine.runSimulation : null,
      calcIsraeliPurchaseTax: simEngine ? simEngine.calcIsraeliPurchaseTax : undefined,
      neighborhoodNewPpsqm: Number(getEl('dr-new-ppsqm')?.value) || 42000,
      cityBenchmarks: { ...rankerState.cityBenchmarks },
      extraInteriorSqm: Number(getEl('dr-extra-sqm')?.value) || 12,
      offPlanDiscountPct: 0,
      valuationMode: rankerState.valuationMode === 'naive' ? 'naive' : 'spatial',
      compRadiusMeters: Number(rankerState.compRadiusMeters) || 300,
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

  function getActiveSearchTarget() {
    const condition = getEl('dr-ub-condition')?.value || '2,3,5';
    const sortMode = getEl('dr-ub-sort')?.value === 'price-asc' ? 'price-asc' : 'date';
    const maxPrice = Number(getEl('dr-ub-max-price')?.value) || 2700000;
    const minRooms = Number(getEl('dr-ub-min-rooms')?.value) || 2.5;
    const maxRooms = Number(getEl('dr-ub-max-rooms')?.value) || 4;
    const minSqmRaw = getEl('dr-ub-min-sqm')?.value;
    const maxSqmRaw = getEl('dr-ub-max-sqm')?.value;
    const minSqm = minSqmRaw !== undefined && minSqmRaw !== '' && Number(minSqmRaw) > 0 ? Number(minSqmRaw) : null;
    const maxSqm = maxSqmRaw !== undefined && maxSqmRaw !== '' && Number(maxSqmRaw) > 0 ? Number(maxSqmRaw) : null;
    const maxFloorEl = getEl('dr-ub-max-floor');
    const maxFloorRaw = maxFloorEl ? maxFloorEl.value : '4';
    const maxFloor = maxFloorRaw !== '' ? Number(maxFloorRaw) : null;

    let baseTemplate;
    let neighbourhoodFilter = [];
    let areaLabel;
    if (rankerState.searchSource === 'last_captured') {
      baseTemplate = rankerState.lastCapturedSearchUrl || DEFAULT_SEARCH_URL;
      areaLabel = 'החיפוש האחרון ביד2';
    } else {
      const resolved = yad2Parser.resolveAreaSearch({
        cityCode: rankerState.searchCityCode,
        selectedNames: rankerState.searchNeighbourhoods,
        catalog: rankerState.neighbourhoodCatalog
      });
      const pathSlug = rankerState.locationsCities[String(rankerState.searchCityCode)]?.pathSlug || '';
      neighbourhoodFilter = resolved.neighbourhoodFilter;
      baseTemplate = yad2Parser.buildAreaSearchUrl({
        cityCode: rankerState.searchCityCode,
        neighbourhoodIds: resolved.neighbourhoodIds,
        pathSlug,
        sort: sortMode === 'price-asc' ? 'price-asc' : ''
      });
      const sel = rankerState.searchNeighbourhoods;
      const nbLabel = sel.length === 0 ? 'כל העיר' : (sel.length === 1 ? sel[0] : `${sel[0]} +${sel.length - 1}`);
      areaLabel = `${rankerState.searchCity} · ${nbLabel}`;
    }

    const url = (yad2Parser && typeof yad2Parser.buildFilteredSearchUrl === 'function')
      ? yad2Parser.buildFilteredSearchUrl(baseTemplate, {
        property: '1',
        propertyCondition: condition,
        priceOnly: 1,
        sort: sortMode === 'price-asc' ? 'price-asc' : 'date',
        maxPrice,
        minRooms,
        maxRooms,
        ...(minSqm !== null ? { minSqm } : {}),
        ...(maxSqm !== null ? { maxSqm } : {}),
        maxFloor
      })
      : baseTemplate;
    const label = `${areaLabel} · עד ₪${(maxPrice / 1000000).toFixed(1)}M`;
    return {
      url,
      neighbourhoodFilter,
      label,
      cityCode: rankerState.searchCityCode,
      cityName: rankerState.searchCity
    };
  }

  function getActiveYad2SearchUrl() {
    return getActiveSearchTarget().url;
  }

  function getActiveCitySyncStatus() {
    const refNames = rankerState.overNeighbourhoods.length > 0
      ? rankerState.overNeighbourhoods
      : rankerState.availableNeighbourhoods;
    return getCitySyncStatus({ cities: rankerState.locationsCities }, rankerState.searchCityCode, refNames);
  }

  function renderNeighbourhoodPicker() {
    const toggle = getEl('dr-nbhd-toggle');
    const list = getEl('dr-nbhd-list');
    const sel = rankerState.searchNeighbourhoods;
    if (toggle) {
      toggle.textContent = sel.length === 0 ? 'כל העיר' : (sel.length === 1 ? sel[0] : `${sel[0]} +${sel.length - 1}`);
    }
    if (list) {
      const q = normalizeText(getEl('dr-nbhd-search')?.value || '');
      const cityCat = rankerState.neighbourhoodCatalog[String(rankerState.searchCityCode)] || {};
      const catKeys = Object.keys(cityCat).map((k) => ({ k, n: yad2Parser.normalizeNeighbourhoodName(k), id: cityCat[k] }));
      const unmappedNorms = new Set(
        getCityUnmappedOverNames({ cities: rankerState.locationsCities }, rankerState.searchCityCode)
          .map((n) => yad2Parser.normalizeNeighbourhoodName(n))
          .filter(Boolean)
      );
      const names = Array.from(new Set([...rankerState.availableNeighbourhoods, ...sel]));
      const rows = names
        .filter((n) => !q || normalizeText(n).includes(q))
        .map((n) => {
          const normN = yad2Parser.normalizeNeighbourhoodName(n);
          const hit = catKeys.find((c) => c.n === normN);
          let tag = 'ייפתר בסריקה';
          let tagClass = 'text-slate-500';
          if (hit) {
            tag = `יד2 #${hit.id}`;
            tagClass = 'text-slate-400';
          } else if (unmappedNorms.has(normN)) {
            tag = 'סינון מקומי (אין ביד2)';
            tagClass = 'text-amber-400/80';
          }
          const checked = sel.includes(n) ? ' checked' : '';
          return `<label class="flex items-center gap-2 px-1 py-0.5 rounded hover:bg-white/5 cursor-pointer text-[11px] text-slate-200">
            <input type="checkbox" data-nbhd-name="${escHtml(n)}"${checked} />
            <span class="flex-1">${escHtml(n)}</span>
            <span class="text-[10px] ${tagClass}">${escHtml(tag)}</span>
          </label>`;
        });
      list.innerHTML = rows.length > 0
        ? rows.join('')
        : '<div class="text-[11px] text-slate-500 px-1">אין שכונות להצגה</div>';
    }
    renderAreaHint();
  }

  function normalizeText(s) {
    return String(s ?? '').trim().toLowerCase();
  }

  function renderAreaHint() {
    const hint = getEl('dr-area-hint');
    const isPicker = rankerState.searchSource !== 'last_captured';
    ['dr-search-city', 'dr-nbhd-toggle'].forEach((id) => {
      const el = getEl(id);
      if (!el) return;
      el.disabled = !isPicker;
      el.classList.toggle('opacity-45', !isPicker);
    });
    const syncStatus = getActiveCitySyncStatus();
    const syncBtn = getEl('dr-btn-sync-locations');
    if (syncBtn) {
      if (syncStatus.allResolvedOrChecked) {
        syncBtn.disabled = true;
        syncBtn.classList.remove('text-indigo-300', 'hover:text-white');
        syncBtn.classList.add('text-emerald-400/80', 'cursor-default');
        syncBtn.classList.toggle('opacity-45', !isPicker);
        syncBtn.textContent = syncStatus.totalOverCount > 0
          ? `סונכרן · ${syncStatus.mappedCount}/${syncStatus.totalOverCount}`
          : `סונכרן (${syncStatus.yad2Count})`;
        const datePart = syncStatus.syncedAt ? `סונכרן לאחרונה: ${String(syncStatus.syncedAt).slice(0, 10)}` : 'העיר סונכרנה';
        const unmappedPart = syncStatus.unmappedCount > 0
          ? ` · ${syncStatus.unmappedCount} שכונות ללא מזהה ייעודי ביד2 (מסוננות מקומית)`
          : '';
        syncBtn.title = `${datePart}${unmappedPart}`;
      } else {
        const syncDisabled = !isPicker || rankerState.isCollecting;
        syncBtn.disabled = syncDisabled;
        syncBtn.classList.remove('text-emerald-400/80', 'cursor-default');
        syncBtn.classList.add('text-indigo-300', 'hover:text-white');
        syncBtn.classList.toggle('opacity-45', syncDisabled);
        syncBtn.textContent = syncStatus.synced && syncStatus.pendingCount > 0
          ? `סנכרן מיד2 (${syncStatus.pendingCount} חסרות)`
          : 'סנכרן עיר מיד2';
        syncBtn.title = 'סנכרן את כל שכונות העיר מיד2 ושמור ב-config/yad2-locations.json';
      }
    }
    const resyncBtn = getEl('dr-btn-resync-locations');
    if (resyncBtn) {
      const showResync = Boolean(syncStatus.allResolvedOrChecked && isPicker);
      resyncBtn.classList.toggle('hidden', !showResync);
      const resyncDisabled = !isPicker || rankerState.isCollecting;
      resyncBtn.disabled = resyncDisabled;
      resyncBtn.classList.toggle('opacity-45', resyncDisabled);
    }
    if (!hint) return;
    if (!isPicker) {
      hint.textContent = 'נעשה שימוש בכתובת החיפוש האחרונה שנקלטה מיד2.';
      return;
    }
    const resolved = yad2Parser.resolveAreaSearch({
      cityCode: rankerState.searchCityCode,
      selectedNames: rankerState.searchNeighbourhoods,
      catalog: rankerState.neighbourhoodCatalog
    });
    if (rankerState.searchNeighbourhoods.length === 0) {
      hint.textContent = 'סריקת כל העיר';
    } else if (resolved.unresolvedNames.length === 0) {
      hint.textContent = `סינון מדויק ביד2 (${resolved.neighbourhoodIds.length} שכונות · שמור ב-config/yad2-locations.json)`;
    } else {
      const unmappedNorms = new Set(
        getCityUnmappedOverNames({ cities: rankerState.locationsCities }, rankerState.searchCityCode)
          .map((n) => yad2Parser.normalizeNeighbourhoodName(n))
          .filter(Boolean)
      );
      const knownUnmappedSelected = [];
      const pendingSelected = [];
      for (const name of resolved.unresolvedNames) {
        if (unmappedNorms.has(yad2Parser.normalizeNeighbourhoodName(name))) {
          knownUnmappedSelected.push(name);
        } else {
          pendingSelected.push(name);
        }
      }
      if (pendingSelected.length === 0) {
        hint.textContent = `אין מזהה ייעודי ביד2 ל-${knownUnmappedSelected.length} שכונות שנבחרו — הסריקה תסרוק את העיר ותסנן מקומית.`;
      } else if (knownUnmappedSelected.length > 0) {
        hint.textContent = `מזהי יד2 ל-${pendingSelected.length} שכונות יישלפו אוטומטית בתחילת הסריקה (${knownUnmappedSelected.length} ללא מזהה ייעודי יסוננו מקומית).`;
      } else {
        hint.textContent = `מזהי יד2 ל-${pendingSelected.length} שכונות יישלפו אוטומטית בתחילת הסריקה ויישמרו ב-Git (או לחץ "סנכרן עיר מיד2").`;
      }
    }
  }

  async function loadSearchCities() {
    if (!overApi || typeof overApi.getSettlements !== 'function') return;
    try {
      const res = await overApi.getSettlements();
      if (!res?.ok || !Array.isArray(res.data)) return;
      const sorted = res.data.slice().sort((a, b) => (Number(b?.deals) || 0) - (Number(a?.deals) || 0));
      for (const s of sorted) {
        const name = String(s?.settlement || '').trim();
        const code = Number(s?.settlement_code || s?.resolved_code);
        if (name && Number.isFinite(code) && code > 0) rankerState.cityCodes[name] = code;
      }
      const dl = getEl('dr-search-cities-datalist');
      if (dl) {
        const names = Array.from(new Set(sorted.map((s) => String(s?.settlement || '').trim()).filter(Boolean)));
        dl.innerHTML = Array.from(new Set([...Object.keys(SEED_CITY_CODES), ...names]))
          .map((n) => `<option value="${escHtml(n)}"></option>`)
          .join('');
      }
    } catch (err) {
      log('warn', 'load_search_cities_failed', { error: err?.message || String(err) });
    }
  }

  async function loadNeighbourhoodsForCity(city) {
    const names = [];
    if (overApi && typeof overApi.getAreas === 'function' && city) {
      try {
        const res = await overApi.getAreas(city);
        if (res?.ok) {
          const code = Number(res.data?.settlement_code);
          if (Number.isFinite(code) && code > 0 && city === rankerState.searchCity) {
            rankerState.searchCityCode = code;
            rankerState.cityCodes[city] = code;
          }
          for (const a of (res.data?.neighbourhoods || [])) {
            const n = typeof a === 'string' ? a : (a?.name || a?.neighbourhood || '');
            if (n && String(n).trim()) names.push(String(n).trim());
          }
        }
      } catch (err) {
        log('warn', 'load_search_neighbourhoods_failed', { city, error: err?.message || String(err) });
      }
    }
    if (city !== rankerState.searchCity) return;
    names.sort((a, b) => a.localeCompare(b, 'he'));
    rankerState.overNeighbourhoods = names.slice();
    const cityKey = String(rankerState.searchCityCode);
    const richCity = rankerState.locationsCities[cityKey];
    if (richCity && richCity.neighborhoods && typeof richCity.neighborhoods === 'object') {
      const existingNorms = new Set(names.map((n) => yad2Parser.normalizeNeighbourhoodName(n)));
      for (const nb of Object.values(richCity.neighborhoods)) {
        if (!nb || !nb.name) continue;
        const allNbNames = [nb.name, ...(Array.isArray(nb.aliases) ? nb.aliases : [])];
        const alreadyCovered = allNbNames.some((x) => existingNorms.has(yad2Parser.normalizeNeighbourhoodName(x)));
        if (!alreadyCovered) {
          names.push(nb.name);
          existingNorms.add(yad2Parser.normalizeNeighbourhoodName(nb.name));
        }
      }
    } else {
      const cityCat = rankerState.neighbourhoodCatalog[cityKey] || {};
      for (const k of Object.keys(cityCat)) {
        const nk = yad2Parser.normalizeNeighbourhoodName(k);
        if (!names.some((n) => yad2Parser.normalizeNeighbourhoodName(n) === nk)) names.push(k);
      }
    }
    names.sort((a, b) => a.localeCompare(b, 'he'));
    rankerState.availableNeighbourhoods = names;
    renderNeighbourhoodPicker();
    updateYad2SearchHref();
  }

  function applyLocationsSnapshot(snapshot) {
    if (!snapshot || typeof snapshot !== 'object') return;
    if (snapshot.cities && typeof snapshot.cities === 'object') {
      rankerState.locationsCities = snapshot.cities;
    }
    if (snapshot.catalog && typeof snapshot.catalog === 'object') {
      const merged = {};
      for (const src of [SEED_NEIGHBOURHOOD_CATALOG, snapshot.catalog]) {
        for (const code of Object.keys(src)) {
          merged[code] = { ...(merged[code] || {}), ...(src[code] || {}) };
        }
      }
      rankerState.neighbourhoodCatalog = merged;
    }
    renderNeighbourhoodPicker();
    updateYad2SearchHref();
  }

  async function refreshNeighbourhoodCatalog() {
    if (typeof deps.onGetNeighbourhoodCatalog !== 'function') return;
    try {
      const res = await deps.onGetNeighbourhoodCatalog();
      applyLocationsSnapshot(res);
    } catch (err) {
      log('warn', 'load_neighbourhood_catalog_failed', { error: err?.message || String(err) });
    }
  }

  function toggleNeighbourhoodPicker() {
    getEl('dr-nbhd-panel')?.classList.toggle('hidden');
  }

  function clearNeighbourhoods() {
    rankerState.searchNeighbourhoods = [];
    onAreaChanged();
  }

  function canonicalCityName(city) {
    const clean = String(city || '').trim();
    if (!clean) return '';
    return dealRanker?.resolveCanonicalCity ? dealRanker.resolveCanonicalCity(clean) : clean;
  }

  function resolveCityNameByCode(cityCode) {
    const codeNum = Number(cityCode) || 0;
    if (!codeNum) return '';
    const rich = rankerState.locationsCities?.[String(codeNum)];
    if (rich && rich.name) return String(rich.name).trim();
    for (const [name, c] of Object.entries(rankerState.cityCodes || {})) {
      if (Number(c) === codeNum) return name;
    }
    return '';
  }

  function getActiveScopeSpec() {
    const city = rankerState.searchCity || 'רמת גן';
    const sel = rankerState.searchSource === 'last_captured' ? [] : rankerState.searchNeighbourhoods;
    const nbSummary = sel.length === 0 ? '' : (sel.length === 1 ? ` · ${sel[0]}` : ` · ${sel[0]} +${sel.length - 1}`);
    return {
      mode: /** @type {'active'} */ ('active'),
      city,
      cityCode: rankerState.searchCityCode,
      selectedNeighbourhoods: sel,
      locationsCities: rankerState.locationsCities,
      label: `${city}${nbSummary}`
    };
  }

  function getScopeSpec() {
    const vs = String(rankerState.viewScope || 'active');
    if (vs === 'all') {
      return { mode: /** @type {'all'} */ ('all'), label: 'כל הערים' };
    }
    if (vs.startsWith('city:') && vs.length > 5) {
      const city = vs.slice(5);
      return { mode: /** @type {'city'} */ ('city'), city, label: city };
    }
    return getActiveScopeSpec();
  }

  function filterByScope(list, spec = getScopeSpec()) {
    const arr = Array.isArray(list) ? list : [];
    if (dealRanker && typeof dealRanker.filterListingsByAreaScope === 'function') {
      return dealRanker.filterListingsByAreaScope(arr, spec, { includeBlankNeighbourhood: true });
    }
    return arr;
  }

  function getScopedScored() {
    return filterByScope(rankerState.scored, getScopeSpec());
  }

  function getScopedRawListings() {
    return filterByScope(rankerState.listings, getScopeSpec());
  }

  function syncCityBenchmarkFor(city, { allowAutoFetch = true } = {}) {
    const canon = canonicalCityName(city);
    if (!canon) return;
    const stored = Number(rankerState.cityBenchmarks?.[canon]) || 0;
    const inp = getEl('dr-new-ppsqm');
    if (stored > 0) {
      if (inp && Number(inp.value) !== Math.round(stored)) {
        inp.value = String(Math.round(stored));
      }
      rescoreAndRender();
      renderSearchProgress();
      return;
    }
    if (allowAutoFetch && !rankerState.autoBenchmarkFetchedCities.has(canon) && overApi && marketEngine) {
      rankerState.autoBenchmarkFetchedCities.add(canon);
      void fetchNeighborhoodBenchmark({ silent: true, city: canon, neighbourhood: '' });
    }
  }

  function renderScopeBar() {
    const bar = getEl('dr-scope-bar');
    const vs = String(rankerState.viewScope || 'active');
    const activeSpec = getActiveScopeSpec();
    const scopedCount = getScopedScored().length;
    const activeCount = filterByScope(rankerState.scored, activeSpec).length;
    const totalCount = rankerState.scored.length;

    const clearBtn = getEl('dr-btn-clear-listings');
    if (clearBtn) {
      if (vs === 'all') {
        clearBtn.textContent = totalCount > 0 ? `נקה הכל (${totalCount})` : 'נקה רשימה';
      } else {
        const curSpec = getScopeSpec();
        clearBtn.textContent = totalCount > 0 ? `נקה את ${curSpec.label} (${scopedCount})` : 'נקה רשימה';
      }
    }

    if (!bar) return;
    if (totalCount === 0) {
      bar.innerHTML = '';
      return;
    }

    const cityCounts = (dealRanker && typeof dealRanker.summarizeListingCityCounts === 'function')
      ? dealRanker.summarizeListingCityCounts(rankerState.scored)
      : [];

    const pillCls = (isActive) => isActive
      ? 'px-2.5 py-1 rounded-md text-xs font-semibold bg-indigo-500 text-white transition tnum'
      : 'px-2.5 py-1 rounded-md text-xs font-medium bg-[#13151c] border border-[#22252f] text-slate-300 hover:text-white transition tnum';

    const pills = [
      `<button type="button" data-action="ranker-set-scope" data-scope="active" class="${pillCls(vs === 'active')}">אזור פעיל: ${escHtml(activeSpec.label)} (${activeCount})</button>`
    ];
    for (let i = 0; i < cityCounts.length; i++) {
      const c = cityCounts[i];
      const scopeVal = `city:${c.city}`;
      pills.push(
        `<button type="button" data-action="ranker-set-scope" data-scope="${escHtml(scopeVal)}" class="${pillCls(vs === scopeVal)}">${escHtml(c.city)} (${c.count})</button>`
      );
    }
    pills.push(
      `<button type="button" data-action="ranker-set-scope" data-scope="all" class="${pillCls(vs === 'all')}">הכל (${totalCount})</button>`
    );

    bar.innerHTML = `
      <div class="inline-flex flex-wrap items-center gap-1 bg-[#0a0b0f] border border-[#22252f] rounded-lg p-0.5">${pills.join('')}</div>
    `;
  }

  /**
   * @param {string} scopeKey
   * @param {{ skipHistory?: boolean }} [opts]
   */
  function setViewScope(scopeKey, opts = {}) {
    const raw = String(scopeKey || 'active').trim();
    const next = (raw === 'all' || (raw.startsWith('city:') && raw.length > 5)) ? raw : 'active';
    rankerState.viewScope = next;

    if (next.startsWith('city:')) {
      const city = next.slice(5);
      const cityEl = getEl('dr-city');
      if (cityEl && cityEl.value !== city) cityEl.value = city;
      syncCityBenchmarkFor(city, { allowAutoFetch: false });
    } else if (next === 'active') {
      const city = rankerState.searchCity || 'רמת גן';
      const cityEl = getEl('dr-city');
      if (cityEl && cityEl.value !== city) cityEl.value = city;
      syncCityBenchmarkFor(city, { allowAutoFetch: false });
    } else {
      renderTable();
    }

    if (next === 'all') {
      renderTable();
    } else {
      rescoreAndRender();
    }
    if (!opts?.skipHistory) {
      if (typeof deps.onSubStateChanged === 'function') deps.onSubStateChanged();
      emitMetaChanged();
    }
  }

  function onAreaChanged() {
    const first = rankerState.searchNeighbourhoods[0] || '';
    const nbEl = getEl('dr-neighbourhood');
    if (nbEl && nbEl.value !== first) {
      nbEl.value = first;
      nbEl.dispatchEvent(new win.Event('change'));
    }
    renderNeighbourhoodPicker();
    updateYad2SearchHref();
    renderTable();
    emitMetaChanged();
  }

  async function onCityChanged() {
    const city = getEl('dr-search-city')?.value?.trim() || '';
    if (!city) return;
    rankerState.searchCity = city;
    rankerState.searchCityCode = rankerState.cityCodes[city] || rankerState.searchCityCode;
    rankerState.searchNeighbourhoods = [];
    rankerState.availableNeighbourhoods = [];
    const cityEl = getEl('dr-city');
    if (cityEl && cityEl.value !== city) {
      cityEl.value = city;
      cityEl.dispatchEvent(new win.Event('change'));
    }
    onAreaChanged();
    syncCityBenchmarkFor(city, { allowAutoFetch: true });
    await loadNeighbourhoodsForCity(city);
    emitMetaChanged();
  }

  function resolveCityCodeByNeighborhoodId(nbId) {
    const idNum = Math.round(Number(nbId) || 0);
    if (!idNum) return 0;
    const idKey = String(idNum);
    for (const [cCode, cityObj] of Object.entries(rankerState.locationsCities || {})) {
      if (cityObj?.neighborhoods?.[idKey]) return Number(cCode) || 0;
    }
    for (const [cCode, nbMap] of Object.entries(rankerState.neighbourhoodCatalog || {})) {
      if (!nbMap || typeof nbMap !== 'object') continue;
      if (Object.values(nbMap).some((v) => Number(v) === idNum)) return Number(cCode) || 0;
    }
    return 0;
  }

  function resolveCityCodeByCityName(cityName) {
    const clean = String(cityName || '').trim();
    if (!clean) return 0;
    const canon = canonicalCityName(clean) || clean;
    for (const [name, c] of Object.entries(rankerState.cityCodes || {})) {
      if ((canonicalCityName(name) || name) === canon) return Number(c) || 0;
    }
    for (const [cCode, cityObj] of Object.entries(rankerState.locationsCities || {})) {
      const objName = String(cityObj?.name || '').trim();
      if (objName && (canonicalCityName(objName) || objName) === canon) return Number(cCode) || 0;
    }
    return 0;
  }

  function parseEntryCityAndNbIds(entryUrl) {
    const parsed = yad2Parser?.parseSearchUrlParams ? yad2Parser.parseSearchUrlParams(entryUrl) : null;
    const cityIds = String(parsed?.params?.multiCity ?? parsed?.params?.city ?? '')
      .split(/,|%2C/i)
      .map((s) => Math.round(Number(s.trim()) || 0))
      .filter((n) => n > 0);
    const nbIds = String(parsed?.params?.multiNeighborhood ?? parsed?.params?.neighborhood ?? '')
      .split(/,|%2C/i)
      .map((s) => Math.round(Number(s.trim()) || 0))
      .filter((n) => n > 0);
    return { cityIds, nbIds };
  }

  function collectSearchMetaKeysForScope(scopeSpec) {
    const metaMap = rankerState.searchMeta || {};
    const keys = Object.keys(metaMap);
    if (keys.length === 0 || !scopeSpec || scopeSpec.mode === 'all') return [];

    /** @type {Set<string>} */
    const matched = new Set();
    if (scopeSpec.mode === 'active') {
      const activeUrl = getActiveYad2SearchUrl();
      const activeKey = (activeUrl && yad2Parser?.normalizeSearchKey)
        ? yad2Parser.normalizeSearchKey(activeUrl)
        : '';
      if (activeKey && activeKey in metaMap) matched.add(activeKey);

      const scopeCityCode = Number(scopeSpec.cityCode) || resolveCityCodeByCityName(scopeSpec.city);
      const selectedNbs = Array.isArray(scopeSpec.selectedNeighbourhoods) ? scopeSpec.selectedNeighbourhoods : [];
      if (selectedNbs.length === 0 && scopeCityCode > 0) {
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          const entryUrl = metaMap[k]?.url || k;
          const { cityIds, nbIds } = parseEntryCityAndNbIds(entryUrl);
          if (cityIds.includes(scopeCityCode) || nbIds.some((id) => resolveCityCodeByNeighborhoodId(id) === scopeCityCode)) {
            matched.add(k);
          }
        }
      } else if (selectedNbs.length > 0 && scopeCityCode > 0 && yad2Parser?.resolveAreaSearch) {
        const resolved = yad2Parser.resolveAreaSearch({
          cityCode: scopeCityCode,
          selectedNames: selectedNbs,
          catalog: rankerState.neighbourhoodCatalog
        });
        const selectedIdSet = new Set((resolved?.neighbourhoodIds || []).map(Number).filter((n) => n > 0));
        if (selectedIdSet.size > 0) {
          for (let i = 0; i < keys.length; i++) {
            const k = keys[i];
            const entryUrl = metaMap[k]?.url || k;
            const { nbIds } = parseEntryCityAndNbIds(entryUrl);
            if (nbIds.some((id) => selectedIdSet.has(id))) {
              matched.add(k);
            }
          }
        }
      }
      return Array.from(matched);
    }

    if (scopeSpec.mode === 'city') {
      const scopeCityCode = resolveCityCodeByCityName(scopeSpec.city);
      if (scopeCityCode > 0) {
        for (let i = 0; i < keys.length; i++) {
          const k = keys[i];
          const entryUrl = metaMap[k]?.url || k;
          const { cityIds, nbIds } = parseEntryCityAndNbIds(entryUrl);
          if (cityIds.includes(scopeCityCode) || nbIds.some((id) => resolveCityCodeByNeighborhoodId(id) === scopeCityCode)) {
            matched.add(k);
          }
        }
      }
    }
    return Array.from(matched);
  }

  function resolveActiveSearchMeta(activeUrl) {
    const metaMap = rankerState.searchMeta || {};
    const activeKey = (activeUrl && yad2Parser?.normalizeSearchKey)
      ? yad2Parser.normalizeSearchKey(activeUrl)
      : '';
    if (activeKey && metaMap[activeKey]) return metaMap[activeKey];
    if (rankerState.searchSource === 'last_captured' && rankerState.lastSearchKey && metaMap[rankerState.lastSearchKey]) {
      return metaMap[rankerState.lastSearchKey];
    }
    return null;
  }

  function updateYad2SearchHref() {
    const url = getActiveYad2SearchUrl();
    const link = getEl('dr-btn-open-yad2');
    if (link) link.href = url;
    renderSearchProgress();
    return url;
  }

  function computeBreakEvenCeiling() {
    const cfg = getUnderwritingConfig();
    return yad2Parser?.computeSearchBreakEvenCeiling
      ? yad2Parser.computeSearchBreakEvenCeiling(cfg.neighborhoodNewPpsqm, {
          refSqm: 68,
          extraInteriorSqm: cfg.extraInteriorSqm,
          minUpliftPct: 25
        })
      : null;
  }

  function resolveEffectiveThresholdPrice() {
    const cfg = rankerState.collectorConfig || {};
    if (cfg.stopAtThresholdPrice === false) return 0;
    const custom = Number(cfg.thresholdPrice) || 0;
    if (custom > 0) return custom;
    const ceiling = computeBreakEvenCeiling();
    if (ceiling && ceiling.maxAskingPrice > 0) return ceiling.maxAskingPrice;
    return Number(getEl('dr-ub-max-price')?.value) || 0;
  }

  function renderSearchProgress() {
    const box = getEl('dr-search-progress');
    if (!box) return;
    const activeUrl = getActiveYad2SearchUrl();
    const link = getEl('dr-btn-open-yad2');
    if (link && activeUrl) link.href = activeUrl;

    const ceiling = computeBreakEvenCeiling();
    const stopThreshold = resolveEffectiveThresholdPrice();
    const smallSweepMax = Math.max(1, Number(rankerState.collectorConfig?.smallSearchFullSweepMaxPages) || 6);
    const meta = resolveActiveSearchMeta(activeUrl);
    const captured = Array.isArray(meta?.capturedPages) ? meta.capturedPages : [];
    const capturedSet = new Set(captured.map(Number).filter((n) => n >= 1));
    const scannedCount = capturedSet.size;
    const totalPages = Number(meta?.totalPages) || 0;
    const totalResults = Number(meta?.totalResults) || 0;

    const firstPageCls = scannedCount > 0
      ? 'px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 font-semibold tnum'
      : 'px-2 py-0.5 rounded bg-[#13151c] hover:bg-indigo-500/20 border border-[#262a36] hover:border-indigo-500/40 text-slate-200 font-semibold tnum';
    const firstPageChip = `<a href="${escHtml(activeUrl)}" target="_blank" rel="noopener noreferrer" class="${firstPageCls}">עמ׳ 1${scannedCount > 0 ? ' (נסרק)' : ' ↗'}</a>`;

    const scannedSummary = scannedCount > 0
      ? `נסרקו ${scannedCount} עמודים${totalPages > 0 ? ` (מתוך ${totalPages})` : ''}${totalResults > 0 ? ` · ${totalResults} תוצאות` : ''}`
      : 'נסרקו 0 עמודים · שמור חיפוש ולחץ "הפעל סורק יד2"';

    let lifecycleBadge = '';
    if (meta?.baselineCompleted) {
      if (totalPages > 0 && totalPages <= smallSweepMax) {
        lifecycleBadge = `<span class="px-2 py-0.5 rounded bg-cyan-500/15 border border-cyan-500/35 text-cyan-200 font-medium tnum">חיפוש ממוקד (≤${smallSweepMax}): סריקה מלאה אוטומטית</span>`;
      } else {
        lifecycleBadge = '<span class="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 font-semibold">בסיס מלא קיים · סריקת עדכונים (Watermark)</span>';
      }
    } else if (scannedCount > 0) {
      lifecycleBadge = '<span class="px-2 py-0.5 rounded bg-amber-500/10 border border-amber-500/35 text-amber-200 font-medium">בסיס מלא בתהליך (טרם הושלם)</span>';
    } else {
      lifecycleBadge = '<span class="text-slate-500">מצב: סריקת בסיס מלאה לפי תאריך</span>';
    }

    let thresholdBadge = '';
    if (stopThreshold > 0 && meta?.highestCapturedPrice > 0) {
      if (meta.highestCapturedPrice >= stopThreshold) {
        thresholdBadge = `<span class="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 font-semibold tnum">נעצר במחיר הסף (${fmtM(meta.highestCapturedPrice)} ≥ ${fmtM(stopThreshold)})</span>`;
      } else {
        thresholdBadge = `<span class="px-2 py-0.5 rounded bg-amber-500/10 border border-amber-500/35 text-amber-200 font-medium tnum">שיא שנקלט ${fmtM(meta.highestCapturedPrice)} · סף עצירה ${fmtM(stopThreshold)}</span>`;
      }
    } else if (stopThreshold > 0) {
      thresholdBadge = `<span class="text-slate-400 tnum">סף עצירה אוטומטי: <strong class="text-slate-200">${fmtM(stopThreshold)}</strong>${ceiling ? ' (תקרת כדאיות 0% עליית ערך)' : ''}</span>`;
    } else if (ceiling) {
      thresholdBadge = `<span class="text-slate-400 tnum">תקרת כדאיות (0% עליית ערך, ~68 מ"ר): <strong class="text-slate-200">${fmtM(ceiling.maxAskingPrice)}</strong></span>`;
    }

    box.innerHTML = `
      <div class="flex flex-wrap items-center gap-2">
        ${firstPageChip}
        <span class="text-slate-300 font-semibold tnum">${scannedSummary}</span>
        ${lifecycleBadge}
      </div>
      <div class="flex flex-wrap items-center gap-2">${thresholdBadge}</div>
    `;
    renderScanSummaryBar();
  }

  function syncSearchBuilderVisibility() {
    if (!rankerState.searchBuilderUserToggled) {
      const hasContent = rankerState.listings.length > 0 || rankerState.savedSearches.length > 0;
      rankerState.searchBuilderOpen = !hasContent;
    }
    const drawer = getEl('dr-search-builder-drawer');
    if (drawer) {
      drawer.classList.toggle('hidden', !rankerState.searchBuilderOpen);
    }
    const toggleBtn = getEl('dr-btn-toggle-search-builder');
    if (toggleBtn) {
      toggleBtn.textContent = rankerState.searchBuilderOpen ? 'סגור חיפוש ▴' : 'ערוך חיפוש ▾';
    }
  }

  /**
   * @param {boolean} [forceOpen]
   */
  function toggleSearchBuilder(forceOpen) {
    rankerState.searchBuilderUserToggled = true;
    rankerState.searchBuilderOpen = forceOpen !== undefined ? Boolean(forceOpen) : !rankerState.searchBuilderOpen;
    syncSearchBuilderVisibility();
  }

  /**
   * @param {boolean} [forceOpen]
   */
  function toggleSettingsMenu(forceOpen) {
    const menu = getEl('dr-settings-menu');
    if (!menu) return;
    const isHidden = menu.classList.contains('hidden');
    const shouldOpen = forceOpen !== undefined ? Boolean(forceOpen) : isHidden;
    menu.classList.toggle('hidden', !shouldOpen);
  }

  function renderScanSummaryBar() {
    const bar = getEl('dr-scan-summary-bar');
    if (!bar) return;
    const target = getActiveSearchTarget();
    const activeUrl = target.url;
    const meta = resolveActiveSearchMeta(activeUrl);
    const captured = Array.isArray(meta?.capturedPages) ? meta.capturedPages : [];
    const scannedCount = new Set(captured.map(Number).filter((n) => n >= 1)).size;
    const minRooms = getEl('dr-ub-min-rooms')?.value || '2.5';
    const maxRooms = getEl('dr-ub-max-rooms')?.value || '4';
    const maxFloor = getEl('dr-ub-max-floor')?.value || '';
    const cond = getEl('dr-ub-condition')?.value === '5' ? 'לשיפוץ בלבד' : 'ישנות';
    const maxPrice = Number(getEl('dr-ub-max-price')?.value) || 2700000;

    const areaText = target.label ? target.label.split(' · עד ')[0] : `${rankerState.searchCity}`;
    const criteriaBits = [
      `עד ${fmtM(maxPrice)}`,
      `${minRooms}–${maxRooms} חד׳`,
      maxFloor !== '' ? `קומה ≤${maxFloor}` : '',
      cond
    ].filter(Boolean).join(' · ');

    const progressPill = scannedCount > 0
      ? `<span class="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 text-[10.5px] font-semibold tnum">נסרקו ${scannedCount} עמ׳${meta?.baselineCompleted ? ' · Watermark' : ''}</span>`
      : '<span class="px-2 py-0.5 rounded bg-[#181b24] border border-[#272b38] text-slate-400 text-[10.5px]">טרם נסרק</span>';

    const saved = Array.isArray(rankerState.savedSearches) ? rankerState.savedSearches.filter((s) => s && s.enabled !== false) : [];
    const savedQuickHtml = saved.length > 0
      ? `<span class="text-slate-600 hidden md:inline">|</span><div class="hidden md:inline-flex items-center gap-1">${saved.slice(0, 3).map((s) => (
          `<button type="button" data-action="ranker-focus-saved-search" data-search-id="${escHtml(s.id)}" class="px-2 py-0.5 rounded bg-[#0a0b0f] hover:bg-[#1a1d27] border border-[#262a36] text-slate-300 hover:text-white text-[10.5px] transition truncate max-w-[160px]" title="${escHtml(s.label || s.url)}">${escHtml(s.label || s.url)}</button>`
        )).join('')}${saved.length > 3 ? `<span class="text-[10.5px] text-slate-500">+${saved.length - 3}</span>` : ''}</div>`
      : '';

    bar.innerHTML = `
      <button type="button" data-action="ranker-toggle-search-builder" class="font-bold text-white hover:text-indigo-200 transition text-right">${escHtml(areaText)}</button>
      <span class="text-slate-400 text-[11px]">${escHtml(criteriaBits)}</span>
      ${progressPill}
      ${savedQuickHtml}
    `;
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

  /**
   * @param {string} filterKey
   * @param {{ skipHistory?: boolean }} [opts]
   */
  function setFilter(filterKey, opts = {}) {
    rankerState.filter = filterKey || 'all';
    const keys = ['all', 'watchlist', 'manual', 'old', 'gis', 'winners', 'drops'];
    keys.forEach((k) => {
      const btn = getEl(`dr-flt-${k}`);
      if (!btn) return;
      btn.className = k === rankerState.filter
        ? 'px-2.5 py-1 rounded-md text-xs font-semibold bg-[#232735] text-white transition'
        : 'px-2.5 py-1 rounded-md text-xs font-medium text-slate-400 hover:text-white transition';
    });
    renderTable();
    if (!opts?.skipHistory && typeof deps.onSubStateChanged === 'function') {
      deps.onSubStateChanged();
    }
  }

  /**
   * @param {string} query
   */
  function setTableSearchQuery(query) {
    rankerState.tableSearchQuery = String(query || '');
    renderTable();
  }

  function syncSortHeadersUi() {
    const defs = [
      { col: 'score', id: 'dr-sort-score', label: 'ציון' },
      { col: 'price', id: 'dr-sort-price', label: 'מחיר' },
      { col: 'sqm', id: 'dr-sort-sqm', label: 'גודל' },
      { col: 'irr', id: 'dr-sort-irr', label: 'IRR 0%' }
    ];
    defs.forEach(({ col, id, label }) => {
      const btn = getEl(id);
      if (!btn) return;
      const isActive = rankerState.sortCol === col;
      const arrow = isActive ? (rankerState.sortDir === 'asc' ? '↑' : '↓') : '⇅';
      btn.textContent = `${label} ${arrow}`;
      btn.className = isActive
        ? 'inline-flex items-center gap-1 text-indigo-300 hover:text-white font-semibold transition'
        : 'inline-flex items-center gap-1 text-slate-500 hover:text-white transition';
    });
  }

  /**
   * @param {string} col
   */
  function setSortColumn(col) {
    const valid = ['score', 'price', 'sqm', 'irr'];
    if (!valid.includes(col)) return;
    if (rankerState.sortCol === col) {
      rankerState.sortDir = rankerState.sortDir === 'desc' ? 'asc' : 'desc';
    } else {
      rankerState.sortCol = col;
      rankerState.sortDir = col === 'price' ? 'asc' : 'desc';
    }
    syncSortHeadersUi();
    renderTable();
  }

  /**
   * @param {string} canonicalId
   */
  function selectListingRow(canonicalId) {
    if (!canonicalId) return;
    rankerState.selectedCanonicalId = canonicalId;
    renderTable();
  }

  function syncValuationControlsUi() {
    const isSpatial = rankerState.valuationMode !== 'naive';
    const spBtn = getEl('dr-val-mode-spatial');
    const nvBtn = getEl('dr-val-mode-naive');
    if (spBtn) {
      spBtn.className = isSpatial
        ? 'px-2 py-1 rounded-md text-[11px] font-semibold bg-indigo-500 text-white transition whitespace-nowrap'
        : 'px-2 py-1 rounded-md text-[11px] font-medium text-slate-400 hover:text-white transition whitespace-nowrap';
    }
    if (nvBtn) {
      nvBtn.className = !isSpatial
        ? 'px-2 py-1 rounded-md text-[11px] font-semibold bg-amber-500 text-slate-950 transition whitespace-nowrap'
        : 'px-2 py-1 rounded-md text-[11px] font-medium text-slate-400 hover:text-white transition whitespace-nowrap';
    }
    const radGroup = getEl('dr-radius-group');
    if (radGroup) {
      radGroup.classList.toggle('opacity-45', !isSpatial);
    }
    [150, 300, 500].forEach((r) => {
      const btn = getEl(`dr-rad-${r}`);
      if (!btn) return;
      btn.disabled = !isSpatial;
      btn.className = Number(rankerState.compRadiusMeters) === r
        ? 'px-2 py-1 rounded-md text-[11px] font-semibold bg-[#232735] text-white transition'
        : 'px-2 py-1 rounded-md text-[11px] font-medium text-slate-400 hover:text-white transition';
    });
  }

  function setValuationMode(mode, opts = {}) {
    rankerState.valuationMode = mode === 'naive' ? 'naive' : 'spatial';
    syncValuationControlsUi();
    rescoreAndRender();
    const modal = getEl('dr-explain-modal');
    if (rankerState.activeExplainCanonicalId && modal && !modal.classList.contains('hidden')) {
      openListingExplain(rankerState.activeExplainCanonicalId, rankerState.valuationMode);
    }
    if (!opts?.skipPersist) {
      emitMetaChanged();
    }
  }

  function setCompRadius(radiusMeters, opts = {}) {
    const r = Math.max(100, Math.min(800, Math.round(Number(radiusMeters) || 300)));
    rankerState.compRadiusMeters = r;
    syncValuationControlsUi();
    rescoreAndRender();
    const modal = getEl('dr-explain-modal');
    if (rankerState.activeExplainCanonicalId && modal && !modal.classList.contains('hidden')) {
      openListingExplain(rankerState.activeExplainCanonicalId);
    }
    if (!opts?.skipPersist) {
      emitMetaChanged();
    }
  }

  function renderSampleRowsHtml(title, rows, extraMode) {
    if (!Array.isArray(rows) || rows.length === 0) return '';
    return `
      <div class="rounded-xl border border-[#22252f] bg-[#13151c] overflow-hidden">
        <div class="px-4 py-2 border-b border-[#22252f] font-semibold text-white text-xs">${escHtml(title)}</div>
        <div class="overflow-x-auto">
          <table class="w-full text-right border-collapse text-[11px] tnum">
            <thead>
              <tr class="bg-[#0a0b0f] text-slate-500 border-b border-[#22252f]">
                <th class="py-1.5 px-2.5">תאריך</th>
                <th class="py-1.5 px-2.5">כתובת / חלקה</th>
                <th class="py-1.5 px-2.5">מרחק</th>
                <th class="py-1.5 px-2.5">חד׳ / מ"ר</th>
                <th class="py-1.5 px-2.5">₪/מ"ר</th>
                <th class="py-1.5 px-2.5">${extraMode === 'ratio' ? 'יחס לבסיס שנה' : (extraMode === 'taint' ? 'סיבת הדחה' : 'משקל')}</th>
              </tr>
            </thead>
            <tbody class="divide-y divide-[#1d202a]">
              ${rows.map((r) => `
                <tr>
                  <td class="py-1.5 px-2.5 text-slate-400">${escHtml(r.dateIso || r.year || '—')}</td>
                  <td class="py-1.5 px-2.5 text-slate-200">${escHtml(r.address || r.parcelKey || '—')} <span class="text-slate-500">(${escHtml(r.parcelKey || '')})</span></td>
                  <td class="py-1.5 px-2.5 text-slate-300">${r.distanceMeters !== undefined ? `${escHtml(r.distanceMeters)} מ׳` : '—'}</td>
                  <td class="py-1.5 px-2.5 text-slate-300">${escHtml(r.rooms || '—')} / ${escHtml(r.areaSqm || '—')}</td>
                  <td class="py-1.5 px-2.5 font-semibold text-white">${fmtILS(r.ppsqm)}</td>
                  <td class="py-1.5 px-2.5 text-slate-300">${extraMode === 'ratio'
                    ? `${escHtml(r.scopeHe || '')} · מול ${fmtILS(r.baselineYearPpsqm)} = <strong class="text-indigo-300">${escHtml(r.ratio)}</strong>`
                    : (extraMode === 'taint' ? `<span class="text-amber-300">${escHtml(r.taintReasonHe || 'פ"ב')}</span>` : `w=${escHtml(r.weight)}`)}</td>
                </tr>
              `).join('')}
            </tbody>
          </table>
        </div>
      </div>
    `;
  }

  function openListingExplain(canonicalId, modeOverride) {
    const rawItem = rankerState.listings.find((l) => l.canonicalId === canonicalId)
      || rankerState.scored.find((l) => l.canonicalId === canonicalId);
    const modal = getEl('dr-explain-modal');
    if (!rawItem || !modal || !dealRanker || typeof dealRanker.buildListingExplanation !== 'function') return;

    rankerState.activeExplainCanonicalId = canonicalId;
    rankerState.activeExplainModeOverride = modeOverride || null;

    const baseCfg = getUnderwritingConfig();
    const effectiveMode = modeOverride === 'naive' || modeOverride === 'spatial'
      ? modeOverride
      : baseCfg.valuationMode;
    const evalCfg = { ...baseCfg, valuationMode: effectiveMode };

    let scoredItem = rawItem;
    if (typeof dealRanker.scoreAndRankListings === 'function') {
      const scoredList = dealRanker.scoreAndRankListings([rawItem], evalCfg);
      if (scoredList && scoredList[0]) scoredItem = scoredList[0];
    }

    const ex = dealRanker.buildListingExplanation(scoredItem, evalCfg);
    const m = ex.summaryMetrics || {};
    const cmp = ex.comparison || {};

    const titleEl = getEl('dr-explain-title');
    if (titleEl) titleEl.textContent = `הסבר חישוב שמאי ומקורות — ${ex.address}`;
    const subEl = getEl('dr-explain-subtitle');
    if (subEl) {
      subEl.textContent = `${ex.parcelKey ? `גוש/חלקה ${ex.parcelKey} · ` : ''}${fmtILS(ex.price)} · ${ex.sqm} מ"ר (אפקטיבי ${ex.effectiveSqm}) · ${ex.rooms || '—'} חד׳`;
    }

    const pillsEl = getEl('dr-explain-mode-pills');
    if (pillsEl) {
      pillsEl.innerHTML = `
        <button type="button" data-action="ranker-explain-switch-mode" data-val-mode="spatial"
          class="px-2.5 py-1 rounded-md text-[11px] font-semibold transition ${ex.mode === 'spatial' ? 'bg-indigo-500 text-white' : 'text-slate-400 hover:text-white'}">
          מיקרו-רדיוס (${ex.radiusMeters} מ׳)
        </button>
        <button type="button" data-action="ranker-explain-switch-mode" data-val-mode="naive"
          class="px-2.5 py-1 rounded-md text-[11px] font-semibold transition ${ex.mode === 'naive' ? 'bg-amber-500 text-slate-950' : 'text-slate-400 hover:text-white'}">
          שכונתי נאיבי
        </button>
      `;
    }

    const tabLink = getEl('dr-explain-open-tab');
    if (tabLink) {
      tabLink.href = `/api/listings/${encodeURIComponent(ex.canonicalId)}/explain?mode=${encodeURIComponent(ex.mode)}&radius=${encodeURIComponent(ex.radiusMeters)}`;
    }

    const bodyEl = getEl('dr-explain-body');
    if (bodyEl) {
      const kpiStrip = `
        <div class="grid grid-cols-2 md:grid-cols-4 gap-2.5 tnum">
          <div class="rounded-lg bg-[#13151c] border border-[#22252f] p-2.5">
            <div class="text-[10px] text-slate-500">ציון ו-IRR פ"ב (0%)</div>
            <div class="text-sm font-bold text-white mt-0.5">${escHtml(m.dealGrade || '—')} · ${m.pbIrrPct !== null && m.pbIrrPct !== undefined ? m.pbIrrPct.toFixed(1) + '%' : '—'}</div>
          </div>
          <div class="rounded-lg bg-[#13151c] border border-[#22252f] p-2.5">
            <div class="text-[10px] text-slate-500">רצפת שווי נקי (No-PB)</div>
            <div class="text-sm font-bold text-emerald-300 mt-0.5">${fmtILS(m.pureOldFloorValue)}</div>
          </div>
          <div class="rounded-lg bg-[#13151c] border border-[#22252f] p-2.5">
            <div class="text-[10px] text-slate-500">מיקרו-מיקום היסטורי</div>
            <div class="text-sm font-bold text-indigo-300 mt-0.5">${m.microLocationPct !== null && m.microLocationPct !== undefined ? `${fmtPct(m.microLocationPct)} (x${m.lambdaLoc})` : '—'}</div>
          </div>
          <div class="rounded-lg bg-[#13151c] border border-[#22252f] p-2.5">
            <div class="text-[10px] text-slate-500">גילום פ"ב במחיר המבוקש</div>
            <div class="text-sm font-bold ${m.impliedHopeSharePct > 55 ? 'text-rose-300' : 'text-white'} mt-0.5">${m.impliedHopeSharePct !== null && m.impliedHopeSharePct !== undefined ? m.impliedHopeSharePct.toFixed(1) + '%' : '—'}</div>
          </div>
        </div>
      `;

      const cmpStrip = cmp.spatial ? `
        <div class="rounded-xl bg-[#13151c] border border-indigo-500/30 p-3 tnum flex flex-wrap items-center justify-between gap-2">
          <span class="font-semibold text-indigo-200">השוואת נאיבי מול מיקרו-רדיוס נקי (${escHtml(cmp.spatial.radiusUsedMeters)} מ׳):</span>
          <span class="text-slate-300">נאיבי ישן ${fmtILS(cmp.naive?.oldPpsqm)}/מ"ר ← מיקרו נקי ${fmtILS(cmp.spatial.oldPpsqm)}/מ"ר (הודחו ${escHtml(cmp.spatial.pbTaintedCount)} עסקאות פ"ב)</span>
        </div>
      ` : '';

      const stepsHtml = (ex.steps || []).map((st) => `
        <div class="rounded-xl bg-[#13151c] border border-[#22252f] p-3.5 space-y-1.5">
          <div class="flex items-center gap-2">
            <span class="px-2 py-0.5 rounded bg-indigo-500/15 border border-indigo-500/35 text-indigo-300 font-bold text-[10px] tnum">שלב ${escHtml(st.stepNum)}</span>
            <span class="font-bold text-white text-xs">${escHtml(st.titleHe)}</span>
          </div>
          <div dir="ltr" class="text-left font-mono text-[11px] text-indigo-200 bg-[#0a0b0f] border border-[#22252f] rounded px-2.5 py-1.5 overflow-x-auto">${escHtml(st.formulaLtr)}</div>
          <div dir="ltr" class="text-left font-mono text-[11px] text-emerald-300 bg-[#0a0b0f]/70 rounded px-2.5 py-1 overflow-x-auto">${escHtml(st.substitutionLtr)}</div>
          <div class="font-bold text-white tnum">${escHtml(st.resultHe)}</div>
          <p class="text-slate-300 leading-relaxed">${escHtml(st.detailsHe)}</p>
        </div>
      `).join('');

      const linksHtml = (ex.verificationLinks || []).map((lnk) => `
        <div class="rounded-lg bg-[#0a0b0f] border border-[#22252f] p-3 space-y-1">
          <div class="flex flex-wrap items-center gap-2">
            <span class="px-1.5 py-0.5 rounded bg-indigo-500/15 border border-indigo-500/30 text-indigo-300 text-[10px] font-semibold">${escHtml(lnk.categoryLabelHe || lnk.category)}</span>
            <a href="${escHtml(lnk.url)}" target="_blank" rel="noopener noreferrer" class="font-bold text-white hover:text-indigo-300 underline">${escHtml(lnk.titleHe)} ↗</a>
          </div>
          <div dir="ltr" class="font-mono text-[10px] text-slate-500 truncate">${escHtml(lnk.url)}</div>
          <div class="text-[11px] text-slate-300">${escHtml(lnk.explanationHe)}</div>
        </div>
      `).join('');

      bodyEl.innerHTML = `
        ${kpiStrip}
        ${cmpStrip}
        <div class="space-y-2.5">${stepsHtml}</div>
        <div class="rounded-xl bg-[#13151c] border border-[#22252f] p-3.5 space-y-2">
          <div class="font-bold text-white text-xs">רשימת קישורים להדרכה ובדיקה ידנית עצמאית של כל מקורות הנתונים</div>
          <div class="space-y-2">${linksHtml}</div>
        </div>
        ${renderSampleRowsHtml('עסקאות ישנות נקיות שנכללו בחישוב (PureOld)', ex.samples?.pureOld, 'weight')}
        ${renderSampleRowsHtml('עסקאות שהודחו עקב חשש לערך תקווה (פ"ב)', ex.samples?.pbTainted, 'taint')}
        ${renderSampleRowsHtml('עסקאות עבר באותה חלקה/רחוב לחישוב lambda_loc', ex.samples?.historical, 'ratio')}
      `;
    }

    modal.classList.remove('hidden');
  }

  function closeListingExplain() {
    const modal = getEl('dr-explain-modal');
    if (modal) modal.classList.add('hidden');
    rankerState.activeExplainCanonicalId = null;
    rankerState.activeExplainModeOverride = null;
  }

  function toggleTopRankerDrawer(drawerId, forceOpen, opts = {}) {
    const drawer = getEl(drawerId);
    if (!drawer) return;
    const isHidden = drawer.classList.contains('hidden');
    const shouldOpen = forceOpen !== undefined ? Boolean(forceOpen) : isHidden;

    if (shouldOpen) {
      toggleSettingsMenu(false);
      ['dr-collector-settings-drawer', 'dr-underwriting-drawer', 'dr-llm-drawer'].forEach((id) => {
        if (id !== drawerId) {
          const other = getEl(id);
          if (other) other.classList.add('hidden');
        }
      });
    }

    drawer.classList.toggle('hidden', !shouldOpen);
    if (shouldOpen && drawerId === 'dr-collector-settings-drawer') {
      syncCollectorSettingsInputs();
    }
    if (!opts?.skipHistory && typeof deps.onSubStateChanged === 'function') {
      deps.onSubStateChanged();
    }
  }

  function toggleUnderwritingDrawer(forceOpen, opts = {}) {
    toggleTopRankerDrawer('dr-underwriting-drawer', forceOpen, opts);
  }

  function toggleLlmDrawer(forceOpen, opts = {}) {
    toggleTopRankerDrawer('dr-llm-drawer', forceOpen, opts);
  }

  async function fetchNeighborhoodBenchmark(opts = {}) {
    if (!overApi || !marketEngine) return;
    const silent = Boolean(opts?.silent);
    const city = String(opts?.city || getEl('dr-city')?.value || 'רמת גן').trim();
    const neighbourhood = opts?.neighbourhood !== undefined
      ? String(opts.neighbourhood || '').trim()
      : (getEl('dr-neighbourhood')?.value?.trim() || '');
    const minYear = new Date().getFullYear() - 2;
    const fetchBtn = getEl('dr-btn-fetch-benchmark');
    if (!silent) {
      setButtonBusy(fetchBtn, true, 'שולף...', 'שלוף מ-over.org.il');
      setStatus('loading', `שולף מדד מחיר חדש למ"ר מ-over.org.il עבור <strong>${escHtml(city)}${neighbourhood ? ' · ' + escHtml(neighbourhood) : ''}</strong>...`, {
        stageBadge: 'מדד שכונה',
        resetClock: true
      });
    }
    try {
      const dealsRes = await overApi.searchDeals({
        settlement: city,
        neighbourhood: neighbourhood || undefined,
        date_from: `${minYear}-01-01`,
        sort: 'date_desc'
      }, { maxRows: 400, pageSize: 200 });
      const deals = dealsRes?.ok && Array.isArray(dealsRes.data) ? dealsRes.data : [];
      if (deals.length === 0) {
        if (!silent) {
          setStatus('warn', `לא נמצאו מספיק עסקאות עבור "${escHtml(city)}${neighbourhood ? ' · ' + escHtml(neighbourhood) : ''}".`);
        }
        return;
      }
      const cleaned = marketEngine.cleanDeals(deals, { minYear });
      const analysis = marketEngine.analyzeMarket(cleaned.deals, { oldRooms: 'all', newRooms: 'all' });
      const newPpsqm = analysis?.buckets?.new_all?.medianPricePerSqm || analysis?.pbComparison?.new?.medianPricePerSqm;
      if (newPpsqm) {
        const rounded = Math.round(newPpsqm);
        const canon = canonicalCityName(city);
        if (canon) rankerState.cityBenchmarks[canon] = rounded;
        const inp = getEl('dr-new-ppsqm');
        const activeUiCity = canonicalCityName(getEl('dr-city')?.value || rankerState.searchCity);
        if (inp && (!canon || activeUiCity === canon)) inp.value = String(rounded);
        if (typeof deps.onMetaChanged === 'function') {
          deps.onMetaChanged({
            neighborhoodNewPpsqm: rounded,
            city,
            neighbourhood,
            cityBenchmarks: { ...rankerState.cityBenchmarks }
          });
        }
        rescoreAndRender();
        renderSearchProgress();
        if (!silent) {
          setStatus('info', `מדד חדש למ"ר עודכן ל-<strong>${rounded.toLocaleString('en-US')} ₪/מ"ר</strong>.`);
        } else {
          showToast(`מדד ${city}: ₪${rounded.toLocaleString('en-US')}/מ"ר`);
        }
      } else if (!silent) {
        setStatus('warn', 'לא נמצאו מספיק דירות חדשות לחישוב מחיר למ"ר בשכונה זו.');
      }
    } catch (err) {
      if (!silent) {
        setStatus('error', `שגיאה בשליפת מדד שכונה: ${escHtml(err?.message || String(err))}`);
      } else {
        log('warn', 'auto_benchmark_fetch_failed', { city, error: err?.message || String(err) });
      }
    } finally {
      if (!silent) setButtonBusy(fetchBtn, false, 'שולף...', 'שלוף מ-over.org.il');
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

    const isImportSource = sourceLabel === 'collector' || String(sourceLabel).startsWith('json:');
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

  function clearAllListings() {
    toggleSettingsMenu(false);
    const scopeSpec = getScopeSpec();
    if (rankerState.viewScope !== 'all') {
      const scopedRaw = getScopedRawListings();
      const idsToRemove = scopedRaw.map((l) => l && l.canonicalId).filter(Boolean);
      const searchKeysToRemove = collectSearchMetaKeysForScope(scopeSpec);
      if (idsToRemove.length === 0 && searchKeysToRemove.length === 0) {
        setStatus('warn', `אין מודעות באזור "${escHtml(scopeSpec.label)}" לניקוי.`);
        return;
      }
      const idSet = new Set(idsToRemove);
      rankerState.listings = rankerState.listings.filter((l) => l && !idSet.has(l.canonicalId));
      if (rankerState.listings.length === 0) {
        rankerState.searchMeta = {};
        rankerState.lastSearchKey = '';
      } else if (searchKeysToRemove.length > 0 && rankerState.searchMeta) {
        const nextMeta = { ...rankerState.searchMeta };
        for (let i = 0; i < searchKeysToRemove.length; i++) {
          delete nextMeta[searchKeysToRemove[i]];
        }
        rankerState.searchMeta = nextMeta;
        if (searchKeysToRemove.includes(rankerState.lastSearchKey)) {
          rankerState.lastSearchKey = '';
        }
      }
      if (typeof deps.onClearListings === 'function') {
        /** @type {{ canonicalIds: string[], searchKeys?: string[] }} */
        const clearPayload = { canonicalIds: idsToRemove };
        if (searchKeysToRemove.length > 0) {
          clearPayload.searchKeys = searchKeysToRemove;
        }
        deps.onClearListings(clearPayload);
      }
      rescoreAndRender();
      renderSearchProgress();
      updateCollectorBadge();
      if (idsToRemove.length > 0) {
        setStatus('info', `נוקו ${idsToRemove.length} מודעות מאזור "${escHtml(scopeSpec.label)}".`);
      } else {
        setStatus('info', `אופס סימון הסריקה באזור "${escHtml(scopeSpec.label)}".`);
      }
      return;
    }

    const cityCounts = dealRanker?.summarizeListingCityCounts ? dealRanker.summarizeListingCityCounts(rankerState.listings) : [];
    if (cityCounts.length > 1 && typeof win?.confirm === 'function') {
      const confirmed = win.confirm(`למחוק את כל ${rankerState.listings.length} המודעות מכל ${cityCounts.length} הערים?`);
      if (!confirmed) return;
    }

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
    rescoreAndRender();
    renderSearchProgress();
    updateCollectorBadge();
    setStatus('info', 'רשימת המודעות נוקתה.');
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
    const scoped = getScopedScored();
    const pool = scoped.length > 0 ? scoped : getScopedRawListings();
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
      const isGeminiApi = st?.provider === 'gemini-api';
      if (isGeminiApi && Array.isArray(st?.models) && st.models.length > 0) {
        const modelSel = /** @type {HTMLSelectElement|null} */ (getEl('dr-agy-model'));
        if (modelSel && doc) {
          const prevVal = modelSel.value;
          modelSel.textContent = '';
          for (let i = 0; i < st.models.length; i++) {
            const m = String(st.models[i] || '').trim();
            if (!m) continue;
            const opt = doc.createElement('option');
            opt.value = m;
            opt.textContent = m;
            modelSel.appendChild(opt);
          }
          const nextModels = Array.from(modelSel.options || []).map((o) => o.value);
          if (nextModels.includes(prevVal)) {
            modelSel.value = prevVal;
          } else if (st.defaultModel && nextModels.includes(st.defaultModel)) {
            modelSel.value = st.defaultModel;
          } else if (nextModels.length > 0) {
            modelSel.value = nextModels[0];
          }
        }
      }
      if (pill) {
        if (st?.available && isGeminiApi) {
          pill.className = 'px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-[10px] text-emerald-300 tnum';
          pill.textContent = `Gemini API זמין · ${st.defaultModel || 'gemini-2.5-flash'}`;
        } else if (st?.available) {
          pill.className = 'px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-[10px] text-emerald-300 tnum';
          pill.textContent = `agy זמין · ${st.defaultConcurrency || 4} workers`;
        } else {
          pill.className = 'px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/40 text-[10px] text-amber-200 tnum';
          pill.textContent = isGeminiApi ? 'Gemini API לא מוגדר (.env)' : 'AI לא זמין (agy / Gemini API)';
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

    const model = normalizeUiAgyModel(getEl('dr-agy-model')?.value || DEFAULT_UI_AGY_MODEL);
    const runBtn = getEl('dr-btn-run-agy');
    const cancelBtn = getEl('dr-btn-cancel-agy');
    const startClearSeq = rankerState.clearSeq;

    rankerState.isAgyRunning = true;
    rankerState.activeAgyJobId = null;
    setButtonBusy(runBtn, true, 'מנתח LLM...', 'נתח LLM');
    if (cancelBtn) cancelBtn.classList.remove('hidden');

    setStatus('loading', `מפעיל agy (${escHtml(model)}) על ${candidates.length} מודעות מובילות...`, {
      stageBadge: 'agy AI',
      pct: 5,
      resetClock: true
    });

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
            setStatus('loading', `agy מנתח ${started?.totalQueued || candidates.length} מודעות (דולגו ${started?.cachedSkipped || 0} שמורות)...`, {
              stageBadge: 'agy AI',
              pct: 8
            });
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
          const done = ev?.completed || 0;
          const tot = ev?.totalQueued || candidates.length;
          const pct = tot > 0 ? Math.min(98, Math.max(10, Math.round((done / tot) * 100))) : null;
          setStatus('loading', `agy מנתח תיאורים (${done}/${tot})...`, {
            stageBadge: 'agy AI',
            pct
          });
        },
        onProgress: (p) => {
          if (rankerState.clearSeq !== startClearSeq) return;
          const done = p?.completed || 0;
          const tot = p?.totalQueued || p?.total || candidates.length;
          const pct = tot > 0 ? Math.min(98, Math.max(10, Math.round((done / tot) * 100))) : null;
          setStatus('loading', `agy מנתח תיאורים (${done}/${tot})...`, {
            stageBadge: 'agy AI',
            pct
          });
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
      const sc = res?.scorecard || {};
      const succeededCount = sc.verified !== undefined ? Number(sc.verified) : (res?.totalQueued ?? candidates.length);
      const failedCount = Number(sc.failed ?? sc.apiErrors ?? 0);
      const skippedCount = Number(sc.cachedSkipped ?? res?.cachedSkipped ?? 0);
      if (res?.cancelled) {
        setStatus('warn', 'ניתוח agy הופסק לבקשתך.');
      } else if (res?.totalQueued === 0) {
        setStatus('info', `כל ${skippedCount || candidates.length} המודעות המובילות כבר מנותחות במטמון (ללא הרצה חוזרת).`);
      } else if (failedCount > 0 && succeededCount === 0) {
        setStatus('error', `ניתוח agy נכשל על כל ${failedCount} המודעות${sc.lastError ? ': ' + escHtml(sc.lastError) : ''}.`);
      } else if (failedCount > 0) {
        setStatus('warn', `ניתוח agy הושלם חלקית: ${succeededCount} נותחו · ${failedCount} נכשלו · ${skippedCount} דולגו מהמטמון.`);
      } else {
        setStatus('info', `ניתוח agy הושלם: ${succeededCount} נותחו · ${skippedCount} דולגו מהמטמון.`);
      }
      return res;
    } catch (err) {
      setStatus('error', `שגיאה בניתוח agy: ${escHtml(err?.message || String(err))}`);
      return null;
    } finally {
      rankerState.isAgyRunning = false;
      rankerState.activeAgyJobId = null;
      setButtonBusy(runBtn, false, 'מנתח LLM...', 'נתח LLM');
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
    const rawPool = options.isAuto ? rankerState.listings : getScopedRawListings();
    if (rawPool.length === 0) {
      if (!options.isAuto) {
        setStatus('warn', rankerState.listings.length === 0
          ? 'אין מודעות לאימות. הפעל את סורק יד2 לאיסוף מודעות.'
          : 'אין מודעות באזור המוצג כרגע לאימות.');
      }
      return;
    }
    if (options.isAuto && !rawPool.some(needsDeltaVerify)) {
      return;
    }

    const isFailedGov = (l) => !l.gov || l.gov.status === 'api_error' || l.gov.status === 'address_not_found' || l.gov.status === 'error' || l.gov.gisStatus === 'gis_error' || (l.gov.status === 'unverified_address' && l.hasExactAddress);
    const targetListings = options.retryFailed
      ? rawPool.filter(isFailedGov)
      : (options.forceAll ? rawPool : rawPool.filter(needsDeltaVerify));

    if (!options.isAuto && targetListings.length === 0) {
      setStatus('info', 'כל המודעות באזור המוצג כבר מאומתות.');
      return;
    }

    rankerState.isEnriching = true;
    const startClearSeq = rankerState.clearSeq;
    const btn = getEl('dr-btn-enrich');
    const retryBtn = getEl('dr-btn-retry-failed');
    const targetVerifyCount = targetListings.length;
    const scopedCanonicalIds = options.isAuto
      ? undefined
      : targetListings.map((l) => l.canonicalId).filter(Boolean);
    const scopeSpec = getScopeSpec();
    const scopedCity = scopeSpec.city || getEl('dr-city')?.value?.trim() || 'רמת גן';

    setButtonBusy(btn, true, 'מאמת ומדרג...', 'אמת GIS ודרג');
    if (retryBtn && options.retryFailed) retryBtn.disabled = true;

    // Synchronous instant visual response (<16ms) before any async network call starts
    setStatus('loading', `מתחיל אימות עבור ${targetVerifyCount} מודעות מול רשות המסים, GIS ורדיוס עסקאות...`, {
      stageBadge: 'שלב 1/5',
      pct: 3,
      subHtml: 'שלב 1/5 מדדי שכונה · 2/5 גוש/חלקה · 3/5 GIS · 4–5/5 טבעת מרחבית וניקוי פ"ב',
      resetClock: true
    });

    /** @type {ReturnType<typeof setTimeout> | null} */
    let liveRenderTimer = null;
    const scheduleLiveRender = () => {
      if (liveRenderTimer) return;
      liveRenderTimer = setTimeout(() => {
        liveRenderTimer = null;
        if (rankerState.clearSeq === startClearSeq) {
          rescoreAndRender();
        }
      }, 250);
    };

    const formatVerifyProgress = (p = {}) => {
      const stageIdx = p.stageIndex || 2;
      const stageTotal = p.stagesTotal || 5;
      const msg = p.messageHe || `מאמת כתובות ו-GIS (${p.completed || 0}/${p.total || targetVerifyCount})...`;
      const pct = Number.isFinite(Number(p.pct))
        ? Number(p.pct)
        : (p.total > 0 ? Math.max(8, Math.min(96, Math.round((p.completed / p.total) * 85))) : 8);
      return {
        msg,
        opts: {
          stageBadge: `שלב ${stageIdx}/${stageTotal}`,
          pct
        }
      };
    };

    try {
      if (typeof deps.onVerifyRequested === 'function') {
        const res = await deps.onVerifyRequested({
          listings: targetListings,
          canonicalIds: scopedCanonicalIds,
          city: scopedCity,
          retryFailed: Boolean(options.retryFailed),
          forceAll: Boolean(options.forceAll),
          config: getUnderwritingConfig(),
          onItem: (ev) => {
            if (rankerState.clearSeq !== startClearSeq) return;
            if (ev?.canonicalId && ev?.gov) {
              rankerState.listings = rankerState.listings.map((item) => (
                item.canonicalId === ev.canonicalId ? { ...item, gov: ev.gov } : item
              ));
              scheduleLiveRender();
            }
          },
          onProgress: (p) => {
            if (rankerState.clearSeq !== startClearSeq) return;
            const fp = formatVerifyProgress(p);
            setStatus('loading', fp.msg, fp.opts);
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

      const city = scopedCity;
      const cityBbox = dealRanker.getCanonicalCityBbox ? dealRanker.getCanonicalCityBbox(city) : null;
      const toProcess = targetListings;

      if (toProcess.length === 0) {
        if (!options.isAuto) {
          setStatus('info', 'כל המודעות כבר מאומתות.');
        }
        return;
      }

      setStatus('loading', `מאמת ${toProcess.length} מודעות מול רשות המסים, GIS ורדיוס עסקאות...`, {
        stageBadge: 'שלב 1/5',
        pct: 5
      });
      const enrichedSubset = await dealRanker.enrichListingsWithGovData(toProcess, {
        overApi,
        marketEngine,
        city,
        cityBbox,
        bypassParcelCache: Boolean(options.retryFailed),
        onProgress: (p) => {
          if (rankerState.clearSeq !== startClearSeq) return;
          if (p?.listing?.canonicalId && p?.listing?.gov) {
            rankerState.listings = rankerState.listings.map((item) => (
              item.canonicalId === p.listing.canonicalId ? p.listing : item
            ));
            scheduleLiveRender();
          }
          const fp = formatVerifyProgress(p);
          setStatus('loading', fp.msg, fp.opts);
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
      if (liveRenderTimer) {
        clearTimeout(liveRenderTimer);
        liveRenderTimer = null;
      }
      rankerState.isEnriching = false;
      setButtonBusy(btn, false, 'מאמת ומדרג...', 'אמת GIS ודרג');
      if (retryBtn) retryBtn.disabled = false;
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
    const scopedRaw = getScopedRawListings();
    const hasDelta = scopedRaw.some(needsDeltaVerify);
    return runEnrichment({ retryFailed: false, forceAll: !hasDelta });
  }

  function retryFailedEnrichment() {
    return runEnrichment({ retryFailed: true });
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

  /**
   * Formats a compact short price for table cells (e.g. ₪1.98M).
   * @param {number|null|undefined} n
   */
  function fmtShortILS(n) {
    if (n === null || n === undefined || Number.isNaN(Number(n)) || Number(n) <= 0) return '—';
    const num = Number(n);
    return num >= 1000000 ? `₪${(num / 1000000).toFixed(2)}M` : fmtILS(num);
  }

  function applyTableSort(rows) {
    const list = rows.slice();
    const col = rankerState.sortCol || 'score';
    const dir = rankerState.sortDir === 'asc' ? 1 : -1;
    if (col === 'score') {
      return dir === -1 ? list : list.reverse();
    }
    const indexById = new Map(list.map((item, idx) => [item.canonicalId, idx]));
    const metricVal = (item) => {
      if (col === 'price') return Number.isFinite(Number(item.price)) && Number(item.price) > 0 ? Number(item.price) : null;
      if (col === 'sqm') return Number.isFinite(Number(item.sqm)) && Number(item.sqm) > 0 ? Number(item.sqm) : null;
      if (col === 'irr') {
        if (item.disqualified) return null;
        const v = item.score?.pbIrrPct;
        return v !== null && v !== undefined && Number.isFinite(Number(v)) ? Number(v) : null;
      }
      return null;
    };
    return list.sort((a, b) => {
      const av = metricVal(a);
      const bv = metricVal(b);
      if (av === null && bv === null) return (indexById.get(a.canonicalId) || 0) - (indexById.get(b.canonicalId) || 0);
      if (av === null) return 1;
      if (bv === null) return -1;
      if (av !== bv) return (av - bv) * dir;
      return (indexById.get(a.canonicalId) || 0) - (indexById.get(b.canonicalId) || 0);
    });
  }

  function buildFallbackNextStep(item) {
    const g = item.gov || {};
    const s = item.score || {};
    if (item.disqualified) return item.disqualifyReason || 'נפסלה לפי כללי החיתום.';
    if (!g.status || g.status === 'unverified_address' || g.status === 'api_error' || g.status === 'address_not_found' || g.status === 'error') {
      return 'להריץ "אמת GIS ודרג" או להשלים כתובת מדויקת לאימות גוש/חלקה ו-GIS.';
    }
    if (g.gisStatus === 'approved') {
      return `לאמת יחס תמורה ומועד היתר משוער מול מנהלת פ"ב${g.gisComplex?.planName ? ` (תוכנית ${g.gisComplex.planName})` : ''}.`;
    }
    if (g.gisStatus === 'declared_in_progress' || g.gisStatus === 'combination_signal') {
      return 'לבדוק סטטוס הפקדה בוועדה מחוזית והתארגנות דיירים לפני הצעת מחיר.';
    }
    if (s.irrSpreadPct !== null && s.irrSpreadPct !== undefined && s.irrSpreadPct < 0) {
      return 'התשואה ב-0% עליית ערך נמוכה משוק ההון — דרושה הנחת מחיר משמעותית או אות GIS חדש.';
    }
    return 'לבדוק נסח טאבו, תקנון בית משותף ופוטנציאל התחדשות במתחם.';
  }

  function renderInspectorPanel(item, topPickEntry, totalScoped) {
    const panel = getEl('dr-inspector-panel');
    if (!panel) return;
    if (!item) {
      panel.innerHTML = totalScoped === 0
        ? `<div class="py-10 text-center space-y-2">
             <div class="text-slate-300 font-semibold">פאנל תחקור מהיר</div>
             <div class="text-[11px] text-slate-500">לאחר איסוף מודעות, לחיצה על כל שורה בטבלה תציג כאן פירוט מלא: GIS, תקציר LLM, סיכונים וצעד הבא.</div>
           </div>`
        : `<div class="py-10 text-center text-slate-500 text-[11px]">בחר עסקה מהטבלה לצפייה בפירוט המלא.</div>`;
      return;
    }

    const s = item.score || {};
    const g = item.gov || {};
    const topRank = topPickEntry?.rank || null;
    const topPick = topPickEntry?.pick || null;

    const gradeStyles = {
      A: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40',
      B: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40',
      C: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
      D: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
      Disqualified: 'bg-[#1a1d27] text-slate-500 border-[#272b38]'
    };
    const gradeLabel = s.dealGrade === 'Disqualified' ? 'פסול' : (s.dealGrade || '—');
    const gradeCls = gradeStyles[s.dealGrade] || gradeStyles.D;

    const isManualSource = item.sourceType === 'manual' || String(item.canonicalId || '').startsWith('manual:');
    const sourceBadge = isManualSource
      ? `<span class="px-1.5 py-0.5 rounded bg-cyan-500/15 border border-cyan-500/40 text-cyan-200 text-[10px] font-semibold">מקור: ${escHtml(item.sourceLabel || 'מתווך / ידני')}</span>`
      : `<span class="px-1.5 py-0.5 rounded bg-[#181b24] border border-[#272b38] text-slate-400 text-[10px] font-medium">מקור: ${escHtml(item.sourceLabel || 'יד2')}</span>`;
    const rankBadge = topRank
      ? `<span class="px-1.5 py-0.5 rounded border text-[10px] font-bold tnum ${topRank <= 2 ? 'bg-emerald-500/20 border-emerald-500/45 text-emerald-300' : 'bg-indigo-500/20 border-indigo-500/45 text-indigo-200'}">#${topRank}</span>`
      : '';
    const silentAlphaBadge = item.isSilentGisAlpha
      ? '<span class="px-1.5 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 text-[10px] font-semibold">אלפא שקטה GIS</span>'
      : '';
    const watchBadge = item.starred
      ? '<span class="px-1.5 py-0.5 rounded bg-indigo-500/20 border border-indigo-400/50 text-indigo-200 text-[10px] font-semibold">במעקב</span>'
      : '';
    const delistedBadge = item.listingStatus === 'delisted'
      ? '<span class="px-1.5 py-0.5 rounded bg-rose-500/15 border border-rose-500/40 text-rose-300 text-[10px] font-semibold">הוסרה מיד2</span>'
      : '';

    const parcelText = g.parcelKey
      ? `גוש/חלקה ${escHtml(g.parcelKey)}`
      : (g.gush ? `גוש ${escHtml(g.gush)}/${escHtml(g.helka)}` : 'טרם אומת');

    const dropHtml = item.hasPriceDrop
      ? `<div class="text-[10.5px] text-emerald-400 font-semibold tnum">ירד ${fmtILS(Math.abs(item.priceDeltaIls || 0))}${Number.isFinite(item.priceDeltaPct) ? ` (${item.priceDeltaPct.toFixed(1)}%)` : ''}</div>`
      : '';
    const snapText = Array.isArray(item.snapshots) && item.snapshots.length > 1
      ? `<div class="text-[10px] text-slate-500 tnum">${item.snapshots.length} צילומים · ${item.daysOnMarket || 0} ימים בלוח</div>`
      : '';

    const irrTxt = (!item.disqualified && s.pbIrrPct !== null && s.pbIrrPct !== undefined)
      ? `<span class="font-bold text-sm ${s.irrSpreadPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}">${s.pbIrrPct.toFixed(1)}%</span> <span class="text-[10.5px] text-slate-400">(מול ${s.stockIrrPct.toFixed(1)}%)</span>`
      : `<span class="text-slate-500">${item.disqualifyReason ? escHtml(item.disqualifyReason) : '—'}</span>`;

    const effectiveVsComps = s.askingVsCompsPct ?? g.askingVsCompsPct;
    const compsDesc = effectiveVsComps !== null && effectiveVsComps !== undefined
      ? `<span class="${effectiveVsComps <= 0 ? 'text-emerald-400' : 'text-amber-300'} font-semibold">${fmtPct(effectiveVsComps)}</span> ${s.valuationMode === 'spatial' ? `מול סביבה נקייה (${s.radiusUsedMeters || s.compRadiusMeters || 300}מ׳)` : 'מול עסקאות שכונה'}`
      : '<span class="text-slate-500">ללא מדד השוואתי</span>';

    const hopeHtml = (s.valuationMode === 'spatial' && s.impliedHopeSharePct !== null && s.impliedHopeSharePct !== undefined)
      ? `<div class="flex justify-between gap-2"><span class="text-slate-500">גילום פ"ב במחיר</span><span class="${s.impliedHopeSharePct <= 20 ? 'text-emerald-300' : (s.impliedHopeSharePct > 55 ? 'text-rose-300 font-semibold' : 'text-slate-200')}">${Math.round(s.impliedHopeSharePct)}%</span></div>`
      : '';
    const microHtml = (s.valuationMode === 'spatial' && s.microLocationPct !== null && s.microLocationPct !== undefined && Math.abs(s.microLocationPct) >= 1.0)
      ? `<div class="flex justify-between gap-2"><span class="text-slate-500">מיקרו-מיקום</span><span class="text-indigo-300">${fmtPct(s.microLocationPct)} (λ=${s.lambdaLoc})</span></div>`
      : '';

    let gisBlock = '<div class="text-slate-400">ממתין לאימות רשות המסים ו-GIS</div>';
    if (g.status === 'verified') {
      const yrTxt = g.buildingYearMin ? `שנת בנייה ${g.buildingYearMin}` : 'שנת בנייה לא ידועה';
      const planTxt = g.gisComplex?.planName ? ` · תוכנית ${escHtml(g.gisComplex.planName)}` : '';
      if (g.ageClass === 'already_new_or_renewed') {
        gisBlock = `<div class="text-rose-400 font-semibold">${escHtml(item.disqualifyReason || 'בניין חדש / התחדש')}</div>`;
      } else if (g.gisStatus === 'approved') {
        gisBlock = `<div class="text-emerald-400 font-semibold">GIS מאושר${g.gisComplex?.name ? `: ${escHtml(g.gisComplex.name)}` : ''}</div><div class="text-[11px] text-slate-400 tnum">${yrTxt}${planTxt}</div>`;
      } else if (g.gisStatus === 'declared_in_progress') {
        gisBlock = `<div class="text-indigo-300 font-semibold">GIS בהליך${g.gisComplex?.name ? `: ${escHtml(g.gisComplex.name)}` : ''}</div><div class="text-[11px] text-slate-400 tnum">${yrTxt}${planTxt}</div>`;
      } else if (g.gisStatus === 'combination_signal') {
        gisBlock = `<div class="text-amber-300 font-semibold">אות קומבינציה (${g.combinationCount || 1})</div><div class="text-[11px] text-slate-400 tnum">${yrTxt}</div>`;
      } else if (g.gisStatus === 'gis_error') {
        gisBlock = `<div class="text-amber-300">${yrTxt} — שגיאת GIS (לחץ אמת שוב)</div>`;
      } else {
        gisBlock = `<div class="text-slate-200">${yrTxt}</div><div class="text-[11px] text-slate-500">מחוץ לפוליגון GIS</div>`;
      }
    } else if (g.status === 'unverified_address') {
      gisBlock = '<div class="text-amber-300">כתובת חלקית (ללא מס׳ בית)</div>';
    } else if (g.status === 'api_error' || g.status === 'address_not_found' || g.status === 'error') {
      gisBlock = `<div class="text-amber-300">${g.status === 'address_not_found' ? 'כתובת לא אותרה במרשם' : 'שגיאת רשת — נסה שוב'}</div>`;
    }

    const pass1Note = (item.listingStatus !== 'delisted' && !item.pass2FetchedAt && String(item.description || '').trim().length < 5)
      ? '<div class="text-[10.5px] text-slate-500 mt-1">Pass 1 בלבד — טרם נשלף תיאור מלא מיד2</div>'
      : '';

    const credEval = llmAdParser?.evaluateCredibility ? llmAdParser.evaluateCredibility(item) : null;
    const effectiveCredWarn = item.credibilityWarning || credEval?.warning || null;

    let llmSection = '';
    if (item.llm) {
      const stageLbl = (llmAdParser?.STAGE_LABELS_HE?.[item.llm.pb_stage_claimed]) || item.llm.pb_stage_claimed || '';
      const condLbl = (llmAdParser?.CONDITION_LABELS_HE && item.llm.condition && item.llm.condition !== 'unknown' && llmAdParser.CONDITION_LABELS_HE[item.llm.condition]) || '';
      const chips = [];
      if (item.llm.pb_stage_claimed && item.llm.pb_stage_claimed !== 'none') chips.push(stageLbl);
      if (item.llm.claimed_extra_sqm) chips.push(`+${item.llm.claimed_extra_sqm} מ"ר`);
      if (item.llm.claimed_developer) chips.push(item.llm.claimed_developer);
      if (condLbl) chips.push(condLbl);
      llmSection = `
        <div class="space-y-1">
          <div class="text-[10.5px] text-slate-500 font-semibold">ניתוח תיאור (LLM)</div>
          ${chips.length > 0 ? `<div class="flex flex-wrap gap-1">${chips.map((c) => `<span class="px-1.5 py-0.5 rounded bg-indigo-500/15 border border-indigo-500/35 text-indigo-200 text-[10px]">${escHtml(c)}</span>`).join('')}</div>` : ''}
          ${item.llm.summary_he ? `<div class="text-[11px] text-slate-300 leading-relaxed">${escHtml(item.llm.summary_he)}</div>` : ''}
        </div>
      `;
    }

    const risks = [];
    if (effectiveCredWarn) risks.push({ text: effectiveCredWarn, severe: true });
    if (Array.isArray(item.dataQualityWarnings)) {
      item.dataQualityWarnings.forEach((w) => risks.push({ text: w, severe: false }));
    }
    if (Array.isArray(item.llm?.red_flags)) {
      item.llm.red_flags.forEach((f) => risks.push({ text: f, severe: false }));
    }
    if (Array.isArray(topPick?.risks)) {
      topPick.risks.forEach((r) => {
        if (!risks.some((existing) => existing.text === r)) {
          risks.push({ text: r, severe: false });
        }
      });
    }

    const risksSection = risks.length > 0
      ? `<div class="space-y-1">
           <div class="text-[10.5px] text-slate-500 font-semibold">סיכונים ודגלים לבדיקה</div>
           <ul class="list-disc list-inside space-y-0.5 text-[11px]">
             ${risks.slice(0, 5).map((r) => `<li class="${r.severe ? 'text-rose-300 font-semibold' : 'text-amber-200/90'}">${escHtml(r.text)}</li>`).join('')}
           </ul>
         </div>`
      : (!item.disqualified ? '<div class="text-[11px] text-emerald-300">ללא דגלי סיכון מיוחדים</div>' : '');

    const nextStepText = topPick?.nextStepHe || buildFallbackNextStep(item);
    const sourceLinkLabel = item.url && /(?:^|\.)yad2\.co\.il/i.test(String(item.url)) ? 'יד2 ↗' : 'קישור מקור ↗';
    const links = [
      item.url ? `<a href="${escHtml(item.url)}" target="_blank" rel="noopener noreferrer" class="text-slate-300 hover:text-white underline">${sourceLinkLabel}</a>` : '',
      g.govMapUrl ? `<a href="${escHtml(g.govMapUrl)}" target="_blank" rel="noopener noreferrer" class="text-indigo-300 hover:underline">GovMap ↗</a>` : '',
      g.gisComplex?.mavatUrl ? `<a href="${escHtml(g.gisComplex.mavatUrl)}" target="_blank" rel="noopener noreferrer" class="text-emerald-300 hover:underline">מבא"ת ↗</a>` : ''
    ].filter(Boolean).join(' · ');

    const starBtnCls = item.starred
      ? 'bg-indigo-500/20 border-indigo-400 text-indigo-200 font-semibold'
      : 'bg-[#181b24] hover:bg-[#222633] border-[#272b38] text-slate-300 hover:text-white font-medium';

    panel.innerHTML = `
      <div class="flex items-start justify-between gap-2 pb-2.5 border-b border-[#22252f]">
        <div class="min-w-0 space-y-1">
          <div class="flex flex-wrap items-center gap-1">
            ${rankBadge}
            <span class="inline-flex items-center px-2 py-0.5 rounded border text-[11px] font-bold ${gradeCls}">ציון ${escHtml(gradeLabel)}</span>
            ${sourceBadge}
            ${silentAlphaBadge}
            ${watchBadge}
            ${delistedBadge}
          </div>
          <div class="font-bold text-white text-sm leading-snug break-words">${escHtml(item.displayAddress || item.street || item.canonicalId)}</div>
          <div class="text-[11px] text-slate-400 tnum">${escHtml(item.neighbourhood || item.city || '')} · ${parcelText}</div>
          ${snapText}
        </div>
        <div class="text-left shrink-0 tnum">
          <div class="font-bold text-white text-sm">${fmtILS(item.price)}</div>
          ${dropHtml}
          <div class="text-[10.5px] text-slate-400 mt-0.5">${item.sqm || '—'} מ"ר · ${item.rooms || '—'} חד׳${item.floor !== null && item.floor !== undefined ? ` · ק׳ ${item.floor}` : ''}</div>
        </div>
      </div>

      <div class="rounded-lg bg-[#0a0b0f] border border-[#22252f] p-2.5 space-y-1.5 text-[11px] tnum">
        <div class="flex items-center justify-between gap-2">
          <span class="text-slate-400">IRR ב-0% עליית ערך</span>
          <div>${irrTxt}</div>
        </div>
        <div class="flex items-center justify-between gap-2">
          <span class="text-slate-500">קפיצת פ"ב (תקן 21)</span>
          <span class="text-white font-semibold">${!item.disqualified && s.impliedPbUpliftPct !== undefined ? `${fmtPct(s.impliedPbUpliftPct)}${s.expectedNewValue ? ` · ${fmtShortILS(s.expectedNewValue)}` : ''}` : '—'}</span>
        </div>
        <div class="flex items-center justify-between gap-2">
          <span class="text-slate-500">אופק / ללא פ"ב</span>
          <span class="text-slate-300">${s.evalYear ? `${s.evalYear} ש׳` : '—'} · ללא פ"ב ${s.noPbIrrPct !== null && s.noPbIrrPct !== undefined ? s.noPbIrrPct.toFixed(1) + '%' : '—'}</span>
        </div>
        <div class="flex items-center justify-between gap-2 pt-1 border-t border-[#1d202a]">
          <span class="text-slate-500">תמחור</span>
          <span>${compsDesc}</span>
        </div>
        ${hopeHtml}
        ${microHtml}
      </div>

      <div class="rounded-lg bg-[#0a0b0f] border border-[#22252f] p-2.5 space-y-1 text-[11px]">
        ${gisBlock}
        ${pass1Note}
      </div>

      <div class="rounded-lg bg-indigo-500/10 border border-indigo-500/25 px-2.5 py-2 text-[11px] text-indigo-200 leading-snug">
        <span class="text-slate-400 font-semibold">צעד הבא:</span> ${escHtml(nextStepText)}
      </div>

      ${llmSection}
      ${risksSection}

      <div class="pt-2 border-t border-[#22252f] space-y-2">
        ${item.disqualified
          ? '<div class="text-center text-[11px] text-slate-500 py-1">עסקה פסולה — לא מועמדת לסימולציה</div>'
          : `<button type="button" data-action="ranker-load-sim" data-canonical-id="${escHtml(item.canonicalId)}"
              class="w-full px-3 py-1.5 rounded-lg bg-indigo-500 hover:bg-indigo-400 text-white font-bold text-xs transition">
              טען לסימולטור ההשקעה
            </button>`}
        <div class="flex gap-1.5">
          <button type="button" data-action="ranker-explain-listing" data-canonical-id="${escHtml(item.canonicalId)}"
            class="flex-1 px-2.5 py-1.5 rounded-lg bg-[#181b24] hover:bg-[#222633] border border-[#272b38] text-slate-200 hover:text-white font-semibold text-[11px] transition">
            הסבר חישוב מלא
          </button>
          <button type="button" data-action="ranker-toggle-star" data-canonical-id="${escHtml(item.canonicalId)}"
            title="${item.starred ? 'הסר מרשימת מעקב ידנית' : 'סמן למעקב ירידות מחיר'}"
            class="flex-1 px-2.5 py-1.5 rounded-lg border text-[11px] transition ${starBtnCls}">
            ${item.starred ? 'במעקב' : 'סמן למעקב'}
          </button>
        </div>
        ${isManualSource ? `<div class="flex gap-1.5">
          <button type="button" data-action="ranker-edit-manual" data-canonical-id="${escHtml(item.canonicalId)}"
            class="flex-1 px-2.5 py-1 rounded-lg bg-[#181b24] hover:bg-[#222633] border border-cyan-500/35 text-cyan-200 font-medium text-[11px] transition">
            ערוך פרטים
          </button>
          <button type="button" data-action="ranker-delete-listing" data-canonical-id="${escHtml(item.canonicalId)}"
            class="flex-1 px-2.5 py-1 rounded-lg bg-[#181b24] hover:bg-rose-500/15 border border-rose-500/35 text-rose-300 font-medium text-[11px] transition">
            מחק מודעה
          </button>
        </div>` : ''}
        ${links ? `<div class="text-center text-[11px] pt-0.5">${links}</div>` : ''}
      </div>
    `;
  }

  function renderTable() {
    renderScopeBar();
    syncSortHeadersUi();
    syncSearchBuilderVisibility();
    const scored = getScopedScored();
    const totalAll = rankerState.scored.length;

    const verdict = (scored.length > 0 && dealRanker && typeof dealRanker.buildExecutiveVerdict === 'function')
      ? dealRanker.buildExecutiveVerdict(scored, { maxPicks: 3 })
      : { topPicks: [], counts: {} };
    const topPickMap = new Map();
    if (Array.isArray(verdict.topPicks)) {
      verdict.topPicks.forEach((pick, idx) => {
        if (pick && pick.canonicalId) {
          topPickMap.set(pick.canonicalId, { rank: idx + 1, pick });
        }
      });
    }

    const setText = (id, txt) => {
      const el = getEl(id);
      if (el) el.textContent = txt;
    };

    const total = scored.length;
    const watchlistCount = scored.filter((l) => Boolean(l.starred)).length;
    const manualCount = scored.filter((l) => l.sourceType === 'manual' || String(l.canonicalId || '').startsWith('manual:')).length;
    const oldCount = scored.filter((l) => !l.disqualified && l.gov?.ageClass === 'verified_old').length;
    const gisCount = scored.filter((l) => !l.disqualified && l.score?.isGisBacked).length;
    const winnersCount = scored.filter((l) => !l.disqualified && l.score?.irrSpreadPct !== null && l.score.irrSpreadPct >= 0).length;
    const dropsCount = scored.filter((l) => Boolean(l.hasPriceDrop)).length;

    setText('dr-flt-count-all', String(total));
    setText('dr-flt-count-watchlist', String(watchlistCount));
    setText('dr-flt-count-manual', String(manualCount));
    setText('dr-flt-count-old', String(oldCount));
    setText('dr-flt-count-gis', String(gisCount));
    setText('dr-flt-count-winners', String(winnersCount));
    setText('dr-flt-count-drops', String(dropsCount));

    const failedCount = scored.filter((l) => {
      if (!l.gov) return false;
      return l.gov.status === 'api_error' || l.gov.status === 'address_not_found' || l.gov.status === 'error' || l.gov.gisStatus === 'gis_error';
    }).length;
    const retryBtn = getEl('dr-btn-retry-failed');
    if (retryBtn) {
      retryBtn.classList.toggle('hidden', failedCount === 0);
      retryBtn.textContent = `נסה שוב (${failedCount})`;
    }

    let filtered = scored;
    if (rankerState.filter === 'watchlist') {
      filtered = scored.filter((l) => Boolean(l.starred));
    } else if (rankerState.filter === 'manual') {
      filtered = scored.filter((l) => l.sourceType === 'manual' || String(l.canonicalId || '').startsWith('manual:'));
    } else if (rankerState.filter === 'old') {
      filtered = scored.filter((l) => !l.disqualified && l.gov?.ageClass === 'verified_old');
    } else if (rankerState.filter === 'gis') {
      filtered = scored.filter((l) => !l.disqualified && l.score?.isGisBacked);
    } else if (rankerState.filter === 'winners') {
      filtered = scored.filter((l) => !l.disqualified && l.score?.irrSpreadPct !== null && l.score.irrSpreadPct >= 0);
    } else if (rankerState.filter === 'drops') {
      filtered = scored.filter((l) => l.hasPriceDrop);
    }

    const qNorm = normalizeText(rankerState.tableSearchQuery);
    if (qNorm) {
      filtered = filtered.filter((item) => {
        const hay = normalizeText([
          item.displayAddress,
          item.street,
          item.houseNumber,
          item.neighbourhood,
          item.city,
          item.sourceLabel,
          item.gov?.parcelKey,
          item.gov?.gisComplex?.name,
          item.gov?.gisComplex?.planName
        ].filter(Boolean).join(' '));
        return hay.includes(qNorm);
      });
    }

    const sorted = applyTableSort(filtered);

    const sortLabels = { score: 'ציון', price: 'מחיר', sqm: 'גודל', irr: 'IRR 0%' };
    const sortArrow = rankerState.sortDir === 'asc' ? '↑' : '↓';
    setText(
      'dr-table-summary',
      total > 0
        ? `מוצגות ${sorted.length} מתוך ${total} · מיון: ${sortLabels[rankerState.sortCol] || 'ציון'} ${sortArrow}`
        : ''
    );

    const tbody = getEl('dr-table-body');
    if (!tbody) return;

    if (sorted.length === 0) {
      rankerState.selectedCanonicalId = null;
      const emptyMsg = totalAll === 0
        ? 'טרם נאספו מודעות מיד2. שמור חיפוש ולחץ "הפעל סורק יד2".'
        : (total === 0
          ? `אין מודעות באזור המוצג (${escHtml(getScopeSpec().label)}). <button type="button" data-action="ranker-set-scope" data-scope="all" class="underline text-indigo-300 hover:text-white mr-1">הצג את כל ${totalAll} המודעות מכל הערים</button>`
          : (qNorm ? `אין מודעות התואמות לחיפוש "${escHtml(rankerState.tableSearchQuery)}".` : 'אין מודעות התואמות לסינון שנבחר.'));
      tbody.innerHTML = `
        <tr>
          <td colspan="6" class="py-8 text-center text-slate-500">
            ${emptyMsg}
          </td>
        </tr>
      `;
      renderInspectorPanel(null, null, total);
      return;
    }

    let selectedItem = sorted.find((x) => x.canonicalId === rankerState.selectedCanonicalId) || null;
    if (!selectedItem) {
      selectedItem = sorted.find((x) => topPickMap.has(x.canonicalId)) || sorted[0];
      rankerState.selectedCanonicalId = selectedItem?.canonicalId || null;
    }

    const gradeStyles = {
      A: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40',
      B: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40',
      C: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
      D: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
      Disqualified: 'bg-[#1a1d27] text-slate-500 border-[#272b38]'
    };

    tbody.innerHTML = sorted.map((item) => {
      const s = item.score || {};
      const g = item.gov || {};
      const topEntry = topPickMap.get(item.canonicalId) || null;
      const topRank = topEntry?.rank || null;
      const isSelected = item.canonicalId === rankerState.selectedCanonicalId;

      const gradeLabel = s.dealGrade === 'Disqualified' ? 'פסול' : (s.dealGrade || '—');
      const gradeCls = gradeStyles[s.dealGrade] || gradeStyles.D;

      const rankPill = topRank
        ? `<span class="inline-flex items-center px-1.5 py-0.5 rounded border text-[10px] font-bold ml-1 ${topRank <= 2 ? 'bg-emerald-500/20 border-emerald-500/45 text-emerald-300' : 'bg-indigo-500/20 border-indigo-500/45 text-indigo-200'}">#${topRank}</span>`
        : '';

      const credEval = llmAdParser?.evaluateCredibility ? llmAdParser.evaluateCredibility(item) : null;
      const hasCredWarn = Boolean(item.credibilityWarning || credEval?.warning);
      const flagsCount = (Array.isArray(item.llm?.red_flags) ? item.llm.red_flags.length : 0)
        + (Array.isArray(item.dataQualityWarnings) ? item.dataQualityWarnings.length : 0);

      const metaBadges = [];
      const isRowManual = item.sourceType === 'manual' || String(item.canonicalId || '').startsWith('manual:');
      if (isRowManual) {
        const lbl = item.sourceLabel && item.sourceLabel !== 'ידני' && item.sourceLabel !== 'מתווך / ידני'
          ? `ידני · ${escHtml(item.sourceLabel)}`
          : 'ידני';
        metaBadges.push(`<span class="text-cyan-300 font-semibold">${lbl}</span>`);
      }
      if (item.isSilentGisAlpha) metaBadges.push('<span class="text-emerald-300 font-semibold">אלפא שקטה</span>');
      if (item.starred) metaBadges.push('<span class="text-indigo-300 font-semibold">במעקב</span>');
      if (item.listingStatus === 'delisted') metaBadges.push('<span class="text-rose-300 font-semibold">הוסרה</span>');
      if (hasCredWarn) metaBadges.push('<span class="text-rose-400 font-semibold">סתירת GIS</span>');
      const showBlankNbTag = rankerState.viewScope === 'active' &&
        rankerState.searchNeighbourhoods.length > 0 &&
        !String(item.neighbourhood || '').trim();
      if (showBlankNbTag) metaBadges.push('<span class="text-slate-400">ללא שכונה</span>');

      const addrSubBits = [
        escHtml(item.neighbourhood || item.city || ''),
        ...metaBadges
      ].filter(Boolean).join(' · ');

      const priceDropPill = item.hasPriceDrop
        ? ` <span class="text-[10px] text-emerald-400 font-semibold">${Number.isFinite(item.priceDeltaPct) ? `${item.priceDeltaPct.toFixed(1)}%` : 'ירד'}</span>`
        : '';
      const effectiveVsComps = s.askingVsCompsPct ?? g.askingVsCompsPct;
      const compsSubBits = [];
      if (effectiveVsComps !== null && effectiveVsComps !== undefined) {
        compsSubBits.push(`<span class="${effectiveVsComps <= 0 ? 'text-emerald-400' : 'text-amber-300'}">${fmtPct(effectiveVsComps)}</span>`);
      }
      if (s.valuationMode === 'spatial' && s.impliedHopeSharePct !== null && s.impliedHopeSharePct !== undefined) {
        const hopeCls = s.impliedHopeSharePct <= 20 ? 'text-emerald-300' : (s.impliedHopeSharePct > 55 ? 'text-rose-300' : 'text-slate-400');
        compsSubBits.push(`<span class="${hopeCls}">גילום ${Math.round(s.impliedHopeSharePct)}%</span>`);
      }

      let gisLine1 = '<span class="text-slate-500">ממתין לאימות</span>';
      let gisLine2 = '';
      if (g.status === 'verified') {
        const yrTxt = g.buildingYearMin ? `${g.buildingYearMin}` : 'שנה?';
        if (g.ageClass === 'already_new_or_renewed') {
          gisLine1 = `<span class="text-rose-400 font-medium">${escHtml(item.disqualifyReason || 'חדש/התחדש')}</span>`;
        } else if (g.gisStatus === 'approved') {
          gisLine1 = `<span class="text-emerald-400 font-semibold">מאושר</span>${g.gisComplex?.name ? `<span class="text-slate-300"> · ${escHtml(g.gisComplex.name)}</span>` : ''}`;
          gisLine2 = yrTxt;
        } else if (g.gisStatus === 'declared_in_progress') {
          gisLine1 = `<span class="text-indigo-300 font-semibold">בהליך</span>${g.gisComplex?.name ? `<span class="text-slate-300"> · ${escHtml(g.gisComplex.name)}</span>` : ''}`;
          gisLine2 = yrTxt;
        } else if (g.gisStatus === 'combination_signal') {
          gisLine1 = `<span class="text-amber-300 font-semibold">קומבינציה (${g.combinationCount || 1})</span>`;
          gisLine2 = yrTxt;
        } else if (g.gisStatus === 'gis_error') {
          gisLine1 = '<span class="text-amber-300">שגיאת GIS</span>';
          gisLine2 = yrTxt;
        } else {
          gisLine1 = '<span class="text-slate-400">מחוץ ל-GIS</span>';
          gisLine2 = yrTxt;
        }
      } else if (g.status === 'unverified_address') {
        gisLine1 = '<span class="text-amber-300/80">כתובת חלקית</span>';
      } else if (g.status === 'api_error' || g.status === 'address_not_found' || g.status === 'error') {
        gisLine1 = `<span class="text-amber-300">${g.status === 'address_not_found' ? 'לא אותרה' : 'שגיאת רשת'}</span>`;
      }
      const llmMiniBits = [gisLine2];
      if (item.llm) llmMiniBits.push('<span class="text-indigo-300">LLM</span>');
      if (flagsCount > 0) llmMiniBits.push(`<span class="text-amber-300">${flagsCount === 1 ? 'דגל 1' : `${flagsCount} דגלים`}</span>`);
      const gisSubLine = llmMiniBits.filter(Boolean).join(' · ');

      const irrCell = item.disqualified || s.pbIrrPct === null || s.pbIrrPct === undefined
        ? `<span class="text-slate-500 text-[11px]">${item.disqualifyReason ? escHtml(item.disqualifyReason) : '—'}</span>`
        : `<div class="font-bold ${s.irrSpreadPct >= 0 ? 'text-emerald-400' : 'text-rose-400'}">${s.pbIrrPct.toFixed(1)}%</div>
           <div class="text-[10px] text-slate-500">${s.evalYear ? `${s.evalYear} ש׳` : '—'}${s.impliedPbUpliftPct !== undefined ? ` · ${fmtPct(s.impliedPbUpliftPct, 0)}` : ''}</div>`;

      const padCls = topRank ? 'py-3' : 'py-2';
      const rowBgCls = isSelected
        ? 'bg-indigo-500/[0.12]'
        : (topRank ? (topRank <= 2 ? 'bg-emerald-500/[0.045]' : 'bg-indigo-500/[0.045]') : '');
      const topAccentCls = topRank
        ? (topRank <= 2 ? 'shadow-[inset_-3px_0_0_#10b981]' : 'shadow-[inset_-3px_0_0_#6366f1]')
        : '';
      const opacityCls = item.disqualified
        ? 'opacity-55'
        : ((item.isSuspiciousPrice || item.isLikelyDuplicate || item.hasSevereRedFlag) ? 'opacity-75' : '');

      return `
        <tr data-action="ranker-select-row" data-canonical-id="${escHtml(item.canonicalId)}"${topRank ? ` data-top-pick="${topRank}"` : ''}${isSelected ? ' data-selected="true"' : ''}
          class="cursor-pointer hover:bg-white/[0.03] transition tnum ${rowBgCls} ${opacityCls}">
          <td class="${padCls} px-2.5 whitespace-nowrap ${topAccentCls}">
            <div class="flex items-center">
              ${rankPill}<span class="inline-flex items-center justify-center px-2 py-0.5 rounded border text-[11px] font-bold ${gradeCls}">${escHtml(gradeLabel)}</span>
            </div>
          </td>
          <td class="${padCls} px-2.5 max-w-[230px]">
            <div class="font-semibold text-white truncate">${escHtml(item.displayAddress || item.street || item.canonicalId)}</div>
            <div class="text-[10px] text-slate-500 truncate">${addrSubBits}</div>
          </td>
          <td class="${padCls} px-2.5 whitespace-nowrap">
            <div class="font-semibold text-white">${fmtShortILS(item.price)}${priceDropPill}</div>
            <div class="text-[10px] text-slate-500">${compsSubBits.join(' · ') || '—'}</div>
          </td>
          <td class="${padCls} px-2.5 whitespace-nowrap text-slate-300">
            <div>${item.sqm || '—'} מ"ר · ${item.rooms || '—'}</div>
            ${item.floor !== null && item.floor !== undefined ? `<div class="text-[10px] text-slate-500">קומה ${item.floor}</div>` : ''}
          </td>
          <td class="${padCls} px-2.5 max-w-[175px]">
            <div class="truncate">${gisLine1}</div>
            ${gisSubLine ? `<div class="text-[10px] text-slate-500 truncate">${gisSubLine}</div>` : ''}
          </td>
          <td class="${padCls} px-2.5 whitespace-nowrap">${irrCell}</td>
        </tr>
      `;
    }).join('');

    renderInspectorPanel(selectedItem, topPickMap.get(selectedItem?.canonicalId) || null, total);
  }

  function updateCollectorBadge() {
    const badge = getEl('dr-collector-badge');
    const q = rankerState.dailyQuota || {};
    const c = rankerState.collectorConfig || {};
    const totalStored = rankerState.listings.length;

    if (appLogger?.updateCollectorHealth) {
      appLogger.updateCollectorHealth({
        status: rankerState.activePauseInfo ? 'paused_human' : (rankerState.isCollecting ? 'running' : 'idle'),
        activeJobId: rankerState.activeCollectJobId || null,
        searchPagesToday: q.searchPagesVisited || 0,
        adPagesToday: q.adPagesVisited || 0,
        totalStored,
        pauseReason: rankerState.activePauseInfo?.reasonHe || null
      });
    }

    const quotaEl = getEl('dr-col-quota-summary');
    if (quotaEl) {
      quotaEl.textContent = `ניצול יומי: ${q.searchPagesVisited || 0}/${c.maxSearchPagesPerDay || 30} חיפוש · ${q.adPagesVisited || 0}/${c.maxAdPagesPerDay || 60} מודעות`;
    }

    if (!badge) return;
    if (rankerState.activePauseInfo) {
      badge.className = 'inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-semibold bg-amber-500/15 border border-amber-500/40 text-amber-300 tnum';
      badge.textContent = rankerState.activePauseInfo.viewportMode === 'local_window'
        ? 'ממתין לפתרון ידני בחלון Chrome'
        : 'ממתין לאימות ידני';
    } else if (rankerState.isCollecting) {
      badge.className = 'inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-semibold bg-indigo-500/15 border border-indigo-500/40 text-indigo-300 tnum';
      badge.textContent = `סורק פעיל · ${totalStored} מודעות`;
    } else if (totalStored > 0 || (q.searchPagesVisited || 0) > 0) {
      badge.className = 'inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-semibold bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 tnum';
      badge.textContent = `סורק יד2 מוכן · ${totalStored} מודעות · יומי ${q.searchPagesVisited || 0}/${c.maxSearchPagesPerDay || 30}`;
    } else {
      badge.className = 'inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-medium bg-[#181b24] border border-[#272b38] text-slate-400';
      badge.textContent = 'סורק יד2 מוכן (הפעלה ידנית בלבד)';
    }
  }

  function renderHumanGate(pauseInfo) {
    rankerState.activePauseInfo = pauseInfo || null;
    const card = getEl('dr-human-gate-card');
    if (!pauseInfo) {
      rankerState.humanModalMinimized = false;
      humanGateModal.close();
      if (card) card.classList.add('hidden');
      updateCollectorBadge();
      return;
    }

    const isLocalWindow = pauseInfo.viewportMode === 'local_window';
    if (card) {
      card.classList.remove('hidden');
      const titleEl = getEl('dr-human-gate-title');
      const reasonEl = getEl('dr-human-gate-reason');
      const urlEl = getEl('dr-human-gate-url');
      const openModalBtn = getEl('dr-btn-open-human-modal');
      if (titleEl) {
        const phaseLbl = pauseInfo.phase === 'pass2'
          ? 'Pass 2 מודעה'
          : (pauseInfo.phase === 'resolving_locations' ? 'זיהוי שכונות' : 'Pass 1 חיפוש');
        titleEl.textContent = isLocalWindow
          ? `הסורק נעצר (${phaseLbl}) — נדרש טיפול ידני בחלון Chrome`
          : `הסורק נעצר (${phaseLbl}) — נדרש אימות ידני`;
      }
      if (reasonEl) {
        const attemptsNote = pauseInfo.revalidationAttempts > 0
          ? ` (ניסיון אימות #${pauseInfo.revalidationAttempts} עדיין זיהה חסימה — פתור ולחץ שוב)`
          : '';
        reasonEl.textContent = `${pauseInfo.reasonHe || 'נדרש אימות ידני.'}${attemptsNote}`;
      }
      if (urlEl) {
        urlEl.textContent = pauseInfo.url || '';
      }
      if (openModalBtn) {
        openModalBtn.classList.toggle('hidden', isLocalWindow);
      }
    }

    if (isLocalWindow) {
      humanGateModal.close();
    } else if (!rankerState.humanModalMinimized) {
      humanGateModal.open(rankerState.activeCollectJobId, pauseInfo);
    } else {
      humanGateModal.updatePauseInfo(rankerState.activeCollectJobId, pauseInfo);
    }

    updateCollectorBadge();
  }

  function toggleCollectorSettingsDrawer(forceOpen, opts = {}) {
    toggleTopRankerDrawer('dr-collector-settings-drawer', forceOpen, opts);
  }

  function syncCollectorSettingsInputs() {
    const c = rankerState.collectorConfig || {};
    const setVal = (id, v) => {
      const el = getEl(id);
      if (el) el.value = String(v);
    };
    setVal('dr-col-min-delay', Math.max(1, Math.round((Number(c.minDelayMs) || 8000) / 1000)));
    setVal('dr-col-max-delay', Math.max(1, Math.round((Number(c.maxDelayMs) || 20000) / 1000)));
    setVal('dr-col-threshold-price', Math.max(0, Number(c.thresholdPrice) || 0));
    setVal('dr-col-run-search-cap', c.maxSearchPagesPerRun ?? 30);
    setVal('dr-col-run-ad-cap', c.maxAdPagesPerRun ?? 60);
    setVal('dr-col-day-search-cap', c.maxSearchPagesPerDay ?? 30);
    setVal('dr-col-day-ad-cap', c.maxAdPagesPerDay ?? 60);
    setVal('dr-col-small-sweep-pages', c.smallSearchFullSweepMaxPages ?? 6);
    const skipPct = c.pass2SkipOverpricedRatio !== undefined
      ? Math.round((Number(c.pass2SkipOverpricedRatio) || 0) * 100)
      : 115;
    setVal('dr-col-skip-overpriced', skipPct);
    setVal('dr-col-watchlist-stale-days', c.watchlistStaleDays ?? 4);
    setVal('dr-col-watchlist-max', c.watchlistMaxPerRun ?? 15);
    const headlessChk = getEl('dr-col-headless');
    if (headlessChk) headlessChk.checked = c.headless !== false;
    const stopThresholdChk = getEl('dr-col-stop-threshold');
    if (stopThresholdChk) stopThresholdChk.checked = Boolean(c.stopAtThresholdPrice);
    const pass2Chk = getEl('dr-col-enable-pass2');
    if (pass2Chk) pass2Chk.checked = c.includePass2 !== false;
    const wlEnabledChk = getEl('dr-col-watchlist-enabled');
    if (wlEnabledChk) wlEnabledChk.checked = c.watchlistRefreshEnabled !== false;
    updateCollectorBadge();
  }

  function renderSavedSearches() {
    const box = getEl('dr-saved-searches-list');
    if (!box) return;
    const list = Array.isArray(rankerState.savedSearches) ? rankerState.savedSearches : [];
    if (list.length === 0) {
      box.innerHTML = '<span class="text-[11px] text-slate-500">טרם נשמרו חיפושים (הלחיצה על "הפעל סורק יד2" תסרוק את הסינון הפעיל למעלה).</span>';
      renderScanSummaryBar();
      syncSearchBuilderVisibility();
      return;
    }
    box.innerHTML = list.map((s) => {
      const active = s.enabled !== false;
      const chipCls = active
        ? 'bg-indigo-500/15 border-indigo-500/40 text-indigo-200'
        : 'bg-[#13151c] border-[#262a36] text-slate-400';
      const toggleCls = active
        ? 'text-emerald-300 hover:text-white'
        : 'text-slate-500 line-through hover:text-slate-300';
      const titleTxt = `${s.url}${Array.isArray(s.neighbourhoodFilter) && s.neighbourhoodFilter.length ? ' | סינון: ' + s.neighbourhoodFilter.join(', ') : ''}`;
      return `
        <div class="inline-flex items-center gap-1 px-2 py-0.5 rounded-md border text-[11px] ${chipCls}">
          <button type="button" data-action="ranker-focus-saved-search" data-search-id="${escHtml(s.id)}"
            title="הצג והתמקד באזור חיפוש זה · ${escHtml(titleTxt)}" class="font-medium hover:text-white transition">
            ${escHtml(s.label || s.url)}
          </button>
          <button type="button" data-action="ranker-toggle-saved-search" data-search-id="${escHtml(s.id)}"
            title="${active ? 'מושך בסריקה — לחץ להשבתה' : 'מושבת לסריקה — לחץ להפעלה'}" class="text-[10px] ${toggleCls} transition">
            ${active ? '[פעיל]' : '[מושבת]'}
          </button>
          <button type="button" data-action="ranker-remove-saved-search" data-search-id="${escHtml(s.id)}"
            title="הסר חיפוש שמור" class="text-slate-400 hover:text-rose-400 px-0.5 font-bold transition">×</button>
        </div>
      `;
    }).join('');
    renderScanSummaryBar();
    syncSearchBuilderVisibility();
  }

  async function focusSavedSearch(searchId) {
    if (!searchId) return;
    const s = (rankerState.savedSearches || []).find((x) => x && x.id === searchId);
    if (!s) return;

    const parsed = yad2Parser?.parseSearchUrlParams ? yad2Parser.parseSearchUrlParams(s.url) : null;
    let rawCode = Number(s.cityCode) || Number(parsed?.params?.multiCity || parsed?.params?.city) || 0;
    if (!rawCode) {
      const firstNbId = String(parsed?.params?.multiNeighborhood || parsed?.params?.neighborhood || '')
        .split(/,|%2C/i)
        .map((x) => Number(x.trim()))
        .find((n) => n > 0);
      if (firstNbId) rawCode = resolveCityCodeByNeighborhoodId(firstNbId);
    }
    const inferredCity = String(s.cityName || '').trim() || resolveCityNameByCode(rawCode);

    let nextNbs = Array.isArray(s.neighbourhoodFilter) ? s.neighbourhoodFilter.slice() : [];
    if (nextNbs.length === 0 && rawCode > 0) {
      const nbParam = String(parsed?.params?.multiNeighborhood || parsed?.params?.neighborhood || '').trim();
      if (nbParam) {
        const nbIds = nbParam.split(/,|%2C/i).map((x) => Number(x.trim())).filter((n) => n > 0);
        const richNbs = rankerState.locationsCities?.[String(rawCode)]?.neighborhoods || {};
        nextNbs = nbIds.map((id) => richNbs[String(id)]?.name).filter(Boolean);
      }
    }

    if (inferredCity) {
      rankerState.searchSource = 'picker';
      rankerState.searchCity = inferredCity;
      if (rawCode > 0) rankerState.searchCityCode = rawCode;
      rankerState.searchNeighbourhoods = nextNbs;
      rankerState.viewScope = 'active';
      if (getEl('dr-search-source')) getEl('dr-search-source').value = 'picker';
      if (getEl('dr-search-city')) getEl('dr-search-city').value = inferredCity;
      if (getEl('dr-city')) getEl('dr-city').value = inferredCity;
      if (getEl('dr-neighbourhood')) getEl('dr-neighbourhood').value = nextNbs[0] || '';
      syncCityBenchmarkFor(inferredCity, { allowAutoFetch: true });
      await loadNeighbourhoodsForCity(inferredCity);
      renderNeighbourhoodPicker();
      updateYad2SearchHref();
      rescoreAndRender();
      emitMetaChanged();
      if (typeof deps.onSubStateChanged === 'function') deps.onSubStateChanged();
    } else if (s.url) {
      rankerState.lastCapturedSearchUrl = s.url;
      rankerState.searchSource = 'last_captured';
      if (getEl('dr-search-source')) getEl('dr-search-source').value = 'last_captured';
      renderNeighbourhoodPicker();
      updateYad2SearchHref();
      emitMetaChanged();
    }
  }

  async function persistYad2Config(patch = {}) {
    if (patch.config) {
      rankerState.collectorConfig = { ...rankerState.collectorConfig, ...patch.config };
    }
    if (Array.isArray(patch.savedSearches)) {
      rankerState.savedSearches = patch.savedSearches;
    }
    if (typeof deps.onSaveYad2Config === 'function') {
      const saved = await deps.onSaveYad2Config(patch);
      if (saved?.config) rankerState.collectorConfig = saved.config;
      if (Array.isArray(saved?.savedSearches)) rankerState.savedSearches = saved.savedSearches;
    }
    renderSavedSearches();
    syncCollectorSettingsInputs();
  }

  let savedSearchIdSeq = 0;
  function nextSavedSearchId() {
    savedSearchIdSeq += 1;
    return `srch_${Date.now().toString(36)}_${savedSearchIdSeq.toString(36)}`;
  }

  async function addCurrentSearchToSaved() {
    const target = getActiveSearchTarget();
    const url = target.url;
    if (!url) return;
    const label = target.label;
    const keyOf = (u, f) => (yad2Parser?.normalizeSearchKey ? yad2Parser.normalizeSearchKey(u) : u) + '|' + (f || []).join(',');
    const key = keyOf(url, target.neighbourhoodFilter);
    const next = (rankerState.savedSearches || []).filter((s) => keyOf(s.url, s.neighbourhoodFilter) !== key);
    next.unshift({
      id: nextSavedSearchId(),
      label,
      url,
      neighbourhoodFilter: target.neighbourhoodFilter,
      cityCode: target.cityCode,
      cityName: target.cityName,
      enabled: true,
      addedAt: new Date().toISOString()
    });
    try {
      await persistYad2Config({ savedSearches: next });
      showToast('החיפוש נשמר לרשימת הסריקה');
    } catch (err) {
      setStatus('error', `שגיאה בשמירת חיפוש: ${escHtml(err?.message || String(err))}`);
    }
  }

  async function addCustomSearchUrl() {
    const inp = getEl('dr-custom-search-url');
    const raw = inp?.value?.trim() || '';
    if (!raw) {
      setStatus('warn', 'הזן כתובת חיפוש של yad2.co.il.');
      return;
    }
    const key = yad2Parser?.normalizeSearchKey ? yad2Parser.normalizeSearchKey(raw) : raw;
    const next = (rankerState.savedSearches || []).filter((s) => {
      const sKey = yad2Parser?.normalizeSearchKey ? yad2Parser.normalizeSearchKey(s.url) : s.url;
      return sKey !== key;
    });
    const parsedCustom = yad2Parser?.parseSearchUrlParams ? yad2Parser.parseSearchUrlParams(raw) : null;
    let customCityCode = Number(parsedCustom?.params?.multiCity || parsedCustom?.params?.city) || 0;
    if (!customCityCode) {
      const firstNbId = String(parsedCustom?.params?.multiNeighborhood || parsedCustom?.params?.neighborhood || '')
        .split(/,|%2C/i)
        .map((x) => Number(x.trim()))
        .find((n) => n > 0);
      if (firstNbId) customCityCode = resolveCityCodeByNeighborhoodId(firstNbId);
    }
    const customCityName = resolveCityNameByCode(customCityCode);
    next.push({
      id: nextSavedSearchId(),
      label: customCityName ? `${customCityName} (קישור מותאם)` : `קישור מותאם #${next.length + 1}`,
      url: raw,
      cityCode: customCityCode || undefined,
      cityName: customCityName || undefined,
      enabled: true,
      addedAt: new Date().toISOString()
    });
    try {
      await persistYad2Config({ savedSearches: next });
      if (inp) inp.value = '';
      showToast('כתובת החיפוש נוספה');
    } catch (err) {
      setStatus('error', `שגיאה בהוספת קישור: ${escHtml(err?.message || String(err))}`);
    }
  }

  async function toggleSavedSearch(searchId) {
    if (!searchId) return;
    const next = (rankerState.savedSearches || []).map((s) => (
      s.id === searchId ? { ...s, enabled: s.enabled === false } : s
    ));
    try {
      await persistYad2Config({ savedSearches: next });
    } catch (err) {
      setStatus('error', `שגיאה בעדכון חיפוש: ${escHtml(err?.message || String(err))}`);
    }
  }

  async function removeSavedSearch(searchId) {
    if (!searchId) return;
    const next = (rankerState.savedSearches || []).filter((s) => s.id !== searchId);
    try {
      await persistYad2Config({ savedSearches: next });
    } catch (err) {
      setStatus('error', `שגיאה בהסרת חיפוש: ${escHtml(err?.message || String(err))}`);
    }
  }

  async function saveCollectorSettings() {
    const minSec = Math.max(1, Number(getEl('dr-col-min-delay')?.value) || 8);
    const maxSec = Math.max(minSec, Number(getEl('dr-col-max-delay')?.value) || 20);
    const rawThreshold = Number(getEl('dr-col-threshold-price')?.value);
    const skipPctEl = getEl('dr-col-skip-overpriced');
    const rawSkipPct = skipPctEl ? Number(skipPctEl.value) : 115;
    const pass2SkipOverpricedRatio = Number.isFinite(rawSkipPct)
      ? (rawSkipPct <= 0 ? 0 : Math.round(Math.max(80, Math.min(200, rawSkipPct))) / 100)
      : 1.15;
    const smallSweepEl = getEl('dr-col-small-sweep-pages');
    const staleDaysEl = getEl('dr-col-watchlist-stale-days');
    const wlMaxEl = getEl('dr-col-watchlist-max');
    const wlEnabledEl = getEl('dr-col-watchlist-enabled');

    const nextConfig = {
      headless: getEl('dr-col-headless')?.checked !== false,
      stopAtThresholdPrice: Boolean(getEl('dr-col-stop-threshold')?.checked),
      thresholdPrice: Number.isFinite(rawThreshold) && rawThreshold > 0 ? Math.round(rawThreshold) : 0,
      smallSearchFullSweepMaxPages: smallSweepEl ? Math.max(1, Math.min(30, Number(smallSweepEl.value) || 6)) : (rankerState.collectorConfig.smallSearchFullSweepMaxPages ?? 6),
      pass2SkipOverpricedRatio,
      watchlistRefreshEnabled: wlEnabledEl ? wlEnabledEl.checked : (rankerState.collectorConfig.watchlistRefreshEnabled !== false),
      watchlistStaleDays: staleDaysEl ? Math.max(1, Math.min(30, Number(staleDaysEl.value) || 4)) : (rankerState.collectorConfig.watchlistStaleDays ?? 4),
      watchlistMaxPerRun: wlMaxEl ? Math.max(0, Math.min(100, Number(wlMaxEl.value) ?? 15)) : (rankerState.collectorConfig.watchlistMaxPerRun ?? 15),
      minDelayMs: Math.round(minSec * 1000),
      maxDelayMs: Math.round(maxSec * 1000),
      maxSearchPagesPerRun: Math.max(1, Number(getEl('dr-col-run-search-cap')?.value) || 30),
      maxAdPagesPerRun: Math.max(0, Number(getEl('dr-col-run-ad-cap')?.value) ?? 60),
      maxSearchPagesPerDay: Math.max(1, Number(getEl('dr-col-day-search-cap')?.value) || 30),
      maxAdPagesPerDay: Math.max(0, Number(getEl('dr-col-day-ad-cap')?.value) ?? 60),
      includePass2: getEl('dr-col-enable-pass2')?.checked !== false
    };
    try {
      await persistYad2Config({ config: nextConfig });
      renderSearchProgress();
      showToast('הגדרות הסורק נשמרו');
    } catch (err) {
      setStatus('error', `שגיאה בשמירת הגדרות סורק: ${escHtml(err?.message || String(err))}`);
    }
  }

  function setCollectUiBusy(busy) {
    rankerState.isCollecting = Boolean(busy);
    const startBtn = getEl('dr-btn-collect-yad2');
    const wlBtn = getEl('dr-btn-refresh-watchlist');
    const stopBtn = getEl('dr-btn-stop-collect');
    setButtonBusy(startBtn, Boolean(busy), 'סורק יד2 פעיל...', 'הפעל סורק יד2');
    if (wlBtn) {
      wlBtn.disabled = Boolean(busy);
      wlBtn.classList.toggle('opacity-45', Boolean(busy));
    }
    if (stopBtn) {
      stopBtn.classList.toggle('hidden', !busy);
    }
    renderAreaHint();
    updateCollectorBadge();
  }

  function mergeServerListingsIntoState(serverListings, serverSearchMeta) {
    if (Array.isArray(serverListings)) {
      const localById = new Map(rankerState.listings.map((item) => [item.canonicalId, item]));
      rankerState.listings = serverListings.map((srvItem) => {
        const localItem = localById.get(srvItem.canonicalId);
        if (!localItem) return srvItem;
        return {
          ...localItem,
          ...srvItem,
          gov: srvItem.gov || localItem.gov,
          llm: srvItem.llm || localItem.llm
        };
      });
    }
    if (serverSearchMeta && typeof serverSearchMeta === 'object') {
      mergeSearchMetaPatch(serverSearchMeta);
    }
    rescoreAndRender();
    renderSearchProgress();
    updateCollectorBadge();
  }

  function buildCollectStreamHandlers(startClearSeq) {
    return {
      onStarted: (started) => {
        rankerState.activeCollectJobId = started?.jobId || null;
        const isHeadless = rankerState.collectorConfig?.headless !== false;
        setStatus(
          'loading',
          isHeadless
            ? `מריץ סורק יד2 ברקע (Headless) ל-${started?.searchUrlsCount || 1} חיפושים (המתנה 8–20 שנ׳ בין דפים)...`
            : `פותח Chrome גלוי לסריקה של ${started?.searchUrlsCount || 1} חיפושים (המתנה 8–20 שנ׳ בין דפים)...`,
          { stageBadge: 'סורק יד2' }
        );
      },
      onProgress: (ev) => {
        if (rankerState.clearSeq !== startClearSeq) return;
        if (ev?.dailyQuota) rankerState.dailyQuota = ev.dailyQuota;
        updateCollectorBadge();
        if (ev?.phase === 'launching_browser') {
          setStatus('loading', ev.headless === false
            ? 'פותח חלון Chrome גלוי ומכין טעינת חיפוש ראשון...'
            : 'מפעיל דפדפן Chrome ברקע (Headless) וטוען חיפוש ראשון מיד2...',
            { stageBadge: 'הפעלת דפדפן' }
          );
        } else if (ev?.phase === 'pacing') {
          const sec = Math.max(1, Math.round((Number(ev.waitMs) || 0) / 1000));
          setStatus(
            'loading',
            `המתנה טבעית בין ניווטים (${sec} שנ׳) לפני ${ev.nextPhase === 'pass2' ? 'פתיחת מודעה' : 'עמוד חיפוש'}...`,
            { stageBadge: 'קצב אנושי', countdownMs: Number(ev.waitMs) || (sec * 1000) }
          );
        } else if (ev?.phase === 'resolving_locations') {
          const stepMsg = ev?.step === 'llm_reconcile'
            ? `משדך ומאמת שמות שכונות עבור ${escHtml(ev.cityName || 'העיר')} באמצעות LLM (חד-פעמי)...`
            : `שולף את מזהי השכונות של ${escHtml(ev.cityName || 'העיר')} מיד2 ושומר ב-config/yad2-locations.json...`;
          setStatus('loading', stepMsg, { stageBadge: 'מיפוי שכונות' });
        } else if (ev?.phase === 'pass1') {
          setStatus(
            'loading',
            `Pass 1 · חיפוש ${ev.searchIndex || 1}/${ev.searchTotal || 1} · עמוד ${ev.page || 1} (נסרקו ${ev.searchPagesVisited || 0} עמ׳)...`,
            { stageBadge: 'Pass 1 · חיפוש' }
          );
        } else if (ev?.phase === 'pass2') {
          const adIdx = ev.adIndex || 1;
          const adTot = ev.adTotal || 1;
          const pct = adTot > 0 ? Math.min(98, Math.max(10, Math.round((adIdx / adTot) * 100))) : null;
          const reasonLabel = ev.reason === 'price_changed'
            ? 'מחיר השתנה'
            : (ev.reason === 'backfill_missing_pass2' ? 'השלמת Pass 2' : 'חדשה');
          setStatus(
            'loading',
            `Pass 2 · שולף תיאור מלא למודעה ${adIdx}/${adTot} (${reasonLabel})...`,
            { stageBadge: 'Pass 2 · מודעה', pct }
          );
        } else if (ev?.phase === 'watchlist') {
          const wlIdx = ev.watchlistIndex || 1;
          const wlTot = ev.watchlistTotal || 1;
          const pct = wlTot > 0 ? Math.min(98, Math.max(10, Math.round((wlIdx / wlTot) * 100))) : null;
          setStatus(
            'loading',
            `Pass 3 · רענון מעקב מובילות ${wlIdx}/${wlTot}...`,
            { stageBadge: 'Pass 3 · מעקב', pct }
          );
        }
      },
      onPageCaptured: (ev) => {
        if (rankerState.clearSeq !== startClearSeq) return;
        if (ev?.dailyQuota) rankerState.dailyQuota = ev.dailyQuota;
        mergeServerListingsIntoState(ev?.listings, ev?.searchMeta);
        if (ev?.phase === 'pass1') {
          setStatus('loading', `Pass 1 · עמוד ${ev.page || 1}: נקלטו ${ev.count || 0} מודעות (+${ev.addedCount || 0} חדשות · בתור Pass 2: ${ev.pass2Queued || 0} · דולגו שמורות: ${ev.pass2SkippedStored || 0}).`);
        } else if (ev?.phase === 'pass2') {
          if (ev?.delisted) {
            setStatus('loading', `Pass 2 · מודעה הוסרה מיד2 וסומנה כלא פעילה (${ev.delistedDetected || 1} הוסרו).`);
          } else {
            setStatus('loading', `Pass 2 · נשמרה מודעה (${ev.hasDescription ? 'כולל תיאור מלא' : 'ללא תיאור'}) · נאספו ${ev.descriptionsCaptured || 0} תיאורים.`);
          }
        } else if (ev?.phase === 'watchlist') {
          if (ev?.delisted) {
            setStatus('loading', `רענון מעקב · מודעה הוסרה מיד2 (${ev.delistedDetected || 1} הוסרו · נבדקו ${ev.watchlistChecked || 0}).`);
          } else {
            setStatus('loading', `רענון מעקב · עודכנה מודעה מובילה (נבדקו ${ev.watchlistChecked || 0}).`);
          }
        }
      },
      onPaused: (ev) => {
        if (rankerState.clearSeq !== startClearSeq) return;
        if (ev?.jobId && !rankerState.activeCollectJobId) {
          rankerState.activeCollectJobId = ev.jobId;
        }
        if (ev?.dailyQuota) rankerState.dailyQuota = ev.dailyQuota;
        const pInfo = ev?.pauseInfo || { reasonHe: 'נדרש אימות ידני.' };
        renderHumanGate(pInfo);
        setStatus(
          'warn',
          `הסורק עצר וממתין להתערבות ידנית: ${escHtml(pInfo.reasonHe || 'פתור בתצוגת האימות ולחץ בדוק והמשך.')}`
        );
      },
      onResumed: (ev) => {
        if (rankerState.clearSeq !== startClearSeq) return;
        renderHumanGate(null);
        setStatus('loading', ev?.action === 'skip_page' ? 'דולג על העמוד — ממשיך בסריקה...' : 'העמוד אומת בהצלחה — ממשיך בסריקה...');
      },
      onLocationsResolved: (ev) => {
        if (rankerState.clearSeq !== startClearSeq) return;
        if (ev?.locations) {
          applyLocationsSnapshot(ev.locations);
        } else {
          void refreshNeighbourhoodCatalog();
        }
        if (ev?.cityName === rankerState.searchCity) {
          void loadNeighbourhoodsForCity(rankerState.searchCity);
        }
        if (ev?.alreadySynced) return;
        const gitNote = ev?.gitCommitted ? ' ונשמר ב-Git' : '';
        const llmNote = Number(ev?.llmMatchedCount) > 0 ? ` · ${ev.llmMatchedCount} התאמות LLM` : '';
        setStatus(
          'info',
          `מיפוי שכונות הושלם (${escHtml(ev?.cityName || '')}): +${ev?.learnedCount || 0} מזהים חדשים${llmNote}${gitNote}.`
        );
      },
      onCancelled: () => {
        renderHumanGate(null);
        setStatus('warn', 'סריקת יד2 הופסקה לבקשתך (מודעות שנאספו עד כה נשמרו ב-SQLite).');
      }
    };
  }

  function finishCollectionRun(res, startClearSeq) {
    if (rankerState.clearSeq !== startClearSeq) return res;
    if (res?.dailyQuota) rankerState.dailyQuota = res.dailyQuota;
    if (res?.locations) applyLocationsSnapshot(res.locations);
    renderHumanGate(null);
    mergeServerListingsIntoState(res?.listings, res?.searchMeta);

    if (res?.scorecard) {
      recordScorecardInLogger(res.scorecard);
    }

    if (res?.cancelled) {
      setStatus('warn', 'סריקת יד2 הופסקה לבקשתך (נתונים שנאספו נשמרו).');
    } else if (res?.jobType === 'watchlist_refresh') {
      const sc = res?.scorecard || {};
      const checked = sc.watchlistChecked ?? res?.watchlistChecked ?? 0;
      const delisted = sc.delistedDetected ?? res?.delistedDetected ?? 0;
      setStatus(
        'info',
        checked === 0
          ? 'לא נמצאו מועמדות מובילות לאימות חוזר באזור המוצג (כולן עדכניות).'
          : `רענון מעקב הושלם: נבדקו ${checked} מועמדות · ${delisted} הוסרו מיד2.`
      );
      if (rankerState.listings.length > 0) {
        scheduleAutoVerify();
      }
    } else {
      const sc = res?.scorecard || {};
      const capLabelMap = {
        run_search_cap: 'נעצר בתקרת עמודי חיפוש לריצה',
        daily_search_cap: 'נעצר בתקרת עמודי חיפוש יומית',
        run_ad_cap: 'נעצר בתקרת עמודי מודעות לריצה',
        daily_ad_cap: 'נעצר בתקרת עמודי מודעות יומית'
      };
      const capNote = res?.cappedBy ? ` · ${capLabelMap[res.cappedBy] || res.cappedBy}` : '';
      const stoppedReason = res?.stoppedReason || sc?.stoppedReason || null;
      const stoppedNote = stoppedReason === 'seen_watermark'
        ? ' · נעצר בקו המים (Watermark)'
        : (stoppedReason === 'price_threshold'
          ? ` · נעצר אוטומטית במחיר הסף${sc.thresholdPrice ? ` (${fmtM(sc.thresholdPrice)})` : ''}`
          : '');
      const skippedOverpriced = sc.pass2SkippedOverpriced ?? res?.pass2SkippedOverpriced ?? 0;
      const overpricedNote = skippedOverpriced > 0 ? ` · דולגו ${skippedOverpriced} יקרות` : '';
      const wlChecked = sc.watchlistChecked ?? res?.watchlistChecked ?? 0;
      const wlNote = wlChecked > 0 ? ` · רענון מעקב: ${wlChecked}` : '';
      const delisted = sc.delistedDetected ?? res?.delistedDetected ?? 0;
      const delistedNote = delisted > 0 ? ` · הוסרו מיד2: ${delisted}` : '';
      setStatus(
        res?.cappedBy ? 'warn' : 'info',
        `סריקת יד2 הושלמה: ${sc.searchPagesVisited ?? 0} עמ׳ חיפוש · ${sc.adPagesVisited ?? 0} מודעות Pass 2 (${sc.descriptionsCaptured ?? 0} תיאורים) · דולגו ${sc.cacheHits ?? 0} שמורות${overpricedNote}${wlNote}${delistedNote}${stoppedNote}${capNote}.`
      );
      if (rankerState.listings.length > 0) {
        scheduleAutoVerify();
        scheduleAutoLlm();
      }
    }
    return res;
  }

  async function startYad2Collection(options = {}) {
    if (rankerState.isCollecting) return null;
    if (typeof deps.onStartYad2Collect !== 'function') {
      setStatus('warn', 'סורק Chrome המובנה זמין רק כשהאפליקציה רצה דרך השרת המקומי (npm start).');
      return null;
    }

    const enabledSearches = (rankerState.savedSearches || []).filter((s) => s && s.enabled !== false && s.url);
    const hasExplicitUrls = Array.isArray(options.searchUrls) && options.searchUrls.length > 0;
    const searchTargets = hasExplicitUrls
      ? options.searchUrls.map((u) => ({ url: u, neighbourhoodFilter: [], cityCode: rankerState.searchCityCode, cityName: rankerState.searchCity }))
      : (enabledSearches.length > 0
        ? enabledSearches.map((s) => ({
          url: s.url,
          neighbourhoodFilter: s.neighbourhoodFilter || [],
          cityCode: s.cityCode || rankerState.searchCityCode,
          cityName: s.cityName || rankerState.searchCity
        }))
        : [getActiveSearchTarget()]);
    const searchUrls = searchTargets.map((t) => t.url);

    const startClearSeq = rankerState.clearSeq;
    setCollectUiBusy(true);
    renderHumanGate(null);
    setStatus('loading', `מאתחל סורק יד2 (${searchUrls.length} חיפושים)...`, {
      stageBadge: 'סורק יד2',
      subHtml: 'שולח פקודה לשרת המקומי ומפעיל פרופיל Chrome שמור',
      resetClock: true
    });

    try {
      const effectiveThresholdPrice = resolveEffectiveThresholdPrice();
      const handlers = buildCollectStreamHandlers(startClearSeq);
      const res = await deps.onStartYad2Collect({
        searchUrls,
        searchTargets,
        config: {
          ...rankerState.collectorConfig,
          thresholdPrice: effectiveThresholdPrice
        },
        ...handlers
      });
      return finishCollectionRun(res, startClearSeq);
    } catch (err) {
      renderHumanGate(null);
      setStatus('error', `שגיאה בהפעלת סורק יד2: ${escHtml(err?.message || String(err))}`);
      return null;
    } finally {
      rankerState.activeCollectJobId = null;
      setCollectUiBusy(false);
      void refreshNeighbourhoodCatalog();
    }
  }

  async function refreshWatchlist(options = {}) {
    if (rankerState.isCollecting) return null;
    if (typeof deps.onRefreshYad2Watchlist !== 'function') {
      setStatus('warn', 'רענון מעקב מובילות זמין רק כשהאפליקציה רצה דרך השרת המקומי (npm start).');
      return null;
    }

    const scopeSpec = options.scopeSpec || getScopeSpec();
    const startClearSeq = rankerState.clearSeq;
    setCollectUiBusy(true);
    renderHumanGate(null);
    setStatus('loading', `בודק מועמדות מובילות ובמעקב באזור "${escHtml(scopeSpec.label || '')}"...`, {
      stageBadge: 'Pass 3 · מעקב',
      resetClock: true
    });

    try {
      const handlers = buildCollectStreamHandlers(startClearSeq);
      const res = await deps.onRefreshYad2Watchlist({
        scopeSpec,
        forceAllFresh: Boolean(options.forceAllFresh),
        config: rankerState.collectorConfig,
        ...handlers
      });
      return finishCollectionRun(res, startClearSeq);
    } catch (err) {
      renderHumanGate(null);
      setStatus('error', `שגיאה ברענון מעקב: ${escHtml(err?.message || String(err))}`);
      return null;
    } finally {
      rankerState.activeCollectJobId = null;
      setCollectUiBusy(false);
    }
  }

  async function toggleListingStar(canonicalId) {
    if (!canonicalId) return null;
    const target = rankerState.listings.find((l) => l && l.canonicalId === canonicalId);
    if (!target) return null;
    const prevStarred = Boolean(target.starred);
    const nextStarred = !prevStarred;
    target.starred = nextStarred;
    rescoreAndRender();

    if (typeof deps.onToggleListingStar !== 'function') {
      return target;
    }
    try {
      const res = await deps.onToggleListingStar(canonicalId, nextStarred);
      if (res?.listing) {
        rankerState.listings = rankerState.listings.map((item) => (
          item.canonicalId === canonicalId ? { ...item, ...res.listing } : item
        ));
        rescoreAndRender();
      }
      return res?.listing || target;
    } catch (err) {
      target.starred = prevStarred;
      rescoreAndRender();
      setStatus('error', `שגיאה בעדכון מעקב מודעה: ${escHtml(err?.message || String(err))}`);
      return null;
    }
  }

  // ---- Manual / Broker Single-Ad Intake Controller ----
  const intakeState = {
    isOpen: false,
    step: 1,
    editingCanonicalId: '',
    provider: '',
    busy: false
  };

  function setIntakeFeedback(tone, htmlMsg) {
    const box = getEl('dr-intake-feedback');
    if (!box) return;
    if (!htmlMsg) {
      box.classList.add('hidden');
      box.innerHTML = '';
      return;
    }
    const clsMap = {
      info: 'bg-indigo-500/10 border-indigo-500/40 text-indigo-200',
      warn: 'bg-amber-500/10 border-amber-500/40 text-amber-200',
      error: 'bg-rose-500/10 border-rose-500/40 text-rose-200',
      success: 'bg-emerald-500/10 border-emerald-500/40 text-emerald-200'
    };
    box.className = `rounded-lg px-3 py-2 text-[11.5px] border leading-snug ${clsMap[tone] || clsMap.info}`;
    box.innerHTML = htmlMsg;
  }

  function setIntakeStep(step) {
    intakeState.step = step === 2 ? 2 : 1;
    getEl('dr-intake-step-1')?.classList.toggle('hidden', intakeState.step !== 1);
    getEl('dr-intake-step-2')?.classList.toggle('hidden', intakeState.step !== 2);
    const badge = getEl('dr-intake-step-badge');
    if (badge) {
      badge.textContent = intakeState.editingCanonicalId
        ? 'עריכת מודעה ידנית · עדכון פרטים ואימות מחדש'
        : (intakeState.step === 2
          ? 'שלב 2 מתוך 2 · אימות ועריכה בעיניים לפני GIS'
          : 'שלב 1 מתוך 2 · הזנת טקסט או קישור');
    }
    const backBtn = getEl('dr-btn-intake-back');
    if (backBtn) {
      backBtn.classList.toggle('hidden', Boolean(intakeState.editingCanonicalId));
    }
  }

  function readIntakeDraftFromForm() {
    const val = (id) => String(getEl(id)?.value ?? '').trim();
    const rawFlags = val('dr-intake-red-flags');
    const redFlags = rawFlags
      ? rawFlags.split(',').map((s) => s.trim()).filter(Boolean)
      : [];
    const extraSqmVal = val('dr-intake-extra-sqm');
    const floorVal = val('dr-intake-floor');
    const rentVal = val('dr-intake-rent');
    return normalizeManualIntakeDraft({
      canonicalId: intakeState.editingCanonicalId || '',
      url: val('dr-intake-edit-url') || val('dr-intake-url'),
      city: val('dr-intake-city'),
      street: val('dr-intake-street'),
      houseNumber: val('dr-intake-house-number'),
      neighbourhood: val('dr-intake-neighbourhood'),
      price: val('dr-intake-price'),
      sqm: val('dr-intake-sqm'),
      rooms: val('dr-intake-rooms'),
      floor: floorVal !== '' ? Number(floorVal) : null,
      monthlyRentEstimate: rentVal !== '' ? Number(rentVal) : null,
      sourceLabel: val('dr-intake-source-label'),
      description: val('dr-intake-description'),
      starred: Boolean(getEl('dr-intake-starred')?.checked ?? true),
      llm: {
        pb_stage_claimed: val('dr-intake-pb-stage') || 'none',
        claimed_extra_sqm: extraSqmVal !== '' ? Number(extraSqmVal) : null,
        claimed_developer: val('dr-intake-developer') || null,
        condition: val('dr-intake-condition') || 'unknown',
        red_flags: redFlags,
        summary_he: val('dr-intake-summary'),
        provider: intakeState.provider || 'manual-intake'
      }
    });
  }

  function updateIntakeLivePreview(explicitDuplicates = null) {
    const draft = readIntakeDraftFromForm();
    const ppsqm = draft.price > 0 && draft.sqm > 0 ? Math.round(draft.price / draft.sqm) : 0;

    const previewEl = getEl('dr-intake-live-preview');
    if (previewEl) {
      const ppsqmTxt = ppsqm > 0
        ? `<span class="text-white font-semibold">${fmtILS(ppsqm)}/מ"ר</span>`
        : '<span class="text-slate-500">מחיר/מ"ר: —</span>';
      const addrPill = draft.hasExactAddress
        ? '<span class="text-emerald-300 font-semibold">כתובת מדויקת — מוכן לשליפת גוש/חלקה ו-GIS</span>'
        : '<span class="text-amber-300 font-semibold">חסר מספר בית — אימות GIS מוגבל לרמת שכונה</span>';
      previewEl.innerHTML = `<span>${ppsqmTxt}</span><span>${addrPill}</span>`;
    }

    const houseEl = getEl('dr-intake-house-number');
    if (houseEl) {
      houseEl.classList.toggle('border-amber-500/70', Boolean(draft.street && !draft.houseNumber));
    }

    const missingEl = getEl('dr-intake-missing-banner');
    if (missingEl) {
      const missingLabels = {
        city: 'עיר',
        street: 'רחוב',
        houseNumber: 'מספר בית (נדרש ל-GIS)',
        price: 'מחיר',
        sqm: 'שטח (מ"ר)',
        rooms: 'חדרים'
      };
      const names = (draft.missingFields || []).map((k) => missingLabels[k] || k);
      if (names.length > 0) {
        missingEl.classList.remove('hidden');
        missingEl.innerHTML = `<strong class="text-amber-300">שדות להשלמה בעיניים:</strong> ${escHtml(names.join(' · '))}${!draft.houseNumber && draft.street ? '<div class="mt-0.5 text-amber-200/85">מתווכים לעיתים מסתירים מספר בית — אם ידוע לך המספר, הזן אותו כדי לבדוק גוש/חלקה ופוליגון GIS מדויק.</div>' : ''}`;
      } else {
        missingEl.classList.add('hidden');
        missingEl.innerHTML = '';
      }
    }

    const dupEl = getEl('dr-intake-duplicates-banner');
    if (dupEl) {
      const dups = Array.isArray(explicitDuplicates)
        ? explicitDuplicates
        : findPotentialDuplicates(draft, rankerState.listings);
      if (dups.length > 0) {
        const itemsHtml = dups.map((d) => {
          const diffTxt = typeof d.priceDiffIls === 'number' && d.priceDiffIls !== 0
            ? (d.priceDiffIls > 0
              ? ` <span class="text-rose-300">(יקר ב-${fmtILS(d.priceDiffIls)})</span>`
              : ` <span class="text-emerald-300">(זול ב-${fmtILS(Math.abs(d.priceDiffIls))})</span>`)
            : '';
          return `<div>${escHtml(d.displayAddress || d.canonicalId)} · ${escHtml(d.sourceLabel || 'יד2')} · ${fmtILS(d.price)}${diffTxt}</div>`;
        }).join('');
        dupEl.classList.remove('hidden');
        dupEl.innerHTML = `<strong class="text-indigo-300">נמצאה כתובת דומה קיימת בטבלה (אפשר להשוות או לשמור בכל זאת):</strong><div class="mt-1 space-y-0.5 tnum">${itemsHtml}</div>`;
      } else {
        dupEl.classList.add('hidden');
        dupEl.innerHTML = '';
      }
    }
  }

  function populateIntakeStep2Form(draft, { provider = '', duplicates = null } = {}) {
    const d = normalizeManualIntakeDraft(draft);
    intakeState.provider = provider || draft?.llm?.provider || '';
    const setVal = (id, v) => {
      const el = getEl(id);
      if (el) el.value = v === null || v === undefined ? '' : String(v);
    };
    setVal('dr-intake-city', d.city || rankerState.searchCity || '');
    setVal('dr-intake-street', d.street || '');
    setVal('dr-intake-house-number', d.houseNumber || '');
    setVal('dr-intake-neighbourhood', d.neighbourhood || '');
    setVal('dr-intake-price', d.price > 0 ? d.price : '');
    setVal('dr-intake-sqm', d.sqm > 0 ? d.sqm : '');
    setVal('dr-intake-rooms', d.rooms > 0 ? d.rooms : '');
    setVal('dr-intake-floor', d.floor !== null && d.floor !== undefined ? d.floor : '');
    setVal('dr-intake-rent', d.monthlyRentEstimate || '');
    setVal('dr-intake-source-label', d.sourceLabel || 'מתווך / ידני');
    setVal('dr-intake-edit-url', d.url || '');
    setVal('dr-intake-description', d.description || '');

    /** @type {any} */
    const llm = d.llm || {};
    setVal('dr-intake-pb-stage', llm.pb_stage_claimed || 'none');
    setVal('dr-intake-extra-sqm', llm.claimed_extra_sqm || '');
    setVal('dr-intake-developer', llm.claimed_developer || '');
    setVal('dr-intake-condition', llm.condition || 'unknown');
    setVal('dr-intake-red-flags', Array.isArray(llm.red_flags) ? llm.red_flags.join(', ') : '');
    setVal('dr-intake-summary', llm.summary_he || '');

    const starEl = getEl('dr-intake-starred');
    if (starEl) starEl.checked = d.starred !== false;

    const provEl = getEl('dr-intake-provider-pill');
    if (provEl) {
      const mapLbl = {
        'gemini-api': 'חולץ ע"י Gemini API',
        'agy-cli': 'חולץ ע"י agy CLI',
        'heuristic-fallback': 'חילוץ מקומי בסיסי',
        'dry-run': 'חילוץ מקומי',
        'manual-direct': 'הזנה ידנית'
      };
      provEl.textContent = mapLbl[intakeState.provider] || (intakeState.provider ? `מקור חילוץ: ${intakeState.provider}` : '');
    }

    setIntakeStep(2);
    updateIntakeLivePreview(duplicates);
  }

  function openManualIntakeModal(editCanonicalId = '') {
    const modal = getEl('dr-intake-modal');
    if (!modal) return;
    intakeState.isOpen = true;
    intakeState.editingCanonicalId = String(editCanonicalId || '').trim();
    intakeState.provider = '';
    setIntakeFeedback('', '');

    const titleEl = getEl('dr-intake-modal-title');
    if (intakeState.editingCanonicalId) {
      const existing = rankerState.listings.find((l) => l && l.canonicalId === intakeState.editingCanonicalId);
      if (existing) {
        if (titleEl) titleEl.textContent = 'עריכת מודעה ידנית / מתווך';
        populateIntakeStep2Form({
          canonicalId: existing.canonicalId,
          url: existing.url,
          city: existing.city,
          street: existing.street,
          houseNumber: existing.houseNumber,
          neighbourhood: existing.neighbourhood,
          price: existing.price,
          sqm: existing.sqm,
          rooms: existing.rooms,
          floor: existing.floor,
          monthlyRentEstimate: existing.monthlyRentEstimate,
          sourceLabel: existing.sourceLabel || 'מתווך / ידני',
          description: existing.description,
          starred: existing.starred,
          llm: existing.llm
        }, { provider: existing.llm?.provider || 'manual-direct' });
        modal.classList.remove('hidden');
        return;
      }
      intakeState.editingCanonicalId = '';
    }

    if (titleEl) titleEl.textContent = 'קליטת מודעה ידנית / מתווך';
    const urlEl = getEl('dr-intake-url');
    const txtEl = getEl('dr-intake-text');
    if (urlEl) urlEl.value = '';
    if (txtEl) txtEl.value = '';
    setIntakeStep(1);
    modal.classList.remove('hidden');
    if (txtEl && typeof txtEl.focus === 'function') txtEl.focus();
  }

  function closeManualIntakeModal() {
    intakeState.isOpen = false;
    intakeState.editingCanonicalId = '';
    getEl('dr-intake-modal')?.classList.add('hidden');
  }

  function goBackManualIntakeStep1() {
    setIntakeFeedback('', '');
    setIntakeStep(1);
  }

  function openManualIntakeDirectForm() {
    const url = String(getEl('dr-intake-url')?.value || '').trim();
    const rawText = String(getEl('dr-intake-text')?.value || '').trim();
    const draft = rawText
      ? dryRunManualExtract(rawText, { url, defaultCity: rankerState.searchCity || 'רמת גן' })
      : normalizeManualIntakeDraft({ city: rankerState.searchCity || 'רמת גן', url, starred: true });
    setIntakeFeedback('', '');
    populateIntakeStep2Form(draft, { provider: 'manual-direct' });
  }

  async function fetchManualIntakeUrl() {
    if (intakeState.busy) return null;
    const url = String(getEl('dr-intake-url')?.value || '').trim();
    if (!url) {
      setIntakeFeedback('warn', 'נא להדביק קישור (URL) בשדה העליון לפני השליפה.');
      return null;
    }
    if (typeof deps.onFetchManualIntakeUrl !== 'function') {
      setIntakeFeedback('warn', 'שליפת קישור זמינה רק דרך השרת המקומי — העתק והדבק את הטקסט בתיבה.');
      return null;
    }

    intakeState.busy = true;
    const btn = getEl('dr-btn-intake-fetch-url');
    setButtonBusy(btn, true, 'שולף עמוד...');
    setIntakeFeedback('info', 'שולף ומנקה את טקסט העמוד מהקישור...');

    try {
      const res = await deps.onFetchManualIntakeUrl(url);
      if (res?.ok && res.text) {
        const txtEl = getEl('dr-intake-text');
        if (txtEl) {
          const existing = txtEl.value.trim();
          txtEl.value = existing ? `${existing}\n\n${res.text}` : res.text;
        }
        setIntakeFeedback('success', `נשלפו ${Number(res.charCount || res.text.length)} תווים מ-${escHtml(res.sourceLabel || 'האתר')}. ניתן להוסיף הערות וללחוץ "חלץ פרטים לבדיקה".`);
        return res;
      }
      setIntakeFeedback('warn', escHtml(res?.messageHe || 'לא ניתן לשלוף טקסט מהקישור — הדבק את הטקסט ידנית.'));
      return res;
    } catch (err) {
      setIntakeFeedback('warn', escHtml(err?.message || 'לא ניתן לשלוף טקסט מהקישור — הדבק את הטקסט ידנית.'));
      return null;
    } finally {
      intakeState.busy = false;
      setButtonBusy(btn, false);
    }
  }

  async function extractManualIntakeDraft() {
    if (intakeState.busy) return null;
    const url = String(getEl('dr-intake-url')?.value || '').trim();
    const text = String(getEl('dr-intake-text')?.value || '').trim();
    if (!url && !text) {
      setIntakeFeedback('warn', 'נא להדביק הודעת מתווך / טקסט מודעה או קישור תקין.');
      return null;
    }

    intakeState.busy = true;
    const btn = getEl('dr-btn-intake-extract');
    setButtonBusy(btn, true, 'מחלץ פרטים...');
    setIntakeFeedback('info', 'מחלץ שדות דירה, טענות פינוי-בינוי ודגלים אדומים...');

    try {
      let res;
      if (typeof deps.onExtractManualIntake === 'function') {
        res = await deps.onExtractManualIntake({
          text,
          url,
          defaultCity: rankerState.searchCity || 'רמת גן',
          model: getEl('dr-agy-model')?.value || undefined
        });
      } else {
        const draft = dryRunManualExtract(text, { url, defaultCity: rankerState.searchCity || 'רמת גן' });
        res = {
          ok: true,
          provider: 'dry-run',
          draft,
          duplicates: findPotentialDuplicates(draft, rankerState.listings)
        };
      }

      if (res?.ok && res.draft) {
        if (res.warningHe) {
          setIntakeFeedback('warn', escHtml(res.warningHe));
        } else {
          setIntakeFeedback('', '');
        }
        populateIntakeStep2Form(res.draft, {
          provider: res.provider || '',
          duplicates: Array.isArray(res.duplicates) ? res.duplicates : null
        });
        return res;
      }

      setIntakeFeedback('warn', escHtml(res?.error || 'החילוץ נכשל — ניתן למלא ידנית.'));
      return res;
    } catch (err) {
      setIntakeFeedback('warn', escHtml(err?.message || 'החילוץ נכשל — ניתן להדביק טקסט או למלא ידנית.'));
      return null;
    } finally {
      intakeState.busy = false;
      setButtonBusy(btn, false);
    }
  }

  async function commitManualIntakeDraft() {
    if (intakeState.busy) return null;
    const draft = readIntakeDraftFromForm();
    if (!draft.city && !draft.street && !(draft.price > 0)) {
      setIntakeFeedback('error', 'נא למלא לפחות עיר, רחוב או מחיר מבוקש לפני אימות.');
      return null;
    }

    intakeState.busy = true;
    const btn = getEl('dr-btn-intake-commit');
    setButtonBusy(btn, true, 'מאמת GIS ומדרג...');
    setIntakeFeedback('info', 'שומר ומריץ אימות רשות המסים, פוליגון GIS וסביבת השוואה...');

    try {
      let savedId = '';
      let savedListing = null;

      if (typeof deps.onCommitManualIntake === 'function') {
        const res = await deps.onCommitManualIntake({ draft });
        if (!res?.ok) {
          setIntakeFeedback('error', escHtml(res?.error || 'שמירה ואימות נכשלו.'));
          return null;
        }
        savedId = res.canonicalId || res.listing?.canonicalId || '';
        savedListing = res.listing || null;
        if (Array.isArray(res.listings)) {
          rankerState.listings = res.listings;
        } else if (savedListing) {
          const exists = rankerState.listings.some((l) => l.canonicalId === savedId);
          rankerState.listings = exists
            ? rankerState.listings.map((l) => (l.canonicalId === savedId ? savedListing : l))
            : [savedListing, ...rankerState.listings];
        }
      } else {
        const payload = buildListingFromManualDraft(draft);
        const mergeRes = dealRanker.mergeListingSnapshots(rankerState.listings, [payload]);
        rankerState.listings = mergeRes.listings;
        savedId = payload.canonicalId;
        savedListing = rankerState.listings.find((l) => l.canonicalId === savedId) || payload;
      }

      rescoreAndRender();

      // Ensure the newly added/edited manual listing is visible (never hidden by active scope or restrictive filter)
      if (savedId) {
        const visibleInScope = getScopedScored().some((l) => l.canonicalId === savedId);
        if (!visibleInScope) {
          const savedCity = canonicalCityName(savedListing?.city || draft.city || '');
          setViewScope(savedCity ? `city:${savedCity}` : 'all', { skipHistory: true });
        }
        if (rankerState.filter !== 'all' && rankerState.filter !== 'manual' && !(rankerState.filter === 'watchlist' && savedListing?.starred)) {
          setFilter('all', { skipHistory: true });
        }
        rankerState.selectedCanonicalId = savedId;
        renderTable();
      }

      closeManualIntakeModal();
      const scoredSaved = rankerState.scored.find((l) => l.canonicalId === savedId) || savedListing;
      const gStatus = scoredSaved?.gov?.gisStatus;
      const gisHe = gStatus === 'approved'
        ? 'GIS מאושר'
        : (gStatus === 'declared_in_progress'
          ? 'GIS בהליך'
          : (scoredSaved?.gov?.status === 'verified' ? 'אומת מול רשות המסים' : 'נשמרה (אימות חלקי)'));
      const irrHe = (!scoredSaved?.disqualified && scoredSaved?.score?.pbIrrPct !== null && scoredSaved?.score?.pbIrrPct !== undefined)
        ? ` · IRR 0%: ${scoredSaved.score.pbIrrPct.toFixed(1)}%`
        : '';
      setStatus('info', `המודעה "${escHtml(scoredSaved?.displayAddress || draft.street || draft.city)}" נוספה ואומתה (${gisHe}${irrHe}).`);
      return { ok: true, canonicalId: savedId, listing: scoredSaved };
    } catch (err) {
      setIntakeFeedback('error', `שגיאה בשמירה ואימות: ${escHtml(err?.message || String(err))}`);
      return null;
    } finally {
      intakeState.busy = false;
      setButtonBusy(btn, false);
    }
  }

  async function deleteSingleListing(canonicalId) {
    const id = String(canonicalId || '').trim();
    if (!id) return false;
    const target = rankerState.listings.find((l) => l && l.canonicalId === id);
    if (!target) return false;
    const winObj = doc?.defaultView || (typeof window !== 'undefined' ? window : null);
    if (winObj && typeof winObj.confirm === 'function' && !deps.skipConfirm) {
      const ok = winObj.confirm(`למחוק את המודעה "${target.displayAddress || id}" מהרשימה?`);
      if (!ok) return false;
    }

    try {
      if (typeof deps.onDeleteListing === 'function') {
        const res = await deps.onDeleteListing(id);
        if (Array.isArray(res?.listings)) {
          rankerState.listings = res.listings;
        } else {
          rankerState.listings = rankerState.listings.filter((l) => l && l.canonicalId !== id);
        }
      } else {
        rankerState.listings = rankerState.listings.filter((l) => l && l.canonicalId !== id);
      }
      if (rankerState.selectedCanonicalId === id) {
        rankerState.selectedCanonicalId = null;
      }
      rescoreAndRender();
      setStatus('info', `המודעה "${escHtml(target.displayAddress || id)}" נמחקה.`);
      return true;
    } catch (err) {
      setStatus('error', `שגיאה במחיקת המודעה: ${escHtml(err?.message || String(err))}`);
      return false;
    }
  }

  async function syncCityLocations(syncOpts = {}) {
    if (rankerState.isCollecting) return null;
    if (typeof deps.onSyncYad2Locations !== 'function') {
      setStatus('warn', 'סנכרון השכונות זמין רק כשהאפליקציה רצה דרך השרת המקומי (npm start).');
      return null;
    }
    const forceRefresh = Boolean(syncOpts?.forceRefresh);
    const preStatus = getActiveCitySyncStatus();
    if (!forceRefresh && preStatus.allResolvedOrChecked) {
      const cov = preStatus.totalOverCount > 0
        ? `${preStatus.mappedCount}/${preStatus.totalOverCount}`
        : `${preStatus.yad2Count}`;
      setStatus('info', `העיר ${escHtml(rankerState.searchCity || '')} כבר מסונכרנת מול יד2 (${cov}). לריענון מלא לחץ "רענן".`);
      return { ok: true, alreadySynced: true, syncSummary: { alreadySynced: true, syncStatus: preStatus } };
    }
    const city = rankerState.searchCity || 'רמת גן';
    const cityCode = Number(rankerState.searchCityCode) || 0;
    const startClearSeq = rankerState.clearSeq;
    setCollectUiBusy(true);
    renderHumanGate(null);
    setStatus('loading', `מסנכרן את כל שכונות ${escHtml(city)} מיד2 (מול autocomplete + אימות LLM חד-פעמי)...`, {
      stageBadge: 'סנכרון שכונות',
      resetClock: true
    });

    try {
      const handlers = buildCollectStreamHandlers(startClearSeq);
      const res = await deps.onSyncYad2Locations({
        city,
        cityCode,
        forceRefresh,
        config: rankerState.collectorConfig,
        ...handlers
      });
      if (res?.locations) {
        applyLocationsSnapshot(res.locations);
      } else {
        await refreshNeighbourhoodCatalog();
      }
      await loadNeighbourhoodsForCity(city);
      const summary = res?.syncSummary || null;
      const postStatus = getActiveCitySyncStatus();
      const cov = postStatus.totalOverCount > 0
        ? `${postStatus.mappedCount}/${postStatus.totalOverCount}`
        : `${postStatus.yad2Count}`;
      if (res?.cancelled) {
        setStatus('warn', 'סנכרון השכונות הופסק לבקשתך.');
      } else if (summary?.autocompleteRateLimited) {
        setStatus('warn', `סנכרון ${escHtml(city)} הופסק חלקית בגלל הגבלת קצב/חסימה ב-autocomplete (${cov}) — ניתן לנסות שוב.`);
      } else if (summary?.alreadySynced) {
        setStatus('info', `${escHtml(city)} כבר מסונכרנת במלואה מול יד2 (${cov}).`);
      } else {
        const unmappedNote = postStatus.unmappedCount > 0
          ? ` (${postStatus.unmappedCount} שכונות ללא מזהה ייעודי ביד2 יסוננו מקומית)`
          : '';
        setStatus('info', `סנכרון ${escHtml(city)} הושלם: מופו ${cov} שכונות${unmappedNote} ונשמרו ב-config/yad2-locations.json.`);
      }
      return res;
    } catch (err) {
      renderHumanGate(null);
      setStatus('error', `שגיאה בסנכרון שכונות: ${escHtml(err?.message || String(err))}`);
      return null;
    } finally {
      rankerState.activeCollectJobId = null;
      setCollectUiBusy(false);
    }
  }

  async function attachActiveCollectJob(activeJob) {
    if (!activeJob?.jobId || typeof deps.onAttachYad2Stream !== 'function') return null;
    if (rankerState.isCollecting && rankerState.activeCollectJobId === activeJob.jobId) return null;
    const startClearSeq = rankerState.clearSeq;
    rankerState.activeCollectJobId = activeJob.jobId;
    setCollectUiBusy(true);
    if (activeJob.status === 'paused_human' && activeJob.pauseInfo) {
      renderHumanGate(activeJob.pauseInfo);
    }
    try {
      const handlers = buildCollectStreamHandlers(startClearSeq);
      const res = await deps.onAttachYad2Stream(activeJob.jobId, handlers);
      return finishCollectionRun(res, startClearSeq);
    } catch (err) {
      log('warn', 'attach_yad2_stream_failed', { jobId: activeJob.jobId, error: err?.message || String(err) });
      return null;
    } finally {
      rankerState.activeCollectJobId = null;
      setCollectUiBusy(false);
    }
  }

  async function stopYad2Collection() {
    if (!rankerState.activeCollectJobId || typeof deps.onCancelYad2Job !== 'function') return null;
    try {
      const res = await deps.onCancelYad2Job(rankerState.activeCollectJobId);
      setStatus('warn', 'שולח בקשת עצירה לסורק יד2...');
      return res;
    } catch (err) {
      log('warn', 'cancel_yad2_failed', { jobId: rankerState.activeCollectJobId, error: err?.message || String(err) });
      return null;
    }
  }

  async function confirmHumanGate() {
    if (!rankerState.activeCollectJobId || typeof deps.onConfirmYad2Human !== 'function') return null;
    try {
      const res = await deps.onConfirmYad2Human(rankerState.activeCollectJobId, 'revalidate');
      setStatus('loading', 'מאמת מחדש את העמוד...');
      return res;
    } catch (err) {
      setStatus('error', `שגיאה באימות מחדש: ${escHtml(err?.message || String(err))}`);
      return null;
    }
  }

  function openHumanGateModal() {
    if (!rankerState.activePauseInfo || rankerState.activePauseInfo.viewportMode === 'local_window') return;
    rankerState.humanModalMinimized = false;
    humanGateModal.open(rankerState.activeCollectJobId, rankerState.activePauseInfo);
  }

  function minimizeHumanGateModal() {
    rankerState.humanModalMinimized = true;
    humanGateModal.minimize();
  }

  async function reloadHumanGateViewport() {
    if (!rankerState.activeCollectJobId) return null;
    try {
      return await humanGateModal.reload();
    } catch (err) {
      setStatus('error', `שגיאה ברענון תצוגת האימות: ${escHtml(err?.message || String(err))}`);
      return null;
    }
  }

  async function escalateHumanGateToLocalChrome() {
    if (!rankerState.activeCollectJobId || typeof deps.onConfirmYad2Human !== 'function') return null;
    try {
      humanGateModal.close();
      setStatus('loading', 'פותח חלון Chrome מקומי להמשך אימות...');
      return await deps.onConfirmYad2Human(rankerState.activeCollectJobId, 'open_local_chrome');
    } catch (err) {
      setStatus('error', `שגיאה בפתיחת Chrome מקומי: ${escHtml(err?.message || String(err))}`);
      return null;
    }
  }

  async function skipHumanGate() {
    if (!rankerState.activeCollectJobId || typeof deps.onConfirmYad2Human !== 'function') return null;
    try {
      return await deps.onConfirmYad2Human(rankerState.activeCollectJobId, 'skip_page');
    } catch (err) {
      setStatus('error', `שגיאה בדילוג על העמוד: ${escHtml(err?.message || String(err))}`);
      return null;
    }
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
      if (Array.isArray(rm.savedSearches)) {
        rankerState.savedSearches = rm.savedSearches;
      }
      if (rm.cityBenchmarks && typeof rm.cityBenchmarks === 'object') {
        const mergedBm = { ...rankerState.cityBenchmarks };
        for (const [cName, val] of Object.entries(rm.cityBenchmarks)) {
          const num = Number(val);
          const canon = canonicalCityName(cName);
          if (canon && Number.isFinite(num) && num > 0) {
            mergedBm[canon] = Math.round(num);
          }
        }
        rankerState.cityBenchmarks = mergedBm;
      }
      if (typeof rm.viewScope === 'string' && (rm.viewScope === 'active' || rm.viewScope === 'all' || (rm.viewScope.startsWith('city:') && rm.viewScope.length > 5))) {
        rankerState.viewScope = rm.viewScope;
      }
      if (Number(rm.neighborhoodNewPpsqm) > 0 && getEl('dr-new-ppsqm')) {
        getEl('dr-new-ppsqm').value = String(Math.round(Number(rm.neighborhoodNewPpsqm)));
      }
      if (typeof rm.searchSource === 'string' && rm.searchSource) {
        rankerState.searchSource = rm.searchSource === 'last_captured' ? 'last_captured' : 'picker';
      }
      if (typeof rm.searchCity === 'string' && rm.searchCity) {
        rankerState.searchCity = rm.searchCity;
        rankerState.searchCityCode = Number(rm.searchCityCode) > 0 ? Number(rm.searchCityCode) : (rankerState.cityCodes[rm.searchCity] || rankerState.searchCityCode);
        rankerState.searchNeighbourhoods = Array.isArray(rm.searchNeighbourhoods) ? rm.searchNeighbourhoods.map(String) : [];
      } else if (typeof rm.searchPreset === 'string' && rm.searchPreset) {
        if (rm.searchPreset === 'last_captured') {
          rankerState.searchSource = 'last_captured';
        } else {
          rankerState.searchSource = 'picker';
          rankerState.searchCity = 'רמת גן';
          rankerState.searchCityCode = 8600;
          rankerState.searchNeighbourhoods = rm.searchPreset === 'rg_all' ? [] : ['מרכז העיר א'];
        }
      }
      if (getEl('dr-search-source')) getEl('dr-search-source').value = rankerState.searchSource;
      if (getEl('dr-search-city')) getEl('dr-search-city').value = rankerState.searchCity;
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
      if (rm.valuationMode === 'naive' || rm.valuationMode === 'spatial') {
        rankerState.valuationMode = rm.valuationMode;
      }
      if (Number(rm.compRadiusMeters) > 0) {
        rankerState.compRadiusMeters = Number(rm.compRadiusMeters);
      }
      if (typeof rm.agyModel === 'string' && rm.agyModel && getEl('dr-agy-model')) {
        const modelSel = /** @type {HTMLSelectElement} */ (getEl('dr-agy-model'));
        const normalizedModel = normalizeUiAgyModel(rm.agyModel);
        const hasOpt = Array.from(modelSel.options || []).some((o) => o.value === normalizedModel);
        modelSel.value = hasOpt ? normalizedModel : (modelSel.options?.[0]?.value || DEFAULT_UI_AGY_MODEL);
      }
    }
    if (data.yad2Collector && typeof data.yad2Collector === 'object') {
      const yc = data.yad2Collector;
      if (yc.config && typeof yc.config === 'object') {
        rankerState.collectorConfig = { ...rankerState.collectorConfig, ...yc.config };
      }
      if (yc.dailyQuota && typeof yc.dailyQuota === 'object') {
        rankerState.dailyQuota = yc.dailyQuota;
      }
      if (Array.isArray(yc.savedSearches)) {
        rankerState.savedSearches = yc.savedSearches;
      }
      if (yc.locations && typeof yc.locations === 'object') {
        applyLocationsSnapshot(yc.locations);
      } else if (yc.neighbourhoodCatalog && typeof yc.neighbourhoodCatalog === 'object') {
        applyLocationsSnapshot({ catalog: yc.neighbourhoodCatalog });
      }
      if (yc.activeJob && (yc.activeJob.status === 'running' || yc.activeJob.status === 'paused_human')) {
        void attachActiveCollectJob(yc.activeJob);
      }
    }
    rankerState.hydrated = true;

    renderNeighbourhoodPicker();
    void loadNeighbourhoodsForCity(rankerState.searchCity);
    updateYad2SearchHref();
    renderSavedSearches();
    syncCollectorSettingsInputs();
    syncValuationControlsUi();
    rescoreAndRender();
    renderSearchProgress();
    updateCollectorBadge();

    if (isAutoVerifyEnabled() && rankerState.listings.some(needsDeltaVerify)) {
      scheduleAutoVerify();
    }
  }

  function emitMetaChanged() {
    if (typeof deps.onMetaChanged !== 'function') return;
    deps.onMetaChanged({
      searchSource: rankerState.searchSource,
      searchCity: rankerState.searchCity,
      searchCityCode: rankerState.searchCityCode,
      searchNeighbourhoods: rankerState.searchNeighbourhoods.slice(),
      viewScope: rankerState.viewScope || 'active',
      cityBenchmarks: { ...rankerState.cityBenchmarks },
      neighborhoodNewPpsqm: Number(getEl('dr-new-ppsqm')?.value) || 42000,
      lastCapturedSearchUrl: rankerState.lastCapturedSearchUrl || '',
      city: getEl('dr-city')?.value?.trim() || 'רמת גן',
      neighbourhood: getEl('dr-neighbourhood')?.value?.trim() || '',
      valuationMode: rankerState.valuationMode === 'naive' ? 'naive' : 'spatial',
      compRadiusMeters: Number(rankerState.compRadiusMeters) || 300,
      autoVerify: isAutoVerifyEnabled(),
      autoLlm: isAutoLlmEnabled(),
      agyModel: normalizeUiAgyModel(getEl('dr-agy-model')?.value || DEFAULT_UI_AGY_MODEL)
    });
  }

  function init() {
    humanGateModal.init();
    updateYad2SearchHref();
    renderSavedSearches();
    syncCollectorSettingsInputs();
    syncValuationControlsUi();
    renderTable();
    void refreshAgyStatus();

    renderNeighbourhoodPicker();
    void loadSearchCities();
    void loadNeighbourhoodsForCity(rankerState.searchCity);
    void refreshNeighbourhoodCatalog();

    ['dr-intake-city', 'dr-intake-street', 'dr-intake-house-number', 'dr-intake-neighbourhood', 'dr-intake-price', 'dr-intake-sqm', 'dr-intake-rooms', 'dr-intake-edit-url'].forEach((id) => {
      const el = getEl(id);
      if (!el) return;
      el.addEventListener('input', () => {
        if (intakeState.isOpen && intakeState.step === 2) {
          updateIntakeLivePreview();
        }
      });
    });

    ['dr-ub-condition', 'dr-ub-sort', 'dr-ub-max-price', 'dr-ub-min-rooms', 'dr-ub-max-rooms', 'dr-ub-min-sqm', 'dr-ub-max-sqm', 'dr-ub-max-floor'].forEach((id) => {
      const el = getEl(id);
      if (!el) return;
      const evtName = el.tagName === 'SELECT' ? 'change' : 'input';
      el.addEventListener(evtName, () => {
        updateYad2SearchHref();
      });
    });

    getEl('dr-search-source')?.addEventListener('change', () => {
      rankerState.searchSource = getEl('dr-search-source').value === 'last_captured' ? 'last_captured' : 'picker';
      renderNeighbourhoodPicker();
      updateYad2SearchHref();
      emitMetaChanged();
    });
    getEl('dr-search-city')?.addEventListener('change', () => { void onCityChanged(); });
    getEl('dr-nbhd-search')?.addEventListener('input', () => renderNeighbourhoodPicker());
    getEl('dr-nbhd-list')?.addEventListener('change', (ev) => {
      const cb = ev.target;
      const name = cb?.dataset?.nbhdName;
      if (!name) return;
      const set = new Set(rankerState.searchNeighbourhoods);
      if (cb.checked) set.add(name); else set.delete(name);
      rankerState.searchNeighbourhoods = Array.from(set);
      onAreaChanged();
    });
    doc.addEventListener('click', (ev) => {
      const panel = getEl('dr-nbhd-panel');
      if (panel && !panel.classList.contains('hidden')) {
        const wrap = panel.parentElement;
        if (wrap && !wrap.contains(ev.target)) panel.classList.add('hidden');
      }
      const settingsMenu = getEl('dr-settings-menu');
      if (settingsMenu && !settingsMenu.classList.contains('hidden')) {
        const wrap = settingsMenu.parentElement;
        if (wrap && !wrap.contains(ev.target)) settingsMenu.classList.add('hidden');
      }
    });

    getEl('dr-table-search')?.addEventListener('input', (ev) => {
      setTableSearchQuery(ev.target?.value || '');
    });

    ['dr-new-ppsqm', 'dr-extra-sqm', 'dr-conservative-zero', 'dr-city', 'dr-neighbourhood'].forEach((id) => {
      const el = getEl(id);
      if (!el) return;
      el.addEventListener('change', () => {
        if (id === 'dr-new-ppsqm') {
          const val = Number(el.value);
          const canon = canonicalCityName(getEl('dr-city')?.value || rankerState.searchCity);
          if (canon && Number.isFinite(val) && val > 0) {
            rankerState.cityBenchmarks[canon] = Math.round(val);
          }
        }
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
  }

  function getRouteSnapshot() {
    const colOpen = !getEl('dr-collector-settings-drawer')?.classList.contains('hidden');
    const undOpen = !getEl('dr-underwriting-drawer')?.classList.contains('hidden');
    const llmOpen = !getEl('dr-llm-drawer')?.classList.contains('hidden');
    return {
      rankerFilter: rankerState.filter || 'all',
      rankerScope: rankerState.viewScope || 'active',
      rankerDrawer: colOpen ? 'collector' : (undOpen ? 'underwriting' : (llmOpen ? 'llm' : null))
    };
  }

  function applyRouteState(route = {}) {
    setFilter(route.rankerFilter || 'all', { skipHistory: true });
    if (route.rankerScope) {
      setViewScope(route.rankerScope, { skipHistory: true });
    }
    toggleCollectorSettingsDrawer(route.rankerDrawer === 'collector', { skipHistory: true });
    toggleUnderwritingDrawer(route.rankerDrawer === 'underwriting', { skipHistory: true });
    toggleLlmDrawer(route.rankerDrawer === 'llm', { skipHistory: true });
  }

  return {
    init,
    setOverApi,
    getRouteSnapshot,
    applyRouteState,
    hydrate,
    setExtraSqm,
    setFilter,
    setTableSearchQuery,
    setSortColumn,
    selectListingRow,
    setViewScope,
    focusSavedSearch,
    setValuationMode,
    setCompRadius,
    openListingExplain,
    closeListingExplain,
    toggleSearchBuilder,
    toggleSettingsMenu,
    toggleUnderwritingDrawer,
    toggleNeighbourhoodPicker,
    clearNeighbourhoods,
    syncCityLocations,
    toggleLlmDrawer,
    toggleCollectorSettingsDrawer,
    getActiveYad2SearchUrl,
    renderSearchProgress,
    renderSavedSearches,
    addCurrentSearchToSaved,
    addCustomSearchUrl,
    toggleSavedSearch,
    removeSavedSearch,
    saveCollectorSettings,
    startYad2Collection,
    refreshWatchlist,
    toggleListingStar,
    openManualIntakeModal,
    closeManualIntakeModal,
    goBackManualIntakeStep1,
    openManualIntakeDirectForm,
    fetchManualIntakeUrl,
    extractManualIntakeDraft,
    commitManualIntakeDraft,
    deleteSingleListing,
    isManualIntakeOpen: () => intakeState.isOpen,
    stopYad2Collection,
    confirmHumanGate,
    skipHumanGate,
    openHumanGateModal,
    minimizeHumanGateModal,
    reloadHumanGateViewport,
    escalateHumanGateToLocalChrome,
    isHumanGateModalOpen: () => humanGateModal.isOpen(),
    isHumanGateCanvasFocused: () => humanGateModal.isCanvasFocused(),
    fetchNeighborhoodBenchmark,
    importRawListings,
    clearAllListings,
    refreshAgyStatus,
    runAgyAnalysis,
    cancelAgyAnalysis,
    enrichAndRankAll,
    retryFailedEnrichment,
    rescoreAndRender,
    loadListingIntoSimulator,
    renderTable,
    destroy: () => {
      clearAutoTimers();
      humanGateModal.destroy();
      statusCtrl.destroy();
    },
    getState: () => rankerState
  };
}

export default createDealRankerUI;
