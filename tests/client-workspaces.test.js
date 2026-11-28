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

    document.getElementById('dbg-btn-mode').click();
    expect(app.appLogger.isDebugMode()).toBe(true);
    const bundle = app.debugUI.exportDebugBundle();
    expect(bundle.stateSnapshot.simulator.propertyPrice).toBe(2400000);
    app.destroy();
  });
});
