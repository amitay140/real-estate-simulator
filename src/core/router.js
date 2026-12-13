/**
 * src/core/router.js
 * URL Route Parser, Canonical Serializer, Document Title Formatter, and HTML5 History Controller.
 *
 * Pure ES Module shared across client bootstrap and Vitest tests.
 * Rules:
 *  - Tier A (`pushState`): Workspace tabs, Market sub-modes (/market, /market/csv, /market/inspector),
 *    and atomic cross-workspace jumps (one history step per user jump, deduplicated if URL unchanged).
 *  - Tier B (`replaceState`): Filters, chart metrics, mode toggles, inline drawers, search query context.
 *  - Tier C (`popstate`): Restores route, sub-mode, drawer/filter state, simulator snapshot & scrollY
 *    without ever calling `pushState` during restoration (preserving the Forward stack).
 */

export const VALID_WORKSPACES = ['simulator', 'market', 'ranker', 'complexes', 'guide'];
export const VALID_MARKET_MODES = ['live', 'csv', 'inspector'];
export const VALID_RANKER_FILTERS = ['all', 'watchlist', 'manual', 'old', 'gis', 'winners', 'drops'];
export const VALID_RANKER_DRAWERS = ['collector', 'underwriting', 'llm'];
export const VALID_SIM_DRAWERS = ['capital', 'advanced'];
export const VALID_GUIDE_SECTIONS = ['overview', 'pb-israel', 'ws3-ranker', 'ws4-complexes'];
export const VALID_COMPLEX_STAGES = [
  'all',
  'approved_pre_permit',
  'phased_execution',
  'in_planning',
  'completed_or_fully_permitted'
];

const WORKSPACE_TITLES_HE = {
  simulator: 'סימולטור השקעה',
  market: 'מחקר שוק ו-GIS',
  ranker: 'סורק עסקאות (יד2)',
  complexes: 'חוקר מתחמים (GIS)',
  guide: 'מדריך ופינוי-בינוי'
};

function cleanTrim(v) {
  return v === null || v === undefined ? '' : String(v).trim();
}

/**
 * Parses a URL string or Location-like object into a normalized route state.
 * @param {string | { pathname?: string, search?: string } | null | undefined} urlInput
 */
