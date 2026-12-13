import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

import { createLogger } from '../src/core/app-logger.js';
import * as SimEngine from '../src/core/sim-engine.js';
import { createStore } from '../src/core/app-store.js';
import * as MarketEngine from '../src/core/market-engine.js';
import { createClient as createOverClient } from '../src/core/over-api.js';
import * as Yad2PassiveParser from '../src/core/yad2-parser.js';
import * as LlmAdParser from '../src/core/llm-ad-parser.js';
import * as DealRanker from '../src/core/deal-ranker.js';
import { bootstrapClientApp } from '../src/client/main.js';
import { createMarketUI } from '../src/client/workspaces/market-ui.js';
import { createDealRankerUI } from '../src/client/workspaces/deal-ranker-ui.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const htmlTemplate = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');

function createDomTestRig(extraWin = {}) {
  const dom = new JSDOM(htmlTemplate, { url: 'http://127.0.0.1:8787/' });
  const { window } = dom;
  const { document } = window;
  if (window.HTMLCanvasElement) {
    window.HTMLCanvasElement.prototype.getContext = () => null;
  }
  Object.assign(window, extraWin);

  const logger = createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
  const store = createStore({ simEngine: SimEngine, storageImpl: null, logger });
  const overApi = createOverClient({ fetchImpl: async () => ({ ok: false, status: 503, text: async () => '' }), logger });

  const app = bootstrapClientApp({
    document,
    window,
    appLogger: logger,
    appStore: store,
    simEngine: SimEngine,
    marketEngine: MarketEngine,
    overApi,
    yad2Parser: Yad2PassiveParser,
    llmAdParser: LlmAdParser,
    dealRanker: DealRanker,
    enableServerLogs: false
  });

  return { dom, window, document, logger, store, overApi, app };
}

