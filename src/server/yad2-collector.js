/**
 * src/server/yad2-collector.js
 * User-Triggered Playwright Collector for Yad2 (Pass 1 + Pass 2).
 *
 * Design guarantees:
 *  - Strictly triggered manually from the UI (no cron, no background/startup runs)
 *  - Dedicated Chrome persistent profile under `data/yad2-chrome-profile` (headless by default; auto-switches to visible Chrome on human gate)
 *  - Single tab, sequential Pass 1 (saved search URLs) & Pass 2 (new or price-changed ads only)
 *  - Stops Pass 1 automatically when ascending search prices reach the break-even / custom threshold price
 *  - Random 8-20s pacing between navigations + configurable per-run and per-day safety caps (30 search / 60 ad defaults)
 *  - Human-in-the-loop pause on 403/429, CAPTCHA/challenge, login wall, or empty/unexpected structure:
 *    relaunches visibly if headless, brings window to front, notifies user, waits for manual fix + confirmation, re-validates without auto-retries
 *  - Zero seller phone numbers, zero contact-reveal clicks, zero stealth/proxy/UA/fingerprint evasion
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import {
  buildAreaSearchUrl,
  buildFilteredSearchUrl,
  classifyYad2PageAnomaly,
  evaluatePass1PageStop,
  extractAdDetailData,
  extractNeighbourhoodIdPairs,
  extractPathSlugFromUrl,
  extractSearchPageData,
  matchesNeighbourhoodFilter,
  normalizeSearchKey,
  parseSearchUrlParams,
  resolveAreaSearch
} from '../core/yad2-parser.js';
import {
  extractLocationsFromAutocompletePayloads,
  listCityNeighborhoodEntries
} from '../core/yad2-locations.js';
import {
  expandSelectedNeighbourhoodTerms,
  hasPass2Capture,
  normalizeListing,
  prioritizePass2Candidates,
  scoreAndRankListings,
  selectWatchlistRefreshCandidates
} from '../core/deal-ranker.js';
import { calcIsraeliPurchaseTax, runSimulation } from '../core/sim-engine.js';
import { createYad2LocationStore } from './yad2-location-store.js';
import { createHumanGateViewport } from './human-gate-viewport.js';
import { acceptWebSocketUpgrade, rejectWebSocketUpgrade } from './ws-lite.js';
import { SSE_HEADERS, attachSseHeartbeat } from './sse-utils.js';

export const DEFAULT_COLLECTOR_CONFIG = {
  headless: true,
  stopAtThresholdPrice: false,
  thresholdPrice: 0,
  smallSearchFullSweepMaxPages: 6,
  watermarkConsecutiveSeenPages: 2,
  pass2SkipOverpricedRatio: 1.15,
  watchlistRefreshEnabled: true,
  watchlistStaleDays: 4,
  watchlistMaxPerRun: 15,
  minDelayMs: 8000,
  maxDelayMs: 20000,
  maxSearchPagesPerRun: 30,
  maxAdPagesPerRun: 60,
  maxSearchPagesPerDay: 30,
  maxAdPagesPerDay: 60,
  includePass2: true
};

const APP_STATE_CONFIG_KEY = 'yad2_collector_config';
const APP_STATE_QUOTA_KEY = 'yad2_daily_quota';

/**
 * @param {number} [nowMs]
 * @returns {string}
 */
export function getLocalDayKey(nowMs = Date.now()) {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Jerusalem',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date(nowMs));
  } catch (err) {
    void err;
    return new Date(nowMs).toISOString().slice(0, 10);
  }
}

/**
 * @param {unknown} rawUrl
 * @param {{ allowLocalhost?: boolean }} [options]
 */
export function isValidYad2Url(rawUrl, options = {}) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const host = u.hostname.toLowerCase();
    if (host === 'yad2.co.il' || host === 'www.yad2.co.il') return true;
    if (options.allowLocalhost && (host === '127.0.0.1' || host === 'localhost')) return true;
    return false;
  } catch (err) {
    void err;
    return false;
  }
}

/**
 * @param {any} raw
 * @param {any} [base]
 */
export function sanitizeCollectorConfig(raw, base = DEFAULT_COLLECTOR_CONFIG) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const fallback = base && typeof base === 'object' ? base : DEFAULT_COLLECTOR_CONFIG;
  const clampInt = (val, defVal, minVal, maxVal) => {
    const n = Number(val);
    if (!Number.isFinite(n)) return defVal;
    return Math.max(minVal, Math.min(maxVal, Math.round(n)));
  };

  const minDelayMs = clampInt(src.minDelayMs, fallback.minDelayMs, 0, 120000);
  const maxDelayMs = Math.max(minDelayMs, clampInt(src.maxDelayMs, fallback.maxDelayMs, 0, 180000));
  const rawOverpricedRatio = Number(src.pass2SkipOverpricedRatio);
  const fallbackOverpricedRatio = fallback.pass2SkipOverpricedRatio ?? 1.15;
  const pass2SkipOverpricedRatio = Number.isFinite(rawOverpricedRatio)
    ? (rawOverpricedRatio <= 0 ? 0 : Math.round(Math.max(0.8, Math.min(2.0, rawOverpricedRatio)) * 100) / 100)
    : fallbackOverpricedRatio;

  return {
    headless: src.headless !== undefined ? Boolean(src.headless) : Boolean(fallback.headless),
    stopAtThresholdPrice: src.stopAtThresholdPrice !== undefined
      ? Boolean(src.stopAtThresholdPrice)
      : Boolean(fallback.stopAtThresholdPrice),
    thresholdPrice: clampInt(src.thresholdPrice, fallback.thresholdPrice ?? 0, 0, 50000000),
    smallSearchFullSweepMaxPages: clampInt(
      src.smallSearchFullSweepMaxPages,
      fallback.smallSearchFullSweepMaxPages ?? 6,
      1,
      30
    ),
    watermarkConsecutiveSeenPages: clampInt(
      src.watermarkConsecutiveSeenPages,
      fallback.watermarkConsecutiveSeenPages ?? 2,
      1,
      5
    ),
    pass2SkipOverpricedRatio,
    watchlistRefreshEnabled: src.watchlistRefreshEnabled !== undefined
      ? Boolean(src.watchlistRefreshEnabled)
      : (fallback.watchlistRefreshEnabled !== false),
    watchlistStaleDays: clampInt(src.watchlistStaleDays, fallback.watchlistStaleDays ?? 4, 1, 30),
    watchlistMaxPerRun: clampInt(src.watchlistMaxPerRun, fallback.watchlistMaxPerRun ?? 15, 0, 100),
    minDelayMs,
    maxDelayMs,
    maxSearchPagesPerRun: clampInt(src.maxSearchPagesPerRun, fallback.maxSearchPagesPerRun, 1, 500),
    maxAdPagesPerRun: clampInt(src.maxAdPagesPerRun, fallback.maxAdPagesPerRun, 0, 500),
    maxSearchPagesPerDay: clampInt(src.maxSearchPagesPerDay, fallback.maxSearchPagesPerDay, 1, 1000),
    maxAdPagesPerDay: clampInt(src.maxAdPagesPerDay, fallback.maxAdPagesPerDay, 0, 1000),
    includePass2: src.includePass2 !== undefined ? Boolean(src.includePass2) : Boolean(fallback.includePass2)
  };
}

/**
 * @param {any[]} rawSearches
 * @param {{ allowLocalhost?: boolean }} [options]
 */
/**
 * @param {unknown} raw
 * @returns {string[]}
 */
export function sanitizeNeighbourhoodFilter(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((n) => String(n ?? '').trim().slice(0, 80))
    .filter(Boolean)
    .slice(0, 30);
}

export function sanitizeSavedSearches(rawSearches, options = {}) {
  const list = Array.isArray(rawSearches) ? rawSearches : [];
  const out = [];
  const seen = new Set();

  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    const url = typeof item === 'string' ? item.trim() : String(item?.url || '').trim();
    if (!isValidYad2Url(url, options)) continue;
    const dedupKey = normalizeSearchKey(url) || url;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);

    const label = (typeof item === 'object' && item?.label ? String(item.label).trim() : '') || `חיפוש יד2 #${out.length + 1}`;
    const id = (typeof item === 'object' && item?.id ? String(item.id).trim() : '') || `srch_${out.length + 1}`;
    const rawCityCode = typeof item === 'object' && item?.cityCode !== undefined ? Math.round(Number(item.cityCode) || 0) : 0;
    const rawCityName = typeof item === 'object' && item?.cityName ? String(item.cityName).trim().slice(0, 80) : '';
    out.push({
      id,
      label,
      url,
      enabled: typeof item === 'object' && item?.enabled !== undefined ? Boolean(item.enabled) : true,
      neighbourhoodFilter: sanitizeNeighbourhoodFilter(typeof item === 'object' ? item?.neighbourhoodFilter : null),
      ...(rawCityCode > 0 ? { cityCode: rawCityCode } : {}),
      ...(rawCityName ? { cityName: rawCityName } : {}),
      addedAt: (typeof item === 'object' && item?.addedAt) || new Date().toISOString()
    });
  }
  return out;
}

/**
 * Launches a dedicated Google Chrome persistent context via playwright-core.
 * Never applies stealth/UA/proxy evasion flags; switches to visible (`headless: false`) on human intervention.
 * @param {{ profileDir: string, headless?: boolean, logger?: any }} opts
 */
async function defaultLaunchBrowserSession({ profileDir, headless = true, logger }) {
  const { chromium } = await import('playwright-core');
  fs.mkdirSync(profileDir, { recursive: true });
  const isHeadless = Boolean(headless);
  const context = await chromium.launchPersistentContext(profileDir, {
    channel: 'chrome',
    headless: isHeadless,
    viewport: isHeadless ? { width: 1440, height: 900 } : null
  });
  const pages = typeof context.pages === 'function' ? context.pages() : [];
  const page = pages[0] || (await context.newPage());
  for (let i = 1; i < pages.length; i++) {
    try {
      await pages[i].close();
    } catch (err) {
      logger?.debug('yad2-collector', 'extra_tab_close_failed', { error: err?.message || String(err) });
    }
  }
  return { context, page, headless: isHeadless };
}

/**
 * Read-only DOM extractor executed inside the browser tab.
 * Never clicks contact/phone reveal controls and never reads phone numbers.
 * @param {any} page
 */
async function defaultCaptureDomSnapshot(page) {
  return page.evaluate(() => {
    const pickLongestText = (selector) => {
      const nodes = Array.from(document.querySelectorAll(selector));
      let best = '';
      for (let i = 0; i < nodes.length; i++) {
        const el = /** @type {HTMLElement} */ (nodes[i]);
        const txt = String(el.innerText || el.textContent || '').trim();
        if (txt.length > best.length) best = txt;
      }
      return best;
    };

    const nextEl = document.getElementById('__NEXT_DATA__');
    const nextDataText = nextEl ? String(nextEl.textContent || nextEl.innerText || '') : null;
    const h1 = document.querySelector('h1');
    const h1Text = h1 ? String(/** @type {HTMLElement} */ (h1).innerText || h1.textContent || '').trim() : '';
    const bodyText = document.body
      ? String(document.body.innerText || document.body.textContent || '').slice(0, 120000)
      : '';

    const cardSelectors = [
      '[data-testid*="feed-item"]',
      '[data-nagish*="feed-item"]',
      '[class*="item-layout"]',
      '[class*="feed-item"]'
    ];
    /** @type {Element[]} */
    let chosenCardNodes = [];
    for (let i = 0; i < cardSelectors.length; i++) {
      const found = Array.from(document.querySelectorAll(cardSelectors[i]));
      if (found.length > chosenCardNodes.length) {
        chosenCardNodes = found;
      }
      if (chosenCardNodes.length >= 3) break;
    }

    const feedCards = chosenCardNodes.slice(0, 120).map((el) => {
      let linkEl = null;
      if (el.tagName === 'A' && /\/(?:item|realestate\/item)\//.test(el.getAttribute('href') || '')) {
        linkEl = el;
      }
      if (!linkEl) linkEl = el.querySelector('a[href*="/item/"]');
      if (!linkEl && typeof el.closest === 'function') linkEl = el.closest('a[href*="/item/"]');
      if (!linkEl) linkEl = el.tagName === 'A' ? el : el.querySelector('a[href]');
      const htmlEl = /** @type {HTMLElement} */ (el);
      return {
        tagName: el.tagName || 'DIV',
        dataTestId: el.getAttribute('data-testid') || '',
        dataNagish: el.getAttribute('data-nagish') || '',
        className: typeof htmlEl.className === 'string' ? htmlEl.className : '',
        href: linkEl ? (linkEl.getAttribute('href') || '') : '',
        text: String(htmlEl.innerText || htmlEl.textContent || '')
      };
    });

    const itemAnchors = Array.from(document.querySelectorAll('a[href*="/item/"]')).slice(0, 120).map((a) => {
      const htmlA = /** @type {HTMLElement} */ (a);
      /** @type {HTMLElement|null} */
      let card = htmlA;
      for (let step = 0; step < 4 && card && card.parentElement; step++) {
        const txt = String(card.innerText || card.textContent || '');
        if (/₪/.test(txt) && txt.length < 900) break;
        card = card.parentElement;
      }
      return {
        href: a.getAttribute('href') || '',
        text: String(htmlA.innerText || htmlA.textContent || ''),
        cardText: card ? String(card.innerText || card.textContent || '') : ''
      };
    });

    const paginationItems = Array.from(
      document.querySelectorAll('a[href*="page="], [data-testid*="pagination"] button, [data-testid*="pagination"] a')
    ).slice(0, 60).map((el) => {
      const htmlEl = /** @type {HTMLElement} */ (el);
      return {
        href: el.getAttribute('href') || '',
        text: String(htmlEl.innerText || htmlEl.textContent || '').trim()
      };
    });

    const hasChallengeWidget = Boolean(
      document.querySelector(
        'iframe[src*="captcha" i], iframe[src*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[src*="turnstile" i], iframe[src*="challenge" i], [id*="captcha" i], [class*="captcha" i], #cf-challenge-running, .cf-turnstile, [data-sitekey]'
      )
    );
    const hasLoginForm = Boolean(document.querySelector('input[type="password"]'));

    return {
      nextDataText,
      title: document.title || '',
      h1Text,
      bodyText,
      descriptionTexts: {
        testIdDesc: pickLongestText('[data-testid*="description"]'),
        testIdAbout: pickLongestText('[data-testid*="about"]'),
        classDesc: pickLongestText('[class*="description"]'),
        metaDesc: document.querySelector('meta[name="description"]')?.getAttribute('content') || ''
      },
      feedCards,
      itemAnchors,
      paginationItems,
      hasChallengeWidget,
      hasLoginForm
    };
  });
}

/**
 * Extracts positive numeric Yad2 neighborhood IDs from parsed query parameters.
 * @param {Record<string, any>|null|undefined} parsedParams
 * @returns {Set<number>}
 */
function parseUrlNeighborhoodIds(parsedParams) {
  const nbRaw = String(parsedParams?.multiNeighborhood ?? parsedParams?.neighborhood ?? '').trim();
  /** @type {Set<number>} */
  const ids = new Set();
  if (!nbRaw) return ids;
  const parts = nbRaw.split(/,|%2C/i);
  for (let i = 0; i < parts.length; i++) {
    const n = Math.round(Number(parts[i].trim()) || 0);
    if (n > 0) ids.add(n);
  }
  return ids;
}

