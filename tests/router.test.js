import { describe, it, expect } from 'vitest';
import { JSDOM } from 'jsdom';
import {
  parseRoute,
  serializeRoute,
  formatDocumentTitle,
  createNavigationController
} from '../src/core/router.js';

describe('Router — Route Parsing, Serialization, Title & History Controller', () => {
  it('parseRoute parses workspace paths, Market sub-modes, validated filters/drawers, legacy ?ws=, and ?debug=1', () => {
    const bare = parseRoute('/');
    expect(bare.workspace).toBe('simulator');
    expect(bare.hasExplicitWorkspace).toBe(false);

    const legacyWs = parseRoute('/?ws=ranker&debug=1');
    expect(legacyWs.workspace).toBe('ranker');
    expect(legacyWs.hasExplicitWorkspace).toBe(true);
    expect(legacyWs.debug).toBe(true);

    const insp = parseRoute('http://127.0.0.1:8787/market/inspector?gush=6204&helka=410');
    expect(insp.workspace).toBe('market');
    expect(insp.marketMode).toBe('inspector');
    expect(insp.gush).toBe('6204');
    expect(insp.helka).toBe('410');
    expect(insp.hasExplicitWorkspace).toBe(true);

    const ranker = parseRoute('/ranker?filter=gis&drawer=llm');
    expect(ranker.workspace).toBe('ranker');
    expect(ranker.rankerFilter).toBe('gis');
    expect(ranker.rankerScope).toBe('active');

    const scopedAll = parseRoute('/ranker?scope=all');
    expect(scopedAll.rankerScope).toBe('all');

    const scopedCity = parseRoute('/ranker?scope=city%3A%D7%A8%D7%97%D7%95%D7%91%D7%95%D7%AA');
    expect(scopedCity.rankerScope).toBe('city:רחובות');
    expect(serializeRoute({ workspace: 'ranker', rankerScope: 'active' })).toBe('/ranker');
    expect(serializeRoute({ workspace: 'ranker', rankerScope: 'all' })).toBe('/ranker?scope=all');
    expect(ranker.rankerDrawer).toBe('llm');

    const badParams = parseRoute('/ranker?filter=invalid_filter&drawer=capital');
    expect(badParams.rankerFilter).toBe('all');
    expect(badParams.rankerDrawer).toBeNull();

    const cx = parseRoute('/complexes?city=%D7%92%D7%91%D7%A2%D7%AA%D7%99%D7%99%D7%9D&stage=approved_pre_permit&completed=1');
    expect(cx.workspace).toBe('complexes');
    expect(cx.complexCity).toBe('גבעתיים');
    expect(cx.complexStage).toBe('approved_pre_permit');
    expect(cx.complexShowCompleted).toBe(true);

    const guideDefault = parseRoute('/guide');
    expect(guideDefault.workspace).toBe('guide');
    expect(guideDefault.guideSection).toBe('overview');
    expect(guideDefault.hasExplicitWorkspace).toBe(true);

    const guidePb = parseRoute('/guide?section=pb-israel');
    expect(guidePb.workspace).toBe('guide');
    expect(guidePb.guideSection).toBe('pb-israel');

    const guideWs3 = parseRoute('/guide?section=ws3-ranker');
    expect(guideWs3.guideSection).toBe('ws3-ranker');

    const guideWs4 = parseRoute('/guide?section=ws4-complexes');
    expect(guideWs4.guideSection).toBe('ws4-complexes');

    const guideInvalid = parseRoute('/guide?section=bogus');
    expect(guideInvalid.workspace).toBe('guide');
    expect(guideInvalid.guideSection).toBe('overview');
  });

  it('serializeRoute emits clean canonical paths, omits defaults, and preserves ?debug=1', () => {
    expect(serializeRoute({ workspace: 'simulator', simMode: 'yad2', chartMetric: 'cagr' })).toBe('/simulator');
    expect(serializeRoute({ workspace: 'simulator', simMode: 'kablan', chartMetric: 'networth', simDrawer: 'advanced' }, '?debug=1'))
      .toBe('/simulator?mode=kablan&chart=networth&drawer=advanced&debug=1');

    expect(serializeRoute({ workspace: 'market', marketMode: 'live', marketCity: 'רמת גן', marketNeighbourhood: '' })).toBe('/market');
    expect(serializeRoute({ workspace: 'market', marketMode: 'csv' })).toBe('/market/csv');
    expect(serializeRoute({ workspace: 'market', marketMode: 'inspector', gush: '6204', helka: '410' }))
      .toBe('/market/inspector?gush=6204&helka=410');

    expect(serializeRoute({ workspace: 'ranker', rankerFilter: 'gis', rankerDrawer: 'collector' }))
      .toBe('/ranker?filter=gis&drawer=collector');
    expect(serializeRoute({ workspace: 'complexes', complexCity: 'גבעתיים', complexStage: 'phased_execution', complexShowCompleted: true }))
      .toBe('/complexes?city=%D7%92%D7%91%D7%A2%D7%AA%D7%99%D7%99%D7%9D&stage=phased_execution&completed=1');
    expect(serializeRoute({ workspace: 'guide', guideSection: 'overview' })).toBe('/guide');
    expect(serializeRoute({ workspace: 'guide', guideSection: 'pb-israel' })).toBe('/guide?section=pb-israel');
  });

  it('formatDocumentTitle outputs localized Hebrew page titles per route', () => {
    expect(formatDocumentTitle({ workspace: 'simulator' })).toContain('סימולטור השקעה');
    expect(formatDocumentTitle({ workspace: 'market', marketMode: 'inspector', gush: '6204', helka: '410' }))
      .toContain('6204/410');
    expect(formatDocumentTitle({ workspace: 'ranker' })).toContain('סורק עסקאות');
    expect(formatDocumentTitle({ workspace: 'guide' })).toContain('מדריך ופינוי-בינוי');
  });

  it('createNavigationController deduplicates consecutive pushes, captures outgoing scrollY, and prevents push inside popstate', async () => {
    const dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:8787/' });
    const { window } = dom;
    const { document } = window;
    let fakeScrollY = 240;
    const scrolledTo = [];

    Object.defineProperty(window, 'scrollY', {
      configurable: true,
      get: () => fakeScrollY
    });
    window.scrollTo = (_x, y) => {
      fakeScrollY = y;
      scrolledTo.push(y);
    };

    const applied = [];
    const nav = createNavigationController({
      window,
      document,
      getSnapshot: () => ({ simSnapshot: { propertyPrice: 2400000 } }),
      onRouteApply: (route, meta) => {
        applied.push({ route, meta, applyingDuringCallback: nav.isApplyingRoute() });
        // Attempted push during popstate MUST be ignored so Forward stack remains intact
        nav.syncUrl({ workspace: 'simulator' }, { historyMode: 'push' });
      }
    });

    nav.syncUrl({ workspace: 'simulator' }, { historyMode: 'replace' });
    expect(window.location.pathname).toBe('/simulator');
    const lenAfterInit = window.history.length;

    // Duplicate push to same URL replaces instead of pushing
    nav.syncUrl({ workspace: 'simulator' }, { historyMode: 'push' });
    expect(window.history.length).toBe(lenAfterInit);

    // Push to /ranker records outgoing scrollY=240 on /simulator and resets new page scrollY=0
    nav.syncUrl({ workspace: 'ranker', rankerFilter: 'all' }, { historyMode: 'push', scrollToTop: true });
    expect(window.location.pathname).toBe('/ranker');
    expect(window.history.length).toBe(lenAfterInit + 1);
    expect(scrolledTo.at(-1)).toBe(0);

    // Filter refinement on /ranker uses replaceState (length unchanged)
    nav.syncUrl({ workspace: 'ranker', rankerFilter: 'gis' }, { historyMode: 'replace' });
    expect(window.location.search).toBe('?filter=gis');
    expect(window.history.length).toBe(lenAfterInit + 1);

    // Navigate Back -> popstate applies /simulator AND restores scrollY=240 AND never pushes!
    const popDone = new Promise((resolve) => {
      window.addEventListener('popstate', () => setTimeout(resolve, 10), { once: true });
    });
    window.history.back();
    await popDone;

    expect(window.location.pathname).toBe('/simulator');
    expect(applied).toHaveLength(1);
    expect(applied[0].applyingDuringCallback).toBe(true);
    expect(applied[0].meta.historyState?.simSnapshot?.propertyPrice).toBe(2400000);
    expect(scrolledTo.at(-1)).toBe(240);

    // Forward button works because popstate did not overwrite Forward stack
    const fwdDone = new Promise((resolve) => {
      window.addEventListener('popstate', () => setTimeout(resolve, 10), { once: true });
    });
    window.history.forward();
    await fwdDone;
    expect(window.location.pathname).toBe('/ranker');
    expect(window.location.search).toBe('?filter=gis');

    nav.destroy();
  });
});