describe('Phase N1 Modular Client Workspaces (JSDOM)', () => {
  it('Workspace 1: Boots cleanly, renders KPIs & heatmap, handles delegated actions, capital sync & heatmap selection', () => {
    const { document, store, app } = createDomTestRig();

    expect(document.getElementById('kpi-re-cagr').textContent).toMatch(/%$/);
    expect(document.getElementById('yearly-table-body').querySelectorAll('tr').length).toBeGreaterThanOrEqual(10);

    // Click delegated mode switch to Kablan
    document.getElementById('btn-mode-kablan').click();
    expect(store.getState().mode).toBe('kablan');
    expect(document.getElementById('param-kablan-cell').classList.contains('hidden')).toBe(false);

    // Click delegated payment plan 20/80
    document.getElementById('btn-plan-20').click();
    expect(store.getState().paymentPlanUpfront).toBeCloseTo(0.20, 4);

    // Switch back to Yad2 and click a heatmap cell at 4.0% / pbYear 7
    document.getElementById('btn-mode-yad2').click();
    const cell = document.querySelector('#heatmap-body td[data-action="select-heatmap-cell"][data-rate="4"][data-pb-year="7"]');
    expect(cell).not.toBeNull();
    /** @type {HTMLElement} */ (cell).click();
    expect(store.getState().mortgageRate).toBe(4);
    expect(store.getState().pbYear).toBe(7);
    expect(store.getState().noPb).toBe(false);

    // Add capital source & trigger recalcPriceFromEquity
    const addBtn = document.querySelector('[data-action="add-capital-source"]');
    /** @type {HTMLElement} */ (addBtn).click();
    expect(store.getState().capitalSources).toHaveLength(3);

    const recalcBtn = document.querySelector('[data-action="recalc-price-from-equity"]');
    /** @type {HTMLElement} */ (recalcBtn).click();
    // 600K + 50K = 650K / 0.25 = 2,600,000
    expect(store.getState().propertyPrice).toBe(2600000);

    app.destroy();
  });

  it('Workspace 2: MarketUI.injectIntoSimulator rounds correctly and updates Simulator state + UI', () => {
    const logger = createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
    const store = createStore({ simEngine: SimEngine, storageImpl: null, logger });
    const marketUI = createMarketUI({ marketEngine: MarketEngine, appStore: store, appLogger: logger });

    const mockState = {
      propertyPrice: 2400000,
      equityPct: 25,
      capitalSources: [{ id: 1, name: 'equity', amount: 600000, type: 'equity', costRate: 0 }],
      advanced: { pbUplift: 30, appreciation: 2.0 }
    };
    const calls = [];
    const res = marketUI.injectIntoSimulator(
      { propertyPrice: 2272500, pbUplift: 49.62, injectAppreciation: true, appreciation: 5.38 },
      {
        state: mockState,
        syncDefaultEquityToRequired: () => calls.push('syncEquity'),
        syncInputsFromState: () => calls.push('syncInputs'),
        recalculateAndRender: () => calls.push('recalc')
      }
    );

    expect(res.injected).toBe(true);
    expect(mockState.propertyPrice).toBe(2270000);
    expect(mockState.advanced.pbUplift).toBeCloseTo(49.6, 5);
    expect(mockState.advanced.appreciation).toBeCloseTo(5.5, 5);
    expect(calls.join(',')).toBe('syncEquity,syncInputs,recalc');
  });

  it('Workspace 3: Saved searches, collector settings, manual collection with human gate, and collectorHealth telemetry', async () => {
    const savedPatches = [];
    const confirmCalls = [];
    const dom = new JSDOM(htmlTemplate, { url: 'http://127.0.0.1:8787/' });
    const logger = createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
    const store = createStore({ simEngine: SimEngine, storageImpl: null, logger });

    const drUi = createDealRankerUI({
      dealRanker: DealRanker,
      yad2Parser: Yad2PassiveParser,
      llmAdParser: LlmAdParser,
      marketEngine: MarketEngine,
      simEngine: SimEngine,
      appStore: store,
      appLogger: logger,
      document: dom.window.document,
      window: dom.window,
      onSaveYad2Config: async (patch) => {
        savedPatches.push(patch);
        return {
          config: patch.config || { minDelayMs: 8000, maxDelayMs: 20000, maxSearchPagesPerRun: 30, maxAdPagesPerRun: 60, maxSearchPagesPerDay: 30, maxAdPagesPerDay: 60, includePass2: true },
          savedSearches: patch.savedSearches || drUi.getState().savedSearches
        };
      },
      onStartYad2Collect: async (opts) => {
        opts.onStarted?.({ jobId: 'col_test_1', searchUrlsCount: opts.searchUrls.length });
        opts.onPaused?.({
          jobId: 'col_test_1',
          status: 'paused_human',
          pauseInfo: {
            code: 'captcha_or_challenge',
            reasonHe: 'זוהה אתגר אבטחה או CAPTCHA בעמוד יד2.',
            url: opts.searchUrls[0],
            phase: 'pass1'
          }
        });
        expect(dom.window.document.getElementById('dr-human-gate-card').classList.contains('hidden')).toBe(false);
        expect(dom.window.document.getElementById('dr-human-gate-reason').textContent).toContain('CAPTCHA');
        await drUi.confirmHumanGate();
        opts.onResumed?.({ jobId: 'col_test_1', action: 'revalidate' });
        expect(dom.window.document.getElementById('dr-human-gate-card').classList.contains('hidden')).toBe(true);

        const finalListings = [
          {
            canonicalId: 'yad2:c1',
            sourceId: 'c1',
            url: 'https://www.yad2.co.il/realestate/item/c1',
            street: 'ביאליק',
            houseNumber: '10',
            city: 'רמת גן',
            price: 2150000,
            rooms: 3,
            sqm: 70,
            description: 'דירה מוארת עם פוטנציאל פינוי בינוי.'
          }
        ];
        opts.onPageCaptured?.({
          jobId: 'col_test_1',
          phase: 'pass1',
          page: 1,
          count: 1,
          addedCount: 1,
          pass2Queued: 1,
          pass2SkippedStored: 0,
          dailyQuota: { dayKey: '2026-12-01', searchPagesVisited: 1, adPagesVisited: 1, runsCount: 1 },
          listings: finalListings
        });
        return {
          ok: true,
          jobId: 'col_test_1',
          scorecard: { runId: 'col_test_1', type: 'yad2-collector', status: 'completed', searchPagesVisited: 1, adPagesVisited: 1, descriptionsCaptured: 1, cacheHits: 0 },
          dailyQuota: { dayKey: '2026-12-01', searchPagesVisited: 1, adPagesVisited: 1, runsCount: 1 },
          listings: finalListings
        };
      },
      onConfirmYad2Human: async (jobId, action) => {
        confirmCalls.push({ jobId, action });
        return { ok: true, jobId, action };
      }
    });

    await drUi.addCurrentSearchToSaved();
    expect(drUi.getState().savedSearches).toHaveLength(1);
    dom.window.document.getElementById('dr-custom-search-url').value = 'https://www.yad2.co.il/realestate/forsale?multiCity=6300';
    await drUi.addCustomSearchUrl();
    expect(drUi.getState().savedSearches).toHaveLength(2);

    const firstId = drUi.getState().savedSearches[0].id;
    await drUi.toggleSavedSearch(firstId);
    expect(drUi.getState().savedSearches[0].enabled).toBe(false);
    await drUi.removeSavedSearch(firstId);
    expect(drUi.getState().savedSearches).toHaveLength(1);

    dom.window.document.getElementById('dr-col-min-delay').value = '9';
    dom.window.document.getElementById('dr-col-max-delay').value = '22';
    await drUi.saveCollectorSettings();
    expect(savedPatches.some((p) => p.config && p.config.minDelayMs === 9000 && p.config.maxDelayMs === 22000)).toBe(true);

    await drUi.startYad2Collection();
    expect(confirmCalls).toEqual([{ jobId: 'col_test_1', action: 'revalidate' }]);
    expect(drUi.getState().listings).toHaveLength(1);
    expect(logger.getCollectorHealth().totalStored).toBe(1);
    expect(logger.getCollectorHealth().searchPagesToday).toBe(1);
    drUi.destroy();
  });

  it('Workspace 3: hydrate() attaches to paused collector job from bootstrap and supports skip_page', async () => {
    const attached = [];
    const confirmCalls = [];
    const dom = new JSDOM(htmlTemplate, { url: 'http://127.0.0.1:8787/' });
    const logger = createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
    const store = createStore({ simEngine: SimEngine, storageImpl: null, logger });

    const drUi = createDealRankerUI({
      dealRanker: DealRanker,
      yad2Parser: Yad2PassiveParser,
      marketEngine: MarketEngine,
      simEngine: SimEngine,
      appStore: store,
      appLogger: logger,
      document: dom.window.document,
      window: dom.window,
      startHydrated: false,
      onAttachYad2Stream: async (jobId) => {
        attached.push(jobId);
        return { ok: true, jobId, listings: [] };
      },
      onConfirmYad2Human: async (jobId, action) => {
        confirmCalls.push({ jobId, action });
        return { ok: true, jobId, action };
      }
    });

    drUi.hydrate({
      listings: [],
      yad2Collector: {
        config: { minDelayMs: 8000, maxDelayMs: 20000, maxSearchPagesPerRun: 30, maxAdPagesPerRun: 60, maxSearchPagesPerDay: 30, maxAdPagesPerDay: 60, includePass2: true },
        dailyQuota: { dayKey: '2026-12-01', searchPagesVisited: 2, adPagesVisited: 3, runsCount: 1 },
        savedSearches: [{ id: 's1', label: 'רמת גן', url: 'https://www.yad2.co.il/realestate/forsale?multiCity=8600', enabled: true }],
        activeJob: {
          jobId: 'yad2_paused_boot',
          status: 'paused_human',
          pauseInfo: {
            code: 'http_blocked',
            httpStatus: 403,
            reasonHe: 'גישה נדחתה (HTTP 403 Forbidden) מיד2.',
            url: 'https://www.yad2.co.il/realestate/forsale?multiCity=8600',
            phase: 'pass1'
          }
        }
      }
    });

    expect(attached).toEqual(['yad2_paused_boot']);
    expect(dom.window.document.getElementById('dr-human-gate-card').classList.contains('hidden')).toBe(false);
    expect(dom.window.document.getElementById('dr-human-gate-reason').textContent).toContain('403');
    await drUi.skipHumanGate();
    expect(confirmCalls).toEqual([{ jobId: 'yad2_paused_boot', action: 'skip_page' }]);
    drUi.destroy();
  });

  it('Debug Drawer toggles open via Ctrl+Shift+D and supports verbose toggle & bundle export', () => {
    const { document, app } = createDomTestRig();
    const drawer = document.getElementById('debug-drawer-panel');
    expect(drawer.classList.contains('hidden')).toBe(true);

    const keyEvt = new (document.defaultView.KeyboardEvent)('keydown', { key: 'D', ctrlKey: true, shiftKey: true });
    document.dispatchEvent(keyEvt);
    expect(drawer.classList.contains('hidden')).toBe(false);

    expect(document.getElementById('dbg-btn-mode')).not.toBeNull();
    document.getElementById('dbg-btn-mode').click();
    expect(app.appLogger.isDebugMode()).toBe(true);
    const bundle = app.debugUI.exportDebugBundle();
    expect(bundle.stateSnapshot.simulator.propertyPrice).toBe(2400000);
    expect(bundle.stateSnapshot.complexes).toBeTruthy();
    expect(bundle.stateSnapshot.complexes).toHaveProperty('city');

    // Scorecard Strip reads appLogger.getLatestRun() directly (no nested .scorecard bug)
    const runId = app.appLogger.startRun('deal-ranker', {});
    app.appLogger.endRun(runId, { total: 4, verified: 3, gisInside: 2, cacheHits: 2, cacheMisses: 2, apiErrors: 0 });
    app.debugUI.renderDrawer();
    const stripHtml = document.getElementById('dbg-scorecard-strip').innerHTML;
    expect(stripHtml).toContain('3/4');
    expect(stripHtml).toContain('50%');

    app.destroy();
  });

  it('Debug Drawer merges /api/logs server telemetry when clicking debug-refresh-server-logs and clears cleanly', async () => {
    const dom = new JSDOM(htmlTemplate, { url: 'http://127.0.0.1:8787/' });
    const { window } = dom;
    const { document } = window;
    if (window.HTMLCanvasElement) window.HTMLCanvasElement.prototype.getContext = () => null;

    const logger = createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
    const store = createStore({ simEngine: SimEngine, storageImpl: null, logger });
    const overApi = createOverClient({ fetchImpl: async () => ({ ok: false, status: 503, text: async () => '' }), logger });

    const fetchedUrls = [];
    const { createApiClient } = await import('../src/client/api-client.js');
    const apiClient = createApiClient({
      baseUrl: 'http://127.0.0.1:8787',
      fetchImpl: async (url) => {
        fetchedUrls.push(String(url));
        if (String(url).includes('/api/bootstrap')) {
          return new Response(JSON.stringify({ ok: true, state: null, rankerMeta: null, listings: [], agyStatus: null }), { status: 200 });
        }
        if (String(url).includes('/api/logs')) {
          return new Response(JSON.stringify({
            ok: true,
            count: 1,
            entries: [
              { ts: '2026-12-01T12:00:00.000Z', level: 'info', module: 'server', event: 'server_test_heartbeat', meta: { port: 8787 } }
            ]
          }), { status: 200 });
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
      window,
      logger
    });

    const app = bootstrapClientApp({
      document,
      window,
      appLogger: logger,
      appStore: store,
      simEngine: SimEngine,
      marketEngine: MarketEngine,
      overApi,
      yad2Parser: Yad2PassiveParser,
      llmAdParser: LlmAdParser,
      dealRanker: DealRanker,
      apiClient,
      enableServerLogs: false
    });
    await app.readyPromise;

    logger.info('client-test', 'client_local_event', { ok: true });
    const serverLogsBtn = document.getElementById('dbg-btn-server-logs');
    expect(serverLogsBtn).not.toBeNull();
    serverLogsBtn.click();
    await new Promise((r) => setTimeout(r, 30));

    expect(fetchedUrls.some((u) => u.includes('/api/logs?limit=150'))).toBe(true);
    const bodyHtml = document.getElementById('dbg-log-body').innerHTML;
    expect(bodyHtml).toContain('server_test_heartbeat');
    expect(bodyHtml).toContain('client_local_event');

    app.debugUI.clearLogs();
    expect(document.getElementById('dbg-log-body').innerHTML).not.toContain('server_test_heartbeat');
    app.destroy();
  });

  it('Workspace 1: loadPreset emits state:saved, Kablan idle cash subtracts buyCosts, yearly table drops Year 1', () => {
    const { document, store, app } = createDomTestRig();
    let savedEvents = 0;
    store.on('state:saved', () => { savedEvents++; });

    // Yearly table drops Year 1 (starts at Year 2) and renders >= 19 rows
    const firstYearCell = document.getElementById('yearly-table-body').querySelector('tr td');
    expect(firstYearCell.textContent.trim().startsWith('2')).toBe(true);

    // Switch to Kablan 10/90 preset (test3): equity 600K - upfront 240K - buyCosts 120K = 240K idle cash
    app.simulatorUI.loadPreset('test3');
    expect(savedEvents).toBeGreaterThanOrEqual(1);
    expect(store.getState().mode).toBe('kablan');
    expect(document.getElementById('lbl-kablan-idle').textContent).toBe('₪240K');

    app.destroy();
  });

  it('Workspace 2: runLiveAnalysis, inspectByAddress (identity.gush), inspectByGushHelka & datalist population work end-to-end', async () => {
    const dom = new JSDOM(htmlTemplate, { url: 'http://127.0.0.1:8787/' });
    const { window } = dom;
    const { document } = window;
    if (window.HTMLCanvasElement) window.HTMLCanvasElement.prototype.getContext = () => null;

    const mockFetch = async (url) => {
      if (url.includes('/deals/settlements')) {
        return new Response(JSON.stringify([{ settlement: 'רמת גן' }, { settlement: 'גבעתיים' }]), { status: 200 });
      }
      if (url.includes('/deals/areas')) {
        return new Response(JSON.stringify({ settlement: 'רמת גן', neighbourhoods: [{ name: 'הלל', parcels: 50 }] }), { status: 200 });
      }
      if (url.includes('/deals/search')) {
        return new Response(JSON.stringify({
          total: 4,
          data: [
            { deal_date: '2025-02-01', deal_amount: 2100000, deal_nature: 'דירה בבית קומות', asset_area: 70, room_num: 3, year_built: 1968, portion: 1, gush: '6200', chelka: '1', sub_chelka: '1' },
            { deal_date: '2025-03-01', deal_amount: 2150000, deal_nature: 'דירה בבית קומות', asset_area: 70, room_num: 3, year_built: 1970, portion: 1, gush: '6200', chelka: '2', sub_chelka: '1' },
            { deal_date: '2025-04-01', deal_amount: 3420000, deal_nature: 'דירה בבית קומות', asset_area: 95, room_num: 4, year_built: 2023, portion: 1, gush: '6200', chelka: '3', sub_chelka: '1' },
            { deal_date: '2025-05-01', deal_amount: 3450000, deal_nature: 'דירה בבית קומות', asset_area: 95, room_num: 4, year_built: 2024, portion: 1, gush: '6200', chelka: '4', sub_chelka: '1' }
          ]
        }), { status: 200 });
      }
      if (url.includes('/deals/series')) {
        expect(url).toContain(encodeURIComponent(MarketEngine.PRIMARY_APT_NATURE));
        return new Response(JSON.stringify([
          { year: 2016, deals: 20, median_ppsqm_normalized: 22000 },
          { year: 2025, deals: 20, median_ppsqm_normalized: 36000 }
        ]), { status: 200 });
      }
      if (url.includes('/nadlan/address')) {
        return new Response(JSON.stringify({
          data: [{
            identity: { gush: 6204, helka: 410, settlement: 'רמת גן', point: { lon: 34.8163, lat: 32.0921 }, addresses: [{ street: 'ביאליק', house: 10 }] },
            sources: { gazetteer: { fields: { building_year_min: 1965, n_dwellings: 16, floors_max: 4 } } },
            stat_area: { socio: { eshkol: 7 } }
          }]
        }), { status: 200 });
      }
      if (url.includes('/nadlan/parcel/6204/410/deals')) {
        return new Response(JSON.stringify({
          total: 1,
          data: [{ date: '2025-01-15', amount: 2300000, nature: 'דירה בבית קומות', area_sqm: 70, rooms: 3, year_built: 1965, portion_fraction: 1 }]
        }), { status: 200 });
      }
      if (url.includes('append_gis_urban_renewal')) {
        return new Response(JSON.stringify({
          type: 'FeatureCollection',
          features: [{
            type: 'Feature',
            properties: { ShemMitcha: 'מתחם ביאליק', TeurMaslul: 'פינוי בינוי', taarichTok: '2020-01-01', yachadKaya: '40', yachadMutz: '120', Kishur: 'https://mavat.example/plan' },
            geometry: { type: 'Polygon', coordinates: [[[34.810, 32.088], [34.822, 32.088], [34.822, 32.096], [34.810, 32.096], [34.810, 32.088]]] }
          }]
        }), { status: 200 });
      }
      return new Response('Not found', { status: 404 });
    };

    const logger = createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
    const store = createStore({ simEngine: SimEngine, storageImpl: null, logger });
    const overApi = createOverClient({ fetchImpl: mockFetch, storageImpl: null, logger, maxRetries: 0 });

    const app = bootstrapClientApp({
      document,
      window,
      appLogger: logger,
      appStore: store,
      simEngine: SimEngine,
      marketEngine: MarketEngine,
      overApi,
      yad2Parser: Yad2PassiveParser,
      llmAdParser: LlmAdParser,
      dealRanker: DealRanker,
      enableServerLogs: false
    });

    // Switching workspace loads cities & areas datalists
    app.simulatorUI.switchWorkspace('market');
    await new Promise((r) => setTimeout(r, 30));
    expect(document.getElementById('me-cities-datalist').innerHTML).toContain('רמת גן');
    expect(document.getElementById('me-neighbourhoods-datalist').innerHTML).toContain('הלל');

    // Run live market analysis & check transparency bar uses stats.raw/stats.clean
    await app.marketUI.runLiveAnalysis();
    expect(document.getElementById('me-results-area').classList.contains('hidden')).toBe(false);
    expect(document.getElementById('me-transparency-bar').textContent).toContain('4');
    expect(document.getElementById('me-pb-uplift').textContent).toContain('%');

    // Inspect by address (uses first.identity.gush/helka and renders row.dateIso + GIS mavat link)
    document.getElementById('me-insp-street').value = 'ביאליק';
    document.getElementById('me-insp-number').value = '10';
    await app.marketUI.inspectByAddress();
    expect(document.getElementById('me-insp-gush').value).toBe('6204');
    expect(document.getElementById('me-insp-helka').value).toBe('410');
    expect(document.getElementById('me-insp-gis-banner').innerHTML).toContain('מתחם ביאליק');
    expect(document.getElementById('me-insp-gis-banner').innerHTML).toContain('https://mavat.example/plan');
    expect(document.getElementById('me-insp-deals-tbody').innerHTML).toContain('2025-01-15');

    // Non-existent parcel surfaces warning instead of rendering an empty card
    document.getElementById('me-insp-gush').value = '9999';
    document.getElementById('me-insp-helka').value = '999';
    await app.marketUI.inspectByGushHelka();
    expect(document.getElementById('me-status-banner').textContent).toContain('9999/999');

    app.destroy();
  });

  it('Workspace 3: Search URLs, searchMeta dictionary sync, Gemini {ok,enrichedByCanonicalId} & loadListingIntoSimulator', async () => {
    const dom = new JSDOM(htmlTemplate, { url: 'http://127.0.0.1:8787/' });
    const { window } = dom;
    const { document } = window;
    if (window.HTMLCanvasElement) window.HTMLCanvasElement.prototype.getContext = () => null;

    const openedTabs = [];
    window.open = (u) => {
      openedTabs.push(u);
      return /** @type {any} */ ({});
    };

    const logger = createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
    const store = createStore({ simEngine: SimEngine, storageImpl: null, logger });
    const overApi = createOverClient({
      fetchImpl: async (url) => {
        if (url.includes('/deals/search')) {
          return new Response(JSON.stringify({
            total: 2,
            data: [
              { deal_date: '2025-02-01', deal_amount: 3600000, deal_nature: 'דירה בבית קומות', asset_area: 90, room_num: 4, year_built: 2024, portion: 1 }
            ]
          }), { status: 200 });
        }
        return new Response('[]', { status: 200 });
      },
      storageImpl: null,
      logger
    });

    const app = bootstrapClientApp({
      document,
      window,
      appLogger: logger,
      appStore: store,
      simEngine: SimEngine,
      marketEngine: MarketEngine,
      overApi,
      yad2Parser: Yad2PassiveParser,
      llmAdParser: LlmAdParser,
      dealRanker: DealRanker,
      enableServerLogs: false
    });

    // 1. Search URL must be valid https://www.yad2.co.il/... (not [object Object]) and omit multiCity when multiNeighborhood is set
    const activeUrl = app.dealRankerUI.getActiveYad2SearchUrl();
    expect(activeUrl.startsWith('https://www.yad2.co.il/')).toBe(true);
    expect(activeUrl).not.toContain('multiCity=');
    expect(activeUrl).toContain('multiNeighborhood=1477');
    expect(activeUrl).toContain('propertyCondition=2%2C3%2C5');

    // 2. Dictionary searchMeta + listing import populates progress chips
    const searchKey = Yad2PassiveParser.normalizeSearchKey(activeUrl);
    app.dealRankerUI.importRawListings(
      [
        {
          sourceId: 'ad_mid',
          url: 'https://www.yad2.co.il/realestate/item/ad_mid',
          street: 'הרצל',
          houseNumber: '5',
          city: 'רמת גן',
          price: 2100000,
          rooms: 3,
          sqm: 70,
          description: 'דירה משופצת ומרווחת עם 85% חתימות לפינוי בינוי ותוספת 18 מ"ר מובטחת',
          gov: { status: 'verified', ageClass: 'mid_age', gisStatus: 'outside', buildingYearMin: 2005 }
        }
      ],
      'collector',
      {
        [searchKey]: {
          searchKey,
          url: activeUrl,
          totalResults: 120,
          totalPages: 4,
          capturedPages: [1],
          highestCapturedPrice: 2100000,
          updatedAt: '2026-11-28T12:00:00Z'
        }
      }
    );

    const progHtml = document.getElementById('dr-search-progress').innerHTML;
    expect(progHtml).toContain('עמ׳ 1');
    expect(progHtml).toContain('נסרקו 1 עמודים');
    expect(progHtml).toContain('120 תוצאות');
    expect(progHtml).not.toContain('עמ׳ 2');

    // 3. Benchmark fetch updates #dr-new-ppsqm
    await app.dealRankerUI.fetchNeighborhoodBenchmark();
    expect(Number(document.getElementById('dr-new-ppsqm').value)).toBe(40000);

    // 4. LLM claims against outside GIS render credibility contradiction badges
    app.dealRankerUI.hydrate({
      listings: [
        {
          ...app.dealRankerUI.getState().listings[0],
          llm: {
            pb_stage_claimed: 'approved',
            claimed_extra_sqm: 18,
            claimed_developer: 'אזורים',
            condition: 'renovated',
            red_flags: ['ללא מעלית'],
            summary_he: 'דירה מטופחת בבניין עם חתימות.'
          }
        }
      ]
    });

    const storedItem = app.dealRankerUI.getState().listings[0];
    expect(storedItem.llm?.claimed_developer).toBe('אזורים');
    const tblHtml = document.getElementById('dr-table-body').innerHTML;
    expect(tblHtml).toContain('סתירת GIS');
    expect(tblHtml).toContain('דגל 1');
    const inspectorHtml = document.getElementById('dr-inspector-panel').innerHTML;
    expect(inspectorHtml).toContain('אזורים');
    expect(inspectorHtml).toContain('ללא מעלית');
    expect(inspectorHtml).toContain('סתירה');

    // 5. loadListingIntoSimulator preserves noPb=true & 0% appreciation & monthlyRent via SimulatorBridge
    app.dealRankerUI.loadListingIntoSimulator('yad2:ad_mid');
    expect(store.getState().noPb).toBe(true);
    expect(store.getState().propertyPrice).toBe(2100000);
    expect(store.getState().advanced.appreciation).toBe(0);
    expect(store.getState().advanced.monthlyRent).toBeGreaterThan(0);

    app.destroy();
  });

  it('Workspace 3 Phase N3: 2s Auto-Verify (ON default), follow-up pendingAutoVerify, forceAll manual button, clearAllListings & agy UI controls', async () => {
    const dom = new JSDOM(htmlTemplate, { url: 'http://127.0.0.1:8787/' });
    const { window } = dom;
    const { document } = window;
    const postedMsgs = [];
    const winMock = {
      addEventListener: () => {},
      postMessage: (m) => postedMsgs.push(m)
    };
    const logger = createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
    const store = createStore({ simEngine: SimEngine, storageImpl: null, logger });

    const verifyCalls = [];
    let releaseFirstVerify = () => {};
    let firstVerifyBlocked = true;
    let clearedServer = 0;

    const agyRuns = [];
    const agyCancels = [];
    let failNextAgy = false;

    const drUi = createDealRankerUI({
      dealRanker: DealRanker,
      yad2Parser: Yad2PassiveParser,
      llmAdParser: LlmAdParser,
      marketEngine: MarketEngine,
      simEngine: SimEngine,
      appStore: store,
      appLogger: logger,
      document,
      window: winMock,
      autoVerifyDebounceMs: 35,
      autoLlmDebounceMs: 35,
      onVerifyRequested: async (opts) => {
        verifyCalls.push({ retryFailed: opts.retryFailed, forceAll: opts.forceAll });
        const snapshotIds = new Set((opts.listings || []).map((l) => l.canonicalId));
        if (firstVerifyBlocked) {
          firstVerifyBlocked = false;
          await new Promise((resolve) => {
            releaseFirstVerify = () => resolve(undefined);
          });
        }
        return {
          ok: true,
          listings: drUi.getState().listings
            .filter((l) => snapshotIds.has(l.canonicalId))
            .map((l) => ({
              ...l,
              gov: { status: 'verified', ageClass: 'verified_old', gisStatus: 'outside', buildingYearMin: 1968 }
            })),
          scorecard: { runId: 'v_1', total: snapshotIds.size, verified: snapshotIds.size, gisInside: 0, cacheHitRate: 0 }
        };
      },
      onClearListings: async () => { clearedServer++; },
      onAgyStatus: async () => ({
        ok: true,
        available: true,
        defaultModel: 'gemini-4-hydrogen-low',
        models: ['gemini-4-hydrogen-low', 'gemini-4-hydrogen-medium'],
        defaultConcurrency: 4
      }),
      onRunAgy: async (opts) => {
        agyRuns.push(opts);
        if (failNextAgy) {
          failNextAgy = false;
          return {
            ok: true,
            jobId: 'agy_job_err',
            totalQueued: 1,
            cachedSkipped: 0,
            scorecard: {
              verified: 0,
              failed: 1,
              apiErrors: 1,
              cachedSkipped: 0,
              lastError: 'model not recognized'
            }
          };
        }
        opts.onStarted?.({ jobId: 'agy_job_1', totalQueued: 1, cachedSkipped: 0 });
        opts.onItem?.({
          jobId: 'agy_job_1',
          canonicalId: opts.canonicalIds[0],
          completed: 1,
          totalQueued: 1,
          llm: {
            pb_stage_claimed: 'signatures',
            claimed_extra_sqm: 15,
            claimed_developer: null,
            condition: 'livable',
            red_flags: [],
            summary_he: 'בניין עם חתימות.'
          }
        });
        return { ok: true, jobId: 'agy_job_1', totalQueued: 1, cachedSkipped: 0 };
      },
      onCancelAgy: async (jobId) => {
        agyCancels.push(jobId);
        return { ok: true, jobId, status: 'cancelled' };
      }
    });

    drUi.init();
    await new Promise((r) => setTimeout(r, 15));
    expect(document.getElementById('dr-auto-verify').checked).toBe(true);
    expect(document.getElementById('dr-auto-llm').checked).toBe(false);
    expect(document.getElementById('dr-agy-model').value).toBe('gemini-4-hydrogen-low');
    expect(document.getElementById('dr-agy-status-pill').textContent).toContain('agy זמין');

    // Legacy model name in saved rankerMeta migrates cleanly to gemini-4-hydrogen-low
    drUi.hydrate({ rankerMeta: { agyModel: 'gemini-3.8-flash-low' } });
    expect(document.getElementById('dr-agy-model').value).toBe('gemini-4-hydrogen-low');

    // 1. Collector import triggers debounced Auto-Verify
    drUi.importRawListings(
      [{ sourceId: 'a1', street: 'ביאליק', houseNumber: '10', city: 'רמת גן', price: 2100000, rooms: 3, sqm: 68, description: 'דירה עם חתימות לפינוי בינוי.' }],
      'collector'
    );
    await new Promise((r) => setTimeout(r, 60));
    expect(verifyCalls).toHaveLength(1);
    expect(verifyCalls[0].forceAll).toBe(false);

    // 2. While first verify is running, another import arrives -> sets pendingAutoVerify and executes follow-up in finally!
    drUi.importRawListings(
      [{ sourceId: 'a2', street: 'הרואה', houseNumber: '12', city: 'רמת גן', price: 2200000, rooms: 3, sqm: 70 }],
      'collector'
    );
    await new Promise((r) => setTimeout(r, 60));
    expect(drUi.getState().pendingAutoVerify).toBe(true);
    releaseFirstVerify();
    await new Promise((r) => setTimeout(r, 40));
    expect(verifyCalls).toHaveLength(2);
    expect(verifyCalls[1].forceAll).toBe(false);

    // 3. Manual enrich when 0 delta listings remain passes forceAll: true
    await drUi.enrichAndRankAll();
    expect(verifyCalls).toHaveLength(3);
    expect(verifyCalls[2].forceAll).toBe(true);

    // 4. agy Top 10 run streams item into listings & failure banner reports real errors instead of "0 דולגו מהמטמון"
    await drUi.runAgyAnalysis();
    expect(agyRuns).toHaveLength(1);
    expect(agyRuns[0].model).toBe('gemini-4-hydrogen-low');
    expect(drUi.getState().listings.find((l) => l.sourceId === 'a1')?.llm?.pb_stage_claimed).toBe('signatures');

    failNextAgy = true;
    await drUi.runAgyAnalysis({ force: true });
    const statusText = document.getElementById('dr-status-banner').textContent;
    expect(statusText).toContain('נכשל');
    expect(statusText).toContain('model not recognized');
    expect(statusText).not.toContain('דולגו מהמטמון');

    // 5. clearAllListings coordinates server delete cleanly
    drUi.clearAllListings();
    expect(clearedServer).toBe(1);
    expect(drUi.getState().listings).toHaveLength(0);
    expect(document.getElementById('dr-flt-count-all')?.textContent).toBe('0');
    expect(document.getElementById('dr-verdict-card')).toBeNull();

    drUi.destroy();
  });

  it('Workspace 3 Redesign (Option C): Promotes Top-3 rows in place, powers Side Inspector, Watchlist filter, search, column sort & smart-collapse builder', () => {
    const { document, store, app } = createDomTestRig();

    // Initially empty -> search builder drawer is open
    expect(document.getElementById('dr-search-builder-drawer')?.classList.contains('hidden')).toBe(false);

    app.dealRankerUI.hydrate({
      listings: [
        {
          canonicalId: 'yad2:top1',
          sourceId: 'top1',
          url: 'https://www.yad2.co.il/realestate/item/top1',
          street: 'המבדיל',
          houseNumber: '22',
          city: 'רמת גן',
          neighbourhood: 'מרכז העיר א',
          displayAddress: 'המבדיל 22, רמת גן',
          price: 1800000,
          rooms: 3,
          sqm: 68,
          askingPpsqm: 26470,
          starred: true,
          description: 'דירה שקטה ושמורה ללא דייר מוגן.',
          gov: {
            status: 'verified',
            ageClass: 'verified_old',
            gisStatus: 'approved',
            parcelKey: '6204/410',
            govMapUrl: 'https://www.govmap.gov.il/?q=6204/410',
            gisComplex: { name: 'המבדיל', planName: '506-222', mavatUrl: 'https://mavat.example/506-222' }
          },
          llm: { pb_stage_claimed: 'none', claimed_extra_sqm: null, claimed_developer: null, condition: 'livable', red_flags: [], summary_he: 'דירה שקטה.' }
        },
        {
          canonicalId: 'yad2:trap1',
          sourceId: 'trap1',
          url: 'https://www.yad2.co.il/realestate/item/trap1',
          street: 'ביאליק',
          houseNumber: '5',
          city: 'רמת גן',
          neighbourhood: 'מרכז העיר א',
          displayAddress: 'ביאליק 5, רמת גן',
          price: 1500000,
          rooms: 3,
          sqm: 65,
          askingPpsqm: 23076,
          starred: false,
          description: 'דייר מוגן לכל החיים',
          gov: { status: 'verified', ageClass: 'verified_old', gisStatus: 'approved' }
        }
      ]
    });

    // Smart collapse hides the 12-field search builder once listings exist, and toggle re-opens it
    expect(document.getElementById('dr-search-builder-drawer')?.classList.contains('hidden')).toBe(true);
    document.getElementById('dr-btn-toggle-search-builder')?.click();
    expect(document.getElementById('dr-search-builder-drawer')?.classList.contains('hidden')).toBe(false);

    // Top-3 clean pick is promoted directly in the table; severe red flag is NOT promoted
    const top1Row = document.querySelector('#dr-table-body tr[data-canonical-id="yad2:top1"]');
    const trapRow = document.querySelector('#dr-table-body tr[data-canonical-id="yad2:trap1"]');
    expect(top1Row?.getAttribute('data-top-pick')).toBe('1');
    expect(trapRow?.getAttribute('data-top-pick')).toBeNull();
    expect(top1Row?.textContent).toContain('#1');

    // Side Inspector auto-selects Top-1 with full GIS/Mavat/GovMap/LLM/NextStep & 1-click sim load
    const inspector = document.getElementById('dr-inspector-panel');
    expect(inspector?.innerHTML).toContain('המבדיל 22, רמת גן');
    expect(inspector?.innerHTML).toContain('אלפא שקטה GIS');
    expect(inspector?.innerHTML).toContain('506-222');
    expect(inspector?.innerHTML).toContain('https://www.govmap.gov.il/?q=6204/410');
    expect(inspector?.innerHTML).toContain('https://mavat.example/506-222');
    expect(inspector?.innerHTML).toContain('דירה שקטה.');

    // Sorting by price puts cheaper trap1 first, while top1 keeps its #1 highlight in place!
    document.getElementById('dr-sort-price')?.click();
    const orderedIds = [...document.querySelectorAll('#dr-table-body tr[data-canonical-id]')].map((tr) => tr.getAttribute('data-canonical-id'));
    expect(orderedIds).toEqual(['yad2:trap1', 'yad2:top1']);
    expect(document.querySelector('#dr-table-body tr[data-canonical-id="yad2:top1"]')?.getAttribute('data-top-pick')).toBe('1');

    // Clicking a row updates the Side Inspector immediately
    /** @type {HTMLElement|null} */ (document.querySelector('#dr-table-body tr[data-canonical-id="yad2:trap1"]'))?.click();
    expect(document.getElementById('dr-inspector-panel')?.innerHTML).toContain('ביאליק 5, רמת גן');

    // Watchlist filter shows only starred listings & inline counts match
    expect(document.getElementById('dr-flt-count-all')?.textContent).toBe('2');
    expect(document.getElementById('dr-flt-count-watchlist')?.textContent).toBe('1');
    document.getElementById('dr-flt-watchlist')?.click();
    expect(document.querySelectorAll('#dr-table-body tr[data-canonical-id]')).toHaveLength(1);
    expect(document.querySelector('#dr-table-body tr[data-canonical-id="yad2:top1"]')).not.toBeNull();

    // Quick street search narrows table
    document.getElementById('dr-flt-all')?.click();
    app.dealRankerUI.setTableSearchQuery('המבדיל');
    expect(document.querySelectorAll('#dr-table-body tr[data-canonical-id]')).toHaveLength(1);
    app.dealRankerUI.setTableSearchQuery('');

    // 1-click load into simulator from Side Inspector works
    /** @type {HTMLElement|null} */ (document.querySelector('#dr-table-body tr[data-canonical-id="yad2:top1"]'))?.click();
    const loadBtn = /** @type {HTMLElement|null} */ (document.querySelector('#dr-inspector-panel [data-action="ranker-load-sim"][data-canonical-id="yad2:top1"]'));
    expect(loadBtn).not.toBeNull();
    loadBtn?.click();
    expect(store.getState().propertyPrice).toBe(1800000);
    expect(store.getState().activeWorkspace).toBe('simulator');

    app.destroy();
  });

  it('HTML5 Router: Tracks multi-step Back/Forward history across tabs, replaceState filters, and atomic cross-workspace parcel jumps', async () => {
    const { window, document, store, app } = createDomTestRig();
    const waitTick = () => new Promise((r) => setTimeout(r, 25));

    // Initial root '/' canonicalizes via replaceState to '/simulator'
    expect(window.location.pathname).toBe('/simulator');
    expect(document.getElementById('ws-tab-simulator')?.getAttribute('aria-current')).toBe('page');

    // Step 1: Switch to Tab 3 (Ranker) -> pushState '/ranker'
    document.getElementById('ws-tab-ranker')?.click();
    expect(window.location.pathname).toBe('/ranker');
    expect(document.getElementById('ws-tab-ranker')?.getAttribute('aria-current')).toBe('page');
    const lenAfterRanker = window.history.length;

    // Step 2: In-place filter -> replaceState '/ranker?filter=gis' without adding history entry
    const gisBtn = /** @type {HTMLElement|null} */ (document.querySelector('[data-action="ranker-set-filter"][data-filter="gis"]'));
    expect(gisBtn).not.toBeNull();
    gisBtn?.click();
    expect(window.location.pathname).toBe('/ranker');
    expect(window.location.search).toContain('filter=gis');
    expect(window.history.length).toBe(lenAfterRanker);

    // Step 3: Switch to Tab 4 (Complexes) -> pushState '/complexes'
    document.getElementById('ws-tab-complexes')?.click();
    expect(window.location.pathname).toBe('/complexes');
    const lenAfterComplexes = window.history.length;
    expect(lenAfterComplexes).toBe(lenAfterRanker + 1);

    // Step 4: Atomic cross-workspace parcel jump -> single pushState '/market/inspector?gush=6204&helka=410'
    await app.complexExplorerUI.inspectComplexParcel('6204', '410');
    expect(window.location.pathname).toBe('/market/inspector');
    expect(window.location.search).toContain('gush=6204');
    expect(window.location.search).toContain('helka=410');
    expect(window.history.length).toBe(lenAfterComplexes + 1);
    expect(/** @type {HTMLInputElement} */ (document.getElementById('me-insp-gush')).value).toBe('6204');
    expect(/** @type {HTMLInputElement} */ (document.getElementById('me-insp-helka')).value).toBe('410');

    // Back 1 -> '/complexes'
    window.history.back();
    await waitTick();
    expect(window.location.pathname).toBe('/complexes');
    expect(document.getElementById('workspace-complexes')?.classList.contains('hidden')).toBe(false);

    // Back 2 -> '/ranker?filter=gis' (restores filter without calling pushState)
    window.history.back();
    await waitTick();
    expect(window.location.pathname).toBe('/ranker');
    expect(app.dealRankerUI.getState().filter).toBe('gis');
    expect(document.getElementById('workspace-ranker')?.classList.contains('hidden')).toBe(false);

    // Back 3 -> '/simulator'
    window.history.back();
    await waitTick();
    expect(window.location.pathname).toBe('/simulator');
    expect(store.getState().activeWorkspace).toBe('simulator');
    expect(document.getElementById('workspace-simulator')?.classList.contains('hidden')).toBe(false);

    // Forward stack preserved all the way back to '/market/inspector?gush=6204&helka=410'
    window.history.forward();
    await waitTick();
    expect(window.location.pathname).toBe('/ranker');
    expect(app.dealRankerUI.getState().filter).toBe('gis');

    window.history.forward();
    await waitTick();
    expect(window.location.pathname).toBe('/complexes');

    window.history.forward();
    await waitTick();
    expect(window.location.pathname).toBe('/market/inspector');
    expect(document.getElementById('workspace-market')?.classList.contains('hidden')).toBe(false);
    expect(/** @type {HTMLInputElement} */ (document.getElementById('me-insp-gush')).value).toBe('6204');

    app.destroy();
  });

  it('HTML5 Router: Deep-link URL overrides SQLite saved activeWorkspace during boot hydration', async () => {
    const dom = new JSDOM(htmlTemplate, { url: 'http://127.0.0.1:8787/ranker?filter=drops&drawer=llm' });
    const { window } = dom;
    const { document } = window;
    if (window.HTMLCanvasElement) {
      window.HTMLCanvasElement.prototype.getContext = () => null;
    }

    const logger = createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
    const store = createStore({ simEngine: SimEngine, storageImpl: null, logger });
    const overApi = createOverClient({ fetchImpl: async () => ({ ok: false, status: 503, text: async () => '' }), logger });

    const apiClient = {
      bootstrap: async () => ({
        state: { activeWorkspace: 'simulator', propertyPrice: 2450000 },
        listings: [],
        rankerMeta: { searchMeta: {} },
        yad2Collector: null
      }),
      createServerOverApi: () => overApi,
      saveState: async () => ({ ok: true }),
      saveRankerMeta: async () => ({ ok: true }),
      getAgyStatus: async () => ({ available: false })
    };

    const app = bootstrapClientApp({
      document,
      window,
      appLogger: logger,
      appStore: store,
      simEngine: SimEngine,
      marketEngine: MarketEngine,
      overApi,
      yad2Parser: Yad2PassiveParser,
      llmAdParser: LlmAdParser,
      dealRanker: DealRanker,
      apiClient,
      enableServerLogs: false
    });

    await app.readyPromise;

    expect(store.getState().activeWorkspace).toBe('ranker');
    expect(store.getState().propertyPrice).toBe(2450000);
    expect(document.getElementById('workspace-ranker')?.classList.contains('hidden')).toBe(false);
    expect(document.getElementById('workspace-simulator')?.classList.contains('hidden')).toBe(true);
    expect(app.dealRankerUI.getState().filter).toBe('drops');
    expect(document.getElementById('dr-llm-drawer')?.classList.contains('hidden')).toBe(false);
    expect(window.location.pathname).toBe('/ranker');
    expect(window.location.search).toContain('filter=drops');
    expect(window.location.search).toContain('drawer=llm');

    app.destroy();
  });

  it('Workspace 3 Valuation Switcher & Explainability Modal: Switches Spatial/Naive mode, changes radius, opens step-by-step audit & closes on Escape', () => {
    const { window, document, app } = createDomTestRig();

    app.dealRankerUI.hydrate({
      listings: [
        {
          canonicalId: 'yad2:sp1',
          sourceId: 'sp1',
          url: 'https://www.yad2.co.il/realestate/item/sp1',
          street: 'המבדיל',
          houseNumber: '22',
          city: 'רמת גן',
          neighbourhood: 'מרכז העיר',
          displayAddress: 'המבדיל 22, רמת גן',
          price: 2300000,
          rooms: 3,
          sqm: 70,
          askingPpsqm: 32857,
          gov: {
            status: 'verified',
            gush: '6204',
            helka: '410',
            parcelKey: '6204/410',
            lat: 32.082,
            lon: 34.814,
            govMapUrl: 'https://www.govmap.gov.il/?q=6204/410',
            ageClass: 'verified_old',
            gisStatus: 'approved',
            neighborhoodOldPpsqm: 35000,
            neighborhoodNewPpsqm: 44000,
            gisComplex: { name: 'המבדיל', planName: '506-222', mavatUrl: 'https://mavat.example/506-222' },
            spatial: {
              status: 'ok',
              defaultRadiusMeters: 300,
              parcelKey: '6204/410',
              gush: '6204',
              helka: '410',
              gushesQueried: ['6204'],
              microLocation: { lambdaRaw: 0.92, lambdaLoc: 0.95, lambdaNew: 0.9675, microLocationPct: -5.0, nEff: 4.5, dealCount: 5, samples: [] },
              ringsByRadius: {
                '150': { baseRadiusM: 150, radiusUsedOldMeters: 275, expandedOld: true, pureOldCount: 6, pureOldNeff: 5.1, pureOldP50: 27500, pbTaintedCount: 2, pbTaintedP50: 36500, newCount: 4, newNeff: 3.5, newP50: 43000, pureOldSamples: [], pbTaintedSamples: [], newSamples: [] },
                '300': { baseRadiusM: 300, radiusUsedOldMeters: 300, expandedOld: false, pureOldCount: 10, pureOldNeff: 8.6, pureOldP50: 29000, pbTaintedCount: 3, pbTaintedP50: 36000, newCount: 6, newNeff: 5.2, newP50: 44000, pureOldSamples: [], pbTaintedSamples: [], newSamples: [] },
                '500': { baseRadiusM: 500, radiusUsedOldMeters: 500, expandedOld: false, pureOldCount: 18, pureOldNeff: 14.0, pureOldP50: 30000, pbTaintedCount: 4, pbTaintedP50: 35800, newCount: 10, newNeff: 8.4, newP50: 44500, pureOldSamples: [], pbTaintedSamples: [], newSamples: [] }
              }
            }
          }
        }
      ]
    });

    const getScored = () => app.dealRankerUI.getState().scored[0];
    expect(getScored().score.valuationMode).toBe('spatial');
    expect(getScored().score.compRadiusMeters).toBe(300);
    expect(getScored().score.usedOldPpsqm).toBe(Math.round(29000 * 0.95));

    // Change radius -> updates score instantaneously
    document.getElementById('dr-rad-500')?.click();
    expect(getScored().score.compRadiusMeters).toBe(500);
    expect(getScored().score.usedOldPpsqm).toBe(Math.round(30000 * 0.95));

    // Toggle to Naive neighborhood mode
    document.getElementById('dr-val-mode-naive')?.click();
    expect(getScored().score.valuationMode).toBe('naive');
    expect(getScored().score.usedOldPpsqm).toBe(35000);

    // Click Explain button -> opens modal with Naive steps + clickable verification links
    const explainBtn = /** @type {HTMLElement|null} */ (document.querySelector('[data-action="ranker-explain-listing"][data-canonical-id="yad2:sp1"]'));
    expect(explainBtn).not.toBeNull();
    explainBtn?.click();

    const modal = document.getElementById('dr-explain-modal');
    expect(modal?.classList.contains('hidden')).toBe(false);
    const bodyHtml = document.getElementById('dr-explain-body')?.innerHTML || '';
    expect(bodyHtml).toContain('מדד שכונתי נאיבי');
    expect(bodyHtml).toContain('over.org.il/api/nadlan/parcel/6204/410/deals');

    // Switch mode inside Explain modal -> displays Spatial steps + de-contamination info
    const modalSpatialBtn = /** @type {HTMLElement|null} */ (document.querySelector('#dr-explain-mode-pills [data-action="ranker-explain-switch-mode"][data-val-mode="spatial"]'));
    expect(modalSpatialBtn).not.toBeNull();
    modalSpatialBtn?.click();
    expect(document.getElementById('dr-explain-body')?.innerHTML).toContain('טבעת מרחק אדפטיבית');

    // Escape closes Explain modal
    document.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape' }));
    expect(modal?.classList.contains('hidden')).toBe(true);

    app.destroy();
  });

  it('Workspace 3 UX Responsiveness: Synchronous <16ms button spinner, live stage progress bar, row streaming & collector pacing countdown', async () => {
    const dom = new JSDOM(htmlTemplate, { url: 'http://127.0.0.1:8787/' });
    const { document } = dom.window;
    const logger = createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
    const store = createStore({ simEngine: SimEngine, storageImpl: null, logger });

    /** @type {(value: any) => void} */
    let resolveVerify = () => {};
    /** @type {{ onItem?: (item: any) => void, onProgress?: (p: any) => void } | null} */
    let verifyHandlers = null;
    /** @type {(value: any) => void} */
    let resolveCollect = () => {};
    /** @type {{ onProgress?: (p: any) => void } | null} */
    let collectHandlers = null;

    const drUi = createDealRankerUI({
      dealRanker: DealRanker,
      yad2Parser: Yad2PassiveParser,
      llmAdParser: LlmAdParser,
      marketEngine: MarketEngine,
      overApi: createOverClient({ fetchImpl: async () => ({ ok: false, status: 503, text: async () => '' }), logger }),
      simEngine: SimEngine,
      appStore: store,
      appLogger: logger,
      document,
      window: dom.window,
      startHydrated: true,
      onVerifyRequested: (opts) => new Promise((resolve) => {
        verifyHandlers = opts;
        resolveVerify = resolve;
      }),
      onStartYad2Collect: (opts) => new Promise((resolve) => {
        collectHandlers = opts;
        resolveCollect = resolve;
      })
    });

    drUi.init();
    drUi.hydrate({
      listings: [
        {
          canonicalId: 'yad2:ux1',
          sourceId: 'ux1',
          street: 'ביאליק',
          houseNumber: '12',
          city: 'רמת גן',
          neighbourhood: 'מרכז העיר',
          displayAddress: 'ביאליק 12, רמת גן',
          hasExactAddress: true,
          price: 2100000,
          rooms: 3,
          sqm: 68
        }
      ]
    });

    const enrichBtn = /** @type {HTMLButtonElement} */ (document.getElementById('dr-btn-enrich'));
    const banner = /** @type {HTMLElement} */ (document.getElementById('dr-status-banner'));

    // Start verification and assert synchronous immediate feedback BEFORE awaiting promise resolution
    const verifyPromise = drUi.enrichAndRankAll();
    expect(enrichBtn.disabled).toBe(true);
    expect(enrichBtn.querySelector('.ui-spinner-btn')).not.toBeNull();
    expect(enrichBtn.textContent).toContain('מאמת ומדרג...');
    expect(banner.classList.contains('hidden')).toBe(false);
    expect(banner.querySelector('.ui-spinner')).not.toBeNull();
    expect(banner.querySelector('.ui-progress-track')).not.toBeNull();
    expect(banner.textContent).toContain('שלב 1/5');

    await new Promise((r) => setTimeout(r, 10));
    expect(verifyHandlers).not.toBeNull();
    if (!verifyHandlers) throw new Error('verifyHandlers missing');

    // Emit mid-run item & Stage 5 progress
    verifyHandlers.onItem?.({
      canonicalId: 'yad2:ux1',
      gov: { status: 'verified', parcelKey: '6204/410', ageClass: 'verified_old', gisStatus: 'approved', buildingYearMin: 1965 }
    });
    verifyHandlers.onProgress?.({
      stage: 'spatial_deals',
      stageIndex: 5,
      stagesTotal: 5,
      completed: 1,
      total: 1,
      pct: 88,
      messageHe: 'שלב 5/5 · מנקה רעשי פ"ב ומחשב מקדם מיקרו-מיקום (גוש 1/2)...'
    });
    expect(banner.textContent).toContain('שלב 5/5');
    expect(banner.textContent).toContain('88%');
    expect(/** @type {HTMLElement|null} */ (banner.querySelector('.ui-progress-bar'))?.style.width).toBe('88%');

    resolveVerify({
      ok: true,
      listings: drUi.getState().listings,
      scorecard: { verified: 1, total: 1, gisInside: 1, cacheHitRate: 50 }
    });
    await verifyPromise;

    expect(enrichBtn.disabled).toBe(false);
    expect(enrichBtn.textContent?.trim()).toBe('אמת GIS ודרג');
    expect(banner.textContent).toContain('אימות הושלם: 1/1 מאומתות');

    // Collector immediate feedback + launching_browser + pacing countdown
    const collectBtn = /** @type {HTMLButtonElement} */ (document.getElementById('dr-btn-collect-yad2'));
    const collectPromise = drUi.startYad2Collection();
    expect(collectBtn.disabled).toBe(true);
    expect(collectBtn.querySelector('.ui-spinner-btn')).not.toBeNull();
    expect(banner.classList.contains('hidden')).toBe(false);
    expect(banner.textContent).toContain('מאתחל סורק יד2');

    await new Promise((r) => setTimeout(r, 10));
    expect(collectHandlers).not.toBeNull();
    if (!collectHandlers) throw new Error('collectHandlers missing');
    collectHandlers.onProgress?.({ phase: 'launching_browser', headless: true, dailyQuota: { searchPagesVisited: 0, adPagesVisited: 0 } });
    expect(banner.textContent).toContain('מפעיל דפדפן Chrome');

    collectHandlers.onProgress?.({ phase: 'pacing', nextPhase: 'pass1', waitMs: 12000, dailyQuota: { searchPagesVisited: 1, adPagesVisited: 0 } });
    expect(banner.textContent).toContain('נותרו 12 שנ׳');

    resolveCollect({ ok: true, listings: [], scorecard: { searchPagesVisited: 1, adPagesVisited: 0, descriptionsCaptured: 0, cacheHits: 0 } });
    await collectPromise;
    expect(collectBtn.disabled).toBe(false);
    expect(collectBtn.textContent?.trim()).toBe('הפעל סורק יד2');

    drUi.destroy();
  });

  it('Workspace 3: Separates listings by active area scope by default, switches city/all pills, and runs scoped clear safely', () => {
    const dom = new JSDOM(htmlTemplate, { url: 'http://127.0.0.1:8787/' });
    const clearedCalls = [];
    const drUi = createDealRankerUI({
      dealRanker: DealRanker,
      yad2Parser: Yad2PassiveParser,
      llmAdParser: LlmAdParser,
      marketEngine: MarketEngine,
      simEngine: SimEngine,
      document: dom.window.document,
      window: dom.window,
      onClearListings: (opts) => clearedCalls.push(opts || { all: true })
    });
    drUi.init();
    drUi.hydrate({
      rankerMeta: {
        searchCity: 'רמת גן',
        searchCityCode: 8600,
        searchNeighbourhoods: ['מרכז העיר א'],
        cityBenchmarks: { 'רמת גן': 42000, 'רחובות': 28000 }
      },
      listings: [
        { canonicalId: 'yad2:rg1', sourceId: 'rg1', city: 'רמת גן', neighbourhood: 'מרכז העיר א', street: 'ביאליק', houseNumber: '10', price: 2100000, sqm: 68, rooms: 3 },
        { canonicalId: 'yad2:rg2', sourceId: 'rg2', city: 'רמת גן', neighbourhood: 'הגפן', street: 'אבא הלל', houseNumber: '20', price: 2200000, sqm: 70, rooms: 3 },
        { canonicalId: 'yad2:rh1', sourceId: 'rh1', city: 'רחובות', neighbourhood: 'שעריים', street: 'הרצל', houseNumber: '5', price: 1850000, sqm: 72, rooms: 3 },
        { canonicalId: 'yad2:rh2', sourceId: 'rh2', city: 'רחובות', neighbourhood: 'מכון ויצמן', street: 'ויצמן', houseNumber: '8', price: 1950000, sqm: 74, rooms: 3 }
      ]
    });

    const doc = dom.window.document;
    // Default active scope: Ramat Gan + מרכז העיר א -> only rg1
    expect(doc.getElementById('dr-flt-count-all')?.textContent).toBe('1');
    expect(doc.getElementById('dr-table-body')?.textContent).toContain('ביאליק');
    expect(doc.getElementById('dr-table-body')?.textContent).not.toContain('הרצל');

    // Switch to Rehovot pill -> 2 Rehovot ads + dynamic clear button label
    drUi.setViewScope('city:רחובות');
    expect(doc.getElementById('dr-flt-count-all')?.textContent).toBe('2');
    expect(doc.getElementById('dr-table-body')?.textContent).toContain('הרצל');
    expect(doc.getElementById('dr-table-body')?.textContent).not.toContain('ביאליק');
    expect(doc.getElementById('dr-btn-clear-listings')?.textContent).toContain('רחובות (2)');

    // Switch to All -> all 4 ads across both cities
    drUi.setViewScope('all');
    expect(doc.getElementById('dr-flt-count-all')?.textContent).toBe('4');

    // Scoped clear on Rehovot deletes ONLY rh1 & rh2, keeping Ramat Gan untouched
    drUi.setViewScope('city:רחובות');
    drUi.clearAllListings();
    expect(clearedCalls).toEqual([{ canonicalIds: ['yad2:rh1', 'yad2:rh2'] }]);
    expect(drUi.getState().listings.map((l) => l.canonicalId)).toEqual(['yad2:rg1', 'yad2:rg2']);

    drUi.destroy();
  });

  it('Workspace 3: In-app human gate modal streams frames, maps canvas input, minimizes/reopens, reloads, and escalates to local Chrome', async () => {
    const dom = new JSDOM(htmlTemplate, { url: 'http://127.0.0.1:8787/' });
    const doc = dom.window.document;
    const sentInputs = [];
    const reloadCalls = [];
    const confirmCalls = [];
    /** @type {any} */
    let streamHandlers = null;
    /** @type {any} */
    let attachHandlers = null;
    let streamConnects = 0;
    let streamCloses = 0;

    const drUi = createDealRankerUI({
      dealRanker: DealRanker,
      yad2Parser: Yad2PassiveParser,
      marketEngine: MarketEngine,
      simEngine: SimEngine,
      document: doc,
      window: dom.window,
      startHydrated: false,
      onAttachYad2Stream: async (_jobId, handlers) => {
        attachHandlers = handlers;
        return new Promise(() => {});
      },
      onSubscribeYad2Viewport: (jobId, handlers) => {
        streamConnects++;
        streamHandlers = handlers;
        return {
          close: () => {
            streamCloses++;
          }
        };
      },
      onSendYad2ViewportInput: async (jobId, events) => {
        sentInputs.push({ jobId, events });
        return { ok: true, dispatched: events.length };
      },
      onReloadYad2Viewport: async (jobId) => {
        reloadCalls.push(jobId);
        return { ok: true };
      },
      onConfirmYad2Human: async (jobId, action) => {
        confirmCalls.push({ jobId, action });
        return { ok: true, jobId, action };
      }
    });
    drUi.init();

    // Hydrating into a paused_human job auto-opens the global modal
    drUi.hydrate({
      listings: [],
      yad2Collector: {
        activeJob: {
          jobId: 'yad2_modal_1',
          status: 'paused_human',
          pauseInfo: {
            code: 'captcha_or_challenge',
            reasonHe: 'זוהה אתגר אבטחה בעמוד יד2.',
            url: 'https://validate.perfdrive.com/abc',
            phase: 'pass1',
            viewportMode: 'in_app',
            canEscalateLocalChrome: true,
            viewport: { width: 1280, height: 800 }
          }
        }
      }
    });

    const modal = doc.getElementById('dr-human-gate-modal');
    const card = doc.getElementById('dr-human-gate-card');
    const overlay = doc.getElementById('dr-human-canvas-overlay');
    const readyHint = doc.getElementById('dr-human-modal-ready-hint');
    const openLocalBtn = doc.getElementById('dr-btn-human-open-local');
    const canvas = /** @type {HTMLCanvasElement} */ (doc.getElementById('dr-human-canvas'));
    canvas.getContext = () => null;

    expect(modal?.classList.contains('hidden')).toBe(false);
    expect(card?.classList.contains('hidden')).toBe(false);
    expect(openLocalBtn?.classList.contains('hidden')).toBe(false);
    expect(streamConnects).toBe(1);

    // Stream frame + yad2 URL readiness update
    streamHandlers.onMeta?.({ width: 1280, height: 800, url: 'https://validate.perfdrive.com/abc', isYad2Ready: false });
    streamHandlers.onFrame?.({ data: Buffer.from('jpg').toString('base64'), width: 1280, height: 800 });
    await new Promise((r) => setTimeout(r, 20));
    expect(overlay?.classList.contains('hidden')).toBe(true);

    streamHandlers.onUrl?.({ url: 'https://www.yad2.co.il/realestate/forsale', isYad2Ready: true });
    expect(doc.getElementById('dr-human-modal-url')?.textContent).toBe('https://www.yad2.co.il/realestate/forsale');
    expect(readyHint?.classList.contains('hidden')).toBe(false);

    // Canvas coordinate mapping + Hebrew keyboard input relay
    canvas.getBoundingClientRect = () => ({ left: 100, top: 50, width: 640, height: 400, right: 740, bottom: 450, x: 100, y: 50, toJSON: () => ({}) });
    const mkEvt = (type, props = {}) => {
      const ev = new dom.window.Event(type, { bubbles: true, cancelable: true });
      Object.assign(ev, props);
      return ev;
    };
    canvas.dispatchEvent(mkEvt('pointerdown', { clientX: 420, clientY: 250, button: 0, pointerId: 1 }));
    canvas.dispatchEvent(mkEvt('pointermove', { clientX: 580, clientY: 250, pointerId: 1 }));
    canvas.dispatchEvent(mkEvt('pointerup', { clientX: 580, clientY: 250, button: 0, pointerId: 1 }));
    canvas.dispatchEvent(mkEvt('keydown', { key: 'א' }));
    canvas.dispatchEvent(mkEvt('keydown', { key: 'Backspace' }));
    await new Promise((r) => setTimeout(r, 40));

    const flattened = sentInputs.flatMap((b) => b.events);
    expect(flattened.some((e) => e.type === 'down' && e.x === 640 && e.y === 400)).toBe(true);
    expect(flattened.some((e) => e.type === 'up' && e.x === 960 && e.y === 400)).toBe(true);
    expect(flattened.some((e) => e.type === 'insertText' && e.text === 'א')).toBe(true);
    expect(flattened.some((e) => e.type === 'keydown' && e.key === 'Backspace')).toBe(true);

    // Reload button action
    await drUi.reloadHumanGateViewport();
    expect(reloadCalls).toEqual(['yad2_modal_1']);

    // Minimize disconnects stream & leaves inline card; Reopen reconnects stream
    drUi.minimizeHumanGateModal();
    expect(modal?.classList.contains('hidden')).toBe(true);
    expect(card?.classList.contains('hidden')).toBe(false);
    expect(streamCloses).toBe(1);

    drUi.openHumanGateModal();
    expect(modal?.classList.contains('hidden')).toBe(false);
    expect(streamConnects).toBe(2);

    // Job resume closes modal and stops stream immediately
    attachHandlers?.onResumed?.({ jobId: 'yad2_modal_1', action: 'revalidate' });
    expect(modal?.classList.contains('hidden')).toBe(true);
    expect(card?.classList.contains('hidden')).toBe(true);
    expect(streamCloses).toBe(2);

    // Re-pause via SSE then escalate to local Chrome
    attachHandlers?.onPaused?.({
      jobId: 'yad2_modal_1',
      status: 'paused_human',
      pauseInfo: {
        code: 'http_blocked',
        reasonHe: '403',
        url: 'https://www.yad2.co.il/realestate/forsale',
        phase: 'pass1',
        viewportMode: 'in_app',
        canEscalateLocalChrome: true
      }
    });
    expect(modal?.classList.contains('hidden')).toBe(false);

    // Explicit local Chrome escalation closes modal and sends open_local_chrome
    await drUi.escalateHumanGateToLocalChrome();
    expect(modal?.classList.contains('hidden')).toBe(true);
    expect(confirmCalls).toEqual([{ jobId: 'yad2_modal_1', action: 'open_local_chrome' }]);

    drUi.destroy();
  });

  it('Workspace 3: Locks sync button for fully-synced cities with unmappedOverNames, shows resync button, and labels unmapped areas accurately', async () => {
    const dom = new JSDOM(htmlTemplate, { url: 'http://127.0.0.1:8787/' });
    const { document: doc } = dom.window;
    const syncCalls = [];
    const logger = createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
    const store = createStore({ simEngine: SimEngine, storageImpl: null, logger });

    const mockOverApi = {
      getSettlements: async () => ({ ok: true, data: [{ settlement: 'רמת גן', settlement_code: 8600, deals: 100 }] }),
      getAreas: async () => ({
        ok: true,
        data: {
          settlement_code: 8600,
          neighbourhoods: [{ name: 'מרכז העיר א' }, { name: 'הגפן' }, { name: 'איצטדיון' }]
        }
      })
    };

    const drUi = createDealRankerUI({
      dealRanker: DealRanker,
      yad2Parser: Yad2PassiveParser,
      llmAdParser: LlmAdParser,
      marketEngine: MarketEngine,
      overApi: mockOverApi,
      simEngine: SimEngine,
      appStore: store,
      appLogger: logger,
      document: doc,
      window: dom.window,
      startHydrated: false,
      onSyncYad2Locations: async (opts) => {
        syncCalls.push({ city: opts.city, cityCode: opts.cityCode, forceRefresh: opts.forceRefresh });
        return {
          ok: true,
          syncSummary: {
            alreadySynced: false,
            autocompleteRateLimited: false,
            unmappedOverNames: ['איצטדיון'],
            syncStatus: { synced: true, mappedCount: 2, unmappedCount: 1, pendingCount: 0, totalOverCount: 3, allResolvedOrChecked: true }
          },
          locations: {
            schemaVersion: 1,
            cities: {
              '8600': {
                name: 'רמת גן',
                pathSlug: 'tel-aviv-area',
                syncedAt: '2026-12-08T00:10:00.000Z',
                unmappedOverNames: ['איצטדיון'],
                neighborhoods: {
                  '1477': { name: 'מרכז העיר א', aliases: [], source: 'listing', verifiedAt: '2026-12-08T00:10:00.000Z' },
                  '235': { name: 'שכונת גפן', aliases: ['הגפן'], source: 'autocomplete', verifiedAt: '2026-12-08T00:10:00.000Z' }
                }
              }
            },
            catalog: { '8600': { 'מרכז העיר א': 1477, 'שכונת גפן': 235, 'הגפן': 235 } }
          }
        };
      }
    });
    drUi.init();
    await new Promise((r) => setTimeout(r, 15));

    const syncBtn = /** @type {HTMLButtonElement} */ (doc.getElementById('dr-btn-sync-locations'));
    const resyncBtn = /** @type {HTMLButtonElement} */ (doc.getElementById('dr-btn-resync-locations'));
    const nbhdList = doc.getElementById('dr-nbhd-list');
    const areaHint = doc.getElementById('dr-area-hint');

    // 1. Legacy synced city with pending over.org.il names ('הגפן', 'איצטדיון') keeps Sync enabled and Resync hidden
    drUi.hydrate({
      listings: [],
      yad2Collector: {
        locations: {
          schemaVersion: 1,
          cities: {
            '8600': {
              name: 'רמת גן',
              pathSlug: 'tel-aviv-area',
              syncedAt: '2026-12-07T21:39:02.356Z',
              neighborhoods: {
                '1477': { name: 'מרכז העיר א', aliases: [], source: 'listing', verifiedAt: '2026-12-07T21:39:02.356Z' }
              }
            }
          },
          catalog: { '8600': { 'מרכז העיר א': 1477 } }
        }
      }
    });
    await new Promise((r) => setTimeout(r, 15));
    expect(syncBtn.disabled).toBe(false);
    expect(syncBtn.textContent).toContain('2 חסרות');
    expect(resyncBtn.classList.contains('hidden')).toBe(true);

    // 2. Sync resolves 'הגפן' and confirms 'איצטדיון' is unmapped -> Sync locks cleanly, Resync appears, picker labels 'איצטדיון' locally
    await drUi.syncCityLocations({ forceRefresh: false });
    expect(syncCalls).toEqual([{ city: 'רמת גן', cityCode: 8600, forceRefresh: false }]);
    expect(syncBtn.disabled).toBe(true);
    expect(syncBtn.textContent).toContain('2/3');
    expect(resyncBtn.classList.contains('hidden')).toBe(false);
    expect(nbhdList?.textContent).toContain('סינון מקומי (אין ביד2)');
    expect(nbhdList?.textContent).not.toContain('ייפתר בסריקה');

    // 3. Selecting confirmed-unmapped 'איצטדיון' must NOT promise 'יישלפו אוטומטית בתחילת הסריקה'
    const stadiumBox = /** @type {HTMLInputElement} */ (nbhdList?.querySelector('input[data-nbhd-name="איצטדיון"]'));
    const centerBox = /** @type {HTMLInputElement} */ (nbhdList?.querySelector('input[data-nbhd-name="מרכז העיר א"]'));
    if (centerBox) centerBox.checked = false;
    expect(stadiumBox).toBeTruthy();
    stadiumBox.checked = true;
    stadiumBox.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    expect(areaHint?.textContent).toContain('אין מזהה ייעודי');
    expect(areaHint?.textContent).not.toContain('יישלפו אוטומטית');

    // 4. Subsequent non-forced syncClick is blocked client-side; explicit forceRefresh runs again
    await drUi.syncCityLocations({ forceRefresh: false });
    expect(syncCalls).toHaveLength(1);
    await drUi.syncCityLocations({ forceRefresh: true });
    expect(syncCalls).toHaveLength(2);
    expect(syncCalls[1].forceRefresh).toBe(true);

    drUi.destroy();
  });

  it('Workspace 3: Progress banner never falls back to stale other-city searchMeta, and scoped Clear prunes matching searchMeta keys cleanly', () => {
    const dom = new JSDOM(htmlTemplate, { url: 'http://127.0.0.1:8787/' });
    const { document: doc } = dom.window;
    const clearedCalls = [];
    const drUi = createDealRankerUI({
      dealRanker: DealRanker,
      yad2Parser: Yad2PassiveParser,
      llmAdParser: LlmAdParser,
      marketEngine: MarketEngine,
      simEngine: SimEngine,
      document: doc,
      window: dom.window,
      onClearListings: (opts) => clearedCalls.push(opts || { all: true })
    });
    drUi.init();

    const rgUrl = 'https://www.yad2.co.il/realestate/forsale/tel-aviv-area?property=1&multiNeighborhood=1477&priceOnly=1&maxPrice=2700000&minRooms=2.5&maxRooms=4&maxFloor=4&propertyCondition=2%2C3%2C5';
    const rgKey = Yad2PassiveParser.normalizeSearchKey(rgUrl);
    const rhUrl = 'https://www.yad2.co.il/realestate/forsale/center-and-sharon?property=1&multiCity=8400&priceOnly=1&maxPrice=2700000&minRooms=2.5&maxRooms=3&maxFloor=4&propertyCondition=2%2C3%2C5';
    const rhKey = Yad2PassiveParser.normalizeSearchKey(rhUrl);

    // Seed Rehovot + Ramat Gan listings and Rehovot 6-page searchMeta while active UI defaults to Ramat Gan (unscanned first!)
    drUi.hydrate({
      rankerMeta: {
        searchCity: 'רמת גן',
        searchCityCode: 8600,
        searchNeighbourhoods: ['מרכז העיר א'],
        lastSearchKey: rhKey,
        searchMeta: {
          [rhKey]: {
            searchKey: rhKey,
            url: rhUrl,
            totalResults: 159,
            totalPages: 6,
            capturedPages: [1, 2, 3, 4, 5, 6],
            updatedAt: '2026-12-07T12:27:39.540Z'
          }
        },
        cityBenchmarks: { 'רמת גן': 42000, 'רחובות': 28000 }
      },
      yad2Collector: {
        locations: {
          schemaVersion: 1,
          cities: {
            '8600': {
              name: 'רמת גן',
              pathSlug: 'tel-aviv-area',
              syncedAt: '2026-12-08T00:00:00.000Z',
              neighborhoods: { '1477': { name: 'מרכז העיר א', aliases: [], source: 'autocomplete', verifiedAt: '2026-12-08T00:00:00.000Z' } }
            }
          },
          catalog: { '8600': { 'מרכז העיר א': 1477 } }
        }
      },
      listings: [
        { canonicalId: 'yad2:rg1', sourceId: 'rg1', city: 'רמת גן', neighbourhood: 'מרכז העיר א', street: 'ביאליק', houseNumber: '1', price: 2000000, sqm: 70, rooms: 3 },
        { canonicalId: 'yad2:rh1', sourceId: 'rh1', city: 'רחובות', neighbourhood: 'שעריים', street: 'הרצל', houseNumber: '5', price: 1800000, sqm: 70, rooms: 3 }
      ]
    });

    // Active picker is Ramat Gan (not yet scanned) -> MUST show 0 pages, never Rehovot's "6 עמודים · 159 תוצאות"!
    const progBefore = doc.getElementById('dr-search-progress')?.innerHTML || '';
    expect(progBefore).toContain('נסרקו 0 עמודים');
    expect(progBefore).not.toContain('159 תוצאות');
    expect(progBefore).not.toContain('(נסרק)');

    // Now simulate scanning Ramat Gan page 1
    drUi.importRawListings([], 'collector', {
      [rgKey]: {
        searchKey: rgKey,
        url: rgUrl,
        totalResults: 23,
        totalPages: 1,
        capturedPages: [1],
        updatedAt: '2026-12-08T00:15:00.000Z'
      }
    });
    expect(doc.getElementById('dr-search-progress')?.innerHTML).toContain('נסרקו 1 עמודים');
    expect(doc.getElementById('dr-search-progress')?.innerHTML).toContain('עמ׳ 1 (נסרק)');

    // Scoped clear on active Ramat Gan scope removes rgKey from searchMeta & resets banner while preserving rhKey (since rh1 still remains!)
    drUi.setViewScope('active');
    drUi.clearAllListings();
    expect(clearedCalls[0]).toEqual({ canonicalIds: ['yad2:rg1'], searchKeys: [rgKey] });
    expect(drUi.getState().searchMeta[rgKey]).toBeUndefined();
    expect(drUi.getState().searchMeta[rhKey]).toBeTruthy();
    expect(doc.getElementById('dr-search-progress')?.innerHTML).toContain('נסרקו 0 עמודים');
    expect(doc.getElementById('dr-search-progress')?.innerHTML).not.toContain('(נסרק)');

    drUi.destroy();
  });

  it('Workspace 3: Date-sorted URL controls, collector settings persistence, star toggle & Watchlist refresh actions work end-to-end', async () => {
    const dom = new JSDOM(htmlTemplate, { url: 'http://127.0.0.1:8787/' });
    const { document: doc } = dom.window;
    const savedConfigs = [];
    const starCalls = [];
    const watchlistCalls = [];

    const drUi = createDealRankerUI({
      dealRanker: DealRanker,
      yad2Parser: Yad2PassiveParser,
      llmAdParser: LlmAdParser,
      marketEngine: MarketEngine,
      simEngine: SimEngine,
      document: doc,
      window: dom.window,
      onSaveYad2Config: async (patch) => {
        savedConfigs.push(patch.config);
        return { ok: true, config: patch.config, savedSearches: [] };
      },
      onToggleListingStar: async (cid, starred) => {
        starCalls.push({ canonicalId: cid, starred });
        return { ok: true, listing: { canonicalId: cid, starred } };
      },
      onRefreshYad2Watchlist: async (opts) => {
        watchlistCalls.push(opts);
        return {
          ok: true,
          jobType: 'watchlist_refresh',
          watchlistChecked: 2,
          delistedDetected: 1,
          listings: drUi.getState().listings,
          scorecard: { type: 'yad2-collector', jobType: 'watchlist_refresh', watchlistChecked: 2, delistedDetected: 1 }
        };
      }
    });
    drUi.init();

    // 1. Default URL omits sort (date order); switching #dr-ub-sort + min/max sqm updates URL accurately
    const defaultUrl = drUi.getActiveYad2SearchUrl();
    expect(defaultUrl).not.toContain('sort=');

    const sortSel = /** @type {HTMLSelectElement} */ (doc.getElementById('dr-ub-sort'));
    const minSqmInp = /** @type {HTMLInputElement} */ (doc.getElementById('dr-ub-min-sqm'));
    const maxSqmInp = /** @type {HTMLInputElement} */ (doc.getElementById('dr-ub-max-sqm'));
    sortSel.value = 'price-asc';
    sortSel.dispatchEvent(new dom.window.Event('change', { bubbles: true }));
    minSqmInp.value = '65';
    minSqmInp.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    maxSqmInp.value = '95';
    maxSqmInp.dispatchEvent(new dom.window.Event('input', { bubbles: true }));

    const updatedUrl = drUi.getActiveYad2SearchUrl();
    expect(updatedUrl).toContain('sort=price-asc');
    expect(updatedUrl).toContain('minSquaremeter=65');
    expect(updatedUrl).toContain('maxSquaremeter=95');

    // 2. Collector settings drawer persists incremental & watchlist configuration fields
    /** @type {HTMLInputElement} */ (doc.getElementById('dr-col-small-sweep-pages')).value = '5';
    /** @type {HTMLInputElement} */ (doc.getElementById('dr-col-skip-overpriced')).value = '120';
    /** @type {HTMLInputElement} */ (doc.getElementById('dr-col-watchlist-stale-days')).value = '3';
    /** @type {HTMLInputElement} */ (doc.getElementById('dr-col-watchlist-max')).value = '12';
    /** @type {HTMLInputElement} */ (doc.getElementById('dr-col-watchlist-enabled')).checked = true;
    /** @type {HTMLInputElement} */ (doc.getElementById('dr-col-stop-threshold')).checked = true;
    await drUi.saveCollectorSettings();

    expect(savedConfigs).toHaveLength(1);
    expect(savedConfigs[0]).toMatchObject({
      smallSearchFullSweepMaxPages: 5,
      pass2SkipOverpricedRatio: 1.2,
      watchlistStaleDays: 3,
      watchlistMaxPerRun: 12,
      watchlistRefreshEnabled: true,
      stopAtThresholdPrice: true
    });

    // 3. Listing star toggle updates UI state & invokes callback; Watchlist refresh button triggers Pass 3
    drUi.hydrate({
      listings: [
        { canonicalId: 'yad2:star_1', sourceId: 'star_1', url: 'https://www.yad2.co.il/realestate/item/star_1', city: 'רמת גן', street: 'ביאליק', houseNumber: '1', price: 2100000, sqm: 72, rooms: 3 }
      ]
    });
    await drUi.toggleListingStar('yad2:star_1');
    expect(starCalls).toEqual([{ canonicalId: 'yad2:star_1', starred: true }]);
    expect(drUi.getState().listings[0].starred).toBe(true);

    await drUi.refreshWatchlist({ forceAllFresh: true });
    expect(watchlistCalls).toHaveLength(1);
    expect(watchlistCalls[0].forceAllFresh).toBe(true);
    expect(doc.getElementById('dr-status-banner')?.textContent).toContain('רענון מעקב הושלם');

    drUi.destroy();
  });

  it('Deal Ranker UI switches pill and model dropdown cleanly when server reports Gemini API provider', async () => {
    const dom = new JSDOM(htmlTemplate, { url: 'http://127.0.0.1:8787/' });
    const doc = dom.window.document;
    const drUi = createDealRankerUI({
      dealRanker: DealRanker,
      yad2Parser: Yad2PassiveParser,
      llmAdParser: LlmAdParser,
      marketEngine: MarketEngine,
      overApi: createOverClient(),
      simEngine: SimEngine,
      document: doc,
      window: dom.window,
      onAgyStatus: async () => ({
        ok: true,
        available: true,
        provider: 'gemini-api',
        defaultModel: 'gemini-2.5-flash',
        models: ['gemini-2.5-flash', 'gemini-2.5-flash-lite', 'gemini-2.5-pro'],
        defaultConcurrency: 2
      })
    });

    drUi.init();
    await new Promise((r) => setTimeout(r, 20));

    const pill = doc.getElementById('dr-agy-status-pill');
    const modelSel = /** @type {HTMLSelectElement} */ (doc.getElementById('dr-agy-model'));
    expect(pill?.textContent).toContain('Gemini API זמין');
    expect(pill?.textContent).toContain('gemini-2.5-flash');
    expect(Array.from(modelSel.options).map((o) => o.value)).toEqual([
      'gemini-2.5-flash',
      'gemini-2.5-flash-lite',
      'gemini-2.5-pro'
    ]);
    expect(modelSel.value).toBe('gemini-2.5-flash');

    // Hydrating legacy agyModel keeps valid Gemini option instead of clearing select
    drUi.hydrate({ rankerMeta: { agyModel: 'gemini-4-hydrogen-low' } });
    expect(modelSel.value).toBe('gemini-2.5-flash');

    drUi.destroy();
  });

  it('Workspace 3: Manual / broker single-ad intake extracts, highlights missing houseNumber & duplicates, commits into Inspector, filters, edits, and deletes', async () => {
    const dom = new JSDOM(htmlTemplate, { url: 'http://127.0.0.1:8787/' });
    const doc = dom.window.document;
    const commitCalls = [];
    const deleteCalls = [];

    const drUi = createDealRankerUI({
      dealRanker: DealRanker,
      yad2Parser: Yad2PassiveParser,
      llmAdParser: LlmAdParser,
      marketEngine: MarketEngine,
      simEngine: SimEngine,
      document: doc,
      window: dom.window,
      skipConfirm: true,
      onExtractManualIntake: async ({ text }) => ({
        ok: true,
        provider: 'gemini-api',
        draft: {
          city: 'רמת גן',
          neighbourhood: 'מרום נווה',
          street: 'הרא"ה',
          houseNumber: '',
          price: 2180000,
          sqm: 74,
          rooms: 3,
          floor: 2,
          sourceLabel: 'מתווך (רימקס)',
          description: text,
          llm: {
            pb_stage_claimed: 'signatures',
            claimed_developer: 'אזורים',
            claimed_extra_sqm: 15,
            condition: 'livable',
            red_flags: ['ללא מעלית'],
            summary_he: 'הצעת מתווך בחתימות לפ"ב עם אזורים.'
          },
          starred: true
        },
        duplicates: [
          {
            canonicalId: 'yad2:existing1',
            displayAddress: 'הרא"ה 184, רמת גן',
            sourceLabel: 'יד2',
            price: 2100000,
            priceDiffIls: 80000
          }
        ]
      }),
      onCommitManualIntake: async ({ draft }) => {
        commitCalls.push(draft);
        const cid = draft.canonicalId || 'manual:broker_184';
        const saved = {
          canonicalId: cid,
          sourceId: cid,
          sourceType: 'manual',
          sourceLabel: draft.sourceLabel || 'מתווך (רימקס)',
          feedBucket: 'manual',
          city: draft.city,
          neighbourhood: draft.neighbourhood,
          street: draft.street,
          houseNumber: draft.houseNumber,
          displayAddress: `${draft.street} ${draft.houseNumber}, ${draft.neighbourhood}, ${draft.city}`,
          hasExactAddress: Boolean(draft.houseNumber),
          price: draft.price,
          sqm: draft.sqm,
          rooms: draft.rooms,
          floor: draft.floor,
          starred: draft.starred,
          description: draft.description,
          llm: draft.llm,
          gov: {
            status: 'verified',
            parcelKey: '6123/45',
            buildingYearMin: 1968,
            ageClass: 'verified_old',
            gisStatus: 'approved',
            gisComplex: { name: 'מתחם הרא"ה' }
          }
        };
        const others = drUi.getState().listings.filter((l) => l.canonicalId !== cid);
        return {
          ok: true,
          canonicalId: cid,
          listing: saved,
          listings: [saved, ...others]
        };
      },
      onDeleteListing: async (cid) => {
        deleteCalls.push(cid);
        return {
          ok: true,
          removedCount: 1,
          listings: drUi.getState().listings.filter((l) => l.canonicalId !== cid)
        };
      }
    });

    drUi.init();
    drUi.hydrate({
      rankerMeta: {
        searchCity: 'רמת גן',
        searchCityCode: 8600,
        searchNeighbourhoods: ['מרכז העיר א'],
        cityBenchmarks: { 'רמת גן': 42000 }
      },
      listings: [
        {
          canonicalId: 'yad2:existing1',
          sourceId: 'existing1',
          sourceType: 'yad2',
          sourceLabel: 'יד2',
          city: 'רמת גן',
          neighbourhood: 'מרכז העיר א',
          street: 'ביאליק',
          houseNumber: '12',
          price: 2100000,
          sqm: 72,
          rooms: 3
        }
      ]
    });

    // 1. Open modal & paste broker text
    drUi.openManualIntakeModal('');
    expect(doc.getElementById('dr-intake-modal')?.classList.contains('hidden')).toBe(false);
    /** @type {HTMLTextAreaElement} */ (doc.getElementById('dr-intake-text')).value = 'למכירה ברחוב הרא"ה רמת גן 3 חדרים 74 מ"ר 2.18 מיליון';
    await drUi.extractManualIntakeDraft();

    // Step 2 displays amber missing houseNumber alert & duplicate warning
    expect(doc.getElementById('dr-intake-step-2')?.classList.contains('hidden')).toBe(false);
    expect(doc.getElementById('dr-intake-missing-banner')?.textContent).toContain('מספר בית');
    expect(doc.getElementById('dr-intake-duplicates-banner')?.textContent).toContain('הרא"ה 184');

    // 2. User fills missing houseNumber -> missing alert disappears, then commits
    const houseInp = /** @type {HTMLInputElement} */ (doc.getElementById('dr-intake-house-number'));
    houseInp.value = '184';
    houseInp.dispatchEvent(new dom.window.Event('input', { bubbles: true }));
    expect(doc.getElementById('dr-intake-missing-banner')?.classList.contains('hidden')).toBe(true);

    await drUi.commitManualIntakeDraft();
    expect(commitCalls).toHaveLength(1);
    expect(commitCalls[0].houseNumber).toBe('184');
    expect(doc.getElementById('dr-intake-modal')?.classList.contains('hidden')).toBe(true);

    // 3. Auto-switches scope so the new מרום נווה manual listing is visible & selected in Inspector
    expect(drUi.getState().selectedCanonicalId).toBe('manual:broker_184');
    expect(doc.getElementById('dr-inspector-panel')?.textContent).toContain('מקור: מתווך (רימקס)');
    expect(doc.getElementById('dr-inspector-panel')?.textContent).toContain('ערוך פרטים');
    expect(doc.getElementById('dr-inspector-panel')?.textContent).toContain('מחק מודעה');
    expect(doc.getElementById('dr-table-body')?.textContent).toContain('ידני');
    expect(doc.getElementById('dr-flt-count-manual')?.textContent).toBe('1');

    // 4. Filter by "ידניות" shows only the manual listing
    drUi.setFilter('manual');
    expect(doc.getElementById('dr-table-body')?.querySelectorAll('tr').length).toBe(1);
    expect(doc.getElementById('dr-table-body')?.textContent).toContain('הרא"ה 184');

    // 5. Re-edit opens Step 2 directly with existing canonicalId preserved
    drUi.openManualIntakeModal('manual:broker_184');
    expect(doc.getElementById('dr-intake-step-2')?.classList.contains('hidden')).toBe(false);
    /** @type {HTMLInputElement} */ (doc.getElementById('dr-intake-price')).value = '2090000';
    await drUi.commitManualIntakeDraft();
    expect(commitCalls).toHaveLength(2);
    expect(commitCalls[1].canonicalId).toBe('manual:broker_184');
    expect(commitCalls[1].price).toBe(2090000);

    // 6. Delete removes the manual listing cleanly
    const deleted = await drUi.deleteSingleListing('manual:broker_184');
    expect(deleted).toBe(true);
    expect(deleteCalls).toEqual(['manual:broker_184']);
    expect(drUi.getState().listings.some((l) => l.canonicalId === 'manual:broker_184')).toBe(false);

    drUi.destroy();
  });
});