export function parseRoute(urlInput) {
  let pathname = '/';
  let search = '';

  if (typeof urlInput === 'string') {
    const raw = urlInput.trim() || '/';
    try {
      const parsed = new URL(raw, 'http://127.0.0.1:8787');
      pathname = parsed.pathname || '/';
      search = parsed.search || '';
    } catch (err) {
      void err;
      const qIdx = raw.indexOf('?');
      pathname = qIdx >= 0 ? raw.slice(0, qIdx) : raw;
      search = qIdx >= 0 ? raw.slice(qIdx) : '';
    }
  } else if (urlInput && typeof urlInput === 'object') {
    pathname = cleanTrim(urlInput.pathname) || '/';
    search = cleanTrim(urlInput.search);
    if (search && !search.startsWith('?')) search = '?' + search;
  }

  const normalizedPath = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  const sp = new URLSearchParams(search.replace(/^\?/, ''));

  let workspace = 'simulator';
  /** @type {'live'|'csv'|'inspector'} */
  let marketMode = 'live';
  let hasExplicitWorkspace = false;

  if (normalizedPath === '/' || normalizedPath === '/index.html') {
    const wsParam = cleanTrim(sp.get('ws'));
    if (VALID_WORKSPACES.includes(wsParam)) {
      workspace = wsParam;
      hasExplicitWorkspace = true;
    }
  } else if (normalizedPath === '/simulator') {
    workspace = 'simulator';
    hasExplicitWorkspace = true;
  } else if (normalizedPath === '/market' || normalizedPath === '/market/live') {
    workspace = 'market';
    marketMode = 'live';
    hasExplicitWorkspace = true;
  } else if (normalizedPath === '/market/csv') {
    workspace = 'market';
    marketMode = 'csv';
    hasExplicitWorkspace = true;
  } else if (normalizedPath === '/market/inspector') {
    workspace = 'market';
    marketMode = 'inspector';
    hasExplicitWorkspace = true;
  } else if (normalizedPath === '/ranker') {
    workspace = 'ranker';
    hasExplicitWorkspace = true;
  } else if (normalizedPath === '/complexes') {
    workspace = 'complexes';
    hasExplicitWorkspace = true;
  } else if (normalizedPath === '/guide') {
    workspace = 'guide';
    hasExplicitWorkspace = true;
  }

  const rawMode = cleanTrim(sp.get('mode'));
  const simMode = rawMode === 'kablan' ? 'kablan' : (rawMode === 'yad2' ? 'yad2' : null);
  const rawChart = cleanTrim(sp.get('chart'));
  const chartMetric = ['cagr', 'networth', 'profit'].includes(rawChart) ? rawChart : null;
  const rawDrawer = cleanTrim(sp.get('drawer'));
  const simDrawer = workspace === 'simulator' && VALID_SIM_DRAWERS.includes(rawDrawer) ? rawDrawer : null;

  const marketCity = workspace === 'market' && marketMode === 'live' ? cleanTrim(sp.get('city')) : '';
  const marketNeighbourhood = workspace === 'market' && marketMode === 'live' ? cleanTrim(sp.get('hood')) : '';

  const gush = workspace === 'market' && marketMode === 'inspector' ? cleanTrim(sp.get('gush')) : '';
  const helka = workspace === 'market' && marketMode === 'inspector' ? cleanTrim(sp.get('helka')) : '';
  const inspCity = workspace === 'market' && marketMode === 'inspector' ? cleanTrim(sp.get('city')) : '';
  const inspStreet = workspace === 'market' && marketMode === 'inspector' ? cleanTrim(sp.get('street')) : '';
  const inspNumber = workspace === 'market' && marketMode === 'inspector' ? cleanTrim(sp.get('num')) : '';

  const rawFilter = cleanTrim(sp.get('filter'));
  const rankerFilter = VALID_RANKER_FILTERS.includes(rawFilter) ? rawFilter : 'all';
  const rawScope = cleanTrim(sp.get('scope'));
  const rankerScope = workspace === 'ranker' && (rawScope === 'all' || (rawScope.startsWith('city:') && rawScope.length > 5))
    ? rawScope
    : 'active';
  const rankerDrawer = workspace === 'ranker' && VALID_RANKER_DRAWERS.includes(rawDrawer) ? rawDrawer : null;

  const complexCity = workspace === 'complexes' ? cleanTrim(sp.get('city')) : '';
  const rawStage = cleanTrim(sp.get('stage'));
  const complexStage = VALID_COMPLEX_STAGES.includes(rawStage) ? rawStage : 'all';
  const complexShowCompleted = sp.get('completed') === '1';

  const rawGuideSection = cleanTrim(sp.get('section'));
  const guideSection = workspace === 'guide' && VALID_GUIDE_SECTIONS.includes(rawGuideSection)
    ? rawGuideSection
    : 'overview';

  const debug = sp.get('debug') === '1';

  return {
    workspace,
    hasExplicitWorkspace,
    marketMode,
    simMode,
    chartMetric,
    simDrawer,
    marketCity,
    marketNeighbourhood,
    gush,
    helka,
    inspCity,
    inspStreet,
    inspNumber,
    rankerFilter,
    rankerScope,
    rankerDrawer,
    complexCity,
    complexStage,
    complexShowCompleted,
    guideSection,
    debug
  };
}

/**
 * Serializes a structured route object into a relative canonical URL path + query string.
 * Preserves `?debug=1` if present on `route.debug` or `preservedSearch`.
 * @param {any} route
 * @param {string} [preservedSearch]
 * @returns {string}
 */