/**
 * Infers single CBS city code from URL query params or catalog neighborhood ownership.
 * @param {Record<string, any>|null|undefined} parsedParams
 * @param {Record<string, any>} locationsCities
 * @returns {number}
 */
function inferCityCodeFromUrlOrLocations(parsedParams, locationsCities) {
  const rawCity = String(parsedParams?.multiCity ?? parsedParams?.city ?? '').trim();
  if (rawCity) {
    const parts = rawCity.split(/,|%2C/i).map((s) => Math.round(Number(s.trim()) || 0)).filter((n) => n > 0);
    if (parts.length === 1) return parts[0];
  }
  const nbIds = parseUrlNeighborhoodIds(parsedParams);
  if (nbIds.size === 0 || !locationsCities || typeof locationsCities !== 'object') return 0;
  for (const nbId of nbIds) {
    const idKey = String(nbId);
    for (const [cCode, cityObj] of Object.entries(locationsCities)) {
      if (cityObj?.neighborhoods?.[idKey]) {
        const codeNum = Math.round(Number(cCode) || 0);
        if (codeNum > 0) return codeNum;
      }
    }
  }
  return 0;
}

function findNeighborhoodEntry(locationsCities, targetCityCode, nbId) {
  if (!locationsCities || typeof locationsCities !== 'object') return null;
  const idKey = String(nbId);
  const cityKey = targetCityCode > 0 ? String(targetCityCode) : '';
  if (cityKey && locationsCities[cityKey]?.neighborhoods?.[idKey]) {
    return locationsCities[cityKey].neighborhoods[idKey];
  }
  for (const cityObj of Object.values(locationsCities)) {
    if (cityObj?.neighborhoods?.[idKey]) {
      return cityObj.neighborhoods[idKey];
    }
  }
  return null;
}

function filterPass1ListingsByArea(listings, { urlNbIds, nbFilter, targetCityCode, locationsCities }) {
  const list = Array.isArray(listings) ? listings : [];
  const hasIds = urlNbIds instanceof Set && urlNbIds.size > 0;
  const filters = Array.isArray(nbFilter) ? nbFilter : [];
  if (!hasIds && filters.length === 0) return list;

  /** @type {Set<string>} */
  const allowedTerms = new Set(
    expandSelectedNeighbourhoodTerms(filters, targetCityCode, locationsCities || {})
  );
  if (hasIds) {
    for (const nbId of urlNbIds) {
      const entry = findNeighborhoodEntry(locationsCities, targetCityCode, nbId);
      if (entry && typeof entry === 'object') {
        if (entry.name) allowedTerms.add(String(entry.name).trim());
        if (Array.isArray(entry.aliases)) {
          for (let i = 0; i < entry.aliases.length; i++) {
            const alias = String(entry.aliases[i] || '').trim();
            if (alias) allowedTerms.add(alias);
          }
        }
      }
    }
  }
  const termList = Array.from(allowedTerms).filter(Boolean);

  return list.filter((l) => {
    const listingNbId = Math.round(Number(l?.neighbourhoodId) || 0);
    if (hasIds && listingNbId > 0) {
      return urlNbIds.has(listingNbId);
    }
    if (termList.length > 0) {
      return matchesNeighbourhoodFilter(l?.neighbourhood, termList);
    }
    return true;
  });
}

/**
 * Rebuilds a target Yad2 URL with updated cityCode, neighbourhoodIds, and pathSlug
 * while preserving all existing search filters (price, rooms, floor, condition, sort).
 * @param {string} existingUrl
 * @param {{ cityCode: number, neighbourhoodIds: number[], pathSlug?: string }} area
 * @returns {string}
 */
function rebuildTargetUrlWithArea(existingUrl, area) {
  const newBase = buildAreaSearchUrl({
    cityCode: area.cityCode,
    neighbourhoodIds: area.neighbourhoodIds,
    pathSlug: area.pathSlug
  });
  try {
    const prev = new URL(existingUrl);
    const next = new URL(newBase);
    for (const [k, v] of prev.searchParams.entries()) {
      if (k === 'multiCity' || k === 'multiNeighborhood' || k === 'city' || k === 'neighborhood' || k === 'page') continue;
      next.searchParams.set(k, v);
    }
    if (!next.searchParams.get('property')) next.searchParams.set('property', '1');
    if (!next.searchParams.get('priceOnly')) next.searchParams.set('priceOnly', '1');
    return next.toString();
  } catch (err) {
    void err;
    return newBase;
  }
}

/**
 * Passively triggers and reads Yad2 location autocomplete JSON responses inside
 * the existing Playwright Chrome session without stealth or contact-reveal interactions.
 */
async function defaultResolveAutocompleteInPage({
  page,
  cityName,
  queries,
  discoveredEndpointUrl,
  isCancelled,
  sleepFn,
  logger
}) {
  const payloads = [];
  let rateLimited = false;
  const stats = {
    queriesAttempted: 0,
    jsonResponses: 0,
    nonJsonResponses: 0,
    errorCount: 0
  };
  let consecutiveFailures = 0;
  const queryList = Array.from(new Set((Array.isArray(queries) ? queries : []).map((q) => String(q || '').trim()).filter(Boolean))).slice(0, 80);

  // Stage A: Focus Yad2's location input and type the city name at human cadence so onResponse captures native autocomplete JSON
  if (cityName && typeof page?.evaluate === 'function' && typeof page?.keyboard?.type === 'function') {
    try {
      const focused = await page.evaluate(() => {
        const inp = /** @type {HTMLElement|null} */ (document.querySelector(
          'input[placeholder*="אזור"], input[placeholder*="יישוב"], input[placeholder*="עיר"], input[placeholder*="שכונה"], input[data-testid*="location" i]'
        ));
        if (inp && typeof inp.focus === 'function') {
          inp.focus();
          return true;
        }
        return false;
      });
      if (focused) {
        await page.keyboard.type(cityName, { delay: 55 });
        await sleepFn(850);
      }
    } catch (err) {
      logger?.debug('yad2-collector', 'autocomplete_keyboard_probe_failed', { error: err?.message || String(err) });
    }
  }

  // Stage B: Same-origin authenticated fetch via browser page context for full-city neighborhood queries
  const endpointTemplate = discoveredEndpointUrl || 'https://gw.yad2.co.il/address-autocomplete/realestate/v2?text={q}&type=city,neighborhood';
  if (typeof page?.evaluate === 'function') {
    for (let i = 0; i < queryList.length; i++) {
      if (typeof isCancelled === 'function' && isCancelled()) break;
      const q = queryList[i];
      let targetEndpoint = '';
      if (endpointTemplate.includes('{q}')) {
        targetEndpoint = endpointTemplate.replace('{q}', encodeURIComponent(q));
      } else {
        try {
          const u = new URL(endpointTemplate);
          if (u.searchParams.has('query')) u.searchParams.set('query', q);
          else u.searchParams.set('text', q);
          targetEndpoint = u.toString();
        } catch (err) {
          logger?.debug('yad2-collector', 'autocomplete_endpoint_url_invalid', { error: err?.message || String(err) });
          targetEndpoint = `https://gw.yad2.co.il/address-autocomplete/realestate/v2?text=${encodeURIComponent(q)}&type=city,neighborhood`;
        }
      }

      stats.queriesAttempted++;
      try {
        const res = await page.evaluate(async (fetchUrl) => {
          const r = await fetch(fetchUrl, { credentials: 'include' });
          const ct = r.headers.get('content-type') || '';
          const body = (r.ok && ct.includes('json')) ? await r.json().catch(() => null) : null;
          return { status: r.status, contentType: ct, finalUrl: r.url || '', body };
        }, targetEndpoint);
        if (res && (res.status === 403 || res.status === 429 || /validate\.perfdrive\.com/i.test(res.finalUrl || ''))) {
          rateLimited = true;
          logger?.warn('yad2-collector', 'autocomplete_sweep_rate_limited', { status: res.status, finalUrl: res.finalUrl, query: q });
          break;
        }
        if (res && res.body) {
          stats.jsonResponses++;
          consecutiveFailures = 0;
          payloads.push(res.body);
        } else {
          stats.nonJsonResponses++;
          consecutiveFailures++;
          if (stats.jsonResponses === 0 && consecutiveFailures >= 3) {
            logger?.warn('yad2-collector', 'autocomplete_sweep_non_json_abort', {
              status: res?.status || 0,
              contentType: res?.contentType || '',
              query: q
            });
            rateLimited = true;
            break;
          }
        }
      } catch (err) {
        stats.errorCount++;
        consecutiveFailures++;
        logger?.debug('yad2-collector', 'autocomplete_fetch_error', { query: q, error: err?.message || String(err) });
        if (stats.jsonResponses === 0 && consecutiveFailures >= 3) {
          logger?.warn('yad2-collector', 'autocomplete_sweep_non_json_abort', {
            error: err?.message || String(err),
            query: q
          });
          rateLimited = true;
          break;
        }
      }

      if (i < queryList.length - 1) {
        await sleepFn(450);
      }
    }
  }

  return { payloads, rateLimited, stats };
}

/**
 * Best-effort desktop notification on macOS when human action is required.
 * @param {any} pauseInfo
 * @param {any} [logger]
 */
