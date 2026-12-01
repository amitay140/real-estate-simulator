/**
 * src/client/main.js
 * Client Application Bootstrapper & Delegated Event Router.
 * Connects pure ESM engines (`src/core/*`) with modular UI workspaces (`src/client/workspaces/*`).
 */

import AppLogger from '../core/app-logger.js';
import SimEngine from '../core/sim-engine.js';
import AppStore from '../core/app-store.js';
import MarketEngine from '../core/market-engine.js';
import OverAPI from '../core/over-api.js';
import Yad2PassiveParser from '../core/yad2-parser.js';
import LlmAdParser from '../core/llm-ad-parser.js';
import DealRanker from '../core/deal-ranker.js';
import { createApiClient } from './api-client.js';

import { createSimulatorUI } from './workspaces/simulator-ui.js';
import { createMarketUI } from './workspaces/market-ui.js';
import { createDealRankerUI } from './workspaces/deal-ranker-ui.js';
import { createComplexExplorerUI } from './workspaces/complex-explorer-ui.js';
import { createDebugUI } from './workspaces/debug-ui.js';

/**
 * Buffers client log events and forwards them in batches to `/api/logs`.
 * @param {any} appLogger
 * @param {any} win
 */
function createServerLogForwarder(appLogger, win) {
  const fetchImpl = win?.fetch ? win.fetch.bind(win) : globalThis.fetch;
  const proto = win?.location?.protocol || '';
  const canPost = proto === 'http:' || proto === 'https:';
  if (!canPost || typeof fetchImpl !== 'function' || !appLogger) return () => {};

  /** @type {any[]} */
  const queue = [];
  let timer = null;
  let flushing = false;

  async function flush() {
    if (flushing || queue.length === 0) return;
    flushing = true;
    const batch = queue.splice(0, 50);
    try {
      await fetchImpl('/api/logs', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ entries: batch }),
        keepalive: true
      });
    } catch (err) {
      appLogger.log('debug', 'log-forwarder', 'post_logs_failed', {
        count: batch.length,
        error: err?.message || String(err)
      });
    } finally {
      flushing = false;
    }
  }

  const unsubscribe = appLogger.subscribe((changeType, entry) => {
    if (changeType !== 'log' || !entry || typeof entry !== 'object' || entry.module === 'log-forwarder') return;
    queue.push(entry);
    if (queue.length >= 20 || entry.level === 'error') {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      void flush();
    } else if (!timer) {
      timer = setTimeout(() => {
        timer = null;
        void flush();
      }, 1000);
    }
  });

  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('pagehide', () => {
      void flush();
    });
  }

  return () => {
    unsubscribe();
    if (timer) clearTimeout(timer);
  };
}

/**
 * Bootstraps all client workspaces and binds delegated DOM handlers.
 * @param {object} [options]
 */