export function serializeRoute(route, preservedSearch = '') {
  const r = route && typeof route === 'object' ? route : {};
  const workspace = VALID_WORKSPACES.includes(r.workspace) ? r.workspace : 'simulator';
  const sp = new URLSearchParams();

  let basePath = '/simulator';
  if (workspace === 'market') {
    const mode = VALID_MARKET_MODES.includes(r.marketMode) ? r.marketMode : 'live';
    if (mode === 'csv') basePath = '/market/csv';
    else if (mode === 'inspector') basePath = '/market/inspector';
    else basePath = '/market';

    if (mode === 'inspector') {
      const gush = cleanTrim(r.gush);
      const helka = cleanTrim(r.helka);
      const street = cleanTrim(r.inspStreet);
      const city = cleanTrim(r.inspCity);
      const num = cleanTrim(r.inspNumber);
      if (gush && helka) {
        sp.set('gush', gush);
        sp.set('helka', helka);
      } else if (street) {
        if (city && city !== 'רמת גן') sp.set('city', city);
        sp.set('street', street);
        if (num) sp.set('num', num);
      }
    } else if (mode === 'live') {
      const city = cleanTrim(r.marketCity);
      const hood = cleanTrim(r.marketNeighbourhood);
      if (city && (city !== 'רמת גן' || hood)) sp.set('city', city);
      if (hood) sp.set('hood', hood);
    }
  } else if (workspace === 'ranker') {
    basePath = '/ranker';
    if (r.rankerScope && (r.rankerScope === 'all' || (typeof r.rankerScope === 'string' && r.rankerScope.startsWith('city:') && r.rankerScope.length > 5))) {
      sp.set('scope', r.rankerScope);
    }
    if (r.rankerFilter && VALID_RANKER_FILTERS.includes(r.rankerFilter) && r.rankerFilter !== 'all') {
      sp.set('filter', r.rankerFilter);
    }
    if (r.rankerDrawer && VALID_RANKER_DRAWERS.includes(r.rankerDrawer)) {
      sp.set('drawer', r.rankerDrawer);
    }
  } else if (workspace === 'complexes') {
    basePath = '/complexes';
    const city = cleanTrim(r.complexCity);
    if (city && city !== 'רמת גן') {
      sp.set('city', city);
    }
    if (r.complexStage && VALID_COMPLEX_STAGES.includes(r.complexStage) && r.complexStage !== 'all') {
      sp.set('stage', r.complexStage);
    }
    if (r.complexShowCompleted) {
      sp.set('completed', '1');
    }
  } else if (workspace === 'guide') {
    basePath = '/guide';
    if (r.guideSection && VALID_GUIDE_SECTIONS.includes(r.guideSection) && r.guideSection !== 'overview') {
      sp.set('section', r.guideSection);
    }
  } else {
    basePath = '/simulator';
    if (r.simMode === 'kablan') sp.set('mode', 'kablan');
    if (r.chartMetric === 'networth' || r.chartMetric === 'profit') sp.set('chart', r.chartMetric);
    if (r.simDrawer && VALID_SIM_DRAWERS.includes(r.simDrawer)) sp.set('drawer', r.simDrawer);
  }

  const preserved = new URLSearchParams(cleanTrim(preservedSearch).replace(/^\?/, ''));
  if (r.debug || preserved.get('debug') === '1') {
    sp.set('debug', '1');
  }

  const qs = sp.toString();
  return qs ? `${basePath}?${qs}` : basePath;
}

/**
 * Formats an RTL Hebrew browser tab title matching the active route.
 * @param {any} route
 * @returns {string}
 */
export function formatDocumentTitle(route) {
  const r = route && typeof route === 'object' ? route : {};
  const ws = VALID_WORKSPACES.includes(r.workspace) ? r.workspace : 'simulator';
  if (ws === 'market') {
    if (r.marketMode === 'inspector') {
      if (r.gush && r.helka) {
        return `RE / EQUITY — בדיקת חלקה ${cleanTrim(r.gush)}/${cleanTrim(r.helka)}`;
      }
      return 'RE / EQUITY — בדיקת נכס ובניין (GIS)';
    }
    if (r.marketMode === 'csv') {
      return 'RE / EQUITY — ניתוח CSV שוק הנדל״ן';
    }
  }
  const suffix = WORKSPACE_TITLES_HE[ws] || WORKSPACE_TITLES_HE.simulator;
  return `RE / EQUITY — ${suffix}`;
}

/**
 * Coordinates HTML5 History (`pushState` / `replaceState` / `popstate`), scroll restoration, and document title.
 * @param {object} [options]
 */