function defaultNotifyHuman(pauseInfo, logger) {
  if (process.platform !== 'darwin') return;
  const subtitle = String(pauseInfo?.reasonHe || 'נדרש אימות ידני ביד2 — פתח את האפליקציה').replace(/"/g, "'");
  const script = `display notification "${subtitle}" with title "RE / EQUITY — סורק יד2 ממתין לך"`;
  try {
    execFile('/usr/bin/osascript', ['-e', script], { timeout: 2000 }, (err) => {
      if (err) {
        logger?.debug('yad2-collector', 'osascript_notify_failed', { error: err?.message || String(err) });
      }
    });
  } catch (err) {
    logger?.debug('yad2-collector', 'osascript_spawn_failed', { error: err?.message || String(err) });
  }
}

/**
 * @param {object} [options]
 */
export function createYad2Collector(options = {}) {
  const opts = options || {};
  const db = opts.db;
  const logger = opts.logger || null;
  const rootDir = opts.rootDir || process.cwd();
  const profileDir = opts.profileDir || path.join(rootDir, 'data/yad2-chrome-profile');
  const allowLocalTestUrls = Boolean(opts.allowLocalTestUrls);
  const nowMsFn = opts.nowMsImpl || (() => Date.now());
  const randomFn = opts.randomImpl || (() => Math.random());
  const launchBrowserSession = opts.launchBrowserSessionImpl || defaultLaunchBrowserSession;
  const captureDomSnapshot = opts.captureDomSnapshotImpl || defaultCaptureDomSnapshot;
  const notifyHuman = opts.notifyHumanImpl || ((info) => defaultNotifyHuman(info, logger));
  const createViewportSession = opts.createViewportSessionImpl || createHumanGateViewport;
  const canLaunchLocalVisible = opts.canLaunchLocalVisibleImpl || (
    () => process.platform === 'darwin' || process.platform === 'win32' || Boolean(process.env.DISPLAY)
  );
  const settleTimeoutMs = opts.settleTimeoutMs !== undefined ? Math.max(0, Number(opts.settleTimeoutMs) || 0) : 2000;
  const settlePollMs = opts.settlePollMs !== undefined ? Math.max(10, Number(opts.settlePollMs) || 250) : 250;
  const navigationTimeoutMs = Math.max(1000, Number(opts.navigationTimeoutMs) || 30000);
  const locationStore = opts.locationStore || createYad2LocationStore({
    rootDir,
    db,
    logger,
    gitInspector: opts.gitInspector,
    autoGitCommit: opts.autoGitCommit !== undefined ? Boolean(opts.autoGitCommit) : !allowLocalTestUrls
  });
  const getOverAreasImpl = typeof opts.getOverAreasImpl === 'function' ? opts.getOverAreasImpl : null;
  const reconcileAliasesImpl = typeof opts.reconcileAliasesImpl === 'function' ? opts.reconcileAliasesImpl : null;
  const resolveAutocompleteImpl = typeof opts.resolveAutocompleteImpl === 'function' ? opts.resolveAutocompleteImpl : null;

  /** @type {Map<string, any>} */
  const jobs = new Map();
  /** @type {Set<import('node:http').ServerResponse>} */
  const activeStreams = new Set();
  /** @type {Set<() => void>} */
  const activeHeartbeats = new Set();
  /** @type {Set<ReturnType<typeof setTimeout>>} */
  const pendingTimers = new Set();
  /** @type {Set<Promise<void>>} */
  const activeRunPromises = new Set();
  let activeJobId = null;
  let closed = false;
  let jobSeq = 0;

  function canAccessDb() {
    if (closed || !db) return false;
    if (db.db && db.db.isOpen === false) return false;
    return true;
  }

  function getConfig() {
    const stored = canAccessDb() ? db.getAppState(APP_STATE_CONFIG_KEY) : null;
    return sanitizeCollectorConfig(stored, DEFAULT_COLLECTOR_CONFIG);
  }

  function saveConfig(patch = {}) {
    const p = /** @type {any} */ (patch && typeof patch === 'object' ? patch : {});
    if (Array.isArray(p.savedSearches)) {
      for (let i = 0; i < p.savedSearches.length; i++) {
        const entry = p.savedSearches[i];
        const url = typeof entry === 'string' ? entry.trim() : String(entry?.url || '').trim();
        if (!isValidYad2Url(url, { allowLocalhost: allowLocalTestUrls })) {
          throw Object.assign(new Error(`כתובת חיפוש לא חוקית (נדרש דומיין yad2.co.il): ${url || '(ריקה)'}`), { statusCode: 400 });
        }
      }
    }
    const curConfig = getConfig();
    const nextConfig = sanitizeCollectorConfig(p.config !== undefined ? p.config : p, curConfig);
    if (canAccessDb()) {
      db.saveAppState(APP_STATE_CONFIG_KEY, nextConfig);
      if (Array.isArray(p.savedSearches)) {
        const cleanSearches = sanitizeSavedSearches(p.savedSearches, { allowLocalhost: allowLocalTestUrls });
        db.saveRankerMeta({ savedSearches: cleanSearches });
      }
    }
    return {
      config: nextConfig,
      savedSearches: getSavedSearches()
    };
  }

  function getSavedSearches() {
    if (!canAccessDb()) return [];
    const meta = db.getRankerMeta() || {};
    return sanitizeSavedSearches(meta.savedSearches || [], { allowLocalhost: allowLocalTestUrls });
  }

  /** @returns {Record<string, Record<string, number>>} */
  function getNeighbourhoodCatalog() {
    return locationStore.getFlatCatalog();
  }

  function getLocationsSnapshot() {
    return locationStore.getPublicSnapshot();
  }

  /**
   * @param {Array<{ cityCode: number, name: string, yad2Id: number, pathSlug?: string }>} pairs
   * @param {{ commit?: boolean }} [mergeOpts]
   */
  function mergeNeighbourhoodCatalog(pairs, mergeOpts = {}) {
    if (!Array.isArray(pairs) || pairs.length === 0) return;
    const records = pairs.map((p) => ({
      cityCode: p.cityCode,
      yad2Id: p.yad2Id,
      name: p.name,
      pathSlug: p.pathSlug || '',
      source: 'listing'
    }));
    const res = locationStore.mergeRecords(records, { commit: mergeOpts.commit });
    if (res.changed) {
      logger?.info('yad2-collector', 'neighbourhood_ids_learned', {
        addedCount: res.addedCount,
        aliasesAdded: res.aliasesAdded,
        gitCommitted: res.gitCommitted
      });
    }
  }

  function getDailyQuota() {
    const today = getLocalDayKey(nowMsFn());
    const stored = canAccessDb() ? db.getAppState(APP_STATE_QUOTA_KEY) : null;
    if (stored && stored.dayKey === today) {
      return {
        dayKey: today,
        searchPagesVisited: Math.max(0, Number(stored.searchPagesVisited) || 0),
        adPagesVisited: Math.max(0, Number(stored.adPagesVisited) || 0),
        runsCount: Math.max(0, Number(stored.runsCount) || 0),
        updatedAt: stored.updatedAt || new Date(nowMsFn()).toISOString()
      };
    }
    return {
      dayKey: today,
      searchPagesVisited: 0,
      adPagesVisited: 0,
      runsCount: 0,
      updatedAt: new Date(nowMsFn()).toISOString()
    };
  }

  function saveDailyQuota(quota) {
    if (!canAccessDb()) return;
    db.saveAppState(APP_STATE_QUOTA_KEY, {
      ...quota,
      updatedAt: new Date(nowMsFn()).toISOString()
    });
  }

  function emitJobEvent(job, eventName, payload) {
    const msg = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    job.history.push({ eventName, payload });
    if (job.history.length > 200) job.history.shift();
    for (const listener of job.listeners) {
      try {
        listener(msg);
      } catch (err) {
        logger?.warn('yad2-collector', 'sse_write_failed', { jobId: job.id, error: err?.message || String(err) });
        job.listeners.delete(listener);
      }
    }
  }

  function sleepCancellable(ms, job) {
    const waitMs = Math.max(0, Math.round(Number(ms) || 0));
    if (waitMs <= 0 || job.cancelRequested || closed) return Promise.resolve();
    if (typeof opts.sleepImpl === 'function') {
      return Promise.resolve(opts.sleepImpl(waitMs, job));
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        pendingTimers.delete(timer);
        if (job.activeSleepCancel === cancelSleep) {
          job.activeSleepCancel = null;
        }
        resolve(undefined);
      }, waitMs);
      const cancelSleep = () => {
        clearTimeout(timer);
        pendingTimers.delete(timer);
        if (job.activeSleepCancel === cancelSleep) {
          job.activeSleepCancel = null;
        }
        resolve(undefined);
      };
      job.activeSleepCancel = cancelSleep;
      pendingTimers.add(timer);
    });
  }

  function pickDelayMs(minMs, maxMs) {
    const lo = Math.max(0, Number(minMs) || 0);
    const hi = Math.max(lo, Number(maxMs) || lo);
    const r = Math.max(0, Math.min(0.999999, Number(randomFn()) || 0));
    return Math.round(lo + r * (hi - lo));
  }

  function buildJobSummary(job) {
    if (!job) return null;
    return {
      jobId: job.id,
      jobType: job.jobType || 'collect',
      status: job.status,
      phase: job.phase,
      searchUrlsCount: job.searchUrls.length,
      searchPagesVisited: job.searchPagesVisited,
      adPagesVisited: job.adPagesVisited,
      listingsFound: job.listingsFound,
      addedCount: job.addedCount,
      updatedCount: job.updatedCount,
      priceDropsCount: job.priceDropsCount,
      pass2Queued: job.pass2Queued,
      pass2SkippedStored: job.pass2SkippedStored,
      pass2SkippedOverpriced: job.pass2SkippedOverpriced || 0,
      watchlistQueued: job.watchlistQueued || 0,
      watchlistChecked: job.watchlistChecked || 0,
      delistedDetected: job.delistedDetected || 0,
      descriptionsCaptured: job.descriptionsCaptured,
      pausesCount: job.pausesCount,
      cappedBy: job.cappedBy,
      stoppedReason: job.stoppedReason || null,
      thresholdPrice: job.thresholdPrice || 0,
      headless: Boolean(job.config?.headless),
      pauseInfo: job.pauseInfo,
      error: job.error,
      startedAt: job.startedAt,
      finishedAt: job.finishedAt,
      syncSummary: job.syncSummary || null,
      scorecard: job.scorecard,
      dailyQuota: getDailyQuota()
    };
  }

  function buildScorecard(job) {
    const finishedAt = job.finishedAt || new Date(nowMsFn()).toISOString();
    const elapsedMs = Math.max(0, (job.finishedMs || Date.now()) - job.startedMs);
    return {
      runId: job.id,
      type: 'yad2-collector',
      status: job.status === 'cancelled'
        ? 'cancelled'
        : (job.status === 'error' ? 'error' : (job.cappedBy ? 'partial' : 'completed')),
      startedAt: job.startedAt,
      finishedAt,
      elapsedMs,
      total: job.listingsFound,
      verified: job.addedCount + job.updatedCount,
      unverified: job.pass2SkippedStored,
      apiErrors: job.status === 'error' ? 1 : 0,
      retries: 0,
      cacheHits: job.pass2SkippedStored,
      cacheMisses: job.adPagesVisited,
      cacheHitRate: (job.pass2SkippedStored + job.adPagesVisited) > 0
        ? Math.round((job.pass2SkippedStored / (job.pass2SkippedStored + job.adPagesVisited)) * 1000) / 10
        : 0,
      gisInside: 0,
      searchPagesVisited: job.searchPagesVisited,
      adPagesVisited: job.adPagesVisited,
      pass2SkippedOverpriced: job.pass2SkippedOverpriced || 0,
      watchlistQueued: job.watchlistQueued || 0,
      watchlistChecked: job.watchlistChecked || 0,
      delistedDetected: job.delistedDetected || 0,
      descriptionsCaptured: job.descriptionsCaptured,
      pausesCount: job.pausesCount,
      cappedBy: job.cappedBy,
      stoppedReason: job.stoppedReason || null,
      thresholdPrice: job.thresholdPrice || 0,
      headless: Boolean(job.config?.headless)
    };
  }

  function waitForHumanAction(job) {
    return new Promise((resolve) => {
      job.humanWaitResolver = (action) => {
        job.humanWaitResolver = null;
        resolve(action || 'revalidate');
      };
    });
  }

  async function stopJobViewport(job) {
    if (!job || !job.humanViewport) return;
    const vp = job.humanViewport;
    job.humanViewport = null;
    try {
      await vp.stop();
    } catch (err) {
      logger?.debug('yad2-collector', 'human_viewport_stop_failed', {
        jobId: job.id,
        error: err?.message || String(err)
      });
    }
  }

  async function paceBeforeNavigation(job, targetUrl, phaseLabel) {
    if (job.navigationsCount === 0) return true;
    const waitMs = pickDelayMs(job.config.minDelayMs, job.config.maxDelayMs);
    if (waitMs > 0) {
      emitJobEvent(job, 'progress', {
        jobId: job.id,
        phase: 'pacing',
        nextPhase: phaseLabel,
        waitMs,
        targetUrl,
        searchPagesVisited: job.searchPagesVisited,
        adPagesVisited: job.adPagesVisited,
        dailyQuota: getDailyQuota()
      });
      await sleepCancellable(waitMs, job);
    }
    return !job.cancelRequested && !closed;
  }

  async function executeJob(job) {
    let browserSession = null;
    /** @type {any} */
    let activePage = null;
    let sessionIsHeadless = Boolean(job.config.headless);
    let latestMainFrameStatus = 200;
    /** @type {number|null} */
    let docStatusSincePause = null;
    /** @type {any[]} */
    let currentNavPayloads = [];
    let currentNavToken = 0;
    let discoveredAutocompleteUrl = '';
    /** @type {Set<Promise<void>>} */
    const pendingPayloadParses = new Set();

    const onResponse = (response) => {
      const navTokenAtStart = currentNavToken;
      const task = (async () => {
        try {
          const req = typeof response.request === 'function' ? response.request() : null;
          const isDoc = req && typeof req.resourceType === 'function'
            ? req.resourceType() === 'document'
            : false;
          const isNav = req && typeof req.isNavigationRequest === 'function'
            ? req.isNavigationRequest()
            : true;
          const sameMainFrame = !req?.frame || !activePage?.mainFrame || req.frame() === activePage.mainFrame();
          if (isDoc && isNav && sameMainFrame) {
            latestMainFrameStatus = Number(response.status()) || 0;
            docStatusSincePause = latestMainFrameStatus;
          }

          const status = Number(response.status()) || 0;
          if (status !== 200) return;
          const respUrl = typeof response.url === 'function' ? String(response.url() || '') : '';
          if (!discoveredAutocompleteUrl && /address-autocomplete|autocomplete.*(?:city|hood|location)/i.test(respUrl)) {
            discoveredAutocompleteUrl = respUrl;
          }
          const headers = typeof response.headers === 'function' ? response.headers() : {};
          const ct = String(headers['content-type'] || headers['Content-Type'] || '').toLowerCase();
          if (!ct.includes('application/json') && !ct.includes('+json')) return;
          const jsonBody = await response.json().catch(() => null);
          if (jsonBody && navTokenAtStart === currentNavToken) {
            currentNavPayloads.push(jsonBody);
            if (currentNavPayloads.length > 40) currentNavPayloads.shift();
          }
        } catch (err) {
          logger?.debug('yad2-collector', 'response_listener_error', { error: err?.message || String(err) });
        }
      })();
      pendingPayloadParses.add(task);
      task.finally(() => pendingPayloadParses.delete(task));
    };

    const settlePayloads = async () => {
      if (pendingPayloadParses.size > 0) {
        await Promise.allSettled(Array.from(pendingPayloadParses));
      }
    };

    const waitForSettledLoad = async (timeoutMs) => {
      if (!activePage || typeof activePage.waitForLoadState !== 'function') return;
      try {
        await activePage.waitForLoadState('domcontentloaded', { timeout: timeoutMs });
      } catch (waitErr) {
        logger?.debug('yad2-collector', 'wait_for_load_state_failed', { jobId: job.id, error: waitErr?.message || String(waitErr) });
      }
    };

    const navigateSingleTab = async (targetUrl) => {
      currentNavToken++;
      currentNavPayloads = [];
      latestMainFrameStatus = 200;
      docStatusSincePause = null;
      /** @type {any} */
      let resp = null;
      try {
        resp = await activePage.goto(targetUrl, {
          waitUntil: 'domcontentloaded',
          timeout: navigationTimeoutMs
        });
      } catch (navErr) {
        const msg = navErr?.message || String(navErr);
        if (!/interrupted by another navigation|net::ERR_ABORTED|frame was detached/i.test(msg)) throw navErr;
        logger?.warn('yad2-collector', 'navigation_interrupted', {
          jobId: job.id,
          targetUrl,
          currentUrl: (typeof activePage.url === 'function' ? activePage.url() : '') || '',
          error: msg.slice(0, 300)
        });
        await waitForSettledLoad(navigationTimeoutMs);
      }
      const gotoStatus = resp && typeof resp.status === 'function' ? (Number(resp.status()) || 0) : 0;
      if (gotoStatus > 0) {
        latestMainFrameStatus = gotoStatus;
      }
      job.navigationsCount++;
      await settlePayloads();
    };

    const captureAndExtractWithSettle = async ({ mode, targetUrl = '', prevPageSignature, isRevalidation = false }) => {
      const deadline = Date.now() + settleTimeoutMs;
      let attempt = 0;
      /** @type {any} */
      let snapshot = null;
      /** @type {any} */
      let extracted = null;
      /** @type {any} */
      let anomaly = null;
      const effectiveHttpStatus = isRevalidation
        ? (docStatusSincePause !== null ? docStatusSincePause : 200)
        : latestMainFrameStatus;

      while (true) {
        await settlePayloads();
        const pageUrl = (typeof activePage.url === 'function' ? activePage.url() : '') || '';
        snapshot = await captureDomSnapshot(activePage);
        const nowIso = new Date(nowMsFn()).toISOString();

        if (mode === 'resolve') {
          extracted = extractSearchPageData({
            snapshot,
            networkPayloads: currentNavPayloads,
            pageUrl,
            nowIso,
            prevPageSignature
          });
          anomaly = classifyYad2PageAnomaly({
            mode: 'search',
            httpStatus: effectiveHttpStatus,
            url: pageUrl,
            title: snapshot?.title,
            bodyText: snapshot?.bodyText,
            hasChallengeWidget: false,
            hasLoginForm: snapshot?.hasLoginForm,
            extractedOk: true,
            listingsCount: 1
          });
        } else if (mode === 'search') {
          extracted = extractSearchPageData({
            snapshot,
            networkPayloads: currentNavPayloads,
            pageUrl,
            nowIso,
            prevPageSignature
          });
          anomaly = classifyYad2PageAnomaly({
            mode: 'search',
            httpStatus: effectiveHttpStatus,
            url: pageUrl,
            targetUrl,
            title: snapshot?.title,
            bodyText: snapshot?.bodyText,
            hasChallengeWidget: snapshot?.hasChallengeWidget,
            hasLoginForm: snapshot?.hasLoginForm,
            extractedOk: extracted.ok,
            listingsCount: extracted.count
          });
        } else {
          extracted = extractAdDetailData({
            snapshot,
            networkPayloads: currentNavPayloads,
            pageUrl,
            nowIso
          });
          anomaly = classifyYad2PageAnomaly({
            mode: 'detail',
            httpStatus: effectiveHttpStatus,
            url: pageUrl,
            targetUrl,
            title: snapshot?.title,
            bodyText: snapshot?.bodyText,
            hasChallengeWidget: snapshot?.hasChallengeWidget,
            hasLoginForm: snapshot?.hasLoginForm,
            extractedOk: extracted.ok,
            detailListing: extracted.listing
          });
        }

        const shouldSettleMore =
          attempt === 0 &&
          anomaly.blocked &&
          anomaly.code === 'empty_or_unexpected_structure' &&
          effectiveHttpStatus < 400 &&
          !snapshot?.hasChallengeWidget &&
          !snapshot?.hasLoginForm &&
          Date.now() < deadline;

        if (!shouldSettleMore) break;
        attempt++;
        await sleepCancellable(settlePollMs, job);
        if (job.cancelRequested || closed) break;
      }

      return {
        pageUrl: (typeof activePage.url === 'function' ? activePage.url() : '') || '',
        snapshot,
        extracted,
        anomaly
      };
    };

    const runWithHumanGate = async ({ mode, targetUrl, prevPageSignature }) => {
      let attemptResult = await captureAndExtractWithSettle({ mode, targetUrl, prevPageSignature, isRevalidation: false });
      let currentViewportMode = 'in_app';

      while (attemptResult.anomaly.blocked) {
        if (job.cancelRequested || closed) {
          await stopJobViewport(job);
          return { action: 'cancel', ...attemptResult };
        }

        if (currentViewportMode === 'in_app') {
          if (!job.humanViewport) {
            job.humanViewport = createViewportSession({
              page: activePage,
              logger,
              initialBlockedUrl: attemptResult.pageUrl || targetUrl
            });
            await job.humanViewport.start();
          } else {
            job.humanViewport.setAcceptingInput?.(true);
          }
          if (!sessionIsHeadless) {
            try {
              if (typeof activePage.bringToFront === 'function') {
                await activePage.bringToFront();
              }
            } catch (err) {
              logger?.debug('yad2-collector', 'bring_to_front_failed', { error: err?.message || String(err) });
            }
          }
        } else {
          try {
            if (typeof activePage.bringToFront === 'function') {
              await activePage.bringToFront();
            }
          } catch (err) {
            logger?.debug('yad2-collector', 'bring_to_front_failed', { error: err?.message || String(err) });
          }
        }

        const vpMeta = currentViewportMode === 'in_app' ? (job.humanViewport?.getMeta?.() || null) : null;
        const pauseInfo = {
          code: attemptResult.anomaly.code,
          httpStatus: attemptResult.anomaly.httpStatus,
          reasonHe: attemptResult.anomaly.reasonHe,
          url: attemptResult.pageUrl || targetUrl,
          phase: mode === 'search' ? 'pass1' : (mode === 'resolve' ? 'resolving_locations' : 'pass2'),
          pausedAt: new Date(nowMsFn()).toISOString(),
          revalidationAttempts: (job.pauseInfo?.revalidationAttempts || 0),
          viewportMode: currentViewportMode,
          canEscalateLocalChrome: Boolean(sessionIsHeadless && currentViewportMode === 'in_app' && canLaunchLocalVisible()),
          viewport: vpMeta ? { width: vpMeta.width, height: vpMeta.height } : null,
          viewportStreamUrl: currentViewportMode === 'in_app' ? `/api/yad2/jobs/${encodeURIComponent(job.id)}/viewport/stream` : null,
          viewportWsUrl: currentViewportMode === 'in_app' ? `/api/yad2/jobs/${encodeURIComponent(job.id)}/viewport/ws` : null,
          viewportInputUrl: currentViewportMode === 'in_app' ? `/api/yad2/jobs/${encodeURIComponent(job.id)}/viewport/input` : null,
          viewportReloadUrl: currentViewportMode === 'in_app' ? `/api/yad2/jobs/${encodeURIComponent(job.id)}/viewport/reload` : null
        };
        job.status = 'paused_human';
        job.pauseInfo = pauseInfo;
        job.pausesCount++;

        logger?.warn('yad2-collector', 'human_intervention_required', {
          jobId: job.id,
          code: pauseInfo.code,
          httpStatus: pauseInfo.httpStatus,
          url: pauseInfo.url,
          viewportMode: currentViewportMode
        });

        docStatusSincePause = null;

        try {
          notifyHuman(pauseInfo);
        } catch (err) {
          logger?.debug('yad2-collector', 'notify_human_failed', { error: err?.message || String(err) });
        }

        emitJobEvent(job, 'paused', {
          jobId: job.id,
          status: 'paused_human',
          pauseInfo,
          dailyQuota: getDailyQuota()
        });

        const humanAction = await waitForHumanAction(job);
        if (humanAction === 'cancel' || job.cancelRequested || closed) {
          await stopJobViewport(job);
          return { action: 'cancel', ...attemptResult };
        }
        if (humanAction === 'skip_page') {
          await stopJobViewport(job);
          job.status = 'running';
          job.pauseInfo = null;
          emitJobEvent(job, 'resumed', {
            jobId: job.id,
            action: 'skip_page',
            phase: mode === 'search' ? 'pass1' : (mode === 'resolve' ? 'resolving_locations' : 'pass2'),
            url: targetUrl
          });
          return { action: 'skip_page', ...attemptResult };
        }
        if (humanAction === 'open_local_chrome') {
          await stopJobViewport(job);
          if (sessionIsHeadless) {
            logger?.info('yad2-collector', 'relaunching_visible_for_human_gate', {
              jobId: job.id,
              code: pauseInfo.code,
              url: pauseInfo.url
            });
            if (activePage && typeof activePage.off === 'function') {
              activePage.off('response', onResponse);
            }
            const prevContext = browserSession?.context;
            browserSession = null;
            activePage = null;
            if (prevContext && typeof prevContext.close === 'function') {
              try {
                await prevContext.close();
              } catch (closeErr) {
                logger?.warn('yad2-collector', 'headless_context_close_failed', {
                  jobId: job.id,
                  error: closeErr?.message || String(closeErr)
                });
              }
            }
            browserSession = await launchBrowserSession({ profileDir, headless: false, logger });
            sessionIsHeadless = Boolean(browserSession?.headless);
            activePage = browserSession.page;
            if (typeof activePage.on === 'function') {
              activePage.on('response', onResponse);
            }
            currentNavToken++;
            currentNavPayloads = [];
            latestMainFrameStatus = 200;
            try {
              await activePage.goto(pauseInfo.url, {
                waitUntil: 'domcontentloaded',
                timeout: navigationTimeoutMs
              });
              await settlePayloads();
            } catch (navErr) {
              logger?.warn('yad2-collector', 'visible_gate_goto_failed', {
                jobId: job.id,
                url: pauseInfo.url,
                error: navErr?.message || String(navErr)
              });
              await waitForSettledLoad(10000);
            }
          }
          currentViewportMode = 'local_window';
          docStatusSincePause = null;
          continue;
        }

        // Manual re-validation WITHOUT automatic reload or retry (only waits for an in-flight redirect to settle)
        job.humanViewport?.setAcceptingInput?.(false);
        await waitForSettledLoad(10000);
        attemptResult = await captureAndExtractWithSettle({ mode, targetUrl, prevPageSignature, isRevalidation: true });
        if (!attemptResult.anomaly.blocked) {
          await stopJobViewport(job);
          job.status = 'running';
          job.pauseInfo = null;
          emitJobEvent(job, 'resumed', {
            jobId: job.id,
            action: 'revalidate',
            phase: mode === 'search' ? 'pass1' : (mode === 'resolve' ? 'resolving_locations' : 'pass2'),
            url: attemptResult.pageUrl || targetUrl
          });
          break;
        }
        if (job.pauseInfo) {
          job.pauseInfo = {
            ...job.pauseInfo,
            revalidationAttempts: (job.pauseInfo.revalidationAttempts || 0) + 1
          };
        }
      }

      await stopJobViewport(job);
      return { action: 'ok', ...attemptResult };
    };

    try {
      const fetchOverAreasForCity = async (targetName, initialCode) => {
        let cityCode = Number(initialCode) || 0;
        const cityName = String(targetName || '').trim();
        let overNames = [];
        if (getOverAreasImpl && cityName) {
          try {
            const areaRes = await getOverAreasImpl(cityName);
            const areaData = areaRes?.data || areaRes;
            const resolvedCode = Number(areaData?.settlement_code);
            if (!cityCode && Number.isFinite(resolvedCode) && resolvedCode > 0) {
              cityCode = resolvedCode;
            }
            const rawNbs = Array.isArray(areaData?.neighbourhoods) ? areaData.neighbourhoods : [];
            overNames = rawNbs
              .map((a) => (typeof a === 'string' ? a : (a?.name || a?.neighbourhood || '')))
              .map((s) => String(s || '').trim())
              .filter(Boolean);
          } catch (areaErr) {
            logger?.warn('yad2-collector', 'over_areas_fetch_failed', { jobId: job.id, cityName, error: areaErr?.message || String(areaErr) });
          }
        }
        return { cityCode, cityName, overNames };
      };

      let prefetchedSyncAreas = null;
      if (job.jobType === 'sync_locations' && job.syncTarget) {
        prefetchedSyncAreas = await fetchOverAreasForCity(job.syncTarget.city, job.syncTarget.cityCode);
        if (!job.syncTarget.forceRefresh && prefetchedSyncAreas.cityCode > 0) {
          const syncStatus = locationStore.getCitySyncStatus(prefetchedSyncAreas.cityCode, prefetchedSyncAreas.overNames);
          if (syncStatus.allResolvedOrChecked) {
            const unmappedOverNames = locationStore.getCityUnmappedOverNames(prefetchedSyncAreas.cityCode);
            const resolvedPayload = {
              jobId: job.id,
              cityCode: prefetchedSyncAreas.cityCode,
              cityName: prefetchedSyncAreas.cityName,
              pathSlug: locationStore.getCityPathSlug(prefetchedSyncAreas.cityCode),
              learnedCount: 0,
              aliasesAdded: 0,
              llmMatchedCount: 0,
              autocompleteRateLimited: false,
              alreadySynced: true,
              unmappedOverNames,
              syncStatus,
              gitCommitted: false,
              commitSha: null,
              locations: locationStore.getPublicSnapshot()
            };
            job.syncSummary = resolvedPayload;
            emitJobEvent(job, 'locations_resolved', resolvedPayload);

            job.phase = 'done';
            job.status = 'completed';
            job.finishedMs = Date.now();
            job.finishedAt = new Date(nowMsFn()).toISOString();
            const scorecard = buildScorecard(job);
            job.scorecard = scorecard;
            if (canAccessDb()) {
              db.savePipelineRun(scorecard);
            }
            emitJobEvent(job, 'completed', {
              jobId: job.id,
              status: 'completed',
              jobType: job.jobType || 'sync_locations',
              cappedBy: job.cappedBy,
              stoppedReason: job.stoppedReason || null,
              thresholdPrice: job.thresholdPrice || 0,
              syncSummary: job.syncSummary,
              scorecard,
              dailyQuota: getDailyQuota(),
              listings: canAccessDb() ? db.getListings() : [],
              searchMeta: canAccessDb() ? (db.getRankerMeta().searchMeta || {}) : {},
              locations: resolvedPayload.locations
            });
            logger?.info('yad2-collector', 'location_sync_short_circuit_already_synced', {
              jobId: job.id,
              cityCode: prefetchedSyncAreas.cityCode,
              cityName: prefetchedSyncAreas.cityName,
              mappedCount: syncStatus.mappedCount,
              unmappedCount: syncStatus.unmappedCount,
              totalOverCount: syncStatus.totalOverCount
            });
            return;
          }
        }
      }

      const buildCollectorUnderwritingConfig = () => {
        const simState = canAccessDb() ? (db.getSimulatorState() || {}) : {};
        const adv = simState.advanced || {};
        const meta = canAccessDb() ? (db.getRankerMeta() || {}) : {};
        return {
          runSimulation,
          calcIsraeliPurchaseTax,
          neighborhoodNewPpsqm: Number(meta.neighborhoodNewPpsqm) || 42000,
          cityBenchmarks: (meta.cityBenchmarks && typeof meta.cityBenchmarks === 'object') ? meta.cityBenchmarks : undefined,
          extraInteriorSqm: Number(meta.extraSqm) || 12,
          conservativeAppreciation: meta.conservativeZero === false ? (Number(adv.appreciation) || 2.0) : 0,
          valuationMode: meta.valuationMode === 'naive' ? 'naive' : 'spatial',
          compRadiusMeters: Number(meta.compRadiusMeters) || 300,
          equityPct: Number(simState.equityPct) || 25,
          mortgageRate: Number(simState.mortgageRate) || 3.75,
          stockReturn: Number(simState.stockReturn) || 10.0,
          taxProfile: adv.taxProfile || 'single',
          sellingCostPct: adv.sellingCostPct ?? 2.0,
          exitFee: adv.exitFee ?? 18000,
          stockTax: adv.stockTax ?? 25,
          cashflowDca: adv.cashflowDca !== false
        };
      };

      let precomputedWatchlistTargets = null;
      if (job.jobType === 'watchlist_refresh') {
        const uwCfg = buildCollectorUnderwritingConfig();
        const storedForWl = (canAccessDb() ? db.getListings() : [])
          .filter((item) => item && item.sourceType !== 'manual' && !String(item.canonicalId || '').startsWith('manual:'));
        const scoredForWl = scoreAndRankListings(storedForWl, uwCfg);
        const explicitIds = Array.isArray(job.watchlistTarget?.canonicalIds) && job.watchlistTarget.canonicalIds.length > 0
          ? new Set(job.watchlistTarget.canonicalIds.map((x) => String(x || '').trim()).filter(Boolean))
          : null;
        if (explicitIds) {
          precomputedWatchlistTargets = scoredForWl
            .filter((item) => item && explicitIds.has(item.canonicalId) && item.listingStatus !== 'delisted' && isValidYad2Url(item.url, { allowLocalhost: allowLocalTestUrls }) && /\/item\//.test(item.url))
            .slice(0, job.config.watchlistMaxPerRun || 15)
            .map((item) => ({
              canonicalId: item.canonicalId,
              url: item.url,
              reason: 'watchlist_refresh',
              cohortTag: item.starred ? 'starred' : 'manual'
            }));
        } else {
          precomputedWatchlistTargets = selectWatchlistRefreshCandidates(scoredForWl, {
            nowMs: nowMsFn(),
            staleDays: job.config.watchlistStaleDays,
            maxCandidates: job.config.watchlistMaxPerRun,
            scopeSpec: job.watchlistTarget?.scopeSpec || null,
            forceAllFresh: Boolean(job.watchlistTarget?.forceAllFresh)
          }).filter((c) => isValidYad2Url(c.url, { allowLocalhost: allowLocalTestUrls }));
        }
        job.watchlistQueued = precomputedWatchlistTargets.length;
        if (precomputedWatchlistTargets.length === 0) {
          job.phase = 'done';
          job.status = 'completed';
          job.finishedMs = Date.now();
          job.finishedAt = new Date(nowMsFn()).toISOString();
          const scorecard = buildScorecard(job);
          job.scorecard = scorecard;
          if (canAccessDb()) {
            db.savePipelineRun(scorecard);
          }
          emitJobEvent(job, 'completed', {
            jobId: job.id,
            status: 'completed',
            jobType: 'watchlist_refresh',
            cappedBy: null,
            stoppedReason: null,
            thresholdPrice: 0,
            pass2SkippedOverpriced: 0,
            watchlistQueued: 0,
            watchlistChecked: 0,
            delistedDetected: 0,
            syncSummary: null,
            scorecard,
            dailyQuota: getDailyQuota(),
            listings: storedForWl,
            searchMeta: canAccessDb() ? (db.getRankerMeta().searchMeta || {}) : {},
            locations: locationStore.getPublicSnapshot()
          });
          return;
        }
      }

      const dailyAtStart = getDailyQuota();
      dailyAtStart.runsCount += 1;
      saveDailyQuota(dailyAtStart);

      const initialHeadless = Boolean(job.config.headless);
      emitJobEvent(job, 'progress', {
        jobId: job.id,
        phase: 'launching_browser',
        headless: initialHeadless,
        searchUrlsCount: job.searchUrls.length,
        searchPagesVisited: job.searchPagesVisited,
        adPagesVisited: job.adPagesVisited,
        dailyQuota: getDailyQuota()
      });
      browserSession = await launchBrowserSession({ profileDir, headless: initialHeadless, logger });
      sessionIsHeadless = Boolean(
        browserSession?.headless !== undefined ? browserSession.headless : initialHeadless
      );
      activePage = browserSession.page;
      if (typeof activePage.on === 'function') {
        activePage.on('response', onResponse);
      }

      const effectiveThresholdPrice = job.config.stopAtThresholdPrice !== false
        ? (Number(job.config.thresholdPrice) || 0)
        : 0;
      job.thresholdPrice = effectiveThresholdPrice;

      // Snapshot existing DB listings BEFORE Pass 1 so Pass 2 knows which ads are new vs price-changed vs missing Pass 2
      const existingById = new Map();
      if (canAccessDb()) {
        const storedListings = db.getListings();
        for (let i = 0; i < storedListings.length; i++) {
          const item = storedListings[i];
          if (!item || !item.canonicalId) continue;
          existingById.set(item.canonicalId, {
            listing: item,
            price: Number(item.price) || 0,
            description: String(item.description || '').trim(),
            pass2FetchedAt: item.pass2FetchedAt || null,
            lastCheckedAt: item.lastCheckedAt || item.lastSeenAt || item.capturedAt || null,
            listingStatus: item.listingStatus || 'active',
            sourceSearchKeys: Array.isArray(item.sourceSearchKeys) ? item.sourceSearchKeys.slice() : [],
            url: String(item.url || '')
          });
        }
      }
      const preRunKnownIds = new Set(existingById.keys());

      const runLocationResolutionPhase = async ({ targetCityCode, targetCityName, requestedNeighborhoods = [], forceRefresh = false, prefetchedOverNames = null }) => {
        job.phase = 'resolving_locations';
        let cityCode = Number(targetCityCode) || 0;
        const cityName = String(targetCityName || '').trim();
        let overNames = [];

        emitJobEvent(job, 'progress', {
          jobId: job.id,
          phase: 'resolving_locations',
          cityName,
          cityCode,
          step: 'fetching_areas',
          searchPagesVisited: job.searchPagesVisited,
          adPagesVisited: job.adPagesVisited,
          dailyQuota: getDailyQuota()
        });

        const areaLookup = prefetchedOverNames || await fetchOverAreasForCity(cityName, cityCode);
        if (!cityCode && areaLookup.cityCode > 0) {
          cityCode = areaLookup.cityCode;
        }
        overNames = Array.isArray(areaLookup.overNames) ? areaLookup.overNames : [];

        const resolveUrl = cityCode > 0
          ? `https://www.yad2.co.il/realestate/forsale?multiCity=${cityCode}`
          : 'https://www.yad2.co.il/realestate/forsale';

        await navigateSingleTab(resolveUrl);
        const gateRes = await runWithHumanGate({
          mode: 'resolve',
          targetUrl: resolveUrl,
          prevPageSignature: ''
        });
        if (gateRes.action === 'cancel' || job.cancelRequested || closed) {
          return { cancelled: true, cityCode, cityName, learnedCount: 0, aliasesAdded: 0, llmMatchedCount: 0 };
        }
        if (gateRes.action === 'skip_page') {
          return { cancelled: false, skipped: true, cityCode, cityName, learnedCount: 0, aliasesAdded: 0, llmMatchedCount: 0 };
        }

        const resolvedPageUrl = gateRes.pageUrl || (typeof activePage.url === 'function' ? activePage.url() : '') || resolveUrl;
        const pathSlug = extractPathSlugFromUrl(resolvedPageUrl);
        const pageListings = Array.isArray(gateRes.extracted?.listings) ? gateRes.extracted.listings : [];

        let orderedOver = overNames;
        if (cityCode > 0 && overNames.length > 0) {
          const preRes = resolveAreaSearch({
            cityCode,
            selectedNames: overNames,
            catalog: locationStore.getFlatCatalog()
          });
          const unmatchedSet = new Set(preRes.unresolvedNames);
          orderedOver = [
            ...overNames.filter((n) => unmatchedSet.has(n)),
            ...overNames.filter((n) => !unmatchedSet.has(n))
          ];
        }

        const queries = Array.from(new Set([
          cityName,
          ...requestedNeighborhoods,
          ...orderedOver.map((n) => (cityName ? `${n} ${cityName}` : n))
        ].map((q) => String(q || '').trim()).filter(Boolean)));

        emitJobEvent(job, 'progress', {
          jobId: job.id,
          phase: 'resolving_locations',
          cityName,
          cityCode,
          step: 'sweeping_autocomplete',
          queriesCount: queries.length,
          searchPagesVisited: job.searchPagesVisited,
          adPagesVisited: job.adPagesVisited,
          dailyQuota: getDailyQuota()
        });

        let autoPayloads = [];
        let autocompleteRateLimited = false;
        let autocompleteStats = null;
        try {
          const autoRes = resolveAutocompleteImpl
            ? await resolveAutocompleteImpl({
                page: activePage,
                cityCode,
                cityName,
                queries,
                overNames,
                requestedNeighborhoods,
                discoveredEndpointUrl: discoveredAutocompleteUrl
              })
            : await defaultResolveAutocompleteInPage({
                page: activePage,
                cityName,
                queries,
                discoveredEndpointUrl: discoveredAutocompleteUrl,
                isCancelled: () => job.cancelRequested || closed,
                sleepFn: (ms) => sleepCancellable(ms, job),
                logger
              });
          if (Array.isArray(autoRes)) {
            autoPayloads = autoRes;
          } else if (autoRes && typeof autoRes === 'object') {
            if (Array.isArray(autoRes.payloads)) {
              autoPayloads = autoRes.payloads;
            }
            autocompleteRateLimited = Boolean(autoRes.rateLimited);
            autocompleteStats = autoRes.stats || null;
          }
        } catch (autoErr) {
          autocompleteRateLimited = true;
          logger?.warn('yad2-collector', 'autocomplete_resolve_failed', { jobId: job.id, cityCode, cityName, error: autoErr?.message || String(autoErr) });
        }

        const allPayloads = [...currentNavPayloads, ...autoPayloads];
        if (gateRes.snapshot?.nextDataText) {
          try {
            allPayloads.push(JSON.parse(gateRes.snapshot.nextDataText));
          } catch (parseErr) {
            logger?.debug('yad2-collector', 'resolve_next_data_parse_failed', { jobId: job.id, error: parseErr?.message || String(parseErr) });
          }
        }

        const autoRecords = extractLocationsFromAutocompletePayloads(allPayloads, {
          fallbackCityCode: cityCode || null,
          fallbackCityName: cityName,
          pathSlug
        });
        const listingPairs = extractNeighbourhoodIdPairs(pageListings, {
          fallbackCityCode: cityCode || null,
          searchUrl: resolveUrl
        }).map((p) => ({
          cityCode: p.cityCode,
          cityName,
          pathSlug,
          yad2Id: p.yad2Id,
          name: p.name,
          source: 'listing'
        }));
        const rawCombinedRecords = [...autoRecords, ...listingPairs];
        const effectiveCityCode = cityCode || (rawCombinedRecords[0]?.cityCode || 0);
        const combinedRecords = effectiveCityCode > 0
          ? rawCombinedRecords.filter((r) => r.cityCode === effectiveCityCode)
          : rawCombinedRecords;

        logger?.info('yad2-collector', 'autocomplete_sweep_summary', {
          jobId: job.id,
          cityCode: effectiveCityCode,
          cityName,
          queriesCount: queries.length,
          payloadsCount: autoPayloads.length,
          autoRecordsCount: autoRecords.length,
          listingRecordsCount: listingPairs.length,
          filteredRecordsCount: combinedRecords.length,
          rateLimited: autocompleteRateLimited,
          stats: autocompleteStats
        });

        const willRunLlm = Boolean(reconcileAliasesImpl && effectiveCityCode > 0 && overNames.length > 0);
        const initialMerge = locationStore.mergeRecords(combinedRecords, {
          markCitySyncedCode: (combinedRecords.length > 0 || (forceRefresh && effectiveCityCode > 0)) ? effectiveCityCode : null,
          forceSyncTimestamp: forceRefresh,
          commit: false
        });

        let anyChanged = Boolean(initialMerge.changed);
        let addedIdsCount = initialMerge.addedCount;
        let updatedCount = initialMerge.updatedCount;
        let aliasesAddedCount = initialMerge.aliasesAdded;
        let llmMatchedCount = 0;
        let llmOk = true;

        if (willRunLlm && !job.cancelRequested && !closed) {
          const yad2Entries = listCityNeighborhoodEntries(locationStore.getConfig(), effectiveCityCode);
          if (yad2Entries.length > 0) {
            emitJobEvent(job, 'progress', {
              jobId: job.id,
              phase: 'resolving_locations',
              cityName,
              cityCode: effectiveCityCode,
              step: 'llm_reconcile',
              searchPagesVisited: job.searchPagesVisited,
              adPagesVisited: job.adPagesVisited,
              dailyQuota: getDailyQuota()
            });
            try {
              const knownUnmappedForLlm = (!forceRefresh && initialMerge.addedCount === 0)
                ? locationStore.getCityUnmappedOverNames(effectiveCityCode)
                : [];
              const llmRes = await reconcileAliasesImpl({
                cityName,
                cityCode: effectiveCityCode,
                overNames,
                yad2Entries,
                knownUnmappedNames: knownUnmappedForLlm
              });
              llmOk = llmRes?.ok !== false;
              const matches = Array.isArray(llmRes?.matches) ? llmRes.matches : [];
              llmMatchedCount = matches.length;
              const aliasRecords = matches.map((m) => ({
                cityCode: effectiveCityCode,
                yad2Id: m.yad2Id,
                aliases: [m.overName],
                source: 'alias-only'
              }));
              if (aliasRecords.length > 0) {
                const aliasMerge = locationStore.mergeRecords(aliasRecords, {
                  markCitySyncedCode: effectiveCityCode,
                  forceSyncTimestamp: forceRefresh,
                  commit: false
                });
                if (aliasMerge.changed) {
                  anyChanged = true;
                  aliasesAddedCount += aliasMerge.aliasesAdded;
                }
              }
            } catch (llmErr) {
              llmOk = false;
              logger?.warn('yad2-collector', 'llm_alias_reconcile_failed', {
                jobId: job.id,
                cityCode: effectiveCityCode,
                error: llmErr?.message || String(llmErr)
              });
            }
          }
        }

        const auditComplete = Boolean(
          effectiveCityCode > 0 &&
          !job.cancelRequested &&
          !closed &&
          !autocompleteRateLimited &&
          (overNames.length === 0 || autoPayloads.length > 0) &&
          (!willRunLlm || llmOk)
        );

        if (auditComplete && overNames.length > 0) {
          const remainingUnmapped = resolveAreaSearch({
            cityCode: effectiveCityCode,
            selectedNames: overNames,
            catalog: locationStore.getFlatCatalog()
          }).unresolvedNames;
          const unmappedMerge = locationStore.mergeRecords([], {
            markCitySyncedCode: effectiveCityCode,
            forceSyncTimestamp: forceRefresh,
            replaceUnmappedOverNames: {
              cityCode: effectiveCityCode,
              cityName,
              pathSlug,
              names: remainingUnmapped
            },
            commit: false
          });
          if (unmappedMerge.changed) {
            anyChanged = true;
          }
        }

        let gitCommitRes = { committed: false, commitSha: null };
        if (anyChanged) {
          const parts = [];
          if (addedIdsCount > 0) parts.push(`+${addedIdsCount} ids`);
          if (aliasesAddedCount > 0) parts.push(`+${aliasesAddedCount} aliases`);
          if (updatedCount > 0) parts.push(`${updatedCount} updated`);
          if (parts.length === 0) parts.push('sync metadata');
          gitCommitRes = locationStore.commitIfDirty(parts.join(', '));
        }

        const finalUnmappedOverNames = effectiveCityCode > 0
          ? locationStore.getCityUnmappedOverNames(effectiveCityCode)
          : [];
        const syncStatus = effectiveCityCode > 0
          ? locationStore.getCitySyncStatus(effectiveCityCode, overNames)
          : null;

        const resolvedPayload = {
          jobId: job.id,
          cityCode: effectiveCityCode,
          cityName,
          pathSlug,
          learnedCount: addedIdsCount,
          aliasesAdded: aliasesAddedCount,
          llmMatchedCount,
          autocompleteRateLimited,
          alreadySynced: false,
          unmappedOverNames: finalUnmappedOverNames,
          syncStatus,
          gitCommitted: Boolean(gitCommitRes.committed),
          commitSha: gitCommitRes.commitSha || null,
          locations: locationStore.getPublicSnapshot()
        };
        if (job.jobType === 'sync_locations') {
          job.syncSummary = resolvedPayload;
        }
        emitJobEvent(job, 'locations_resolved', resolvedPayload);
        return { cancelled: false, ...resolvedPayload };
      };

      const pass2Queue = new Map();
      const seenIdsThisRun = new Set();
      const visitedDetailIdsThisRun = new Set();
      const executedSearchKeys = new Set();
      /** @type {any[]} */
      const fallbackScopeSpecs = [];
      let prevPageSignature = '';

      if (job.jobType === 'sync_locations' && job.syncTarget) {
        await runLocationResolutionPhase({
          targetCityCode: prefetchedSyncAreas?.cityCode || job.syncTarget.cityCode,
          targetCityName: prefetchedSyncAreas?.cityName || job.syncTarget.city,
          requestedNeighborhoods: [],
          forceRefresh: Boolean(job.syncTarget.forceRefresh),
          prefetchedOverNames: prefetchedSyncAreas
        });
      } else if (job.jobType === 'collect') {
        // ---------------- PHASE 0: Seamless JIT Full-City Location Resolution ----------------
        const resolvedCitiesThisRun = new Set();
        for (let tIdx = 0; tIdx < (job.searchTargets || []).length; tIdx++) {
          if (job.cancelRequested || closed) break;
          const target = job.searchTargets[tIdx];
          if (!target || !Array.isArray(target.neighbourhoodFilter) || target.neighbourhoodFilter.length === 0) continue;
          const parsedUrl = parseSearchUrlParams(target.url);
          const singleCity = Number(target.cityCode) || Number(parsedUrl?.params?.multiCity) || 0;
          if (!singleCity) continue;

          const hasExplicitNeighborhoodInUrl = Boolean(parsedUrl?.params?.multiNeighborhood || parsedUrl?.params?.neighborhood);
          const preResolve = resolveAreaSearch({
            cityCode: singleCity,
            selectedNames: target.neighbourhoodFilter,
            catalog: locationStore.getFlatCatalog()
          });
          const unknownUnresolved = preResolve.unresolvedNames.filter(
            (n) => !locationStore.isOverNameKnownUnmapped(singleCity, n)
          );
          if (unknownUnresolved.length > 0 && !resolvedCitiesThisRun.has(singleCity)) {
            resolvedCitiesThisRun.add(singleCity);
            const phase0Res = await runLocationResolutionPhase({
              targetCityCode: singleCity,
              targetCityName: target.cityName || '',
              requestedNeighborhoods: target.neighbourhoodFilter,
              forceRefresh: false
            });
            if (phase0Res?.cancelled || job.cancelRequested || closed) break;
          }

          if (!hasExplicitNeighborhoodInUrl) {
            const postResolve = resolveAreaSearch({
              cityCode: singleCity,
              selectedNames: target.neighbourhoodFilter,
              catalog: locationStore.getFlatCatalog()
            });
            if (postResolve.neighbourhoodIds.length > 0) {
              const slug = locationStore.getCityPathSlug(singleCity);
              const rebuilt = rebuildTargetUrlWithArea(target.url, {
                cityCode: singleCity,
                neighbourhoodIds: postResolve.neighbourhoodIds,
                pathSlug: slug
              });
              target.url = rebuilt;
              target.neighbourhoodFilter = postResolve.neighbourhoodFilter;
              job.searchUrls[tIdx] = rebuilt;
            }
          }
        }

        // ---------------- PASS 1: Date-Sorted Baseline / Small-Full / Watermark Discovery ----------------
        if (!job.cancelRequested && !closed) {
          job.phase = 'pass1';
          for (let sIdx = 0; sIdx < job.searchUrls.length; sIdx++) {
        if (job.cancelRequested || closed) break;
        const baseSearchUrl = job.searchUrls[sIdx];
        const nbFilter = job.searchTargets?.[sIdx]?.neighbourhoodFilter || [];
        const parsedBase = parseSearchUrlParams(baseSearchUrl);
        const explicitSort = String(parsedBase?.params?.sort || '').trim();
        const isDateSorted = !explicitSort || explicitSort === 'date';
        const sortOverride = (effectiveThresholdPrice > 0 && explicitSort === 'price-asc')
          ? { sort: 'price-asc' }
          : {};
        const canonicalSearchUrl = buildFilteredSearchUrl(baseSearchUrl, sortOverride);
        const canonicalSearchKey = normalizeSearchKey(canonicalSearchUrl) || normalizeSearchKey(baseSearchUrl);
        executedSearchKeys.add(canonicalSearchKey);

        const cfgCitiesForScope = locationStore.getConfig().cities || {};
        const targetMetaForScope = job.searchTargets?.[sIdx];
        const targetCityCodeForScope = Number(targetMetaForScope?.cityCode) || inferCityCodeFromUrlOrLocations(parsedBase?.params, cfgCitiesForScope) || 0;
        const targetCityNameForScope = String(
          targetMetaForScope?.cityName ||
          (targetCityCodeForScope > 0 ? (cfgCitiesForScope[String(targetCityCodeForScope)]?.name || '') : '')
        ).trim();
        if (targetCityNameForScope) {
          fallbackScopeSpecs.push({
            mode: nbFilter.length > 0 ? 'active' : 'city',
            city: targetCityNameForScope,
            cityCode: targetCityCodeForScope,
            selectedNeighbourhoods: nbFilter,
            locationsCities: cfgCitiesForScope
          });
        }

        const existingSearchMetaAtStart = (canAccessDb() ? db.getRankerMeta()?.searchMeta?.[canonicalSearchKey] : null) || {};
        const baselineCompleted = Boolean(existingSearchMetaAtStart.baselineCompleted);
        prevPageSignature = '';
        let effectiveSearchKey = canonicalSearchKey;
        let pageNum = 1;
        let maxKnownPages = 1;
        let consecutiveSeenPages = 0;
        const seenIdsThisSearch = new Set();
        let cleanFinish = true;
        let lastScanMode = baselineCompleted ? 'incremental_watermark' : 'baseline_full';
        let searchStoppedReason = null;

        while (pageNum <= maxKnownPages) {
          if (job.cancelRequested || closed) {
            cleanFinish = false;
            break;
          }

          const quotaNow = getDailyQuota();
          if (job.searchPagesVisited >= job.config.maxSearchPagesPerRun) {
            job.cappedBy = 'run_search_cap';
            cleanFinish = false;
            break;
          }
          if (quotaNow.searchPagesVisited >= job.config.maxSearchPagesPerDay) {
            job.cappedBy = 'daily_search_cap';
            cleanFinish = false;
            break;
          }

          const targetPageUrl = pageNum === 1
            ? buildFilteredSearchUrl(baseSearchUrl, sortOverride)
            : buildFilteredSearchUrl(baseSearchUrl, { ...sortOverride, extraParams: { page: pageNum } });

          const canContinue = await paceBeforeNavigation(job, targetPageUrl, 'pass1');
          if (!canContinue) {
            cleanFinish = false;
            break;
          }

          emitJobEvent(job, 'progress', {
            jobId: job.id,
            phase: 'pass1',
            searchIndex: sIdx + 1,
            searchTotal: job.searchUrls.length,
            page: pageNum,
            scanMode: lastScanMode,
            targetUrl: targetPageUrl,
            searchPagesVisited: job.searchPagesVisited,
            adPagesVisited: job.adPagesVisited,
            dailyQuota: getDailyQuota()
          });

          await navigateSingleTab(targetPageUrl);

          job.searchPagesVisited++;
          const nextQuota = getDailyQuota();
          nextQuota.searchPagesVisited++;
          saveDailyQuota(nextQuota);

          const gateRes = await runWithHumanGate({
            mode: 'search',
            targetUrl: targetPageUrl,
            prevPageSignature
          });

          if (gateRes.action === 'cancel' || job.cancelRequested || closed) {
            cleanFinish = false;
            break;
          }
          if (gateRes.action === 'skip_page') {
            cleanFinish = false;
            break;
          }

          const { extracted } = gateRes;
          const urlNbIds = parseUrlNeighborhoodIds(parsedBase?.params);
          const targetMeta = job.searchTargets?.[sIdx];
          const cfgCities = locationStore.getConfig().cities || {};
          const targetCityCode = Number(targetMeta?.cityCode) || inferCityCodeFromUrlOrLocations(parsedBase?.params, cfgCities) || 0;
          const keptListings = filterPass1ListingsByArea(extracted.listings, {
            urlNbIds,
            nbFilter,
            targetCityCode,
            locationsCities: cfgCities
          });
          try {
            const fallbackSlug = extractPathSlugFromUrl(targetPageUrl || baseSearchUrl);
            const pairs = extractNeighbourhoodIdPairs(extracted.listings, {
              fallbackCityCode: targetCityCode || null,
              searchUrl: baseSearchUrl
            }).map((p) => ({ ...p, pathSlug: fallbackSlug }));
            mergeNeighbourhoodCatalog(pairs);
          } catch (learnErr) {
            logger?.warn('yad2-collector', 'neighbourhood_learn_failed', { jobId: job.id, error: learnErr?.message || String(learnErr) });
          }
          prevPageSignature = extracted.signature || prevPageSignature;
          const totalPagesFromMeta = Number(extracted.paginationMeta?.totalPages) || 0;
          if (totalPagesFromMeta > maxKnownPages) {
            maxKnownPages = totalPagesFromMeta;
          }

          const pagMeta = extracted.paginationMeta || { searchKey: canonicalSearchKey, currentPage: pageNum, totalResults: 0, totalPages: 1 };
          const searchKey = pagMeta.searchKey || canonicalSearchKey;
          effectiveSearchKey = searchKey;
          executedSearchKeys.add(canonicalSearchKey);
          executedSearchKeys.add(searchKey);
          const pageNowIso = new Date(nowMsFn()).toISOString();
          const sourceKeysForPage = Array.from(new Set([canonicalSearchKey, searchKey].filter(Boolean)));
          const taggedKept = keptListings.map((l) => ({
            ...l,
            sourceSearchKeys: sourceKeysForPage,
            lastCheckedAt: pageNowIso,
            listingStatus: 'active',
            missedFullSweeps: 0
          }));

          // Determine Pass 2 candidates for NEW, PRICE-CHANGED, or previously capped (missing Pass 2) ads
          for (let i = 0; i < taggedKept.length; i++) {
            const rawItem = taggedKept[i];
            const norm = normalizeListing(rawItem);
            if (!norm) continue;
            seenIdsThisRun.add(norm.canonicalId);
            seenIdsThisSearch.add(norm.canonicalId);

            const prev = existingById.get(norm.canonicalId);
            const mergedListing = prev?.listing
              ? {
                  ...prev.listing,
                  ...norm,
                  description: norm.description || prev.listing.description || '',
                  descriptionHash: norm.description ? norm.descriptionHash : (prev.listing.descriptionHash || norm.descriptionHash || ''),
                  pass2FetchedAt: norm.pass2FetchedAt || prev.listing.pass2FetchedAt || prev.pass2FetchedAt || null,
                  starred: Boolean(prev.listing.starred),
                  gov: prev.listing.gov || norm.gov,
                  llm: prev.listing.llm || norm.llm || null,
                  street: (norm.street && norm.houseNumber) ? norm.street : (prev.listing.street || norm.street),
                  houseNumber: (norm.street && norm.houseNumber) ? norm.houseNumber : (prev.listing.houseNumber || norm.houseNumber),
                  hasExactAddress: Boolean(norm.hasExactAddress || prev.listing.hasExactAddress),
                  neighbourhood: norm.neighbourhood || prev.listing.neighbourhood || '',
                  sourceSearchKeys: Array.from(new Set([...(prev.sourceSearchKeys || []), ...(norm.sourceSearchKeys || []), ...sourceKeysForPage].filter(Boolean)))
                }
              : norm;
            const isNew = !prev;
            const isPriceChanged = Boolean(prev && prev.price > 0 && norm.price > 0 && norm.price !== prev.price);
            const needsBackfill = Boolean(prev && !hasPass2Capture(mergedListing));
            const overThreshold = effectiveThresholdPrice > 0 && norm.price > effectiveThresholdPrice;

            if (!overThreshold && (isNew || isPriceChanged || needsBackfill) && isValidYad2Url(norm.url, { allowLocalhost: allowLocalTestUrls }) && /\/item\//.test(norm.url)) {
              const nextReason = isNew ? 'new' : (isPriceChanged ? 'price_changed' : 'backfill_missing_pass2');
              const existingCand = pass2Queue.get(norm.canonicalId);
              if (!existingCand || nextReason === 'price_changed') {
                pass2Queue.set(norm.canonicalId, {
                  canonicalId: norm.canonicalId,
                  url: norm.url,
                  reason: nextReason,
                  prevPrice: prev?.price || 0,
                  listing: mergedListing
                });
              }
            } else {
              job.pass2SkippedStored++;
            }

            existingById.set(norm.canonicalId, {
              listing: mergedListing,
              price: norm.price || prev?.price || 0,
              description: mergedListing.description || '',
              pass2FetchedAt: mergedListing.pass2FetchedAt || null,
              lastCheckedAt: pageNowIso,
              listingStatus: 'active',
              sourceSearchKeys: mergedListing.sourceSearchKeys,
              url: norm.url || prev?.url || ''
            });
          }

          const stopCheck = evaluatePass1PageStop({
            pageNum,
            totalPages: Math.max(maxKnownPages, Number(pagMeta.totalPages) || 0),
            listings: extracted.listings,
            preRunKnownIds,
            baselineCompleted,
            isDateSorted,
            smallSearchMaxPages: job.config.smallSearchFullSweepMaxPages,
            watermarkConsecutivePages: job.config.watermarkConsecutiveSeenPages,
            consecutiveSeenPagesSoFar: consecutiveSeenPages,
            thresholdPrice: effectiveThresholdPrice,
            forceFullSweep: Boolean(job.forceFullSweep)
          });
          lastScanMode = stopCheck.mode;
          consecutiveSeenPages = stopCheck.nextConsecutiveSeenPages;

          // Update searchMeta in SQLite via upsertListings
          const existingMeta = (canAccessDb() ? db.getRankerMeta()?.searchMeta?.[searchKey] : null) || {};
          const prevPages = Array.isArray(existingMeta.capturedPages) ? existingMeta.capturedPages : [];
          const mergedPages = Array.from(new Set([...prevPages.map(Number), pageNum].filter((n) => n >= 1))).sort((a, b) => a - b);
          const pagePrices = extracted.listings.map((l) => Number(l.price) || 0).filter((p) => p > 0);
          const maxPriceOnPage = pagePrices.length > 0 ? Math.max(...pagePrices) : 0;
          const searchMetaPatch = {
            [searchKey]: {
              ...existingMeta,
              searchKey,
              url: canonicalSearchUrl,
              totalResults: Math.max(Number(existingMeta.totalResults) || 0, Number(pagMeta.totalResults) || 0),
              totalPages: Math.max(Number(existingMeta.totalPages) || 0, Number(pagMeta.totalPages) || 0, pageNum),
              capturedPages: mergedPages,
              highestCapturedPrice: Math.max(Number(existingMeta.highestCapturedPrice) || 0, maxPriceOnPage),
              lastPageMaxPrice: maxPriceOnPage || Number(existingMeta.lastPageMaxPrice) || 0,
              baselineCompleted: Boolean(existingMeta.baselineCompleted || baselineCompleted),
              lastScanMode: stopCheck.mode,
              lastStoppedReason: stopCheck.stop ? stopCheck.reason : (existingMeta.lastStoppedReason || null),
              lastScanAt: pageNowIso,
              updatedAt: pageNowIso
            }
          };

          let upsertRes = { addedCount: 0, updatedCount: 0, priceDropsCount: 0, listings: [] };
          if (canAccessDb()) {
            upsertRes = db.upsertListings(taggedKept, searchMetaPatch);
          }

          job.listingsFound += keptListings.length;
          job.addedCount += upsertRes.addedCount;
          job.updatedCount += upsertRes.updatedCount;
          job.priceDropsCount += upsertRes.priceDropsCount;
          job.pass2Queued = pass2Queue.size;

          emitJobEvent(job, 'page_captured', {
            jobId: job.id,
            phase: 'pass1',
            page: pageNum,
            source: extracted.source,
            scanMode: stopCheck.mode,
            url: targetPageUrl,
            count: keptListings.length,
            filteredOut: extracted.listings.length - keptListings.length,
            addedCount: upsertRes.addedCount,
            updatedCount: upsertRes.updatedCount,
            searchPagesVisited: job.searchPagesVisited,
            adPagesVisited: job.adPagesVisited,
            pass2Queued: pass2Queue.size,
            pass2SkippedStored: job.pass2SkippedStored,
            dailyQuota: getDailyQuota(),
            listings: upsertRes.listings,
            searchMeta: canAccessDb() ? (db.getRankerMeta().searchMeta || {}) : searchMetaPatch
          });

          if (stopCheck.stop) {
            cleanFinish = false;
            searchStoppedReason = stopCheck.reason;
            job.stoppedReason = stopCheck.reason;
            if (stopCheck.reason === 'price_threshold') {
              job.thresholdReachedPrice = stopCheck.referencePrice;
              logger?.info('yad2-collector', 'price_threshold_reached', {
                jobId: job.id,
                page: pageNum,
                referencePrice: stopCheck.referencePrice,
                thresholdPrice: effectiveThresholdPrice
              });
            } else if (stopCheck.reason === 'seen_watermark') {
              logger?.info('yad2-collector', 'seen_watermark_reached', {
                jobId: job.id,
                page: pageNum,
                consecutiveSeenPages
              });
            }
            break;
          }

          pageNum++;
        }

        if (canAccessDb()) {
          const endNowIso = new Date(nowMsFn()).toISOString();
          const allSearchMeta = db.getRankerMeta()?.searchMeta || {};
          const finalMeta = allSearchMeta[effectiveSearchKey] || allSearchMeta[canonicalSearchKey] || {};
          const metaPatch = {
            [effectiveSearchKey]: {
              ...finalMeta,
              searchKey: effectiveSearchKey,
              url: canonicalSearchUrl,
              baselineCompleted: Boolean(finalMeta.baselineCompleted || cleanFinish),
              lastFullSweepAt: cleanFinish ? endNowIso : (finalMeta.lastFullSweepAt || null),
              lastScanMode,
              lastStoppedReason: searchStoppedReason,
              lastScanAt: endNowIso,
              updatedAt: endNowIso
            }
          };
          if (canonicalSearchKey && canonicalSearchKey !== effectiveSearchKey) {
            const canonMeta = allSearchMeta[canonicalSearchKey] || finalMeta || {};
            metaPatch[canonicalSearchKey] = {
              ...canonMeta,
              searchKey: canonicalSearchKey,
              url: canonicalSearchUrl,
              baselineCompleted: Boolean(canonMeta.baselineCompleted || cleanFinish),
              lastFullSweepAt: cleanFinish ? endNowIso : (canonMeta.lastFullSweepAt || null),
              lastScanMode,
              lastStoppedReason: searchStoppedReason,
              lastScanAt: endNowIso,
              updatedAt: endNowIso
            };
          }
          db.saveRankerMeta({ searchMeta: metaPatch });
          if (cleanFinish && seenIdsThisSearch.size > 0) {
            const absRes = db.applyFullSweepAbsence(effectiveSearchKey, seenIdsThisSearch, endNowIso);
            if (absRes.delistedIds.length > 0) {
              job.delistedDetected += absRes.delistedIds.length;
              logger?.info('yad2-collector', 'full_sweep_delisted_detected', {
                jobId: job.id,
                searchKey: effectiveSearchKey,
                delistedCount: absRes.delistedIds.length
              });
            }
          }
        }

        if (job.cappedBy) break;
      }
      } // end pass1
      } // end collect branch

      const visitDetailItems = async (queueItems, phaseName) => {
        for (let i = 0; i < queueItems.length; i++) {
          if (job.cancelRequested || closed) break;

          const quotaNow = getDailyQuota();
          if (job.adPagesVisited >= job.config.maxAdPagesPerRun) {
            job.cappedBy = job.cappedBy || 'run_ad_cap';
            break;
          }
          if (quotaNow.adPagesVisited >= job.config.maxAdPagesPerDay) {
            job.cappedBy = job.cappedBy || 'daily_ad_cap';
            break;
          }

          const target = queueItems[i];
          const canContinue = await paceBeforeNavigation(job, target.url, phaseName);
          if (!canContinue) break;

          if (phaseName === 'watchlist') {
            emitJobEvent(job, 'progress', {
              jobId: job.id,
              phase: 'watchlist',
              watchlistIndex: i + 1,
              watchlistTotal: queueItems.length,
              canonicalId: target.canonicalId,
              reason: target.reason,
              cohortTag: target.cohortTag,
              targetUrl: target.url,
              searchPagesVisited: job.searchPagesVisited,
              adPagesVisited: job.adPagesVisited,
              dailyQuota: getDailyQuota()
            });
          } else {
            emitJobEvent(job, 'progress', {
              jobId: job.id,
              phase: 'pass2',
              adIndex: i + 1,
              adTotal: queueItems.length,
              canonicalId: target.canonicalId,
              reason: target.reason,
              triageScore: target.triageScore ?? null,
              targetUrl: target.url,
              searchPagesVisited: job.searchPagesVisited,
              adPagesVisited: job.adPagesVisited,
              dailyQuota: getDailyQuota()
            });
          }

          await navigateSingleTab(target.url);

          job.adPagesVisited++;
          const nextQuota = getDailyQuota();
          nextQuota.adPagesVisited++;
          saveDailyQuota(nextQuota);

          const gateRes = await runWithHumanGate({
            mode: 'detail',
            targetUrl: target.url,
            prevPageSignature: ''
          });

          if (gateRes.action === 'cancel' || job.cancelRequested || closed) {
            break;
          }
          if (gateRes.action === 'skip_page') {
            continue;
          }

          const detailNowIso = new Date(nowMsFn()).toISOString();
          if (gateRes.anomaly?.delisted) {
            visitedDetailIdsThisRun.add(target.canonicalId);
            if (canAccessDb()) {
              db.markListingDelisted(target.canonicalId, {
                delistedAt: detailNowIso,
                reason: 'yad2_removed',
                pass2FetchedAt: detailNowIso
              });
            }
            job.delistedDetected++;
            if (phaseName === 'watchlist') job.watchlistChecked++;

            emitJobEvent(job, 'page_captured', {
              jobId: job.id,
              phase: phaseName,
              canonicalId: target.canonicalId,
              reason: target.reason,
              cohortTag: target.cohortTag || null,
              delisted: true,
              url: target.url,
              hasDescription: false,
              searchPagesVisited: job.searchPagesVisited,
              adPagesVisited: job.adPagesVisited,
              watchlistChecked: job.watchlistChecked,
              delistedDetected: job.delistedDetected,
              descriptionsCaptured: job.descriptionsCaptured,
              dailyQuota: getDailyQuota(),
              listings: canAccessDb() ? db.getListings() : []
            });
            continue;
          }

          const { extracted } = gateRes;
          if (extracted?.listing) {
            visitedDetailIdsThisRun.add(target.canonicalId);
            const hasDesc = Boolean(extracted.listing.description && extracted.listing.description.trim().length >= 5);
            if (hasDesc) {
              job.descriptionsCaptured++;
            }
            const detailPayload = {
              ...extracted.listing,
              canonicalId: target.canonicalId || undefined,
              pass2FetchedAt: detailNowIso,
              lastCheckedAt: detailNowIso,
              listingStatus: 'active',
              missedFullSweeps: 0
            };
            let upsertRes = { addedCount: 0, updatedCount: 0, priceDropsCount: 0, listings: [] };
            if (canAccessDb()) {
              upsertRes = db.upsertListings([detailPayload]);
            }
            job.updatedCount += upsertRes.updatedCount;
            job.priceDropsCount += upsertRes.priceDropsCount;
            if (phaseName === 'watchlist') job.watchlistChecked++;

            emitJobEvent(job, 'page_captured', {
              jobId: job.id,
              phase: phaseName,
              canonicalId: target.canonicalId,
              reason: target.reason,
              cohortTag: target.cohortTag || null,
              delisted: false,
              source: extracted.source,
              url: target.url,
              hasDescription: hasDesc,
              searchPagesVisited: job.searchPagesVisited,
              adPagesVisited: job.adPagesVisited,
              watchlistChecked: job.watchlistChecked,
              delistedDetected: job.delistedDetected,
              descriptionsCaptured: job.descriptionsCaptured,
              dailyQuota: getDailyQuota(),
              listings: upsertRes.listings
            });
          }
        }
      };

      // ---------------- PASS 2: Value-Prioritized Triage & Cross-Run Backfill ----------------
      if (job.jobType === 'collect' && !job.cancelRequested && !closed && job.config.includePass2 !== false) {
        // Cross-run backfill: include stored active listings from executed searches that still lack Pass 2 capture
        for (const [cid, prev] of existingById.entries()) {
          if (pass2Queue.has(cid)) continue;
          if (!prev || prev.listingStatus === 'delisted') continue;
          if (hasPass2Capture(prev.listing || prev)) continue;
          const prevKeys = Array.isArray(prev.sourceSearchKeys) ? prev.sourceSearchKeys : [];
          if (!prevKeys.some((k) => executedSearchKeys.has(k))) continue;
          const overThreshold = effectiveThresholdPrice > 0 && prev.price > effectiveThresholdPrice;
          if (overThreshold) continue;
          if (!isValidYad2Url(prev.url, { allowLocalhost: allowLocalTestUrls }) || !/\/item\//.test(prev.url)) continue;
          pass2Queue.set(cid, {
            canonicalId: cid,
            url: prev.url,
            reason: 'backfill_missing_pass2',
            prevPrice: prev.price || 0,
            listing: prev.listing
          });
        }

        if (pass2Queue.size > 0) {
          const rankerMetaNow = canAccessDb() ? (db.getRankerMeta() || {}) : {};
          const prioritized = prioritizePass2Candidates(Array.from(pass2Queue.values()), {
            cityBenchmarks: rankerMetaNow.cityBenchmarks || {},
            defaultNewPpsqm: Number(rankerMetaNow.neighborhoodNewPpsqm) || 42000,
            skipOverpricedRatio: job.config.pass2SkipOverpricedRatio ?? 1.15
          });
          job.pass2SkippedOverpriced = prioritized.skippedOverpriced.length;
          job.pass2Queued = prioritized.queue.length;
          if (prioritized.queue.length > 0) {
            job.phase = 'pass2';
            await visitDetailItems(prioritized.queue, 'pass2');
          }
        }
      }

      // ---------------- PASS 3: Targeted Near-Top Watchlist Refresh & Delisting Detection ----------------
      const shouldRunWatchlist = Boolean(
        !job.cancelRequested &&
        !closed &&
        !job.cappedBy &&
        (
          job.jobType === 'watchlist_refresh' ||
          (job.jobType === 'collect' && job.config.watchlistRefreshEnabled !== false && job.config.watchlistMaxPerRun > 0)
        )
      );
      if (shouldRunWatchlist) {
        let watchlistQueue = precomputedWatchlistTargets;
        if (!Array.isArray(watchlistQueue)) {
          const freshStored = canAccessDb() ? db.getListings() : [];
          const scoredForWl = scoreAndRankListings(freshStored, buildCollectorUnderwritingConfig());
          const excludeIds = new Set([...seenIdsThisRun, ...visitedDetailIdsThisRun]);
          watchlistQueue = selectWatchlistRefreshCandidates(scoredForWl, {
            nowMs: nowMsFn(),
            staleDays: job.config.watchlistStaleDays,
            maxCandidates: job.config.watchlistMaxPerRun,
            excludeIds,
            searchKeys: executedSearchKeys,
            fallbackScopeSpecs
          }).filter((c) => isValidYad2Url(c.url, { allowLocalhost: allowLocalTestUrls }));
          job.watchlistQueued = watchlistQueue.length;
        }
        if (watchlistQueue.length > 0) {
          job.phase = 'watchlist';
          await visitDetailItems(watchlistQueue, 'watchlist');
        }
      }

      job.phase = 'done';
      job.finishedMs = Date.now();
      job.finishedAt = new Date(nowMsFn()).toISOString();
      job.status = job.cancelRequested || closed ? 'cancelled' : 'completed';
      const scorecard = buildScorecard(job);
      job.scorecard = scorecard;
      if (canAccessDb()) {
        db.savePipelineRun(scorecard);
      }

      const finalListings = canAccessDb() ? db.getListings() : [];
      const finalSearchMeta = canAccessDb() ? (db.getRankerMeta().searchMeta || {}) : {};
      if (job.status === 'cancelled') {
        emitJobEvent(job, 'cancelled', {
          jobId: job.id,
          status: 'cancelled',
          scorecard,
          dailyQuota: getDailyQuota(),
          listings: finalListings,
          searchMeta: finalSearchMeta,
          locations: locationStore.getPublicSnapshot()
        });
      } else {
        emitJobEvent(job, 'completed', {
          jobId: job.id,
          status: 'completed',
          jobType: job.jobType || 'collect',
          cappedBy: job.cappedBy,
          stoppedReason: job.stoppedReason || null,
          thresholdPrice: job.thresholdPrice || 0,
          pass2SkippedOverpriced: job.pass2SkippedOverpriced || 0,
          watchlistQueued: job.watchlistQueued || 0,
          watchlistChecked: job.watchlistChecked || 0,
          delistedDetected: job.delistedDetected || 0,
          syncSummary: job.syncSummary || null,
          scorecard,
          dailyQuota: getDailyQuota(),
          listings: finalListings,
          searchMeta: finalSearchMeta,
          locations: locationStore.getPublicSnapshot()
        });
      }

      logger?.info('yad2-collector', 'job_finished', {
        jobId: job.id,
        status: job.status,
        searchPagesVisited: job.searchPagesVisited,
        adPagesVisited: job.adPagesVisited,
        descriptionsCaptured: job.descriptionsCaptured,
        pass2SkippedStored: job.pass2SkippedStored,
        pass2SkippedOverpriced: job.pass2SkippedOverpriced || 0,
        watchlistChecked: job.watchlistChecked || 0,
        delistedDetected: job.delistedDetected || 0,
        cappedBy: job.cappedBy,
        stoppedReason: job.stoppedReason || null
      });
    } catch (err) {
      job.phase = 'done';
      job.status = job.cancelRequested ? 'cancelled' : 'error';
      job.error = err?.message || String(err);
      job.finishedMs = Date.now();
      job.finishedAt = new Date(nowMsFn()).toISOString();
      const scorecard = buildScorecard(job);
      job.scorecard = scorecard;
      if (canAccessDb()) {
        db.savePipelineRun(scorecard);
      }
      logger?.error('yad2-collector', 'job_failed', {
        jobId: job.id,
        error: job.error
      });
      emitJobEvent(job, job.status === 'cancelled' ? 'cancelled' : 'error', {
        jobId: job.id,
        status: job.status,
        error: job.error,
        scorecard,
        dailyQuota: getDailyQuota()
      });
    } finally {
      if (activeJobId === job.id) {
        activeJobId = null;
      }
      await stopJobViewport(job);
      if (activePage && typeof activePage.off === 'function') {
        activePage.off('response', onResponse);
      }
      if (browserSession?.context && typeof browserSession.context.close === 'function') {
        try {
          await browserSession.context.close();
        } catch (closeErr) {
          logger?.warn('yad2-collector', 'browser_context_close_failed', {
            jobId: job.id,
            error: closeErr?.message || String(closeErr)
          });
        }
      }
    }
  }

  function assertCanStartJob() {
    if (closed) {
      throw Object.assign(new Error('Yad2 collector is closed'), { statusCode: 503 });
    }
    if (activeJobId) {
      const existing = jobs.get(activeJobId);
      if (existing && (existing.status === 'running' || existing.status === 'paused_human')) {
        throw Object.assign(new Error('כבר רצה פעולת סורק יד2 פעילה כרגע'), { statusCode: 409 });
      }
    }
  }

  function createBaseJob({ id, jobType, runConfig, ...extra }) {
    return {
      id,
      jobType,
      status: 'running',
      phase: 'starting',
      config: runConfig,
      searchUrls: [],
      searchTargets: [],
      forceFullSweep: false,
      navigationsCount: 0,
      searchPagesVisited: 0,
      adPagesVisited: 0,
      listingsFound: 0,
      addedCount: 0,
      updatedCount: 0,
      priceDropsCount: 0,
      pass2Queued: 0,
      pass2SkippedStored: 0,
      pass2SkippedOverpriced: 0,
      watchlistQueued: 0,
      watchlistChecked: 0,
      delistedDetected: 0,
      descriptionsCaptured: 0,
      pausesCount: 0,
      cappedBy: null,
      stoppedReason: null,
      thresholdPrice: 0,
      thresholdReachedPrice: 0,
      pauseInfo: null,
      error: null,
      scorecard: null,
      startedAt: new Date(nowMsFn()).toISOString(),
      startedMs: Date.now(),
      finishedAt: null,
      finishedMs: null,
      cancelRequested: false,
      activeSleepCancel: null,
      humanWaitResolver: null,
      humanViewport: null,
      listeners: new Set(),
      history: [],
      ...extra
    };
  }

  function scheduleJobExecution(job) {
    jobs.set(job.id, job);
    activeJobId = job.id;

    if (jobs.size > 30) {
      for (const [oldId, oldJob] of jobs.entries()) {
        if (jobs.size <= 30) break;
        if (oldId !== job.id && oldJob.status !== 'running' && oldJob.status !== 'paused_human') {
          jobs.delete(oldId);
        }
      }
    }

    const timer = setTimeout(() => {
      pendingTimers.delete(timer);
      if (closed || job.cancelRequested) {
        if (activeJobId === job.id) activeJobId = null;
        return;
      }
      const p = Promise.resolve(executeJob(job));
      activeRunPromises.add(p);
      p.finally(() => activeRunPromises.delete(p));
    }, 10);
    pendingTimers.add(timer);
  }

  /**
   * Starts a manual Yad2 collection job.
   * @param {any} [requestOpts]
   */
  function startCollect(requestOpts = {}) {
    assertCanStartJob();

    const rOpts = requestOpts || {};
    const baseCfg = getConfig();
    const runConfig = rOpts.config ? sanitizeCollectorConfig(rOpts.config, baseCfg) : baseCfg;

    const saved = getSavedSearches();
    const locCities = locationStore.getConfig().cities || {};
    let candidateTargets = [];
    if (Array.isArray(rOpts.searchTargets) && rOpts.searchTargets.length > 0) {
      candidateTargets = rOpts.searchTargets.map((t) => {
        const url = String(t?.url || '').trim();
        const parsed = parseSearchUrlParams(url);
        const inferredCity = Number(t?.cityCode) || inferCityCodeFromUrlOrLocations(parsed?.params, locCities) || 0;
        return {
          url,
          neighbourhoodFilter: sanitizeNeighbourhoodFilter(t?.neighbourhoodFilter),
          cityCode: Number.isFinite(inferredCity) && inferredCity > 0 ? Math.round(inferredCity) : 0,
          cityName: String(t?.cityName || '').trim()
        };
      }).filter((t) => t.url);
    } else if (Array.isArray(rOpts.searchUrls) && rOpts.searchUrls.length > 0) {
      candidateTargets = rOpts.searchUrls
        .map((u) => {
          const url = String(u || '').trim();
          const parsed = parseSearchUrlParams(url);
          const inferredCity = inferCityCodeFromUrlOrLocations(parsed?.params, locCities) || 0;
          return {
            url,
            neighbourhoodFilter: [],
            cityCode: Number.isFinite(inferredCity) && inferredCity > 0 ? Math.round(inferredCity) : 0,
            cityName: ''
          };
        })
        .filter((t) => t.url);
    } else {
      candidateTargets = saved
        .filter((s) => s.enabled !== false)
        .map((s) => {
          const parsed = parseSearchUrlParams(s.url);
          const inferredCity = Number(s.cityCode) || inferCityCodeFromUrlOrLocations(parsed?.params, locCities) || 0;
          return {
            url: s.url,
            neighbourhoodFilter: s.neighbourhoodFilter || [],
            cityCode: Number.isFinite(inferredCity) && inferredCity > 0 ? Math.round(inferredCity) : 0,
            cityName: String(s.cityName || '').trim()
          };
        });
    }
    const candidateUrls = candidateTargets.map((t) => t.url);

    const invalidUrls = candidateUrls.filter((u) => !isValidYad2Url(u, { allowLocalhost: allowLocalTestUrls }));
    if (invalidUrls.length > 0) {
      throw Object.assign(new Error(`כתובת חיפוש לא חוקית (נדרש דומיין yad2.co.il): ${invalidUrls[0]}`), { statusCode: 400 });
    }

    const searchUrls = Array.from(new Set(candidateUrls));
    const searchTargets = searchUrls.map((u) => candidateTargets.find((t) => t.url === u));
    if (searchUrls.length === 0) {
      throw Object.assign(new Error('לא נבחרו כתובות חיפוש ביד2 לסריקה.'), { statusCode: 400 });
    }

    const quota = getDailyQuota();
    if (quota.searchPagesVisited >= runConfig.maxSearchPagesPerDay) {
      throw Object.assign(
        new Error(`הגעת למכסת עמודי החיפוש היומית (${quota.searchPagesVisited}/${runConfig.maxSearchPagesPerDay}).`),
        { statusCode: 429 }
      );
    }

    const id = 'yad2_' + Date.now().toString(36) + '_' + (++jobSeq);
    const job = createBaseJob({
      id,
      jobType: 'collect',
      runConfig,
      searchUrls,
      searchTargets,
      forceFullSweep: Boolean(rOpts.forceFullSweep),
      thresholdPrice: runConfig.stopAtThresholdPrice !== false ? (Number(runConfig.thresholdPrice) || 0) : 0
    });

    scheduleJobExecution(job);

    return {
      ok: true,
      jobId: id,
      status: job.status,
      searchUrlsCount: searchUrls.length,
      streamUrl: `/api/yad2/jobs/${encodeURIComponent(id)}/stream`
    };
  }

  /**
   * Starts a manual full-city Yad2 neighborhood sync job (does not consume daily search quota).
   * @param {{ city?: string, cityCode?: number|string, forceRefresh?: boolean, config?: any }} [syncOpts]
   */
  function startLocationSync(syncOpts = {}) {
    assertCanStartJob();

    const sOpts = syncOpts || {};
    const city = String(sOpts.city || '').trim();
    const cityCode = Math.max(0, Math.round(Number(sOpts.cityCode) || 0));
    if (!city && !cityCode) {
      throw Object.assign(new Error('יש לבחור עיר או קוד יישוב לסנכרון.'), { statusCode: 400 });
    }

    const baseCfg = getConfig();
    const runConfig = sOpts.config ? sanitizeCollectorConfig(sOpts.config, baseCfg) : baseCfg;
    const id = 'yad2_sync_' + Date.now().toString(36) + '_' + (++jobSeq);
    const job = createBaseJob({
      id,
      jobType: 'sync_locations',
      runConfig,
      syncTarget: {
        city,
        cityCode,
        forceRefresh: Boolean(sOpts.forceRefresh)
      },
      syncSummary: null
    });

    scheduleJobExecution(job);

    return {
      ok: true,
      jobId: id,
      status: job.status,
      jobType: 'sync_locations',
      streamUrl: `/api/yad2/jobs/${encodeURIComponent(id)}/stream`
    };
  }

  /**
   * Starts a manual targeted Watchlist / Near-Top refresh job (checks price changes & delistings directly on /item/ URLs).
   * @param {{ scopeSpec?: any, canonicalIds?: string[], forceAllFresh?: boolean, config?: any }} [wlOpts]
   */
  function startWatchlistRefresh(wlOpts = {}) {
    assertCanStartJob();

    const wOpts = wlOpts || {};
    const baseCfg = getConfig();
    const runConfig = wOpts.config ? sanitizeCollectorConfig(wOpts.config, baseCfg) : baseCfg;
    const quota = getDailyQuota();
    if (quota.adPagesVisited >= runConfig.maxAdPagesPerDay) {
      throw Object.assign(
        new Error(`הגעת למכסת פתיחת המודעות היומית (${quota.adPagesVisited}/${runConfig.maxAdPagesPerDay}).`),
        { statusCode: 429 }
      );
    }

    const id = 'yad2_wl_' + Date.now().toString(36) + '_' + (++jobSeq);
    const job = createBaseJob({
      id,
      jobType: 'watchlist_refresh',
      runConfig,
      watchlistTarget: {
        scopeSpec: wOpts.scopeSpec && typeof wOpts.scopeSpec === 'object' ? wOpts.scopeSpec : null,
        canonicalIds: Array.isArray(wOpts.canonicalIds) ? wOpts.canonicalIds : null,
        forceAllFresh: Boolean(wOpts.forceAllFresh)
      }
    });

    scheduleJobExecution(job);

    return {
      ok: true,
      jobId: id,
      status: job.status,
      jobType: 'watchlist_refresh',
      streamUrl: `/api/yad2/jobs/${encodeURIComponent(id)}/stream`
    };
  }

  /**
   * Resolves a paused human-in-the-loop gate (`revalidate`, `skip_page`, or `open_local_chrome`).
   * @param {string} jobId
   * @param {{ action?: 'revalidate'|'skip_page'|'open_local_chrome' }} [payload]
   */
  function confirmHuman(jobId, payload = {}) {
    const job = jobs.get(jobId);
    if (!job) return null;
    if (job.status !== 'paused_human' || typeof job.humanWaitResolver !== 'function') {
      throw Object.assign(new Error('הסורק אינו ממתין כרגע לאימות ידני.'), { statusCode: 409 });
    }
    const rawAction = payload?.action;
    const action = rawAction === 'skip_page'
      ? 'skip_page'
      : (rawAction === 'open_local_chrome' ? 'open_local_chrome' : 'revalidate');
    if (action === 'open_local_chrome' && !canLaunchLocalVisible()) {
      throw Object.assign(
        new Error('לא ניתן לפתוח חלון Chrome מקומי בסביבה ללא מסך (Headless server).'),
        { statusCode: 400 }
      );
    }
    job.humanWaitResolver(action);
    return {
      ok: true,
      jobId: job.id,
      action,
      status: job.status
    };
  }

  /**
   * Subscribes an SSE response stream to live frames of a paused job's browser viewport.
   * @param {string} jobId
   * @param {import('node:http').ServerResponse} res
   */
  function subscribeHumanViewport(jobId, res) {
    const job = jobs.get(jobId);
    if (!job || closed) {
      return { ok: false, statusCode: 404, error: 'Unknown yad2 job ID' };
    }
    if (job.status !== 'paused_human' || !job.humanViewport) {
      return { ok: false, statusCode: 409, error: 'תצוגת האימות החיה זמינה רק כשהסורק ממתין לאימות ידני.' };
    }
    const ok = job.humanViewport.subscribeStream(res);
    if (!ok) {
      return { ok: false, statusCode: 409, error: 'שידור האימות נסגר.' };
    }
    return { ok: true };
  }

  /**
   * Upgrades an HTTP socket to a binary WebSocket for ACK-paced viewport streaming
   * and bidirectional input dispatch on a paused job.
   * @param {string} jobId
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:net').Socket} socket
   * @param {Buffer} [head]
   */
  function subscribeHumanViewportWebSocket(jobId, req, socket, head) {
    const job = jobs.get(jobId);
    if (!job || closed) {
      rejectWebSocketUpgrade(socket, 404, 'Unknown yad2 job ID', logger);
      return { ok: false, statusCode: 404, error: 'Unknown yad2 job ID' };
    }
    if (job.status !== 'paused_human' || !job.humanViewport || typeof job.humanViewport.subscribeWebSocket !== 'function') {
      const errMsg = 'תצוגת האימות החיה זמינה רק כשהסורק ממתין לאימות ידני.';
      rejectWebSocketUpgrade(socket, 409, errMsg, logger);
      return { ok: false, statusCode: 409, error: errMsg };
    }
    const ws = acceptWebSocketUpgrade(req, socket, head, { logger });
    if (!ws) {
      return { ok: false, statusCode: 400, error: 'Invalid WebSocket upgrade' };
    }
    const ok = job.humanViewport.subscribeWebSocket(ws);
    if (!ok) {
      ws.close(1001, 'viewport_closed');
      return { ok: false, statusCode: 409, error: 'שידור האימות נסגר.' };
    }
    return { ok: true };
  }

  /**
   * Dispatches pointer/keyboard events to a paused job's live viewport.
   * @param {string} jobId
   * @param {any} payload
   */
  async function sendHumanViewportInput(jobId, payload = {}) {
    const job = jobs.get(jobId);
    if (!job) return null;
    if (job.status !== 'paused_human' || !job.humanViewport) {
      throw Object.assign(
        new Error('קלט לתצוגה החיה מותר רק במצב המתנה לאימות ידני (paused_human).'),
        { statusCode: 409 }
      );
    }
    return job.humanViewport.dispatchInput(payload);
  }

  /**
   * Reloads the paused page on explicit human request inside the live viewport modal.
   * @param {string} jobId
   */
  async function reloadHumanViewport(jobId) {
    const job = jobs.get(jobId);
    if (!job) return null;
    if (job.status !== 'paused_human' || !job.humanViewport) {
      throw Object.assign(
        new Error('רענון תצוגה חיה מותר רק במצב המתנה לאימות ידני.'),
        { statusCode: 409 }
      );
    }
    return job.humanViewport.reloadPage();
  }

  /**
   * Cancels a running or paused collector job cleanly.
   * @param {string} jobId
   */
  function cancelJob(jobId) {
    const job = jobs.get(jobId);
    if (!job) return null;
    if (job.status !== 'running' && job.status !== 'paused_human') {
      return { ok: true, jobId: job.id, status: job.status };
    }
    job.cancelRequested = true;
    if (typeof job.activeSleepCancel === 'function') {
      job.activeSleepCancel();
    }
    if (typeof job.humanWaitResolver === 'function') {
      job.humanWaitResolver('cancel');
    }
    return { ok: true, jobId: job.id, status: 'cancelling' };
  }

  function getJob(jobId) {
    const job = jobs.get(jobId);
    return job ? buildJobSummary(job) : null;
  }

  function getStatus() {
    const activeJob = activeJobId ? jobs.get(activeJobId) : null;
    const currentCfg = getConfig();
    return {
      ok: true,
      mode: currentCfg.headless ? 'playwright-headless-chrome' : 'playwright-headed-chrome',
      profileDir,
      config: currentCfg,
      dailyQuota: getDailyQuota(),
      savedSearches: getSavedSearches(),
      neighbourhoodCatalog: getNeighbourhoodCatalog(),
      locations: getLocationsSnapshot(),
      activeJob: activeJob && (activeJob.status === 'running' || activeJob.status === 'paused_human')
        ? buildJobSummary(activeJob)
        : null
    };
  }

  /**
   * @param {string} jobId
   * @param {import('node:http').ServerResponse} res
   */
  function subscribeJobStream(jobId, res) {
    const job = jobs.get(jobId);
    if (!job || closed) return false;

    res.writeHead(200, SSE_HEADERS);
    if (typeof res.flushHeaders === 'function') {
      res.flushHeaders();
    }
    if ((job.status === 'running' || job.status === 'paused_human') && !res.writableEnded) {
      res.write(': connected\n\n');
    }

    for (const h of job.history) {
      if (res.writableEnded) break;
      res.write(`event: ${h.eventName}\ndata: ${JSON.stringify(h.payload)}\n\n`);
    }
    if (job.status === 'completed' || job.status === 'cancelled' || job.status === 'error') {
      if (!res.writableEnded) res.end();
      return true;
    }

    activeStreams.add(res);
    const stopHeartbeat = attachSseHeartbeat(res, { logger, moduleName: 'yad2-collector' });
    activeHeartbeats.add(stopHeartbeat);
    const cleanupStream = () => {
      stopHeartbeat();
      activeHeartbeats.delete(stopHeartbeat);
      job.listeners.delete(writeChunk);
      activeStreams.delete(res);
    };
    const writeChunk = (chunk) => {
      if (!res.writableEnded) res.write(chunk);
      if (job.status === 'completed' || job.status === 'cancelled' || job.status === 'error') {
        cleanupStream();
        if (!res.writableEnded) res.end();
      }
    };
    job.listeners.add(writeChunk);
    res.on('close', cleanupStream);
    return true;
  }

  async function close() {
    closed = true;
    for (const timer of pendingTimers) {
      clearTimeout(timer);
    }
    pendingTimers.clear();
    for (const stopHeartbeat of activeHeartbeats) {
      stopHeartbeat();
    }
    activeHeartbeats.clear();

    for (const job of jobs.values()) {
      job.cancelRequested = true;
      if (typeof job.activeSleepCancel === 'function') {
        job.activeSleepCancel();
      }
      if (typeof job.humanWaitResolver === 'function') {
        job.humanWaitResolver('cancel');
      }
      if (job.humanViewport) {
        await stopJobViewport(job);
      }
      job.listeners.clear();
    }

    for (const res of activeStreams) {
      try {
        if (!res.writableEnded) res.end();
      } catch (err) {
        logger?.debug('yad2-collector', 'sse_close_error', { error: err?.message || String(err) });
      }
    }
    activeStreams.clear();

    if (activeRunPromises.size > 0) {
      await Promise.allSettled(Array.from(activeRunPromises));
    }
  }

  return {
    profileDir,
    getConfig,
    saveConfig,
    getSavedSearches,
    getNeighbourhoodCatalog,
    getLocationsSnapshot,
    getDailyQuota,
    getStatus,
    startCollect,
    startLocationSync,
    startWatchlistRefresh,
    confirmHuman,
    subscribeHumanViewport,
    subscribeHumanViewportWebSocket,
    sendHumanViewportInput,
    reloadHumanViewport,
    cancelJob,
    getJob,
    subscribeJobStream,
    close
  };
}

export default createYad2Collector;
