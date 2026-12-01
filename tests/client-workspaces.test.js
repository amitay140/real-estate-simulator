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

  it('Workspace 3: RE_SIM_PROTOCOL_V2 replies with RE_SIM_SYNC_ACK, ingests extLogs, handles CLEAR_ACK, and opens Pass-2 ads', () => {
    const sentMessages = [];
    const openedUrls = [];
    const dom = new JSDOM(htmlTemplate, { url: 'http://127.0.0.1:8787/' });
    const logger = createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
    const store = createStore({ simEngine: SimEngine, storageImpl: null, logger });
    const syncedEvents = [];
    store.on('extension:synced', (e) => syncedEvents.push(e));

    const winMock = {
      addEventListener: () => {},
      postMessage: (msg) => sentMessages.push(msg),
      open: (u) => {
        openedUrls.push(u);
        return {};
      }
    };

    const drUi = createDealRankerUI({
      dealRanker: DealRanker,
      yad2Parser: Yad2PassiveParser,
      llmAdParser: LlmAdParser,
      marketEngine: MarketEngine,
      simEngine: SimEngine,
      appStore: store,
      appLogger: logger,
      document: dom.window.document,
      window: winMock
    });

    drUi.handleExtensionSyncMessage(/** @type {any} */ ({
      data: {
        type: 'RE_SIM_EXTENSION_SYNC',
        protocolVersion: 2,
        extVersion: '1.3.3',
        msgId: 'sync_test_42',
        ts: '2026-11-28T12:00:00Z',
        reason: 'init',
        recording: true,
        listings: [],
        extLogs: [
          { id: 'ext_c_1', ts: '2026-11-28T11:59:55Z', level: 'info', module: 'ext-content', event: 'search_page_captured', meta: { count: 40 } }
        ]
      }
    }));

    expect(sentMessages[0].type).toBe('RE_SIM_SYNC_ACK');
    expect(sentMessages[0].ackMsgId).toBe('sync_test_42');
    expect(logger.getSyncHealth().connected).toBe(true);
    expect(logger.getLogs({ module: 'ext-content' })).toHaveLength(1);
    expect(syncedEvents).toHaveLength(1);

    drUi.handleExtensionSyncMessage(/** @type {any} */ ({
      data: { type: 'RE_SIM_CLEAR_ACK', protocolVersion: 2, requestId: 'clr_1', removedCount: 5 }
    }));
    expect(logger.getLogs({ module: 'deal-ranker-ui' }).some((l) => l.event === 'extension_clear_acked')).toBe(true);

    drUi.getState().scored = [
      { canonicalId: '1', url: 'https://www.yad2.co.il/realestate/item/a1', description: 'תיאור קיים ארוך מספיק להצגה', disqualified: false },
      { canonicalId: '2', url: 'https://www.yad2.co.il/realestate/item/a2', description: '', disqualified: true },
      { canonicalId: '3', url: 'https://www.yad2.co.il/realestate/item/a3', description: '', disqualified: false },
      { canonicalId: '4', url: 'https://www.yad2.co.il/realestate/item/a4', description: '', disqualified: false }
    ];
    const openRes = drUi.openTopAdsForPass2(5);
    expect(openRes.opened).toBe(2);
    expect(openedUrls).toHaveLength(2);
  });

  it('Workspace 3: Queues early extension sync before hydration and flushes after hydrate()', () => {
    const sentMessages = [];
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
      window: { addEventListener: () => {}, postMessage: (msg) => sentMessages.push(msg) },
      startHydrated: false
    });

    drUi.handleExtensionSyncMessage(/** @type {any} */ ({
      data: {
        type: 'RE_SIM_EXTENSION_SYNC',
        protocolVersion: 2,
        msgId: 'early_sync_1',
        listings: [{ sourceId: 'y999', street: 'ביאליק', houseNumber: '10', city: 'רמת גן', price: 2200000, rooms: 3, sqm: 70 }]
      }
    }));

    expect(sentMessages).toHaveLength(0);
    expect(drUi.getState().listings).toHaveLength(0);

    drUi.hydrate({ listings: [] });
    expect(drUi.getState().listings).toHaveLength(1);
    expect(sentMessages[0].type).toBe('RE_SIM_SYNC_ACK');
    expect(sentMessages[0].ackMsgId).toBe('early_sync_1');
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

    // 1. Search URL must be valid https://www.yad2.co.il/... (not [object Object])
    const activeUrl = app.dealRankerUI.getActiveYad2SearchUrl();
    expect(activeUrl.startsWith('https://www.yad2.co.il/')).toBe(true);
    expect(activeUrl).toContain('multiCity=8600');
    expect(activeUrl).toContain('multiNeighborhood=1477');
    expect(activeUrl).toContain('propertyCondition=2%2C3%2C5');

    // 2. Dictionary searchMeta + capturedSearches sync populates progress chips & openNextPagesBatch
    const searchKey = Yad2PassiveParser.normalizeSearchKey(activeUrl);
    app.dealRankerUI.handleExtensionSyncMessage(/** @type {any} */ ({
      data: {
        type: 'RE_SIM_EXTENSION_SYNC',
        protocolVersion: 2,
        extVersion: '1.3.3',
        msgId: 'sync_meta_1',
        recording: true,
        capturedSearches: [{ url: activeUrl + '&page=1' }],
        searchMeta: {
          [searchKey]: {
            searchKey,
            url: activeUrl,
            totalResults: 120,
            totalPages: 4,
            capturedPages: [1],
            highestCapturedPrice: 2100000,
            updatedAt: '2026-11-28T12:00:00Z'
          }
        },
        listings: [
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
        ]
      }
    }));

    expect(document.getElementById('dr-search-progress').innerHTML).toContain('1 / 4');
    expect(document.getElementById('dr-search-progress').innerHTML).toContain('עמ׳ 2');
    app.dealRankerUI.openNextPagesBatch();
    expect(openedTabs.length).toBeGreaterThan(0);
    expect(openedTabs[0]).toContain('https://www.yad2.co.il/');
    expect(openedTabs[0]).toContain('page=2');

    // 3. Benchmark fetch updates #dr-new-ppsqm
    await app.dealRankerUI.fetchNeighborhoodBenchmark();
    expect(Number(document.getElementById('dr-new-ppsqm').value)).toBe(40000);

    // 4. Browser Gemini analysis parses { ok, enrichedByCanonicalId } & renders LLM badges
    document.getElementById('dr-gemini-key').value = 'fake-gemini-key';
    const origFetch = globalThis.fetch;
    globalThis.fetch = async () => new Response(JSON.stringify({
      candidates: [{
        content: {
          parts: [{
            text: JSON.stringify({
              results: [{
                canonicalId: 'yad2:ad_mid',
                pb_stage_claimed: 'approved',
                claimed_extra_sqm: 18,
                claimed_developer: 'אזורים',
                condition: 'renovated',
                red_flags: ['ללא מעלית'],
                summary_he: 'דירה מטופחת בבניין עם חתימות.'
              }]
            })
          }]
        }
      }]
    }), { status: 200 });

    try {
      await app.dealRankerUI.runBrowserGeminiAnalysis();
    } finally {
      globalThis.fetch = origFetch;
    }

    const storedItem = app.dealRankerUI.getState().listings[0];
    expect(storedItem.llm?.claimed_developer).toBe('אזורים');
    const tblHtml = document.getElementById('dr-table-body').innerHTML;
    expect(tblHtml).toContain('אזורים');
    expect(tblHtml).toContain('ללא מעלית');
    expect(tblHtml).toContain('סתירה');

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
        defaultModel: 'gemini-3.8-flash-low',
        models: ['gemini-3.8-flash-low', 'gemini-3.8-flash-medium'],
        defaultConcurrency: 4
      }),
      onRunAgy: async (opts) => {
        agyRuns.push(opts);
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
    expect(document.getElementById('dr-agy-model').value).toBe('gemini-3.8-flash-low');
    expect(document.getElementById('dr-agy-status-pill').textContent).toContain('agy זמין');
    expect(document.getElementById('dr-agy-cmd').textContent).toContain('npm run analyze-ads --');

    // 1. Extension sync triggers debounced Auto-Verify
    drUi.handleExtensionSyncMessage(/** @type {any} */ ({
      data: {
        type: 'RE_SIM_EXTENSION_SYNC',
        protocolVersion: 2,
        msgId: 'auto_1',
        listings: [{ sourceId: 'a1', street: 'ביאליק', houseNumber: '10', city: 'רמת גן', price: 2100000, rooms: 3, sqm: 68, description: 'דירה עם חתימות לפינוי בינוי.' }]
      }
    }));
    await new Promise((r) => setTimeout(r, 60));
    expect(verifyCalls).toHaveLength(1);
    expect(verifyCalls[0].forceAll).toBe(false);

    // 2. While first verify is running, another sync arrives -> sets pendingAutoVerify and executes follow-up in finally!
    drUi.handleExtensionSyncMessage(/** @type {any} */ ({
      data: {
        type: 'RE_SIM_EXTENSION_SYNC',
        protocolVersion: 2,
        msgId: 'auto_2',
        listings: [{ sourceId: 'a2', street: 'הרואה', houseNumber: '12', city: 'רמת גן', price: 2200000, rooms: 3, sqm: 70 }]
      }
    }));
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

    // 4. agy Top 10 run streams item into listings
    await drUi.runAgyAnalysis();
    expect(agyRuns).toHaveLength(1);
    expect(agyRuns[0].model).toBe('gemini-3.8-flash-low');
    expect(drUi.getState().listings.find((l) => l.sourceId === 'a1')?.llm?.pb_stage_claimed).toBe('signatures');

    // 5. clearAllListings coordinates server delete + RE_SIM_CLEAR_EXTENSION_BATCH
    drUi.clearAllListings();
    expect(clearedServer).toBe(1);
    expect(drUi.getState().listings).toHaveLength(0);
    expect(postedMsgs.some((m) => m.type === 'RE_SIM_CLEAR_EXTENSION_BATCH')).toBe(true);
    expect(document.getElementById('dr-verdict-card').classList.contains('hidden')).toBe(true);

    drUi.destroy();
  });

  it('Workspace 3 Phase N4: Renders live #dr-verdict-card with KPIs, Top-3 picks, risks, next step, links, and 1-click ranker-load-sim', () => {
    const { document, store, app } = createDomTestRig();

    app.dealRankerUI.hydrate({
      listings: [
        {
          canonicalId: 'yad2:top1',
          sourceId: 'top1',
          url: 'https://www.yad2.co.il/realestate/item/top1',
          street: 'המבדיל',
          houseNumber: '22',
          city: 'רמת גן',
          displayAddress: 'המבדיל 22, רמת גן',
          price: 1800000,
          rooms: 3,
          sqm: 68,
          askingPpsqm: 26470,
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
          street: 'ביאליק',
          houseNumber: '5',
          city: 'רמת גן',
          displayAddress: 'ביאליק 5, רמת גן',
          price: 1500000,
          rooms: 3,
          sqm: 65,
          askingPpsqm: 23076,
          description: 'דייר מוגן לכל החיים',
          gov: { status: 'verified', ageClass: 'verified_old', gisStatus: 'approved' }
        }
      ]
    });

    const card = document.getElementById('dr-verdict-card');
    expect(card.classList.contains('hidden')).toBe(false);
    expect(card.innerHTML).toContain('Top-3 Executive Verdict');
    expect(card.innerHTML).toContain('המבדיל 22, רמת גן');
    expect(card.innerHTML).toContain('אלפא שקטה GIS');
    expect(card.innerHTML).toContain('506-222');
    expect(card.innerHTML).toContain('https://www.govmap.gov.il/?q=6204/410');
    expect(card.innerHTML).toContain('https://mavat.example/506-222');
    expect(card.innerHTML).not.toContain('ביאליק 5, רמת גן'); // Demoted severe red flag excluded from Top-3!

    const loadBtn = /** @type {HTMLElement|null} */ (card.querySelector('[data-action="ranker-load-sim"][data-canonical-id="yad2:top1"]'));
    expect(loadBtn).not.toBeNull();
    loadBtn?.click();
    expect(store.getState().propertyPrice).toBe(1800000);
    expect(store.getState().activeWorkspace).toBe('simulator');

    app.destroy();
  });
});
