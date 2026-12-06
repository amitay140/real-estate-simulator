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
  buildFilteredSearchUrl,
  classifyYad2PageAnomaly,
  extractAdDetailData,
  extractSearchPageData,
  hasReachedPriceThreshold,
  extractNeighbourhoodIdPairs,
  matchesNeighbourhoodFilter,
  normalizeSearchKey,
  parseSearchUrlParams
} from '../core/yad2-parser.js';
import { normalizeListing } from '../core/deal-ranker.js';

export const DEFAULT_COLLECTOR_CONFIG = {
  headless: true,
  stopAtThresholdPrice: true,
  thresholdPrice: 0,
  minDelayMs: 8000,
  maxDelayMs: 20000,
  maxSearchPagesPerRun: 30,
  maxAdPagesPerRun: 60,
  maxSearchPagesPerDay: 30,
  maxAdPagesPerDay: 60,
  includePass2: true
};

const APP_STATE_CONFIG_KEY = 'yad2_collector_config';
const APP_STATE_NB_CATALOG_KEY = 'yad2_neighbourhood_catalog';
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

  return {
    headless: src.headless !== undefined ? Boolean(src.headless) : Boolean(fallback.headless),
    stopAtThresholdPrice: src.stopAtThresholdPrice !== undefined
      ? Boolean(src.stopAtThresholdPrice)
      : Boolean(fallback.stopAtThresholdPrice),
    thresholdPrice: clampInt(src.thresholdPrice, fallback.thresholdPrice ?? 0, 0, 50000000),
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
    out.push({
      id,
      label,
      url,
      enabled: typeof item === 'object' && item?.enabled !== undefined ? Boolean(item.enabled) : true,
      neighbourhoodFilter: sanitizeNeighbourhoodFilter(typeof item === 'object' ? item?.neighbourhoodFilter : null),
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
 * Best-effort desktop notification on macOS when human action is required.
 * @param {any} pauseInfo
 * @param {any} [logger]
 */
function defaultNotifyHuman(pauseInfo, logger) {
  if (process.platform !== 'darwin') return;
  const subtitle = String(pauseInfo?.reasonHe || 'נדרש אימות ידני בדפדפן יד2').replace(/"/g, "'");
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
  const settleTimeoutMs = opts.settleTimeoutMs !== undefined ? Math.max(0, Number(opts.settleTimeoutMs) || 0) : 2000;
  const settlePollMs = opts.settlePollMs !== undefined ? Math.max(10, Number(opts.settlePollMs) || 250) : 250;
  const navigationTimeoutMs = Math.max(1000, Number(opts.navigationTimeoutMs) || 30000);

  /** @type {Map<string, any>} */
  const jobs = new Map();
  /** @type {Set<import('node:http').ServerResponse>} */
  const activeStreams = new Set();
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
    if (!canAccessDb()) return {};
    const stored = db.getAppState(APP_STATE_NB_CATALOG_KEY);
    return stored && typeof stored === 'object' ? stored : {};
  }

  /**
   * @param {Array<{ cityCode: number, name: string, yad2Id: number }>} pairs
   */
  function mergeNeighbourhoodCatalog(pairs) {
    if (!canAccessDb() || !Array.isArray(pairs) || pairs.length === 0) return;
    const catalog = getNeighbourhoodCatalog();
    let changed = 0;
    for (const p of pairs) {
      const key = String(p.cityCode);
      if (!catalog[key] || typeof catalog[key] !== 'object') catalog[key] = {};
      if (catalog[key][p.name] !== p.yad2Id) {
        catalog[key][p.name] = p.yad2Id;
        changed++;
      }
    }
    if (changed > 0) {
      db.saveAppState(APP_STATE_NB_CATALOG_KEY, catalog);
      logger?.info('yad2-collector', 'neighbourhood_ids_learned', { count: changed });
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

    const captureAndExtractWithSettle = async ({ mode, prevPageSignature, isRevalidation = false }) => {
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

        if (mode === 'search') {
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
      let attemptResult = await captureAndExtractWithSettle({ mode, prevPageSignature, isRevalidation: false });

      while (attemptResult.anomaly.blocked) {
        if (job.cancelRequested || closed) return { action: 'cancel', ...attemptResult };

        const pauseInfo = {
          code: attemptResult.anomaly.code,
          httpStatus: attemptResult.anomaly.httpStatus,
          reasonHe: attemptResult.anomaly.reasonHe,
          url: attemptResult.pageUrl || targetUrl,
          phase: mode === 'search' ? 'pass1' : 'pass2',
          pausedAt: new Date(nowMsFn()).toISOString(),
          revalidationAttempts: (job.pauseInfo?.revalidationAttempts || 0)
        };
        job.status = 'paused_human';
        job.pauseInfo = pauseInfo;
        job.pausesCount++;

        logger?.warn('yad2-collector', 'human_intervention_required', {
          jobId: job.id,
          code: pauseInfo.code,
          httpStatus: pauseInfo.httpStatus,
          url: pauseInfo.url
        });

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
        docStatusSincePause = null;

        try {
          if (typeof activePage.bringToFront === 'function') {
            await activePage.bringToFront();
          }
        } catch (err) {
          logger?.debug('yad2-collector', 'bring_to_front_failed', { error: err?.message || String(err) });
        }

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
          return { action: 'cancel', ...attemptResult };
        }
        if (humanAction === 'skip_page') {
          job.status = 'running';
          job.pauseInfo = null;
          emitJobEvent(job, 'resumed', {
            jobId: job.id,
            action: 'skip_page',
            phase: mode === 'search' ? 'pass1' : 'pass2',
            url: targetUrl
          });
          return { action: 'skip_page', ...attemptResult };
        }

        // Manual re-validation WITHOUT automatic reload or retry (only waits for an in-flight redirect to settle)
        await waitForSettledLoad(10000);
        attemptResult = await captureAndExtractWithSettle({ mode, prevPageSignature, isRevalidation: true });
        if (!attemptResult.anomaly.blocked) {
          job.status = 'running';
          job.pauseInfo = null;
          emitJobEvent(job, 'resumed', {
            jobId: job.id,
            action: 'revalidate',
            phase: mode === 'search' ? 'pass1' : 'pass2',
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

      return { action: 'ok', ...attemptResult };
    };

    try {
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

      // Snapshot existing DB listings BEFORE Pass 1 so Pass 2 knows which ads are new vs price-changed vs already stored
      const existingById = new Map();
      if (canAccessDb()) {
        const storedListings = db.getListings();
        for (let i = 0; i < storedListings.length; i++) {
          const item = storedListings[i];
          if (!item || !item.canonicalId) continue;
          existingById.set(item.canonicalId, {
            price: Number(item.price) || 0,
            description: String(item.description || '').trim(),
            url: String(item.url || '')
          });
        }
      }

      /** @type {Map<string, { canonicalId: string, url: string, reason: 'new'|'price_changed' }>} */
      const pass2Queue = new Map();
      let prevPageSignature = '';

      // ---------------- PASS 1: Walk Saved Search URLs sequentially in 1 tab ----------------
      job.phase = 'pass1';
      for (let sIdx = 0; sIdx < job.searchUrls.length; sIdx++) {
        if (job.cancelRequested || closed) break;
        const baseSearchUrl = job.searchUrls[sIdx];
        const nbFilter = job.searchTargets?.[sIdx]?.neighbourhoodFilter || [];
        const parsedBase = parseSearchUrlParams(baseSearchUrl);
        const sortOverride = (effectiveThresholdPrice > 0 && !parsedBase?.params?.sort)
          ? { sort: 'price-asc' }
          : {};
        prevPageSignature = '';
        let pageNum = 1;
        let maxKnownPages = 1;

        while (pageNum <= maxKnownPages) {
          if (job.cancelRequested || closed) break;

          const quotaNow = getDailyQuota();
          if (job.searchPagesVisited >= job.config.maxSearchPagesPerRun) {
            job.cappedBy = 'run_search_cap';
            break;
          }
          if (quotaNow.searchPagesVisited >= job.config.maxSearchPagesPerDay) {
            job.cappedBy = 'daily_search_cap';
            break;
          }

          const targetPageUrl = pageNum === 1
            ? buildFilteredSearchUrl(baseSearchUrl, sortOverride)
            : buildFilteredSearchUrl(baseSearchUrl, { ...sortOverride, extraParams: { page: pageNum } });

          const canContinue = await paceBeforeNavigation(job, targetPageUrl, 'pass1');
          if (!canContinue) break;

          emitJobEvent(job, 'progress', {
            jobId: job.id,
            phase: 'pass1',
            searchIndex: sIdx + 1,
            searchTotal: job.searchUrls.length,
            page: pageNum,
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
            break;
          }
          if (gateRes.action === 'skip_page') {
            break;
          }

          const { extracted } = gateRes;
          const keptListings = nbFilter.length > 0
            ? extracted.listings.filter((l) => matchesNeighbourhoodFilter(l.neighbourhood, nbFilter))
            : extracted.listings;
          try {
            const cityCodes = String(parsedBase?.params?.multiCity ?? '').split(/,|%2C/i).filter(Boolean);
            mergeNeighbourhoodCatalog(extractNeighbourhoodIdPairs(extracted.listings, {
              fallbackCityCode: cityCodes.length === 1 ? Number(cityCodes[0]) : null,
              searchUrl: baseSearchUrl
            }));
          } catch (learnErr) {
            logger?.warn('yad2-collector', 'neighbourhood_learn_failed', { jobId: job.id, error: learnErr?.message || String(learnErr) });
          }
          prevPageSignature = extracted.signature || prevPageSignature;
          const totalPagesFromMeta = Number(extracted.paginationMeta?.totalPages) || 0;
          if (totalPagesFromMeta > maxKnownPages) {
            maxKnownPages = totalPagesFromMeta;
          }

          // Determine Pass 2 candidates strictly for NEW or PRICE-CHANGED ads (and below threshold price if configured)
          for (let i = 0; i < keptListings.length; i++) {
            const rawItem = keptListings[i];
            const norm = normalizeListing(rawItem);
            if (!norm) continue;
            const prev = existingById.get(norm.canonicalId);
            const isNew = !prev;
            const isPriceChanged = Boolean(prev && prev.price > 0 && norm.price > 0 && norm.price !== prev.price);
            const overThreshold = effectiveThresholdPrice > 0 && norm.price > effectiveThresholdPrice;

            if (!overThreshold && (isNew || isPriceChanged) && isValidYad2Url(norm.url, { allowLocalhost: allowLocalTestUrls }) && /\/item\//.test(norm.url)) {
              if (!pass2Queue.has(norm.canonicalId)) {
                pass2Queue.set(norm.canonicalId, {
                  canonicalId: norm.canonicalId,
                  url: norm.url,
                  reason: isNew ? 'new' : 'price_changed'
                });
              }
            } else {
              job.pass2SkippedStored++;
            }

            existingById.set(norm.canonicalId, {
              price: norm.price || prev?.price || 0,
              description: norm.description || prev?.description || '',
              url: norm.url || prev?.url || ''
            });
          }

          // Update searchMeta in SQLite via upsertListings
          const pagMeta = extracted.paginationMeta || { searchKey: normalizeSearchKey(targetPageUrl), currentPage: pageNum, totalResults: 0, totalPages: 1 };
          const searchKey = pagMeta.searchKey || normalizeSearchKey(baseSearchUrl);
          const existingMeta = (canAccessDb() ? db.getRankerMeta()?.searchMeta?.[searchKey] : null) || {};
          const prevPages = Array.isArray(existingMeta.capturedPages) ? existingMeta.capturedPages : [];
          const mergedPages = Array.from(new Set([...prevPages.map(Number), pageNum].filter((n) => n >= 1))).sort((a, b) => a - b);
          const pagePrices = extracted.listings.map((l) => Number(l.price) || 0).filter((p) => p > 0);
          const maxPriceOnPage = pagePrices.length > 0 ? Math.max(...pagePrices) : 0;
          const searchMetaPatch = {
            [searchKey]: {
              searchKey,
              url: buildFilteredSearchUrl(baseSearchUrl, sortOverride),
              totalResults: Math.max(Number(existingMeta.totalResults) || 0, Number(pagMeta.totalResults) || 0),
              totalPages: Math.max(Number(existingMeta.totalPages) || 0, Number(pagMeta.totalPages) || 0, pageNum),
              capturedPages: mergedPages,
              highestCapturedPrice: Math.max(Number(existingMeta.highestCapturedPrice) || 0, maxPriceOnPage),
              lastPageMaxPrice: maxPriceOnPage || Number(existingMeta.lastPageMaxPrice) || 0,
              updatedAt: new Date(nowMsFn()).toISOString()
            }
          };

          let upsertRes = { addedCount: 0, updatedCount: 0, priceDropsCount: 0, listings: [] };
          if (canAccessDb()) {
            upsertRes = db.upsertListings(keptListings, searchMetaPatch);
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

          const threshCheck = hasReachedPriceThreshold(extracted.listings, effectiveThresholdPrice);
          if (threshCheck.reached) {
            job.stoppedReason = 'price_threshold';
            job.thresholdReachedPrice = threshCheck.referencePrice;
            logger?.info('yad2-collector', 'price_threshold_reached', {
              jobId: job.id,
              page: pageNum,
              referencePrice: threshCheck.referencePrice,
              thresholdPrice: effectiveThresholdPrice
            });
            break;
          }

          pageNum++;
        }

        if (job.cappedBy) break;
      }

      // ---------------- PASS 2: Open ONLY new or price-changed ads ----------------
      if (!job.cancelRequested && !closed && job.config.includePass2 !== false && pass2Queue.size > 0) {
        job.phase = 'pass2';
        const queueItems = Array.from(pass2Queue.values());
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
          const canContinue = await paceBeforeNavigation(job, target.url, 'pass2');
          if (!canContinue) break;

          emitJobEvent(job, 'progress', {
            jobId: job.id,
            phase: 'pass2',
            adIndex: i + 1,
            adTotal: queueItems.length,
            canonicalId: target.canonicalId,
            reason: target.reason,
            targetUrl: target.url,
            searchPagesVisited: job.searchPagesVisited,
            adPagesVisited: job.adPagesVisited,
            dailyQuota: getDailyQuota()
          });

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

          const { extracted } = gateRes;
          if (extracted?.listing) {
            if (extracted.listing.description && extracted.listing.description.trim().length >= 5) {
              job.descriptionsCaptured++;
            }
            let upsertRes = { addedCount: 0, updatedCount: 0, priceDropsCount: 0, listings: [] };
            if (canAccessDb()) {
              upsertRes = db.upsertListings([extracted.listing]);
            }
            job.updatedCount += upsertRes.updatedCount;
            job.priceDropsCount += upsertRes.priceDropsCount;

            emitJobEvent(job, 'page_captured', {
              jobId: job.id,
              phase: 'pass2',
              canonicalId: target.canonicalId,
              reason: target.reason,
              source: extracted.source,
              url: target.url,
              hasDescription: Boolean(extracted.listing.description && extracted.listing.description.trim().length >= 5),
              searchPagesVisited: job.searchPagesVisited,
              adPagesVisited: job.adPagesVisited,
              descriptionsCaptured: job.descriptionsCaptured,
              dailyQuota: getDailyQuota(),
              listings: upsertRes.listings
            });
          }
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
          searchMeta: finalSearchMeta
        });
      } else {
        emitJobEvent(job, 'completed', {
          jobId: job.id,
          status: 'completed',
          cappedBy: job.cappedBy,
          stoppedReason: job.stoppedReason || null,
          thresholdPrice: job.thresholdPrice || 0,
          scorecard,
          dailyQuota: getDailyQuota(),
          listings: finalListings,
          searchMeta: finalSearchMeta
        });
      }

      logger?.info('yad2-collector', 'job_finished', {
        jobId: job.id,
        status: job.status,
        searchPagesVisited: job.searchPagesVisited,
        adPagesVisited: job.adPagesVisited,
        descriptionsCaptured: job.descriptionsCaptured,
        pass2SkippedStored: job.pass2SkippedStored,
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

  /**
   * Starts a manual headed Yad2 collection job.
   * @param {any} [requestOpts]
   */
  function startCollect(requestOpts = {}) {
    if (closed) {
      throw Object.assign(new Error('Yad2 collector is closed'), { statusCode: 503 });
    }
    if (activeJobId) {
      const existing = jobs.get(activeJobId);
      if (existing && (existing.status === 'running' || existing.status === 'paused_human')) {
        throw Object.assign(new Error('כבר רצה סריקת יד2 פעילה כרגע'), { statusCode: 409 });
      }
    }

    const rOpts = requestOpts || {};
    const baseCfg = getConfig();
    const runConfig = rOpts.config ? sanitizeCollectorConfig(rOpts.config, baseCfg) : baseCfg;

    const saved = getSavedSearches();
    let candidateTargets = [];
    if (Array.isArray(rOpts.searchTargets) && rOpts.searchTargets.length > 0) {
      candidateTargets = rOpts.searchTargets.map((t) => ({
        url: String(t?.url || '').trim(),
        neighbourhoodFilter: sanitizeNeighbourhoodFilter(t?.neighbourhoodFilter)
      })).filter((t) => t.url);
    } else if (Array.isArray(rOpts.searchUrls) && rOpts.searchUrls.length > 0) {
      candidateTargets = rOpts.searchUrls
        .map((u) => ({ url: String(u || '').trim(), neighbourhoodFilter: [] }))
        .filter((t) => t.url);
    } else {
      candidateTargets = saved
        .filter((s) => s.enabled !== false)
        .map((s) => ({ url: s.url, neighbourhoodFilter: s.neighbourhoodFilter || [] }));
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
    const job = {
      id,
      status: 'running',
      phase: 'starting',
      config: runConfig,
      searchUrls,
      searchTargets,
      navigationsCount: 0,
      searchPagesVisited: 0,
      adPagesVisited: 0,
      listingsFound: 0,
      addedCount: 0,
      updatedCount: 0,
      priceDropsCount: 0,
      pass2Queued: 0,
      pass2SkippedStored: 0,
      descriptionsCaptured: 0,
      pausesCount: 0,
      cappedBy: null,
      stoppedReason: null,
      thresholdPrice: runConfig.stopAtThresholdPrice !== false ? (Number(runConfig.thresholdPrice) || 0) : 0,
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
      listeners: new Set(),
      history: []
    };

    jobs.set(id, job);
    activeJobId = id;

    if (jobs.size > 30) {
      for (const [oldId, oldJob] of jobs.entries()) {
        if (jobs.size <= 30) break;
        if (oldId !== id && oldJob.status !== 'running' && oldJob.status !== 'paused_human') {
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

    return {
      ok: true,
      jobId: id,
      status: job.status,
      searchUrlsCount: searchUrls.length,
      streamUrl: `/api/yad2/jobs/${encodeURIComponent(id)}/stream`
    };
  }

  /**
   * Resolves a paused human-in-the-loop gate (`revalidate` or `skip_page`).
   * @param {string} jobId
   * @param {{ action?: 'revalidate'|'skip_page' }} [payload]
   */
  function confirmHuman(jobId, payload = {}) {
    const job = jobs.get(jobId);
    if (!job) return null;
    if (job.status !== 'paused_human' || typeof job.humanWaitResolver !== 'function') {
      throw Object.assign(new Error('הסורק אינו ממתין כרגע לאימות ידני.'), { statusCode: 409 });
    }
    const action = payload?.action === 'skip_page' ? 'skip_page' : 'revalidate';
    job.humanWaitResolver(action);
    return {
      ok: true,
      jobId: job.id,
      action,
      status: job.status
    };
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

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive'
    });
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
    const writeChunk = (chunk) => {
      if (!res.writableEnded) res.write(chunk);
      if (job.status === 'completed' || job.status === 'cancelled' || job.status === 'error') {
        job.listeners.delete(writeChunk);
        activeStreams.delete(res);
        if (!res.writableEnded) res.end();
      }
    };
    job.listeners.add(writeChunk);
    res.on('close', () => {
      job.listeners.delete(writeChunk);
      activeStreams.delete(res);
    });
    return true;
  }

  async function close() {
    closed = true;
    for (const timer of pendingTimers) {
      clearTimeout(timer);
    }
    pendingTimers.clear();

    for (const job of jobs.values()) {
      job.cancelRequested = true;
      if (typeof job.activeSleepCancel === 'function') {
        job.activeSleepCancel();
      }
      if (typeof job.humanWaitResolver === 'function') {
        job.humanWaitResolver('cancel');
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
    getDailyQuota,
    getStatus,
    startCollect,
    confirmHuman,
    cancelJob,
    getJob,
    subscribeJobStream,
    close
  };
}

export default createYad2Collector;