export function bootstrapClientApp(options = {}) {
  const doc = options.document || globalThis.document;
  const win = options.window || globalThis;
  const logger = options.appLogger || AppLogger;
  const store = options.appStore || AppStore;
  const sim = options.simEngine || SimEngine;
  const market = options.marketEngine || MarketEngine;
  const over = options.overApi || OverAPI;
  const yad2 = options.yad2Parser || Yad2PassiveParser;
  const llm = options.llmAdParser || LlmAdParser;
  const ranker = options.dealRanker || DealRanker;

  const isVitestEnv = Boolean(typeof process !== 'undefined' && process.env && process.env.VITEST);
  const proto = win?.location?.protocol || '';
  const shouldUseApi = Boolean(options.apiClient)
    || (options.enableServerApi === true)
    || (options.enableServerApi !== false && !isVitestEnv && (proto === 'http:' || proto === 'https:'));

  const apiClient = options.apiClient || (shouldUseApi ? createApiClient({ window: win, logger }) : null);
  const effectiveOverApi = options.overApi || (apiClient ? apiClient.createServerOverApi() : over);

  if (typeof logger.installGlobalHandlers === 'function') {
    logger.installGlobalHandlers();
  }

  const stopForwarding = options.enableServerLogs !== false
    ? createServerLogForwarder(logger, win)
    : () => {};

  const simulatorUI = createSimulatorUI({
    appStore: store,
    simEngine: sim,
    appLogger: logger,
    document: doc,
    window: win
  });

  /** @type {any} */
  const simulatorBridge = {
    appStore: store,
    getState: () => store.getState(),
    switchWorkspace: (target) => simulatorUI.switchWorkspace(target),
    injectMarketParams: (params) => {
      const state = store.getState();
      state.mode = 'yad2';
      state.noPb = params?.noPb !== undefined ? Boolean(params.noPb) : false;
      if (params?.propertyPrice) state.propertyPrice = Math.round(params.propertyPrice);
      if (params?.pbUplift !== undefined && params?.pbUplift !== null) {
        state.advanced.pbUplift = Math.max(0, Number(params.pbUplift));
      }
      if (params?.pbYear) state.pbYear = Number(params.pbYear);
      if (params?.horizon) state.horizon = Math.max(2, Math.min(25, Number(params.horizon)));
      if (params?.monthlyRent !== undefined && params?.monthlyRent !== null) {
        state.advanced.monthlyRent = Number(params.monthlyRent);
      }
      if (params?.buyCosts !== undefined && params?.buyCosts !== null) {
        state.advanced.buyCosts = Number(params.buyCosts);
      }
      if (params?.appreciation !== null && params?.appreciation !== undefined) {
        state.advanced.appreciation = Number(params.appreciation);
      }
      simulatorUI.syncDefaultEquityToRequired();
      simulatorUI.syncInputsFromState();
      simulatorUI.recalculateAndRender();
      store.save();
    },
    subscribe: (eventName, fn) => store.on(eventName, fn)
  };

  if (win) {
    win.SimulatorBridge = simulatorBridge;
  }

  const marketUI = createMarketUI({
    marketEngine: market,
    overApi: effectiveOverApi,
    appStore: store,
    appLogger: logger,
    document: doc,
    simulatorUI,
    simulatorBridge,
    showSimToast: simulatorUI.showSimToast,
    switchWorkspace: simulatorUI.switchWorkspace
  });

  let listingsMutationSeq = 0;

  const dealRankerUI = createDealRankerUI({
    dealRanker: ranker,
    yad2Parser: yad2,
    llmAdParser: llm,
    marketEngine: market,
    overApi: effectiveOverApi,
    simEngine: sim,
    appStore: store,
    appLogger: logger,
    document: doc,
    window: win,
    simulatorUI,
    simulatorBridge,
    showSimToast: simulatorUI.showSimToast,
    switchWorkspace: simulatorUI.switchWorkspace,
    startHydrated: !apiClient,
    onListingsImported: apiClient
      ? async ({ listings, searchMeta }) => {
          const seq = ++listingsMutationSeq;
          try {
            const res = await apiClient.upsertListings(listings, searchMeta);
            if (seq !== listingsMutationSeq) return;
            if (res && Array.isArray(res.listings)) {
              const st = dealRankerUI.getState();
              st.listings = res.listings;
              if (res.searchMeta) st.searchMeta = res.searchMeta;
              dealRankerUI.rescoreAndRender();
              dealRankerUI.renderSearchProgress();
            }
          } catch (err) {
            logger.warn('main', 'upsert_listings_failed', { error: err?.message || String(err) });
          }
        }
      : undefined,
    onClearListings: apiClient
      ? async () => {
          listingsMutationSeq++;
          try {
            await apiClient.clearListings();
          } catch (err) {
            logger.warn('main', 'clear_listings_failed', { error: err?.message || String(err) });
          }
        }
      : undefined,
    onMetaChanged: apiClient
      ? async (metaPatch) => {
          try {
            await apiClient.saveRankerMeta(metaPatch);
          } catch (err) {
            logger.warn('main', 'save_ranker_meta_failed', { error: err?.message || String(err) });
          }
        }
      : undefined,
    onVerifyRequested: apiClient
      ? async ({ retryFailed, forceAll, canonicalIds, onProgress }) => {
          listingsMutationSeq++;
          const fallbackCity = doc?.getElementById('dr-city')?.value?.trim() || 'רמת גן';
          return apiClient.verifyListings({ retryFailed, forceAll, canonicalIds, city: fallbackCity, onProgress });
        }
      : undefined,
    onAgyStatus: apiClient
      ? () => apiClient.getAgyStatus()
      : undefined,
    onRunAgy: apiClient
      ? (agyOpts) => {
          listingsMutationSeq++;
          return apiClient.runAgyAnalysis(agyOpts);
        }
      : undefined,
    onCancelAgy: apiClient
      ? (jobId) => apiClient.cancelAgyJob(jobId)
      : undefined
  });

  const complexExplorerUI = createComplexExplorerUI({
    marketEngine: market,
    overApi: effectiveOverApi,
    appStore: store,
    appLogger: logger,
    document: doc,
    marketUI,
    simulatorUI,
    getListings: () => {
      const st = dealRankerUI.getState();
      return st.scored.length > 0 ? st.scored : st.listings;
    }
  });

  const debugUI = createDebugUI({
    appLogger: logger,
    appStore: store,
    overApi: effectiveOverApi,
    document: doc,
    window: win,
    showSimToast: simulatorUI.showSimToast,
    getMarketState: () => marketUI.getUiState(),
    getRankerState: () => dealRankerUI.getState(),
    getComplexesState: () => complexExplorerUI.getState(),
    onFetchServerLogs: apiClient && typeof apiClient.getServerLogs === 'function'
      ? async (params) => apiClient.getServerLogs(params)
      : undefined,
    onClearCaches: apiClient
      ? async () => {
          try {
            await apiClient.clearCaches();
          } catch (err) {
            logger.warn('main', 'clear_server_caches_failed', { error: err?.message || String(err) });
          }
        }
      : undefined
  });

  if (doc) {
    doc.addEventListener('click', (evt) => {
      const target = /** @type {HTMLElement|null} */ (evt.target);
      if (!target) return;

      const presetsMenu = doc.getElementById('presets-menu');
      const presetsBtn = doc.getElementById('btn-presets-menu');
      if (presetsMenu && !presetsMenu.classList.contains('hidden')) {
        const insideMenu = presetsMenu.contains(target) || (presetsBtn && presetsBtn.contains(target));
        if (!insideMenu) {
          simulatorUI.togglePresetsMenu(false);
        }
      }

      const actionEl = /** @type {HTMLElement|null} */ (target.closest('[data-action]'));
      if (!actionEl) return;
      const action = actionEl.dataset.action;

      switch (action) {
        case 'switch-workspace':
          simulatorUI.switchWorkspace(actionEl.dataset.ws || 'simulator');
          break;
        case 'presets-toggle':
          simulatorUI.togglePresetsMenu();
          break;
        case 'load-preset':
          simulatorUI.loadPreset(actionEl.dataset.preset || 'sheet');
          break;
        case 'reset-state':
          simulatorUI.resetSavedState();
          break;
        case 'set-mode':
          simulatorUI.setMode(/** @type {'yad2'|'kablan'} */ (actionEl.dataset.mode || 'yad2'));
          break;
        case 'set-payment-plan':
          simulatorUI.setPaymentPlan(Number(actionEl.dataset.ratio) || 0.10);
          break;
        case 'toggle-drawer':
          simulatorUI.toggleDrawer(actionEl.dataset.panel || '');
          break;
        case 'add-capital-source':
          simulatorUI.addCapitalSource();
          break;
        case 'remove-capital-source':
          simulatorUI.removeCapitalSource(Number(actionEl.dataset.capId));
          break;
        case 'recalc-price-from-equity':
          simulatorUI.recalcPriceFromEquity();
          break;
        case 'apply-auto-buy-costs':
          simulatorUI.applyAutoBuyCosts(false);
          break;
        case 'toggle-heatmap':
          simulatorUI.toggleHeatmap();
          break;
        case 'set-chart-metric':
          simulatorUI.setChartMetric(/** @type {'cagr'|'networth'|'profit'} */ (actionEl.dataset.metric || 'cagr'));
          break;
        case 'select-heatmap-cell':
          simulatorUI.selectHeatmapCell({
            rate: Number(actionEl.dataset.rate),
            pbYear: actionEl.dataset.pbYear !== undefined ? Number(actionEl.dataset.pbYear) : undefined,
            noPb: actionEl.dataset.noPb === 'true',
            keyYears: actionEl.dataset.keyYears !== undefined ? Number(actionEl.dataset.keyYears) : undefined
          });
          break;
        case 'market-source-mode':
          marketUI.setSourceMode(/** @type {'live'|'csv'|'inspector'} */ (actionEl.dataset.mode || 'live'));
          break;
        case 'market-clear-neighbourhood':
          marketUI.clearNeighbourhood();
          break;
        case 'market-run-live':
          void marketUI.runLiveAnalysis();
          break;
        case 'market-open-csv':
          marketUI.openCsvPicker();
          break;
        case 'market-extra-sqm':
          marketUI.setExtraSqm(Number(actionEl.dataset.sqm) || 12);
          break;
        case 'market-select-percentile':
          marketUI.selectPercentile(actionEl.dataset.pct || 'p50');
          break;
        case 'market-inspect-address':
          void marketUI.inspectByAddress();
          break;
        case 'market-inspect-parcel':
          void marketUI.inspectByGushHelka();
          break;
        case 'market-inspect-sample':
          marketUI.runInspectorSample(actionEl.dataset.sample || 'pb');
          break;
        case 'market-inject-results':
          marketUI.injectCurrentResults();
          break;
        case 'market-inject-parcel-price':
          marketUI.injectParcelPrice();
          break;
        case 'ranker-toggle-underwriting':
          dealRankerUI.toggleUnderwritingDrawer(
            actionEl.dataset.open === 'false' ? false : (actionEl.dataset.open === 'true' ? true : undefined)
          );
          break;
        case 'ranker-toggle-llm':
          dealRankerUI.toggleLlmDrawer(
            actionEl.dataset.open === 'false' ? false : (actionEl.dataset.open === 'true' ? true : undefined)
          );
          break;
        case 'ranker-fetch-benchmark':
          void dealRankerUI.fetchNeighborhoodBenchmark();
          break;
        case 'ranker-extra-sqm':
          dealRankerUI.setExtraSqm(Number(actionEl.dataset.sqm) || 12);
          break;
        case 'ranker-export-shortlist':
          dealRankerUI.exportShortlistJson();
          break;
        case 'ranker-copy-agy':
          dealRankerUI.copyAgyCliCommand();
          break;
        case 'ranker-run-gemini':
          void dealRankerUI.runBrowserGeminiAnalysis();
          break;
        case 'ranker-run-agy':
          void dealRankerUI.runAgyAnalysis();
          break;
        case 'ranker-cancel-agy':
          void dealRankerUI.cancelAgyAnalysis();
          break;
        case 'ranker-enrich-all':
          void dealRankerUI.enrichAndRankAll();
          break;
        case 'ranker-open-top-pass2':
          dealRankerUI.openTopAdsForPass2(Number(actionEl.dataset.limit) || 5);
          break;
        case 'ranker-retry-failed':
          void dealRankerUI.retryFailedEnrichment();
          break;
        case 'ranker-set-filter':
          dealRankerUI.setFilter(actionEl.dataset.filter || 'all');
          break;
        case 'ranker-clear-all':
          dealRankerUI.clearAllListings();
          break;
        case 'ranker-open-next-pages':
          dealRankerUI.openNextPagesBatch();
          break;
        case 'ranker-load-sim':
          dealRankerUI.loadListingIntoSimulator(actionEl.dataset.canonicalId || '');
          break;
        case 'complexes-load':
          void complexExplorerUI.loadComplexes();
          break;
        case 'complexes-set-stage':
          complexExplorerUI.setStageFilter(actionEl.dataset.stage || 'all');
          break;
        case 'complexes-reveal-parcels':
          void complexExplorerUI.revealComplexParcels(actionEl.dataset.projectId || '');
          break;
        case 'complexes-inspect-parcel':
          complexExplorerUI.inspectComplexParcel(actionEl.dataset.gush || '', actionEl.dataset.helka || '');
          break;
        case 'debug-toggle':
          debugUI.toggleDrawer(
            actionEl.dataset.open === 'false' ? false : (actionEl.dataset.open === 'true' ? true : undefined)
          );
          break;
        case 'debug-toggle-mode':
          debugUI.toggleDebugMode();
          break;
        case 'debug-export':
          debugUI.exportDebugBundle();
          break;
        case 'debug-clear-caches':
          debugUI.clearAllCaches();
          break;
        case 'debug-clear-logs':
          debugUI.clearLogs();
          break;
        case 'debug-refresh-server-logs':
          void debugUI.refreshServerLogs();
          break;
        default:
          logger.log('debug', 'router', 'unhandled_action', { action });
          break;
      }
    });

    doc.addEventListener('input', (evt) => {
      const target = /** @type {HTMLInputElement|null} */ (evt.target);
      if (!target || !target.dataset) return;
      if (target.dataset.syncNumber) {
        simulatorUI.syncFromNumber(/** @type {'propertyPrice'|'monthlyRent'} */ (target.dataset.syncNumber), target.value);
      } else if (target.dataset.simInput === 'true') {
        simulatorUI.onInputChange(evt);
      }
    });

    doc.addEventListener('change', (evt) => {
      const target = /** @type {HTMLInputElement|HTMLSelectElement|null} */ (evt.target);
      if (!target || !target.dataset) return;
      if (target.dataset.actionChange === 'tax-profile-change') {
        simulatorUI.onTaxProfileChange();
      } else if (target.dataset.capId && target.dataset.capField) {
        simulatorUI.updateCapitalSource(Number(target.dataset.capId), target.dataset.capField, target.value);
      } else if (target.dataset.simInput === 'true') {
        simulatorUI.onInputChange(evt);
      }
    });
  }

  simulatorUI.init();
  marketUI.init();
  dealRankerUI.init();
  complexExplorerUI.init();
  debugUI.init();

  let isBootstrapped = !apiClient;
  let stateSaveTimer = null;
  let pendingStateSave = false;

  async function flushStateSave(keepalive = false) {
    if (!apiClient || !isBootstrapped || !pendingStateSave) return;
    pendingStateSave = false;
    if (stateSaveTimer) {
      clearTimeout(stateSaveTimer);
      stateSaveTimer = null;
    }
    try {
      await apiClient.saveState({ state: store.getState() }, { keepalive });
    } catch (err) {
      logger.warn('main', 'save_state_failed', { keepalive, error: err?.message || String(err) });
    }
  }

  const unsubStateSave = store.on('state:saved', () => {
    if (!apiClient || !isBootstrapped) return;
    pendingStateSave = true;
    if (stateSaveTimer) clearTimeout(stateSaveTimer);
    stateSaveTimer = setTimeout(() => {
      void flushStateSave(false);
    }, 250);
  });

  if (win && typeof win.addEventListener === 'function' && apiClient) {
    win.addEventListener('pagehide', () => {
      if (pendingStateSave && isBootstrapped) {
        void flushStateSave(true);
      }
    });
  }

  const readyPromise = apiClient
    ? (async () => {
        try {
          const boot = await apiClient.bootstrap();
          if (boot?.state) {
            store.hydrate(boot.state);
            simulatorUI.syncInputsFromState();
            simulatorUI.recalculateAndRender();
            simulatorUI.switchWorkspace(store.getState().activeWorkspace || 'simulator', { silent: true });
          }
          dealRankerUI.hydrate({
            listings: Array.isArray(boot?.listings) ? boot.listings : [],
            rankerMeta: boot?.rankerMeta || {},
            searchMeta: boot?.rankerMeta?.searchMeta || {}
          });
          complexExplorerUI.refreshWs3CrossMatches();
          isBootstrapped = true;
          logger.log('info', 'main', 'sqlite_hydrated', {
            hasState: Boolean(boot?.state),
            listingsCount: Array.isArray(boot?.listings) ? boot.listings.length : 0
          });
        } catch (err) {
          logger.warn('main', 'bootstrap_failed_fallback', { error: err?.message || String(err) });
          dealRankerUI.hydrate({ listings: [] });
          isBootstrapped = true;
        }
      })()
    : Promise.resolve();

  logger.log('info', 'main', 'app_bootstrapped', { workspace: store.getState().activeWorkspace });

  return {
    appStore: store,
    appLogger: logger,
    apiClient,
    simulatorUI,
    marketUI,
    dealRankerUI,
    complexExplorerUI,
    debugUI,
    simulatorBridge,
    readyPromise,
    flushStateSave,
    destroy: () => {
      unsubStateSave();
      if (stateSaveTimer) clearTimeout(stateSaveTimer);
      dealRankerUI.destroy?.();
      stopForwarding();
    }
  };
}

const isBrowserDoc = typeof document !== 'undefined' && typeof document.getElementById === 'function';
const isVitest = Boolean(typeof process !== 'undefined' && process.env && process.env.VITEST);

if (isBrowserDoc && !isVitest) {
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => bootstrapClientApp());
  } else {
    bootstrapClientApp();
  }
}

export default bootstrapClientApp;
