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
import GuideContent from '../core/guide-content.js';
import { parseRoute, createNavigationController } from '../core/router.js';
import { createApiClient } from './api-client.js';
import { createSystemUpdater } from './system-updater.js';

import { createSimulatorUI } from './workspaces/simulator-ui.js';
import { createMarketUI } from './workspaces/market-ui.js';
import { createDealRankerUI } from './workspaces/deal-ranker-ui.js';
import { createComplexExplorerUI } from './workspaces/complex-explorer-ui.js';
import { createGuideUI } from './workspaces/guide-ui.js';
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

  /** @type {ReturnType<typeof createNavigationController> | null} */
  let navController = null;
  let userNavigatedDuringBoot = false;

  const cloneSimState = () => {
    try {
      return JSON.parse(JSON.stringify(store.getState()));
    } catch (err) {
      logger.log('debug', 'router', 'clone_state_failed', { error: err?.message || String(err) });
      return null;
    }
  };

  /** @type {any} */
  let marketUI = null;
  /** @type {any} */
  let dealRankerUI = null;
  /** @type {any} */
  let complexExplorerUI = null;
  /** @type {any} */
  let guideUI = null;

  const simulatorUI = createSimulatorUI({
    appStore: store,
    simEngine: sim,
    appLogger: logger,
    document: doc,
    window: win,
    onNavigateWorkspace: (ws) => {
      userNavigatedDuringBoot = true;
      navController?.syncUrl(
        {
          workspace: ws,
          ...simulatorUI.getRouteSnapshot(),
          ...(marketUI?.getRouteSnapshot?.() || {}),
          ...(dealRankerUI?.getRouteSnapshot?.() || {}),
          ...(complexExplorerUI?.getRouteSnapshot?.() || {}),
          ...(guideUI?.getRouteSnapshot?.() || {})
        },
        { historyMode: 'push', scrollToTop: true, extraState: { simSnapshot: cloneSimState() } }
      );
    },
    onSubStateChanged: () => {
      if (store.getState().activeWorkspace !== 'simulator') return;
      navController?.syncUrl(
        {
          workspace: 'simulator',
          ...simulatorUI.getRouteSnapshot()
        },
        { historyMode: 'replace', extraState: { simSnapshot: cloneSimState() } }
      );
    }
  });

  /** @type {any} */
  const simulatorBridge = {
    appStore: store,
    getState: () => store.getState(),
    switchWorkspace: (target, navOpts) => simulatorUI.switchWorkspace(target, navOpts),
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

  marketUI = createMarketUI({
    marketEngine: market,
    overApi: effectiveOverApi,
    appStore: store,
    appLogger: logger,
    document: doc,
    simulatorUI,
    simulatorBridge,
    showSimToast: simulatorUI.showSimToast,
    switchWorkspace: simulatorUI.switchWorkspace,
    onRoutePush: (patch = {}, navOpts = {}) => {
      userNavigatedDuringBoot = true;
      navController?.syncUrl(
        {
          workspace: patch.workspace || 'market',
          ...(marketUI?.getRouteSnapshot?.() || {}),
          ...patch
        },
        { historyMode: 'push', scrollToTop: Boolean(navOpts?.scrollToTop), extraState: { simSnapshot: cloneSimState() } }
      );
    },
    onSubStateChanged: () => {
      if (store.getState().activeWorkspace !== 'market') return;
      navController?.syncUrl(
        {
          workspace: 'market',
          ...(marketUI?.getRouteSnapshot?.() || {})
        },
        { historyMode: 'replace' }
      );
    }
  });

  let listingsMutationSeq = 0;

  /** @type {ReturnType<typeof createSystemUpdater> | null} */
  let systemUpdater = null;

  dealRankerUI = createDealRankerUI({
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
    onSubStateChanged: () => {
      if (store.getState().activeWorkspace !== 'ranker') return;
      navController?.syncUrl(
        {
          workspace: 'ranker',
          ...(dealRankerUI?.getRouteSnapshot?.() || {})
        },
        { historyMode: 'replace' }
      );
    },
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
      ? async (clearOpts) => {
          listingsMutationSeq++;
          try {
            await apiClient.clearListings(clearOpts);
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
      ? async ({ retryFailed, forceAll, canonicalIds, city, onProgress, onItem }) => {
          listingsMutationSeq++;
          const fallbackCity = city || doc?.getElementById('dr-city')?.value?.trim() || 'רמת גן';
          return apiClient.verifyListings({ retryFailed, forceAll, canonicalIds, city: fallbackCity, onProgress, onItem });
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
      : undefined,
    onSaveYad2Config: apiClient
      ? (patch) => apiClient.saveYad2Config(patch)
      : undefined,
    onStartYad2Collect: apiClient
      ? (collectOpts) => apiClient.runYad2Collection(collectOpts)
      : undefined,
    onAttachYad2Stream: apiClient
      ? (jobId, handlers) => apiClient.attachYad2JobStream(jobId, handlers)
      : undefined,
    onConfirmYad2Human: apiClient
      ? (jobId, action) => apiClient.confirmYad2Human(jobId, action)
      : undefined,
    onSubscribeYad2Viewport: apiClient
      ? (jobId, handlers) => apiClient.subscribeYad2Viewport(jobId, handlers)
      : undefined,
    onSendYad2ViewportInput: apiClient
      ? (jobId, events) => apiClient.sendYad2ViewportInput(jobId, events)
      : undefined,
    onReloadYad2Viewport: apiClient
      ? (jobId) => apiClient.reloadYad2Viewport(jobId)
      : undefined,
    onCancelYad2Job: apiClient
      ? (jobId) => apiClient.cancelYad2Job(jobId)
      : undefined,
    onGetNeighbourhoodCatalog: apiClient
      ? () => apiClient.getYad2NeighbourhoodCatalog()
      : undefined,
    onSyncYad2Locations: apiClient
      ? (syncOpts) => apiClient.syncYad2Locations(syncOpts)
      : undefined,
    onToggleListingStar: apiClient
      ? (canonicalId, starred) => apiClient.toggleListingStar(canonicalId, starred)
      : undefined,
    onFetchManualIntakeUrl: apiClient
      ? (url) => apiClient.fetchManualIntakeUrl(url)
      : undefined,
    onExtractManualIntake: apiClient
      ? (payload) => apiClient.extractManualIntake(payload)
      : undefined,
    onCommitManualIntake: apiClient
      ? (payload) => {
          listingsMutationSeq++;
          return apiClient.commitManualIntake(payload);
        }
      : undefined,
    onDeleteListing: apiClient
      ? (canonicalId) => {
          listingsMutationSeq++;
          return apiClient.deleteListing(canonicalId);
        }
      : undefined,
    onRefreshYad2Watchlist: apiClient
      ? (wlOpts) => apiClient.runYad2WatchlistRefresh(wlOpts)
      : undefined
  });

  complexExplorerUI = createComplexExplorerUI({
    marketEngine: market,
    overApi: effectiveOverApi,
    appStore: store,
    appLogger: logger,
    document: doc,
    marketUI,
    simulatorUI,
    onSubStateChanged: () => {
      if (store.getState().activeWorkspace !== 'complexes') return;
      navController?.syncUrl(
        {
          workspace: 'complexes',
          ...(complexExplorerUI?.getRouteSnapshot?.() || {})
        },
        { historyMode: 'replace' }
      );
    },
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

  guideUI = createGuideUI({
    guideContent: GuideContent,
    appStore: store,
    simEngine: sim,
    yad2Parser: yad2,
    appLogger: logger,
    document: doc,
    ...(options.storageImpl !== undefined ? { storageImpl: options.storageImpl } : {}),
    getRankerState: () => dealRankerUI?.getState?.() || {},
    switchWorkspace: simulatorUI.switchWorkspace,
    onRoutePush: (patch = {}, navOpts = {}) => {
      userNavigatedDuringBoot = true;
      const targetWs = store.resolveWorkspace(patch?.workspace || 'guide');
      navController?.syncUrl(
        {
          workspace: targetWs,
          ...(simulatorUI.getRouteSnapshot?.() || {}),
          ...(marketUI?.getRouteSnapshot?.() || {}),
          ...(dealRankerUI?.getRouteSnapshot?.() || {}),
          ...(complexExplorerUI?.getRouteSnapshot?.() || {}),
          ...(guideUI?.getRouteSnapshot?.() || {}),
          ...patch
        },
        { historyMode: 'push', scrollToTop: Boolean(navOpts?.scrollToTop), extraState: { simSnapshot: cloneSimState() } }
      );
    },
    onSubStateChanged: () => {
      if (store.getState().activeWorkspace !== 'guide') return;
      navController?.syncUrl(
        {
          workspace: 'guide',
          ...(guideUI?.getRouteSnapshot?.() || {})
        },
        { historyMode: 'replace' }
      );
    }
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

      if (target && target.id === 'dr-explain-modal') {
        dealRankerUI.closeListingExplain();
        return;
      }
      if (target && target.id === 'dr-intake-modal') {
        dealRankerUI.closeManualIntakeModal();
        return;
      }
      if (target && target.id === 'dr-human-gate-modal') {
        dealRankerUI.minimizeHumanGateModal();
        return;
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
        case 'ranker-toggle-settings-menu':
          dealRankerUI.toggleSettingsMenu(
            actionEl.dataset.open === 'false' ? false : (actionEl.dataset.open === 'true' ? true : undefined)
          );
          break;
        case 'ranker-toggle-search-builder':
          dealRankerUI.toggleSearchBuilder(
            actionEl.dataset.open === 'false' ? false : (actionEl.dataset.open === 'true' ? true : undefined)
          );
          break;
        case 'ranker-sort-column':
          dealRankerUI.setSortColumn(actionEl.dataset.sortCol || 'score');
          break;
        case 'ranker-select-row':
          dealRankerUI.selectListingRow(actionEl.dataset.canonicalId || '');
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
        case 'ranker-run-agy':
          void dealRankerUI.runAgyAnalysis();
          break;
        case 'ranker-cancel-agy':
          void dealRankerUI.cancelAgyAnalysis();
          break;
        case 'ranker-enrich-all':
          void dealRankerUI.enrichAndRankAll();
          break;
        case 'ranker-start-collect':
          void dealRankerUI.startYad2Collection();
          break;
        case 'ranker-refresh-watchlist':
          void dealRankerUI.refreshWatchlist();
          break;
        case 'ranker-stop-collect':
          void dealRankerUI.stopYad2Collection();
          break;
        case 'ranker-toggle-collector-settings':
          dealRankerUI.toggleCollectorSettingsDrawer(
            actionEl.dataset.open === 'false' ? false : (actionEl.dataset.open === 'true' ? true : undefined)
          );
          break;
        case 'ranker-save-collector-settings':
          void dealRankerUI.saveCollectorSettings();
          break;
        case 'ranker-add-saved-search':
          void dealRankerUI.addCurrentSearchToSaved();
          break;
        case 'ranker-add-custom-search':
          void dealRankerUI.addCustomSearchUrl();
          break;
        case 'ranker-toggle-saved-search':
          void dealRankerUI.toggleSavedSearch(actionEl.dataset.searchId || '');
          break;
        case 'ranker-remove-saved-search':
          void dealRankerUI.removeSavedSearch(actionEl.dataset.searchId || '');
          break;
        case 'ranker-toggle-nbhd-picker':
          dealRankerUI.toggleNeighbourhoodPicker();
          break;
        case 'ranker-nbhd-clear':
          dealRankerUI.clearNeighbourhoods();
          break;
        case 'ranker-sync-locations':
          void dealRankerUI.syncCityLocations({ forceRefresh: false });
          break;
        case 'ranker-resync-locations':
          void dealRankerUI.syncCityLocations({ forceRefresh: true });
          break;
        case 'ranker-confirm-human':
          void dealRankerUI.confirmHumanGate();
          break;
        case 'ranker-skip-human':
          void dealRankerUI.skipHumanGate();
          break;
        case 'ranker-open-human-modal':
          dealRankerUI.openHumanGateModal();
          break;
        case 'ranker-minimize-human-modal':
          dealRankerUI.minimizeHumanGateModal();
          break;
        case 'ranker-reload-human-viewport':
          void dealRankerUI.reloadHumanGateViewport();
          break;
        case 'ranker-escalate-human-local':
          void dealRankerUI.escalateHumanGateToLocalChrome();
          break;
        case 'ranker-retry-failed':
          void dealRankerUI.retryFailedEnrichment();
          break;
        case 'ranker-set-filter':
          dealRankerUI.setFilter(actionEl.dataset.filter || 'all');
          break;
        case 'ranker-set-scope':
          dealRankerUI.setViewScope(actionEl.dataset.scope || 'active');
          break;
        case 'ranker-focus-saved-search':
          void dealRankerUI.focusSavedSearch(actionEl.dataset.searchId || '');
          break;
        case 'ranker-set-val-mode':
          dealRankerUI.setValuationMode(actionEl.dataset.valMode || 'spatial');
          break;
        case 'ranker-set-radius':
          dealRankerUI.setCompRadius(Number(actionEl.dataset.radius) || 300);
          break;
        case 'ranker-explain-listing':
          dealRankerUI.openListingExplain(actionEl.dataset.canonicalId || '');
          break;
        case 'ranker-explain-switch-mode':
          dealRankerUI.openListingExplain(
            dealRankerUI.getState().activeExplainCanonicalId || '',
            actionEl.dataset.valMode || 'spatial'
          );
          break;
        case 'ranker-close-explain':
          dealRankerUI.closeListingExplain();
          break;
        case 'ranker-clear-all':
          dealRankerUI.clearAllListings();
          break;
        case 'ranker-load-sim':
          dealRankerUI.loadListingIntoSimulator(actionEl.dataset.canonicalId || '');
          break;
        case 'ranker-toggle-star':
          void dealRankerUI.toggleListingStar(actionEl.dataset.canonicalId || '');
          break;
        case 'ranker-open-intake':
          dealRankerUI.openManualIntakeModal('');
          break;
        case 'ranker-close-intake':
          dealRankerUI.closeManualIntakeModal();
          break;
        case 'ranker-intake-fetch-url':
          void dealRankerUI.fetchManualIntakeUrl();
          break;
        case 'ranker-intake-extract':
          void dealRankerUI.extractManualIntakeDraft();
          break;
        case 'ranker-intake-manual-form':
          dealRankerUI.openManualIntakeDirectForm();
          break;
        case 'ranker-intake-back':
          dealRankerUI.goBackManualIntakeStep1();
          break;
        case 'ranker-intake-commit':
          void dealRankerUI.commitManualIntakeDraft();
          break;
        case 'ranker-edit-manual':
          dealRankerUI.openManualIntakeModal(actionEl.dataset.canonicalId || '');
          break;
        case 'ranker-delete-listing':
          void dealRankerUI.deleteSingleListing(actionEl.dataset.canonicalId || '');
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
        case 'system-check-update':
          void systemUpdater?.checkForUpdates();
          break;
        case 'system-hot-restart':
          void systemUpdater?.triggerHotRestart();
          break;
        case 'system-dismiss-restart':
          systemUpdater?.dismissCurrentUpdate();
          break;
        case 'guide-open-section':
          guideUI.openSection(actionEl.dataset.section || 'overview');
          break;
        case 'guide-set-section':
          guideUI.setSection(actionEl.dataset.section || 'overview');
          break;
        case 'guide-select-pb-stage':
          guideUI.selectPbStage(actionEl.dataset.pbStep || 'all');
          break;
        case 'guide-toggle-check':
          guideUI.toggleChecklistItem(actionEl.dataset.checkId || '');
          break;
        case 'guide-reset-checks':
          guideUI.resetChecklist();
          break;
        case 'guide-clear-search':
          guideUI.setSearchQuery('');
          break;
        case 'guide-scroll-glossary':
          guideUI.scrollToGlossary();
          break;
        case 'guide-jump-workspace': {
          userNavigatedDuringBoot = true;
          const jumpWs = store.resolveWorkspace(actionEl.dataset.ws || 'simulator');
          if (jumpWs === 'market' && actionEl.dataset.marketMode) {
            marketUI.setSourceMode(actionEl.dataset.marketMode, { skipHistory: true });
          } else if (jumpWs === 'ranker' && actionEl.dataset.filter) {
            dealRankerUI.setFilter(actionEl.dataset.filter, { skipHistory: true });
          } else if (jumpWs === 'complexes' && actionEl.dataset.stage) {
            complexExplorerUI.setStageFilter(actionEl.dataset.stage, { skipHistory: true });
          }
          simulatorUI.switchWorkspace(jumpWs, { skipHistory: true });
          navController?.syncUrl(collectRouteState(jumpWs), {
            historyMode: 'push',
            scrollToTop: true,
            extraState: { simSnapshot: cloneSimState() }
          });
          break;
        }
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
      } else if (target.id === 'guide-search-input') {
        guideUI.setSearchQuery(target.value);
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

  function collectRouteState(workspaceOverride, patch = {}) {
    const ws = store.resolveWorkspace(workspaceOverride || store.getState().activeWorkspace || 'simulator');
    return {
      workspace: ws,
      ...(simulatorUI.getRouteSnapshot?.() || {}),
      ...(marketUI.getRouteSnapshot?.() || {}),
      ...(dealRankerUI.getRouteSnapshot?.() || {}),
      ...(complexExplorerUI.getRouteSnapshot?.() || {}),
      ...(guideUI.getRouteSnapshot?.() || {}),
      ...patch
    };
  }

  function applyRouteToApp(route, { historyState = null } = {}) {
    const targetWs = store.resolveWorkspace(route?.workspace || 'simulator');
    simulatorUI.switchWorkspace(targetWs, { fromRouter: true, silent: true });
    if (targetWs === 'simulator') {
      simulatorUI.applyRouteState(route, historyState);
    } else if (targetWs === 'market') {
      marketUI.applyRouteState(route);
    } else if (targetWs === 'ranker') {
      dealRankerUI.applyRouteState(route);
    } else if (targetWs === 'complexes') {
      complexExplorerUI.applyRouteState(route);
    } else if (targetWs === 'guide') {
      guideUI.applyRouteState(route);
    }
  }

  navController = createNavigationController({
    window: win,
    document: doc,
    logger,
    getSnapshot: () => ({
      route: collectRouteState(),
      simSnapshot: cloneSimState()
    }),
    onRouteApply: (route, meta) => {
      applyRouteToApp(route, { historyState: meta?.historyState || null });
    }
  });

  const handleEscapeKey = (evt) => {
    if (!evt || evt.key !== 'Escape') return;
    const presetsMenu = doc?.getElementById('presets-menu');
    if (presetsMenu && !presetsMenu.classList.contains('hidden')) {
      simulatorUI.togglePresetsMenu(false);
    }
    const rankerSettingsMenu = doc?.getElementById('dr-settings-menu');
    if (rankerSettingsMenu && !rankerSettingsMenu.classList.contains('hidden')) {
      dealRankerUI.toggleSettingsMenu(false);
    }
    const dbgPanel = doc?.getElementById('debug-drawer-panel');
    if (dbgPanel && !dbgPanel.classList.contains('hidden')) {
      debugUI.toggleDrawer(false);
    }
    const explainModal = doc?.getElementById('dr-explain-modal');
    if (explainModal && !explainModal.classList.contains('hidden')) {
      dealRankerUI.closeListingExplain();
    }
    const intakeModal = doc?.getElementById('dr-intake-modal');
    if (intakeModal && !intakeModal.classList.contains('hidden')) {
      dealRankerUI.closeManualIntakeModal();
    }
    if (dealRankerUI.isHumanGateModalOpen?.() && !dealRankerUI.isHumanGateCanvasFocused?.()) {
      dealRankerUI.minimizeHumanGateModal();
    }
  };
  if (doc && typeof doc.addEventListener === 'function') {
    doc.addEventListener('keydown', handleEscapeKey);
  }

  simulatorUI.init();
  marketUI.init();
  dealRankerUI.init();
  complexExplorerUI.init();
  guideUI.init();
  debugUI.init();

  const initialRoute = parseRoute(win?.location || '/');
  if (initialRoute.hasExplicitWorkspace) {
    applyRouteToApp(initialRoute, { historyState: win?.history?.state || null });
    navController.syncUrl(
      collectRouteState(initialRoute.workspace, initialRoute),
      { historyMode: 'replace', extraState: { simSnapshot: cloneSimState() } }
    );
  } else {
    navController.syncUrl(
      collectRouteState(store.getState().activeWorkspace || 'simulator'),
      { historyMode: 'replace', extraState: { simSnapshot: cloneSimState() } }
    );
  }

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

  systemUpdater = createSystemUpdater({
    apiClient,
    document: doc,
    window: win,
    logger,
    showToast: simulatorUI.showSimToast,
    flushStateSave: () => flushStateSave(false),
    pollIntervalMs: options.healthPollIntervalMs ?? 15000,
    restartPollMs: options.restartPollMs ?? 350,
    restartTimeoutMs: options.restartTimeoutMs ?? 90000,
    reloadPage: options.reloadPage
  });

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
          }
          dealRankerUI.hydrate({
            listings: Array.isArray(boot?.listings) ? boot.listings : [],
            rankerMeta: boot?.rankerMeta || {},
            searchMeta: boot?.rankerMeta?.searchMeta || {},
            yad2Collector: boot?.yad2Collector || null
          });
          complexExplorerUI.refreshWs3CrossMatches();

          const liveRoute = parseRoute(win?.location || '/');
          if (initialRoute.hasExplicitWorkspace || userNavigatedDuringBoot) {
            store.getState().activeWorkspace = store.resolveWorkspace(liveRoute.workspace);
            simulatorUI.syncInputsFromState();
            simulatorUI.recalculateAndRender();
            applyRouteToApp(liveRoute, { historyState: win?.history?.state || null });
            navController.syncUrl(
              collectRouteState(liveRoute.workspace, liveRoute),
              { historyMode: 'replace', extraState: { simSnapshot: cloneSimState() } }
            );
          } else {
            simulatorUI.syncInputsFromState();
            simulatorUI.recalculateAndRender();
            const savedWs = store.resolveWorkspace(store.getState().activeWorkspace || 'simulator');
            simulatorUI.switchWorkspace(savedWs, { fromRouter: true, silent: true });
            navController.syncUrl(
              collectRouteState(savedWs),
              { historyMode: 'replace', extraState: { simSnapshot: cloneSimState() } }
            );
          }

          isBootstrapped = true;
          void systemUpdater?.checkNow();
          logger.log('info', 'main', 'sqlite_hydrated', {
            hasState: Boolean(boot?.state),
            listingsCount: Array.isArray(boot?.listings) ? boot.listings.length : 0
          });
        } catch (err) {
          logger.warn('main', 'bootstrap_failed_fallback', { error: err?.message || String(err) });
          dealRankerUI.hydrate({ listings: [] });
          isBootstrapped = true;
          void systemUpdater?.checkNow();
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
    guideUI,
    debugUI,
    simulatorBridge,
    router: navController,
    systemUpdater,
    readyPromise,
    flushStateSave,
    destroy: () => {
      if (doc && typeof doc.removeEventListener === 'function') {
        doc.removeEventListener('keydown', handleEscapeKey);
      }
      navController?.destroy();
      systemUpdater?.destroy();
      unsubStateSave();
      if (stateSaveTimer) clearTimeout(stateSaveTimer);
      marketUI.destroy?.();
      dealRankerUI.destroy?.();
      complexExplorerUI.destroy?.();
      guideUI.destroy?.();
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
