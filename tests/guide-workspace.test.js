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
  PB_VS_SINGLE_BUILDING_COMPARISON,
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
    expect(DUE_DILIGENCE_GATES[0].items.some((it) => it.id === 'dd_elderly_tenants')).toBe(true);
    expect(PB_VS_SINGLE_BUILDING_COMPARISON.axes).toHaveLength(4);
    expect(WORKED_VALUATION_EXAMPLE.scenarios).toHaveLength(2);
    expect(filterGlossaryItems('')).toHaveLength(GUIDE_GLOSSARY.length);
    expect(filterGlossaryItems('תקן 21').some((g) => g.termHe.includes('תקן 21'))).toBe(true);
    expect(filterGlossaryItems('T_taint').some((g) => g.termHe.includes('T_taint'))).toBe(true);
    expect(filterGlossaryItems('דיירים קשישים').some((g) => g.termHe.includes('קשישים'))).toBe(true);
    expect(filterGlossaryItems('49כ').some((g) => g.termHe.includes('49כ'))).toBe(true);
    expect(filterGlossaryItems('תמ"א 38/2').some((g) => g.termHe.includes('תמ"א 38/2'))).toBe(true);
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

    // 1. Click Tab 5 directly -> renders #workspace-guide, 60s cheat sheet & live strip
    /** @type {HTMLButtonElement} */ (document.getElementById('ws-tab-guide')).click();
    expect(window.location.pathname).toBe('/guide');
    expect(document.getElementById('workspace-guide').classList.contains('hidden')).toBe(false);
    expect(document.getElementById('guide-live-strip').textContent).toContain('₪2.40M');

    const bodyEl = /** @type {HTMLElement} */ (document.getElementById('guide-body'));
    expect(bodyEl.textContent).toContain('תזכורת ב-60 שניות');
    // Single-home profile renders 5 tax brackets
    expect(bodyEl.textContent).toContain('עד 1.98M');
    expect(bodyEl.textContent).toContain('3.5%');

    // Switch taxProfile to investor -> renders strictly 2 brackets (8% / 10%, ₪6,055,070)
    store.getState().advanced.taxProfile = 'investor';
    store.getState().propertyPrice = 2850000;
    store.save();
    expect(document.getElementById('guide-live-strip').textContent).toContain('₪2.85M');
    expect(bodyEl.textContent).toContain('₪6,055,070');
    expect(bodyEl.textContent).not.toContain('עד 1.98M');

    // Quick glossary jump button scrolls glossary section & focuses search input
    let scrolledToGlossary = false;
    const glossarySection = /** @type {HTMLElement} */ (document.getElementById('guide-glossary-section'));
    glossarySection.scrollIntoView = () => {
      scrolledToGlossary = true;
    };
    const scrollBtn = /** @type {HTMLButtonElement} */ (bodyEl.querySelector('[data-action="guide-scroll-glossary"]'));
    expect(scrollBtn).not.toBeNull();
    scrollBtn.click();
    expect(scrolledToGlossary).toBe(true);
    expect(document.activeElement).toBe(document.getElementById('guide-search-input'));

    // 2. Navigate to Tab 3 with GIS filter, then click contextual "#btn-help-ranker" -> pushes /guide?section=ws3-ranker
    /** @type {HTMLButtonElement} */ (document.getElementById('ws-tab-ranker')).click();
    /** @type {HTMLButtonElement} */ (document.getElementById('dr-flt-gis')).click();
    expect(window.location.pathname + window.location.search).toBe('/ranker?filter=gis');

    /** @type {HTMLButtonElement} */ (document.getElementById('btn-help-ranker')).click();
    expect(window.location.pathname + window.location.search).toBe('/guide?section=ws3-ranker');
    expect(document.getElementById('workspace-guide').classList.contains('hidden')).toBe(false);

    const collectorSmSvg = bodyEl.querySelector('svg[aria-label="Yad2 Collector State Machine"]');
    const ringsSvg = bodyEl.querySelector('svg[aria-label="Spatial Valuation Rings"]');
    expect(collectorSmSvg).not.toBeNull();
    expect(collectorSmSvg?.getAttribute('direction')).toBe('ltr');
    expect(ringsSvg).not.toBeNull();
    expect(ringsSvg?.getAttribute('direction')).toBe('ltr');
    expect(bodyEl.textContent).toContain('מדחום גילום הפ"ב');
    expect(bodyEl.textContent).toContain('No-PB IRR');
    expect(bodyEl.textContent).not.toContain('מושע / כונס');

    // Back button must restore /ranker?filter=gis
    const pBack = waitPop();
    window.history.back();
    await pBack;
    expect(window.location.pathname + window.location.search).toBe('/ranker?filter=gis');
    expect(document.getElementById('workspace-ranker').classList.contains('hidden')).toBe(false);
    expect(document.getElementById('workspace-guide').classList.contains('hidden')).toBe(true);

    // 3. Open Pinui-Binui sub-tab -> State Machine SVG + SVG Certainty Curve (no overlapping circles!) + Single-vs-Complex Card + Checklist
    /** @type {HTMLButtonElement} */ (document.getElementById('ws-tab-guide')).click();
    /** @type {HTMLButtonElement} */ (document.getElementById('guide-tab-pb-israel')).click();
    expect(window.location.pathname + window.location.search).toBe('/guide?section=pb-israel');
    const pbSmSvg = bodyEl.querySelector('svg[aria-label="Pinui Binui 7-Stage State Machine"]');
    const curveSvg = bodyEl.querySelector('svg[aria-label="Certainty vs Asking Price Curve"]');
    expect(pbSmSvg).not.toBeNull();
    expect(pbSmSvg?.getAttribute('direction')).toBe('ltr');
    expect(curveSvg).not.toBeNull();
    expect(curveSvg?.getAttribute('direction')).toBe('ltr');

    // Verify zero overlapping circles in Certainty vs Asking Price Curve (Stages 01, 02, 07 included)
    const curveCircles = Array.from(curveSvg?.querySelectorAll('circle') || []).map((c) => ({
      cx: Number(c.getAttribute('cx')),
      cy: Number(c.getAttribute('cy'))
    }));
    expect(curveCircles).toHaveLength(14);
    for (let i = 0; i < curveCircles.length; i++) {
      for (let j = i + 1; j < curveCircles.length; j++) {
        const dx = curveCircles[i].cx - curveCircles[j].cx;
        const dy = curveCircles[i].cy - curveCircles[j].cy;
        const dist = Math.hypot(dx, dy);
        expect(dist).toBeGreaterThanOrEqual(9);
      }
    }

    expect(document.getElementById('guide-pb-dossier').textContent).toContain('שלב 04');
    expect(document.getElementById('guide-pb-vs-single')?.textContent).toContain('בניין בודד');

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
    const complexSvg = bodyEl.querySelector('svg[aria-label="GIS Complex Classifier Flowchart"]');
    expect(complexSvg).not.toBeNull();
    expect(complexSvg?.getAttribute('direction')).toBe('ltr');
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

  it('JSDOM: Checklist selections persist across re-bootstrap via storageImpl and clear on reset', () => {
    /** @type {Map<string, string>} */
    const memMap = new Map();
    const sharedStorage = {
      getItem: (k) => (memMap.has(k) ? memMap.get(k) : null),
      setItem: (k, v) => { memMap.set(k, String(v)); },
      removeItem: (k) => { memMap.delete(k); }
    };

    const bootWithStorage = () => {
      const dom = new JSDOM(htmlTemplate, { url: 'http://127.0.0.1:8787/guide?section=pb-israel' });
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
        storageImpl: sharedStorage,
        enableServerApi: false,
        enableServerLogs: false
      });
      return { document, app };
    };

    // Session 1: toggle 2 items -> saved into sharedStorage (re-query after render replaces innerHTML)
    const s1 = bootWithStorage();
    const btns1 = s1.document.querySelectorAll('#guide-body [data-action="guide-toggle-check"]');
    expect(btns1.length).toBeGreaterThanOrEqual(2);
    const id0 = btns1[0].getAttribute('data-check-id');
    const id1 = btns1[1].getAttribute('data-check-id');
    /** @type {HTMLButtonElement} */ (s1.document.querySelector(`#guide-body [data-check-id="${id0}"]`)).click();
    /** @type {HTMLButtonElement} */ (s1.document.querySelector(`#guide-body [data-check-id="${id1}"]`)).click();
    expect(s1.document.getElementById('guide-checklist-progress').textContent).toContain('2/');
    expect(sharedStorage.getItem('re_sim_guide_checklist_v1')).toBeTruthy();
    s1.app.destroy();

    // Session 2: fresh app instance restores the 2 checked items, then reset clears storage
    const s2 = bootWithStorage();
    expect(s2.document.getElementById('guide-checklist-progress').textContent).toContain('2/');
    /** @type {HTMLButtonElement} */ (s2.document.querySelector('#guide-body [data-action="guide-reset-checks"]')).click();
    expect(s2.document.getElementById('guide-checklist-progress').textContent).toContain('0/');
    expect(sharedStorage.getItem('re_sim_guide_checklist_v1')).toBeNull();
    s2.app.destroy();
  });
});
