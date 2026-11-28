import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as SimEngine from '../src/core/sim-engine.js';
import * as AppStoreMod from '../src/core/app-store.js';
import * as AppLogger from '../src/core/app-logger.js';
import * as DealRanker from '../src/core/deal-ranker.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function loadText(relPath) {
  return fs.readFileSync(path.join(rootDir, relPath), 'utf8');
}

describe('Phase N0 Legacy Shell & UI Compatibility Guards (until Phase N1 split)', () => {
  const html = loadText('real_estate_vs_stock_simulator-v2.html');
  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  const appJs = scriptMatches[scriptMatches.length - 1][1];
  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));

  it('Inline JS parses and initializes cleanly without syntax errors', () => {
    const localStorageStub = { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    const storeInstance = AppStoreMod.createStore({ simEngine: SimEngine, storageImpl: localStorageStub });
    const windowStub = { addEventListener: () => {}, SimEngine, AppStore: storeInstance };
    const documentStub = { getElementById: () => null };
    const factory = new Function('window', 'document', 'localStorage', appJs + '\nreturn { state, runSimulation };');
    const sb = factory(windowStub, documentStub, localStorageStub);
    expect(typeof sb.runSimulation).toBe('function');
    expect(sb.state.propertyPrice).toBe(2400000);
  });

  it('All getElementById(...) references in HTML inline JS match an id="..." in HTML', () => {
    const missing = [];
    for (const m of appJs.matchAll(/getElementById\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (!htmlIds.has(m[1])) missing.push(m[1]);
    }
    expect(missing).toEqual([]);
  });

  it('DOM Integrity (Phase 2): All getEl(...) IDs in js/market-ui.js exist in simulator HTML', () => {
    const marketUiSrc = loadText('js/market-ui.js');
    const missing = [];
    for (const m of marketUiSrc.matchAll(/getEl\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (!htmlIds.has(m[1])) missing.push(m[1]);
    }
    expect(missing).toEqual([]);
  });

  it('MarketUI: "Inject into Simulator" updates propertyPrice, pbUplift, and invokes sync/render callbacks', () => {
    const marketUiSrc = loadText('js/market-ui.js');
    const scope = { postMessage: () => {}, addEventListener: () => {}, AppLogger, AppStore: AppStoreMod, DealRanker };
    const MarketUI = new Function('globalThis', marketUiSrc + '\nreturn globalThis.MarketUI;')(scope);
    const mockState = {
      propertyPrice: 2400000,
      equityPct: 25,
      capitalSources: [{ id: 1, name: 'equity', amount: 600000, type: 'equity', costRate: 0 }],
      advanced: { pbUplift: 30, appreciation: 2.0 }
    };
    const calls = [];
    const res = MarketUI.injectIntoSimulator(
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

  it('DOM Integrity (Phase 5B & R1): All getEl(...) IDs in js/deal-ranker-ui.js and js/debug-ui.js exist in HTML', () => {
    const missing = [];
    for (const rel of ['js/deal-ranker-ui.js', 'js/debug-ui.js']) {
      const src = loadText(rel);
      for (const m of src.matchAll(/getEl\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        if (!htmlIds.has(m[1])) missing.push(`${rel}:${m[1]}`);
      }
    }
    expect(missing).toEqual([]);
  });

  it('RE_SIM_PROTOCOL_V2: Simulator replies with RE_SIM_SYNC_ACK, ingests extLogs, updates Sync Health, and opens Pass-2 top ads', () => {
    const dealRankerUiSrc = loadText('js/deal-ranker-ui.js');
    const sentMessages = [];
    const testLogger = AppLogger.createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
    const testStore = AppStoreMod.createStore({ simEngine: SimEngine, storageImpl: null });
    const syncedEvents = [];
    testStore.on('extension:synced', (e) => syncedEvents.push(e));

    const openedUrls = [];
    const drScope = {
      AppLogger: testLogger,
      AppStore: testStore,
      DealRanker,
      postMessage: (msg) => sentMessages.push(msg),
      addEventListener: () => {},
      open: (u) => { openedUrls.push(u); return {}; }
    };
    const drUi = new Function('globalThis', dealRankerUiSrc + '\nreturn globalThis.DealRankerUI;')(drScope);
    drUi.handleExtensionSyncMessage({
      data: {
        type: 'RE_SIM_EXTENSION_SYNC',
        protocolVersion: 2,
        extVersion: '1.3.3',
        msgId: 'sync_test_42',
        ts: '2026-11-28T12:00:00Z',
        reason: 'init',
        recording: true,
        listings: [],
        extLogs: [{ id: 'ext_c_1', ts: '2026-11-28T11:59:55Z', level: 'info', module: 'ext-content', event: 'search_page_captured', meta: { count: 40 } }]
      }
    });
    expect(sentMessages[0].type).toBe('RE_SIM_SYNC_ACK');
    expect(sentMessages[0].ackMsgId).toBe('sync_test_42');
    expect(testLogger.getSyncHealth().connected).toBe(true);
    expect(testLogger.getLogs({ module: 'ext-content' })).toHaveLength(1);
    expect(syncedEvents).toHaveLength(1);

    drUi.handleExtensionSyncMessage({ data: { type: 'RE_SIM_CLEAR_ACK', protocolVersion: 2, requestId: 'clr_1', removedCount: 5 } });
    expect(testLogger.getLogs({ module: 'deal-ranker-ui' }).some((l) => l.event === 'extension_clear_acked')).toBe(true);

    drUi.rankerState.ranked = [
      { canonicalId: '1', url: 'https://www.yad2.co.il/realestate/item/a1', description: 'תיאור קיים ארוך מספיק', disqualified: false },
      { canonicalId: '2', url: 'https://www.yad2.co.il/realestate/item/a2', description: '', disqualified: true },
      { canonicalId: '3', url: 'https://www.yad2.co.il/realestate/item/a3', description: '', disqualified: false },
      { canonicalId: '4', url: 'https://www.yad2.co.il/realestate/item/a4', description: '', disqualified: false }
    ];
    const openRes = drUi.openTopAdsForPass2(5);
    expect(openRes.opened).toBe(2);
    expect(openedUrls).toHaveLength(2);
  });

  it('Static Guards: Zero empty silent catch blocks and zero emojis in src/core, legacy js/*, and HTML', () => {
    const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B50}\u{26A0}]/gu;
    const emptyCatchRe = /catch\s*\([^)]*\)\s*\{\s*\}/g;

    expect(html.match(emojiRe) || []).toHaveLength(0);
    expect(appJs.match(emptyCatchRe) || []).toHaveLength(0);

    for (const f of fs.readdirSync(path.join(rootDir, 'src', 'core'))) {
      const content = loadText(path.join('src', 'core', f));
      expect(content.match(emojiRe) || []).toHaveLength(0);
      expect(content.match(emptyCatchRe) || []).toHaveLength(0);
    }
    for (const f of fs.readdirSync(path.join(rootDir, 'js'))) {
      const content = loadText(path.join('js', f));
      expect(content.match(emojiRe) || []).toHaveLength(0);
      expect(content.match(emptyCatchRe) || []).toHaveLength(0);
    }
  });
});
