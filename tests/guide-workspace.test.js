import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

import {
  GUIDE_SECTIONS,
  PB_LIFECYCLE_STAGES,
  DUE_DILIGENCE_GATES,
  WORKED_VALUATION_EXAMPLE,
  GUIDE_GLOSSARY,
  filterGlossaryItems,
  buildLiveGuideSnapshot
} from '../src/core/guide-content.js';
import { createLogger } from '../src/core/app-logger.js';
import SimEngine from '../src/core/sim-engine.js';
import { createStore } from '../src/core/app-store.js';
import MarketEngine from '../src/core/market-engine.js';
import { createClient as createOverClient } from '../src/core/over-api.js';
import Yad2PassiveParser from '../src/core/yad2-parser.js';
import LlmAdParser from '../src/core/llm-ad-parser.js';
import DealRanker from '../src/core/deal-ranker.js';
import { bootstrapClientApp } from '../src/client/main.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
const htmlTemplate = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');

describe('Workspace 5 (/guide) — Pure Guide Content & Visual JSDOM Integration', () => {
  it('Pure guide-content exports complete 7-stage Pinui-Binui data, glossary search & live snapshots', () => {
    expect(GUIDE_SECTIONS.map((s) => s.id)).toEqual(['overview', 'pb-israel', 'ws3-ranker', 'ws4-complexes']);
    expect(PB_LIFECYCLE_STAGES).toHaveLength(7);

    PB_LIFECYCLE_STAGES.forEach((st, idx) => {
      expect(st.step).toBe(idx + 1);
      expect(st.certaintyPct).toBeGreaterThanOrEqual(0);
      expect(st.certaintyPct).toBeLessThanOrEqual(100);
      expect(st.marketPriceCitedPct).toBeGreaterThanOrEqual(0);
      expect(st.marketPriceCitedPct).toBeLessThanOrEqual(100);
      expect(st.transitionConditionHe.length).toBeGreaterThan(5);
      expect(st.stallStateHe.length).toBeGreaterThan(5);
      expect(st.risksHe.length).toBeGreaterThanOrEqual(2);
      expect(st.verifyDocsHe.length).toBeGreaterThanOrEqual(2);
      expect(st.appMappingHe.length).toBeGreaterThanOrEqual(2);
      expect(st.jumpTarget?.workspace).toBeTruthy();
    });

    expect(DUE_DILIGENCE_GATES).toHaveLength(4);
    expect(WORKED_VALUATION_EXAMPLE.scenarios).toHaveLength(2);
    expect(filterGlossaryItems('')).toHaveLength(GUIDE_GLOSSARY.length);
    expect(filterGlossaryItems('תקן 21').some((g) => g.termHe.includes('תקן 21'))).toBe(true);
    expect(filterGlossaryItems('T_taint').some((g) => g.termHe.includes('T_taint'))).toBe(true);
    expect(filterGlossaryItems('zzzzzz_nonexistent')).toHaveLength(0);

    const baseSnap = buildLiveGuideSnapshot({
      simState: SimEngine.createDefaultState(),
      simEngine: SimEngine,
      rankerState: { valuationMode: 'spatial', compRadiusMeters: 300, searchMeta: { neighborhoodNewPpsqm: 46000 } },
      yad2Parser: Yad2PassiveParser
    });
    expect(baseSnap.propertyPrice).toBe(2400000);
    expect(baseSnap.evalYear).toBe(5);
    expect(baseSnap.benchmarkSource).toBe('live_neighborhood');
    expect(baseSnap.effectiveCeilingIls).toBeGreaterThan(2500000);

    const kablanState = SimEngine.createDefaultState();
    kablanState.mode = 'kablan';
    kablanState.propertyPrice = 3000000;
    kablanState.horizon = 8;
    const kablanSnap = buildLiveGuideSnapshot({ simState: kablanState, simEngine: SimEngine, yad2Parser: Yad2PassiveParser });
    expect(kablanSnap.mode).toBe('kablan');
    expect(kablanSnap.propertyPrice).toBe(3000000);
    expect(kablanSnap.evalYear).toBe(8);
  });

  it('JSDOM: Tab 5 opens cleanly, deep-links from Tab 3 preserve Back history, state machine/checklist/glossary work & live numbers sync', async () => {
    const dom = new JSDOM(htmlTemplate, { url: 'http://127.0.0.1:8787/' });
    const { window } = dom;
    const { document } = window;
    if (window.HTMLCanvasElement) window.HTMLCanvasElement.prototype.getContext = () => null;
    window.scrollTo = () => {};

    const logger = createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
    const store = createStore({ simEngine: SimEngine, storageImpl: null, logger });

    const app = bootstrapClientApp({
      document,
      window,
      appLogger: logger,
      appStore: store,
      simEngine: SimEngine,
      marketEngine: MarketEngine,
      overApi: createOverClient({ fetchImpl: async () => new Response('[]', { status: 200 }), logger }),
      yad2Parser: Yad2PassiveParser,
      llmAdParser: LlmAdParser,
      dealRanker: DealRanker,
      enableServerApi: false,
      enableServerLogs: false
    });

    const waitPop = () => new Promise((resolve) => {
      window.addEventListener('popstate', () => setTimeout(resolve, 15), { once: true });
    });

    // 1. Click Tab 5 directly -> renders #workspace-guide and live strip
    /** @type {HTMLButtonElement} */ (document.getElementById('ws-tab-guide')).click();
    expect(window.location.pathname).toBe('/guide');
    expect(document.getElementById('workspace-guide').classList.contains('hidden')).toBe(false);
    expect(document.getElementById('guide-live-strip').textContent).toContain('₪2.40M');

    // Update propertyPrice in AppStore -> live strip updates automatically
    store.getState().propertyPrice = 2850000;
    store.save();
    expect(document.getElementById('guide-live-strip').textContent).toContain('₪2.85M');

    // 2. Navigate to Tab 3 with GIS filter, then click contextual "#btn-help-ranker" -> pushes /guide?section=ws3-ranker
    /** @type {HTMLButtonElement} */ (document.getElementById('ws-tab-ranker')).click();
    /** @type {HTMLButtonElement} */ (document.getElementById('dr-flt-gis')).click();
    expect(window.location.pathname + window.location.search).toBe('/ranker?filter=gis');

    /** @type {HTMLButtonElement} */ (document.getElementById('btn-help-ranker')).click();
    expect(window.location.pathname + window.location.search).toBe('/guide?section=ws3-ranker');
    expect(document.getElementById('workspace-guide').classList.contains('hidden')).toBe(false);

    const bodyEl = /** @type {HTMLElement} */ (document.getElementById('guide-body'));
    const ringsSvg = bodyEl.querySelector('svg');
    expect(ringsSvg).not.toBeNull();
    expect(ringsSvg?.getAttribute('direction')).toBe('ltr');
    expect(bodyEl.textContent).toContain('מדחום גילום הפ"ב');

    // Back button must restore /ranker?filter=gis
    const pBack = waitPop();
    window.history.back();
    await pBack;
    expect(window.location.pathname + window.location.search).toBe('/ranker?filter=gis');
    expect(document.getElementById('workspace-ranker').classList.contains('hidden')).toBe(false);
    expect(document.getElementById('workspace-guide').classList.contains('hidden')).toBe(true);

    // 3. Open Pinui-Binui sub-tab -> State Machine + SVG Certainty Curve + Due Diligence Checklist
    /** @type {HTMLButtonElement} */ (document.getElementById('ws-tab-guide')).click();
    /** @type {HTMLButtonElement} */ (document.getElementById('guide-tab-pb-israel')).click();
    expect(window.location.pathname + window.location.search).toBe('/guide?section=pb-israel');
    expect(bodyEl.querySelector('svg[aria-label="Certainty vs Asking Price Curve"]')).not.toBeNull();
    expect(document.getElementById('guide-pb-dossier').textContent).toContain('שלב 04');

    const step1Btn = /** @type {HTMLButtonElement} */ (bodyEl.querySelector('[data-action="guide-select-pb-stage"][data-pb-step="1"]'));
    step1Btn.click();
    expect(document.getElementById('guide-pb-dossier').textContent).toContain('שלב 01');

    // Toggle a due-diligence checklist item and verify counter updates
    expect(document.getElementById('guide-checklist-progress').textContent).toContain('0/');
    const checkBtn = /** @type {HTMLButtonElement} */ (bodyEl.querySelector('[data-action="guide-toggle-check"]'));
    checkBtn.click();
    expect(document.getElementById('guide-checklist-progress').textContent).toContain('1/');

    // 4. Switch to Tab 4 Complexes Guide sub-tab
    /** @type {HTMLButtonElement} */ (document.getElementById('guide-tab-ws4-complexes')).click();
    expect(window.location.pathname + window.location.search).toBe('/guide?section=ws4-complexes');
    expect(bodyEl.textContent).toContain('חלון הזהב');
    expect(bodyEl.textContent).toContain('אחרי רישוי');

    // 5. Search glossary input filters cards cleanly & Clear button resets
    const searchInp = /** @type {HTMLInputElement} */ (document.getElementById('guide-search-input'));
    searchInp.value = 'אלפא שקטה';
    searchInp.dispatchEvent(new window.Event('input', { bubbles: true }));
    expect(document.getElementById('guide-glossary-count').textContent).toContain('מציג 1 מתוך');
    expect(document.getElementById('guide-glossary-grid').textContent).toContain('אלפא שקטה');

    /** @type {HTMLButtonElement} */ (document.getElementById('guide-search-clear')).click();
    expect(searchInp.value).toBe('');
    expect(document.getElementById('guide-glossary-count').textContent).toContain(`מציג ${GUIDE_GLOSSARY.length} מתוך`);

    app.destroy();
  });
});