export function createNavigationController(options = {}) {
  const opts = options || {};
  const win = opts.window || (typeof window !== 'undefined' ? window : null);
  const doc = opts.document || (typeof document !== 'undefined' ? document : null);
  const logger = opts.logger || null;
  const getSnapshot = typeof opts.getSnapshot === 'function' ? opts.getSnapshot : null;
  const onRouteApply = typeof opts.onRouteApply === 'function' ? opts.onRouteApply : null;

  let isApplying = false;
  let currentUrl = serializeRoute(
    parseRoute(win?.location || '/'),
    win?.location?.search || ''
  );

  if (win?.history && 'scrollRestoration' in win.history) {
    try {
      win.history.scrollRestoration = 'manual';
    } catch (err) {
      logger?.log?.('debug', 'router', 'scroll_restoration_set_failed', { error: err?.message || String(err) });
    }
  }

  function readScrollY() {
    if (!win) return 0;
    const raw = win.scrollY ?? win.pageYOffset ?? 0;
    return Number.isFinite(Number(raw)) ? Math.max(0, Math.round(Number(raw))) : 0;
  }

  function safeScrollTo(y) {
    if (!win || typeof win.scrollTo !== 'function') return;
    try {
      win.scrollTo(0, Math.max(0, Math.round(Number(y) || 0)));
    } catch (err) {
      logger?.log?.('debug', 'router', 'scroll_to_failed', { error: err?.message || String(err) });
    }
  }

  function updateTitle(routeObj) {
    if (!doc) return;
    try {
      doc.title = formatDocumentTitle(routeObj);
    } catch (err) {
      logger?.log?.('debug', 'router', 'title_update_failed', { error: err?.message || String(err) });
    }
  }

  /**
   * Synchronizes the browser URL & history stack with a route state.
   * Deduplicates identical consecutive pushes to `replaceState` and saves outgoing scrollY before `pushState`.
   * @param {any} routeObj
   * @param {{ historyMode?: 'push'|'replace', scrollToTop?: boolean, extraState?: Record<string, any> | null }} [navOpts]
   */
  function syncUrl(routeObj, navOpts = {}) {
    if (isApplying) return currentUrl;

    const historyMode = navOpts.historyMode === 'replace' ? 'replace' : 'push';
    const scrollToTop = Boolean(navOpts.scrollToTop);
    const nextUrl = serializeRoute(routeObj, win?.location?.search || '');
    const effectiveMode = historyMode === 'push' && nextUrl === currentUrl ? 'replace' : historyMode;

    if (win?.history) {
      if (effectiveMode === 'push' && typeof win.history.replaceState === 'function') {
        try {
          const prevHist = (win.history.state && typeof win.history.state === 'object') ? win.history.state : {};
          const outgoingSnap = getSnapshot ? getSnapshot() : null;
          const prevUrl = `${win.location?.pathname || '/'}${win.location?.search || ''}` || currentUrl;
          win.history.replaceState(
            {
              ...prevHist,
              ...(outgoingSnap && typeof outgoingSnap === 'object' ? outgoingSnap : {}),
              scrollY: readScrollY()
            },
            '',
            prevUrl
          );
        } catch (err) {
          logger?.log?.('debug', 'router', 'outgoing_state_save_failed', { error: err?.message || String(err) });
        }
      }

      const nextHistState = {
        route: routeObj,
        ...(navOpts.extraState && typeof navOpts.extraState === 'object' ? navOpts.extraState : {}),
        scrollY: scrollToTop ? 0 : readScrollY()
      };

      try {
        if (effectiveMode === 'push' && typeof win.history.pushState === 'function') {
          win.history.pushState(nextHistState, '', nextUrl);
        } else if (typeof win.history.replaceState === 'function') {
          win.history.replaceState(nextHistState, '', nextUrl);
        }
      } catch (err) {
        logger?.log?.('warn', 'router', 'history_sync_failed', {
          mode: effectiveMode,
          nextUrl,
          error: err?.message || String(err)
        });
      }
    }

    currentUrl = nextUrl;
    updateTitle(routeObj);
    if (scrollToTop) safeScrollTo(0);

    logger?.log?.('debug', 'router', effectiveMode === 'push' ? 'route_pushed' : 'route_replaced', {
      url: nextUrl,
      workspace: routeObj?.workspace || 'simulator'
    });
    return nextUrl;
  }

  function handlePopState(evt) {
    const histState = (evt?.state && typeof evt.state === 'object')
      ? evt.state
      : (win?.history?.state && typeof win.history.state === 'object' ? win.history.state : null);
    const route = parseRoute(win?.location || '/');
    currentUrl = serializeRoute(route, win?.location?.search || '');
    updateTitle(route);

    isApplying = true;
    try {
      if (onRouteApply) {
        onRouteApply(route, { source: 'popstate', historyState: histState });
      }
    } finally {
      isApplying = false;
    }

    const targetY = Math.max(0, Math.round(Number(histState?.scrollY) || 0));
    safeScrollTo(targetY);
    logger?.log?.('debug', 'router', 'route_popstate', {
      url: currentUrl,
      workspace: route.workspace,
      scrollY: targetY
    });
  }

  if (win && typeof win.addEventListener === 'function') {
    win.addEventListener('popstate', handlePopState);
  }

  function destroy() {
    if (win && typeof win.removeEventListener === 'function') {
      win.removeEventListener('popstate', handlePopState);
    }
  }

  return {
    isApplyingRoute: () => isApplying,
    getCurrentUrl: () => currentUrl,
    syncUrl,
    destroy
  };
}

const AppRouter = {
  VALID_WORKSPACES,
  VALID_MARKET_MODES,
  VALID_RANKER_FILTERS,
  VALID_RANKER_DRAWERS,
  VALID_SIM_DRAWERS,
  VALID_GUIDE_SECTIONS,
  VALID_COMPLEX_STAGES,
  parseRoute,
  serializeRoute,
  formatDocumentTitle,
  createNavigationController
};

export default AppRouter;
