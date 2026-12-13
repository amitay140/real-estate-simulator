import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createAppDb } from '../src/server/db.js';
import { createServerLogger } from '../src/server/logger.js';
import { createAppServer } from '../src/server/index.js';
import { createYad2Collector, DEFAULT_COLLECTOR_CONFIG, sanitizeSavedSearches } from '../src/server/yad2-collector.js';

const tempDirs = [];

function makeTempDir(prefix = 're-sim-col-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

function createMockPlaywrightHarness(routeMap) {
  const visits = [];
  const bringToFrontCalls = [];
  const launchCalls = [];
  const mouseCalls = [];
  const keyboardCalls = [];
  const screencastCalls = { start: 0, stop: 0 };
  const reloadCalls = [];
  const mainFrameObj = { id: 'main', url: () => currentUrl };
  let currentUrl = 'about:blank';
  let contextClosed = false;
  const responseListeners = new Set();
  const frameNavListeners = new Set();

  const page = {
    mainFrame: () => mainFrameObj,
    viewportSize: () => ({ width: 1440, height: 900 }),
    url: () => currentUrl,
    on(evt, fn) {
      if (evt === 'response') responseListeners.add(fn);
      if (evt === 'framenavigated') frameNavListeners.add(fn);
    },
    off(evt, fn) {
      if (evt === 'response') responseListeners.delete(fn);
      if (evt === 'framenavigated') frameNavListeners.delete(fn);
    },
    async screenshot() {
      return Buffer.from('mockjpegframe');
    },
    async reload() {
      reloadCalls.push(currentUrl);
    },
    screencast: {
      async start() {
        screencastCalls.start++;
      },
      async stop() {
        screencastCalls.stop++;
      }
    },
    mouse: {
      async move(x, y) {
        mouseCalls.push({ op: 'move', x, y });
      },
      async down(opts) {
        mouseCalls.push({ op: 'down', ...opts });
      },
      async up(opts) {
        mouseCalls.push({ op: 'up', ...opts });
      },
      async wheel(deltaX, deltaY) {
        mouseCalls.push({ op: 'wheel', deltaX, deltaY });
      }
    },
    keyboard: {
      async down(key) {
        keyboardCalls.push({ op: 'down', key });
      },
      async up(key) {
        keyboardCalls.push({ op: 'up', key });
      },
      async insertText(text) {
        keyboardCalls.push({ op: 'insertText', text });
      }
    },
    async bringToFront() {
      bringToFrontCalls.push(currentUrl);
    },
    async emitMockResponse({ status = 200, resourceType = 'document', contentType = 'text/html', jsonData = null }) {
      const resp = {
        status: () => status,
        headers: () => ({ 'content-type': contentType }),
        request: () => ({
          resourceType: () => resourceType,
          isNavigationRequest: () => resourceType === 'document',
          frame: () => page.mainFrame()
        }),
        json: async () => jsonData
      };
      for (const fn of responseListeners) {
        await fn(resp);
      }
    },
    async goto(targetUrl) {
      currentUrl = targetUrl;
      visits.push(targetUrl);
      const entry = typeof routeMap === 'function' ? routeMap(targetUrl, visits.length) : routeMap[targetUrl];
      const status = entry?.status ?? 200;
      const payloads = Array.isArray(entry?.networkJson) ? entry.networkJson : [];
      for (const payload of payloads) {
        await page.emitMockResponse({
          status: 200,
          resourceType: 'fetch',
          contentType: 'application/json',
          jsonData: payload
        });
      }
      return { status: () => status };
    }
  };

  return {
    visits,
    bringToFrontCalls,
    launchCalls,
    mouseCalls,
    keyboardCalls,
    screencastCalls,
    reloadCalls,
    isContextClosed: () => contextClosed,
    page,
    launchBrowserSessionImpl: async (launchOpts = {}) => {
      launchCalls.push({ headless: Boolean(launchOpts?.headless) });
      return {
        page,
        headless: Boolean(launchOpts?.headless),
        context: {
          close: async () => {
            contextClosed = true;
          }
        }
      };
    },
    captureDomSnapshotImpl: async () => {
      const entry = typeof routeMap === 'function' ? routeMap(currentUrl, visits.length) : routeMap[currentUrl];
      return entry?.snapshot || {
        nextDataText: null,
        title: 'יד2',
        bodyText: '',
        feedCards: [],
        itemAnchors: [],
        paginationItems: [],
        hasChallengeWidget: false,
        hasLoginForm: false
      };
    }
  };
}

function makeSearchNextSnap(items, totalPages = 1, totalResults = items.length) {
  return {
    nextDataText: JSON.stringify({
      props: {
        pageProps: {
          feed: {
            pagination: { totalPages, totalItems: totalResults },
            private: items
          }
        }
      }
    }),
    title: 'דירות למכירה רמת גן | יד2',
    bodyText: `נמצאו ${totalResults} תוצאות`,
    feedCards: [],
    itemAnchors: [],
    paginationItems: [],
    hasChallengeWidget: false,
    hasLoginForm: false
  };
}

function makeDetailSnap({ token, price, street, houseNumber, description }) {
  return {
    nextDataText: JSON.stringify({
      props: {
        pageProps: {
          item: {
            token,
            price,
            address: {
              city: { text: 'רמת גן' },
              street: { text: street },
              house: { number: houseNumber, floor: 2 }
            },
            additionalDetails: { roomsCount: 3, squareMeter: 70 },
            metaData: { description }
          }
        }
      }
    }),
    title: `${street} ${houseNumber} | יד2`,
    h1Text: `${street} ${houseNumber}, רמת גן`,
    bodyText: `${street} ${houseNumber}, רמת גן\n${description}`,
    descriptionTexts: { testIdDesc: description },
    hasChallengeWidget: false,
    hasLoginForm: false
  };
}

async function waitForJobTerminal(collector, jobId, timeoutMs = 4000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const job = collector.getJob(jobId);
    if (job && (job.status === 'completed' || job.status === 'cancelled' || job.status === 'error')) {
      return job;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for collector job ${jobId}`);
}

async function waitForJobStatus(collector, jobId, targetStatus, timeoutMs = 4000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const job = collector.getJob(jobId);
    if (job && job.status === targetStatus) return job;
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error(`Timed out waiting for collector job ${jobId} -> ${targetStatus}`);
}

describe('Yad2 Headed Playwright Collector & Human-in-the-Loop Gate', () => {
  it('Walks saved searches sequentially (Pass 1), opens ONLY new or price-changed ads (Pass 2), skips stored, paces 8-20s, and preserves downstream gov/llm/snapshots', async () => {
    const dir = makeTempDir();
    const db = createAppDb({ dbPath: path.join(dir, 'col.db') });
    const logger = createServerLogger({ logFile: path.join(dir, 'col.jsonl') });

    // Pre-seed two stored listings: one unchanged price, one whose price dropped
    const seeded = db.upsertListings([
      {
        sourceId: 'stored_same',
        url: 'https://www.yad2.co.il/realestate/item/stored_same',
        street: 'ביאליק',
        houseNumber: '10',
        city: 'רמת גן',
        price: 2000000,
        rooms: 3,
        sqm: 68,
        description: 'תיאור שמור שלא אמור להיסרק מחדש',
        capturedAt: '2026-11-25T10:00:00.000Z'
      },
      {
        sourceId: 'stored_drop',
        url: 'https://www.yad2.co.il/realestate/item/stored_drop',
        street: 'החשמונאים',
        houseNumber: '12',
        city: 'רמת גן',
        price: 2400000,
        rooms: 3,
        sqm: 70,
        description: 'תיאור ישן לפני הורדת מחיר',
        capturedAt: '2026-11-26T10:00:00.000Z'
      }
    ]);
    const cidSame = seeded.listings.find((l) => l.sourceId === 'stored_same').canonicalId;
    const cidDrop = seeded.listings.find((l) => l.sourceId === 'stored_drop').canonicalId;
    db.mergeListingGov(cidSame, { status: 'verified', ageClass: 'verified_old', gisStatus: 'approved', gush: '6204', helka: '1' });
    db.mergeListingLlm(cidSame, { pb_stage_claimed: 'approved', red_flags: [] });
    db.mergeListingGov(cidDrop, { status: 'verified', ageClass: 'verified_old', gisStatus: 'outside', gush: '6204', helka: '2' });

    const s1 = 'https://www.yad2.co.il/realestate/forsale?multiCity=8600';
    const s1p2 = 'https://www.yad2.co.il/realestate/forsale?multiCity=8600&page=2';
    const s2 = 'https://www.yad2.co.il/realestate/forsale?multiCity=6300';

    const harness = createMockPlaywrightHarness({
      [s1]: {
        status: 200,
        snapshot: makeSearchNextSnap([
          { token: 'stored_same', price: 2000000, address: { city: { text: 'רמת גן' }, street: { text: 'ביאליק' }, house: { number: 10 } }, additionalDetails: { roomsCount: 3, squareMeter: 68 } },
          { token: 'yad1_promo', projectName: 'מגדלי הפארק', price: 3200000, additionalDetails: { roomsCount: 4, squareMeter: 95 } }
        ], 2, 2)
      },
      [s1p2]: {
        status: 200,
        snapshot: makeSearchNextSnap([
          { token: 'stored_drop', price: 2200000, address: { city: { text: 'רמת גן' }, street: { text: 'החשמונאים' }, house: { number: 12 } }, additionalDetails: { roomsCount: 3, squareMeter: 70 } }
        ], 2, 2)
      },
      [s2]: {
        status: 200,
        snapshot: makeSearchNextSnap([
          { token: 'brand_new', price: 1900000, address: { city: { text: 'רמת גן' }, street: { text: 'המבדיל' }, house: { number: 22 } }, additionalDetails: { roomsCount: 3, squareMeter: 66 } }
        ], 1, 1)
      },
      'https://www.yad2.co.il/realestate/item/stored_drop': {
        status: 200,
        snapshot: makeDetailSnap({
          token: 'stored_drop',
          price: 2200000,
          street: 'החשמונאים',
          houseNumber: '12',
          description: 'מחיר ירד ב-200 אלף! פינוי בינוי עם 80% חתימות.'
        })
      },
      'https://www.yad2.co.il/realestate/item/brand_new': {
        status: 200,
        snapshot: makeDetailSnap({
          token: 'brand_new',
          price: 1900000,
          street: 'המבדיל',
          houseNumber: '22',
          description: 'דירה שקטה ומוארת במתחם פינוי בינוי מאושר.'
        })
      }
    });

    const pacingWaits = [];
    let randStep = 0;
    const collector = createYad2Collector({
      db,
      logger,
      rootDir: dir,
      nowMsImpl: () => Date.parse('2026-12-01T10:00:00.000Z'),
      randomImpl: () => (randStep++ % 2 === 0 ? 0.1 : 0.9),
      sleepImpl: async (ms) => {
        pacingWaits.push(ms);
      },
      launchBrowserSessionImpl: harness.launchBrowserSessionImpl,
      captureDomSnapshotImpl: harness.captureDomSnapshotImpl,
      notifyHumanImpl: () => {}
    });

    expect(DEFAULT_COLLECTOR_CONFIG.minDelayMs).toBe(8000);
    expect(DEFAULT_COLLECTOR_CONFIG.maxDelayMs).toBe(20000);
    expect(DEFAULT_COLLECTOR_CONFIG.maxSearchPagesPerRun).toBe(30);
    expect(DEFAULT_COLLECTOR_CONFIG.maxAdPagesPerRun).toBe(60);

    const started = collector.startCollect({ searchUrls: [s1, s2] });
    const done = await waitForJobTerminal(collector, started.jobId);

    expect(done.status).toBe('completed');
    expect(done.searchPagesVisited).toBe(3); // s1 p1, s1 p2, s2 p1
    expect(done.adPagesVisited).toBe(2); // ONLY stored_drop (price changed) & brand_new (new)
    expect(done.pass2SkippedStored).toBe(1); // stored_same skipped!
    expect(done.descriptionsCaptured).toBe(2);
    expect(harness.isContextClosed()).toBe(true);

    // Never visited stored_same in Pass 2!
    expect(harness.visits).not.toContain('https://www.yad2.co.il/realestate/item/stored_same');
    expect(harness.visits).toEqual([
      s1,
      s1p2,
      s2,
      'https://www.yad2.co.il/realestate/item/stored_drop',
      'https://www.yad2.co.il/realestate/item/brand_new'
    ]);

    // Pacing ran between each navigation after the first (4 sleeps for 5 navigations), strictly inside 8000..20000ms
    expect(pacingWaits).toHaveLength(4);
    expect(pacingWaits.every((w) => w >= 8000 && w <= 20000)).toBe(true);

    // Downstream SQLite snapshots, price drop, DOM, gov & llm preserved cleanly
    const listings = db.getListings();
    expect(listings).toHaveLength(3);
    const sameAfter = listings.find((l) => l.sourceId === 'stored_same');
    expect(sameAfter.gov.gush).toBe('6204');
    expect(sameAfter.llm.pb_stage_claimed).toBe('approved');

    const dropAfter = listings.find((l) => l.sourceId === 'stored_drop');
    expect(dropAfter.price).toBe(2200000);
    expect(dropAfter.hasPriceDrop).toBe(true);
    expect(dropAfter.priceDeltaIls).toBe(-200000);
    expect(dropAfter.daysOnMarket).toBeGreaterThanOrEqual(4);
    expect(dropAfter.gov.status).toBe('verified');
    expect(dropAfter.description).toContain('מחיר ירד ב-200 אלף');

    const newAfter = listings.find((l) => l.sourceId === 'brand_new');
    expect(newAfter.hasExactAddress).toBe(true);
    expect(newAfter.description).toContain('מתחם פינוי בינוי');

    await collector.close();
    db.close();
  });

  it('Enforces per-run & per-day caps and resets daily quota on a new calendar day', async () => {
    const dir = makeTempDir();
    const db = createAppDb({ dbPath: path.join(dir, 'caps.db') });
    let fakeNowMs = Date.parse('2026-12-01T09:00:00.000Z');

    const s1 = 'https://www.yad2.co.il/realestate/forsale?multiCity=8600';
    const harness = createMockPlaywrightHarness((url) => ({
      status: 200,
      snapshot: makeSearchNextSnap([
        {
          token: url.includes('page=2') ? 'cap_p2' : (url.includes('page=3') ? 'cap_p3' : 'cap_p1'),
          price: 2100000,
          address: { city: { text: 'רמת גן' }, street: { text: 'ביאליק' }, house: { number: 10 } },
          additionalDetails: { roomsCount: 3, squareMeter: 68 }
        }
      ], 4, 4)
    }));

    const collector = createYad2Collector({
      db,
      rootDir: dir,
      nowMsImpl: () => fakeNowMs,
      sleepImpl: async () => {},
      launchBrowserSessionImpl: harness.launchBrowserSessionImpl,
      captureDomSnapshotImpl: harness.captureDomSnapshotImpl,
      notifyHumanImpl: () => {}
    });

    collector.saveConfig({
      config: {
        maxSearchPagesPerRun: 2,
        maxSearchPagesPerDay: 2,
        maxAdPagesPerRun: 1,
        maxAdPagesPerDay: 1
      }
    });

    const run1 = collector.startCollect({ searchUrls: [s1] });
    const done1 = await waitForJobTerminal(collector, run1.jobId);
    expect(done1.searchPagesVisited).toBe(2);
    expect(done1.adPagesVisited).toBe(1);
    expect(done1.cappedBy).toBe('run_search_cap');

    // Second run same day hits daily quota immediately (429)
    expect(() => collector.startCollect({ searchUrls: [s1] })).toThrow(/מכסת עמודי החיפוש היומית/);

    // Next day resets daily quota cleanly
    fakeNowMs = Date.parse('2026-12-02T09:00:00.000Z');
    expect(collector.getDailyQuota().searchPagesVisited).toBe(0);
    const run2 = collector.startCollect({ searchUrls: [s1] });
    const done2 = await waitForJobTerminal(collector, run2.jobId);
    expect(done2.status).toBe('completed');

    await collector.close();
    db.close();
  });

  it('Filters listings by neighbourhoodFilter and learns Yad2 neighbourhood IDs', async () => {
    const dir = makeTempDir();
    const db = createAppDb({ dbPath: path.join(dir, 'nb.db') });
    const s1 = 'https://www.yad2.co.il/realestate/forsale?multiCity=8600&multiNeighborhood=1477';
    const mk = (token, nb, id) => ({
      token,
      price: 2000000,
      address: {
        city: { id: 8600, text: 'רמת גן' },
        neighborhood: { id, text: nb },
        street: { text: 'ארלוזורוב' },
        house: { number: 8 }
      },
      additionalDetails: { roomsCount: 3, squareMeter: 67 }
    });
    const harness = createMockPlaywrightHarness(() => ({
      status: 200,
      snapshot: makeSearchNextSnap([mk('nb_a', 'מרכז העיר א', 1477), mk('nb_b', 'הגפן', 999)], 1, 2)
    }));
    const collector = createYad2Collector({
      db,
      rootDir: dir,
      settleTimeoutMs: 0,
      sleepImpl: async () => {},
      launchBrowserSessionImpl: harness.launchBrowserSessionImpl,
      captureDomSnapshotImpl: harness.captureDomSnapshotImpl,
      notifyHumanImpl: () => {}
    });
    collector.saveConfig({ config: { includePass2: false, headless: false } });
    const started = collector.startCollect({
      searchTargets: [{ url: s1, neighbourhoodFilter: ['מרכז העיר א'] }]
    });
    const done = await waitForJobTerminal(collector, started.jobId);
    expect(done.status).toBe('completed');
    const stored = db.getListings();
    expect(stored).toHaveLength(1);
    expect(stored[0].sourceId).toBe('nb_a');
    const catalog = collector.getNeighbourhoodCatalog();
    expect(catalog['8600']['הגפן']).toBe(999);
    expect(catalog['8600']['מרכז העיר א']).toBe(1477);
    await collector.close();
    db.close();
  });

  it('Does not crash when goto is interrupted by a challenge redirect; pauses for human instead', async () => {
    const dir = makeTempDir();
    const db = createAppDb({ dbPath: path.join(dir, 'interrupt.db') });
    const s1 = 'https://www.yad2.co.il/realestate/forsale?multiCity=8600';
    const perfdrive = 'https://validate.perfdrive.com/abc/?ssa=1';

    const harness = createMockPlaywrightHarness(() => ({
      status: 200,
      snapshot: {
        nextDataText: null,
        title: 'ShieldSquare Captcha',
        bodyText: 'Verify you are human',
        feedCards: [],
        itemAnchors: [],
        hasChallengeWidget: false,
        hasLoginForm: false
      }
    }));
    const origGoto = harness.page.goto.bind(harness.page);
    harness.page.goto = async (targetUrl) => {
      await origGoto(perfdrive);
      throw new Error(`page.goto: Navigation to "${targetUrl}" is interrupted by another navigation to "${perfdrive}"`);
    };

    const collector = createYad2Collector({
      db,
      rootDir: dir,
      settleTimeoutMs: 0,
      sleepImpl: async () => {},
      launchBrowserSessionImpl: harness.launchBrowserSessionImpl,
      captureDomSnapshotImpl: harness.captureDomSnapshotImpl,
      notifyHumanImpl: () => {}
    });
    collector.saveConfig({ config: { includePass2: false, headless: false } });

    const started = collector.startCollect({ searchUrls: [s1] });
    const paused = await waitForJobStatus(collector, started.jobId, 'paused_human');
    expect(paused.pauseInfo.code).toBe('captcha_or_challenge');

    collector.cancelJob(started.jobId);
    await waitForJobTerminal(collector, started.jobId);
    await collector.close();
    db.close();
  });

  it('Pauses on 403/429/CAPTCHA/empty without auto-retry, brings window to front, stays paused on failed revalidate, and resumes on manual solve', async () => {
    const dir = makeTempDir();
    const db = createAppDb({ dbPath: path.join(dir, 'gate.db') });
    const s1 = 'https://www.yad2.co.il/realestate/forsale?multiCity=8600';

    let phaseState = 'blocked_403';
    const harness = createMockPlaywrightHarness(() => {
      if (phaseState === 'blocked_403') {
        return {
          status: 403,
          snapshot: {
            nextDataText: null,
            title: 'ShieldSquare Captcha',
            bodyText: 'Verify you are human',
            hasChallengeWidget: true,
            hasLoginForm: false
          }
        };
      }
      if (phaseState === 'still_empty') {
        return {
          status: 200,
          snapshot: {
            nextDataText: null,
            title: 'יד2',
            bodyText: '',
            feedCards: [],
            itemAnchors: [],
            hasChallengeWidget: false,
            hasLoginForm: false
          }
        };
      }
      return {
        status: 200,
        snapshot: makeSearchNextSnap([
          { token: 'after_fix_1', price: 2080000, address: { city: { text: 'רמת גן' }, street: { text: 'ארלוזורוב' }, house: { number: 8 } }, additionalDetails: { roomsCount: 3, squareMeter: 67 } }
        ], 1, 1)
      };
    });

    const notifications = [];
    const collector = createYad2Collector({
      db,
      rootDir: dir,
      settleTimeoutMs: 0,
      sleepImpl: async () => {},
      launchBrowserSessionImpl: harness.launchBrowserSessionImpl,
      captureDomSnapshotImpl: harness.captureDomSnapshotImpl,
      notifyHumanImpl: (info) => notifications.push(info)
    });
    collector.saveConfig({ config: { includePass2: false, headless: false } });

    const started = collector.startCollect({ searchUrls: [s1] });
    const paused = await waitForJobStatus(collector, started.jobId, 'paused_human');

    expect(paused.pauseInfo.code).toBe('http_blocked');
    expect(paused.pauseInfo.httpStatus).toBe(403);
    expect(harness.bringToFrontCalls).toHaveLength(1);
    expect(notifications).toHaveLength(1);
    expect(harness.visits).toHaveLength(1); // Zero automatic retries!

    // User solved 403 -> browser received 200 document response, EXCEPT page is still empty structure
    phaseState = 'still_empty';
    await harness.page.emitMockResponse({ status: 200, resourceType: 'document', contentType: 'text/html' });
    collector.confirmHuman(started.jobId, { action: 'revalidate' });
    await new Promise((r) => setTimeout(r, 60));

    // Must STILL be paused_human and STILL zero extra goto() retries!
    const stillPaused = collector.getJob(started.jobId);
    expect(stillPaused.status).toBe('paused_human');
    expect(stillPaused.pauseInfo.code).toBe('empty_or_unexpected_structure');
    expect(harness.visits).toHaveLength(1);
    expect(harness.bringToFrontCalls.length).toBeGreaterThanOrEqual(2);

    // Now page is properly loaded -> manual revalidate succeeds and saves listing
    phaseState = 'solved_ok';
    collector.confirmHuman(started.jobId, { action: 'revalidate' });
    const finished = await waitForJobTerminal(collector, started.jobId);
    expect(finished.status).toBe('completed');
    expect(db.getListings()).toHaveLength(1);
    expect(db.getListings()[0].sourceId).toBe('after_fix_1');

    await collector.close();
    db.close();
  });

  it('HTTP /api/yad2/* endpoints enforce domain validation, 409 single-run guard, SSE streaming, skip_page & cancel', async () => {
    const dir = makeTempDir();
    const distDir = path.join(dir, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<html></html>', 'utf8');

    const db = createAppDb({ dbPath: path.join(dir, 'http.db') });
    const logger = createServerLogger({ logFile: path.join(dir, 'http.jsonl') });
    const s1 = 'https://www.yad2.co.il/realestate/forsale?multiCity=8600';

    const harness = createMockPlaywrightHarness({
      [s1]: {
        status: 429,
        snapshot: { nextDataText: null, title: '429 Too Many Requests', bodyText: 'Rate limit', hasChallengeWidget: false, hasLoginForm: false }
      }
    });

    const collector = createYad2Collector({
      db,
      logger,
      rootDir: dir,
      settleTimeoutMs: 0,
      sleepImpl: async () => {},
      launchBrowserSessionImpl: harness.launchBrowserSessionImpl,
      captureDomSnapshotImpl: harness.captureDomSnapshotImpl,
      notifyHumanImpl: () => {}
    });

    const srv = createAppServer({
      rootDir: dir,
      distDir,
      db,
      logger,
      yad2Collector: collector,
      port: 0,
      skipBuildCheck: true
    });
    const info = await srv.start();

    try {
      const base = `http://127.0.0.1:${info.port}`;

      // 1. Rejects non-yad2.co.il search URL with 400
      const badCfg = await fetch(`${base}/api/yad2/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ savedSearches: [{ label: 'Bad', url: 'https://evil.example/yad2' }] })
      });
      expect(badCfg.status).toBe(400);

      // 2. Accepts valid yad2.co.il search URL & config
      const okCfg = await fetch(`${base}/api/yad2/config`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          config: { minDelayMs: 8000, maxDelayMs: 20000, includePass2: true },
          savedSearches: [{ id: 's_rg', label: 'רמת גן', url: s1, enabled: true }]
        })
      });
      expect(okCfg.status).toBe(200);

      // 3. Bootstrap includes yad2Collector status
      const bootRes = await fetch(`${base}/api/bootstrap`);
      const boot = await bootRes.json();
      expect(boot.yad2Collector.savedSearches).toHaveLength(1);

      // 4. Start collect -> 202, concurrent collect -> 409
      const startRes = await fetch(`${base}/api/yad2/collect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      expect(startRes.status).toBe(202);
      const { jobId, streamUrl } = await startRes.json();

      const dupRes = await fetch(`${base}/api/yad2/collect`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      expect(dupRes.status).toBe(409);

      // Wait for 429 pause, test viewport stream/input/reload endpoints, then skip_page via POST /confirm -> job completes cleanly and SSE closes
      await waitForJobStatus(collector, jobId, 'paused_human');

      const badVpInput = await fetch(`${base}/api/yad2/jobs/nonexistent_job/viewport/input`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ events: [{ type: 'move', x: 10, y: 10 }] })
      });
      expect(badVpInput.status).toBe(404);

      const badVpStream = await fetch(`${base}/api/yad2/jobs/nonexistent_job/viewport/stream`);
      expect(badVpStream.status).toBe(404);

      const vpSsePromise = fetch(`${base}/api/yad2/jobs/${encodeURIComponent(jobId)}/viewport/stream`).then((r) => r.text());
      await new Promise((r) => setTimeout(r, 30));

      // Verify full-stack server WebSocket upgrade for binary viewport stream + input
      const wsBase = base.replace(/^http/, 'ws');
      const wsEvents = [];
      const wsBinaryFrames = [];
      const wsClient = new WebSocket(`${wsBase}/api/yad2/jobs/${encodeURIComponent(jobId)}/viewport/ws`);
      wsClient.binaryType = 'arraybuffer';
      wsClient.addEventListener('message', (ev) => {
        if (typeof ev.data === 'string') {
          wsEvents.push(JSON.parse(ev.data));
        } else if (ev.data instanceof ArrayBuffer) {
          wsBinaryFrames.push(ev.data.byteLength);
          wsClient.send(JSON.stringify({ type: 'ack', frameId: 1 }));
        }
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(wsEvents.some((e) => e.type === 'meta' && e.transport === 'ws')).toBe(true);
      expect(wsBinaryFrames.length).toBeGreaterThanOrEqual(1);
      wsClient.send(JSON.stringify({ type: 'input', events: [{ type: 'move', x: 30, y: 40 }] }));
      await new Promise((r) => setTimeout(r, 30));

      const vpInputRes = await fetch(`${base}/api/yad2/jobs/${encodeURIComponent(jobId)}/viewport/input`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ events: [{ type: 'down', x: 50, y: 80 }] })
      });
      expect(vpInputRes.status).toBe(200);
      const vpInputJson = await vpInputRes.json();
      expect(vpInputJson.ok).toBe(true);
      expect(vpInputJson.dispatched).toBe(1);

      const vpReloadRes = await fetch(`${base}/api/yad2/jobs/${encodeURIComponent(jobId)}/viewport/reload`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      expect(vpReloadRes.status).toBe(200);
      expect(harness.reloadCalls).toHaveLength(1);

      const sseFetchPromise = fetch(`${base}${streamUrl}`).then((r) => r.text());
      const skipRes = await fetch(`${base}/api/yad2/jobs/${encodeURIComponent(jobId)}/confirm`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action: 'skip_page' })
      });
      expect(skipRes.status).toBe(200);

      const sseBody = await sseFetchPromise;
      expect(sseBody).toContain('event: paused');
      expect(sseBody).toContain('event: resumed');
      expect(sseBody).toContain('event: completed');

      const vpSseBody = await vpSsePromise;
      expect(vpSseBody).toContain('event: meta');
      expect(vpSseBody).toContain('event: frame');
      expect(vpSseBody).toContain('event: closed');
      expect(wsEvents.some((e) => e.type === 'closed')).toBe(true);
      wsClient.close();

      // Viewport input rejected with 409 once no longer paused_human
      const postCompleteVpInput = await fetch(`${base}/api/yad2/jobs/${encodeURIComponent(jobId)}/viewport/input`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ events: [{ type: 'move', x: 10, y: 10 }] })
      });
      expect(postCompleteVpInput.status).toBe(409);
    } finally {
      await srv.close();
      db.close();
    }
  });

  it('Defaults to headless=true with in-app viewport on human gate (no auto Chrome popup), supports explicit open_local_chrome escape, and stops Pass 1 at thresholdPrice', async () => {
    const dir = makeTempDir();
    const db = createAppDb({ dbPath: path.join(dir, 'headless-thresh.db') });
    const logger = createServerLogger({ logFile: path.join(dir, 'headless-thresh.jsonl') });
    const s1 = 'https://www.yad2.co.il/realestate/forsale?multiCity=8600&sort=price-asc';
    const s1p2 = 'https://www.yad2.co.il/realestate/forsale?multiCity=8600&sort=price-asc&page=2';

    expect(DEFAULT_COLLECTOR_CONFIG.headless).toBe(true);
    expect(DEFAULT_COLLECTOR_CONFIG.stopAtThresholdPrice).toBe(false);

    // 1. Headless -> 403 block keeps same headless Chrome session (no auto relaunch), starts in-app viewport, allows input, supports explicit open_local_chrome, and completes
    let gateCleared = false;
    const gateHarness = createMockPlaywrightHarness(() => {
      if (!gateCleared) {
        return {
          status: 403,
          snapshot: {
            nextDataText: null,
            title: 'ShieldSquare Captcha',
            bodyText: 'Verify you are human',
            hasChallengeWidget: true,
            hasLoginForm: false
          }
        };
      }
      return {
        status: 200,
        snapshot: makeSearchNextSnap([
          { token: 'after_vis_1', price: 2050000, address: { city: { text: 'רמת גן' }, street: { text: 'ביאליק' }, house: { number: 12 } }, additionalDetails: { roomsCount: 3, squareMeter: 68 } }
        ], 1, 1)
      };
    });

    const gateCollector = createYad2Collector({
      db,
      logger,
      rootDir: dir,
      settleTimeoutMs: 0,
      sleepImpl: async () => {},
      launchBrowserSessionImpl: gateHarness.launchBrowserSessionImpl,
      captureDomSnapshotImpl: gateHarness.captureDomSnapshotImpl,
      canLaunchLocalVisibleImpl: () => true,
      notifyHumanImpl: () => {}
    });
    gateCollector.saveConfig({ config: { includePass2: false } });
    expect(gateCollector.getStatus().mode).toBe('playwright-headless-chrome');

    const gateJob = gateCollector.startCollect({ searchUrls: [s1] });
    const pausedGate = await waitForJobStatus(gateCollector, gateJob.jobId, 'paused_human');

    expect(gateHarness.launchCalls).toEqual([{ headless: true }]);
    expect(gateHarness.isContextClosed()).toBe(false);
    expect(gateHarness.screencastCalls.start).toBe(1);
    expect(pausedGate.pauseInfo.viewportMode).toBe('in_app');
    expect(pausedGate.pauseInfo.canEscalateLocalChrome).toBe(true);
    expect(pausedGate.pauseInfo.viewportStreamUrl).toContain('/viewport/stream');

    const inRes = await gateCollector.sendHumanViewportInput(gateJob.jobId, { type: 'down', x: 120, y: 140 });
    expect(inRes).toEqual({ ok: true, dispatched: 1 });
    expect(gateHarness.mouseCalls.some((c) => c.op === 'down')).toBe(true);

    // Explicit manual escape to local visible Chrome window
    gateCollector.confirmHuman(gateJob.jobId, { action: 'open_local_chrome' });
    await new Promise((r) => setTimeout(r, 40));
    expect(gateHarness.launchCalls).toEqual([{ headless: true }, { headless: false }]);
    expect(gateHarness.isContextClosed()).toBe(true);
    expect(gateHarness.screencastCalls.stop).toBe(1);
    expect(gateCollector.getJob(gateJob.jobId).pauseInfo.viewportMode).toBe('local_window');

    gateCleared = true;
    await gateHarness.page.emitMockResponse({ status: 200, resourceType: 'document', contentType: 'text/html' });
    gateCollector.confirmHuman(gateJob.jobId, { action: 'revalidate' });
    const gateDone = await waitForJobTerminal(gateCollector, gateJob.jobId);
    expect(gateDone.status).toBe('completed');

    await expect(
      gateCollector.sendHumanViewportInput(gateJob.jobId, { type: 'move', x: 10, y: 10 })
    ).rejects.toMatchObject({ statusCode: 409 });
    await gateCollector.close();

    // 2. Price threshold auto-stop: 4-page search stops after Page 2 when tail price reaches 2,690,000, ignoring Page 1 promoted 3.4M card
    const db2 = createAppDb({ dbPath: path.join(dir, 'threshold.db') });
    const threshHarness = createMockPlaywrightHarness((url) => {
      if (url === s1) {
        return {
          status: 200,
          snapshot: makeSearchNextSnap([
            { token: 'promo_expensive', price: 3400000, address: { city: { text: 'רמת גן' }, street: { text: 'הרצל' }, house: { number: 1 } }, additionalDetails: { roomsCount: 4, squareMeter: 95 } },
            { token: 'cheap_1', price: 1950000, address: { city: { text: 'רמת גן' }, street: { text: 'הרואה' }, house: { number: 2 } }, additionalDetails: { roomsCount: 3, squareMeter: 66 } },
            { token: 'cheap_2', price: 2100000, address: { city: { text: 'רמת גן' }, street: { text: 'הרואה' }, house: { number: 4 } }, additionalDetails: { roomsCount: 3, squareMeter: 68 } },
            { token: 'cheap_3', price: 2200000, address: { city: { text: 'רמת גן' }, street: { text: 'הרואה' }, house: { number: 6 } }, additionalDetails: { roomsCount: 3, squareMeter: 69 } }
          ], 4, 16)
        };
      }
      if (url === s1p2) {
        return {
          status: 200,
          snapshot: makeSearchNextSnap([
            { token: 'mid_ok', price: 2550000, address: { city: { text: 'רמת גן' }, street: { text: 'ארלוזורוב' }, house: { number: 3 } }, additionalDetails: { roomsCount: 3, squareMeter: 70 } },
            { token: 'above_thresh', price: 2750000, address: { city: { text: 'רמת גן' }, street: { text: 'ארלוזורוב' }, house: { number: 9 } }, additionalDetails: { roomsCount: 3.5, squareMeter: 74 } }
          ], 4, 16)
        };
      }
      if (/\/item\/(cheap_1|cheap_2|cheap_3|mid_ok)/.test(url)) {
        const token = url.split('/item/')[1];
        return {
          status: 200,
          snapshot: makeDetailSnap({
            token,
            price: 2100000,
            street: 'הרואה',
            houseNumber: '4',
            description: 'דירה מתחת למחיר הסף.'
          })
        };
      }
      return {
        status: 200,
        snapshot: makeSearchNextSnap([
          { token: 'never_visited', price: 3200000, address: { city: { text: 'רמת גן' }, street: { text: 'ביאליק' }, house: { number: 99 } }, additionalDetails: { roomsCount: 4, squareMeter: 90 } }
        ], 4, 16)
      };
    });

    const threshCollector = createYad2Collector({
      db: db2,
      logger,
      rootDir: dir,
      settleTimeoutMs: 0,
      sleepImpl: async () => {},
      launchBrowserSessionImpl: threshHarness.launchBrowserSessionImpl,
      captureDomSnapshotImpl: threshHarness.captureDomSnapshotImpl,
      notifyHumanImpl: () => {}
    });

    const tJob = threshCollector.startCollect({
      searchUrls: [s1],
      config: { stopAtThresholdPrice: true, thresholdPrice: 2690000, maxSearchPagesPerRun: 30, includePass2: true }
    });
    const tDone = await waitForJobTerminal(threshCollector, tJob.jobId);

    expect(tDone.status).toBe('completed');
    expect(tDone.stoppedReason).toBe('price_threshold');
    expect(tDone.cappedBy).toBeNull();
    expect(tDone.searchPagesVisited).toBe(2); // Stopped cleanly after page 2 without visiting pages 3 or 4!
    expect(tDone.adPagesVisited).toBe(4); // ONLY <= 2.69M ads (cheap_1..3 + mid_ok), skipping promo_expensive & above_thresh!
    expect(threshHarness.visits.some((u) => u.includes('page=3') || u.includes('page=4'))).toBe(false);
    expect(threshHarness.visits).not.toContain('https://www.yad2.co.il/realestate/item/promo_expensive');
    expect(threshHarness.visits).not.toContain('https://www.yad2.co.il/realestate/item/above_thresh');

    await threshCollector.close();
    db2.close();
    db.close();
  });

  it('Phase 0 JIT sweeps full city once, runs one-time LLM alias reconciliation, persists config/yad2-locations.json, and skips Phase 0 on subsequent runs', async () => {
    const dir = makeTempDir();
    const db = createAppDb({ dbPath: path.join(dir, 'phase0.db') });
    let autocompleteCalls = 0;
    let llmCalls = 0;

    const harness = createMockPlaywrightHarness((url) => {
      if (url.includes('multiNeighborhood=501')) {
        return {
          status: 200,
          snapshot: makeSearchNextSnap([
            {
              token: 'givatayim_hit_1',
              price: 2300000,
              address: { city: { id: 6300, text: 'גבעתיים' }, neighborhood: { id: 501, text: 'שכונת בורוכוב מרכז' }, street: { text: 'בורוכוב' }, house: { number: 12 } },
              additionalDetails: { roomsCount: 3, squareMeter: 68 }
            }
          ], 1, 1)
        };
      }
      return {
        status: 200,
        snapshot: makeSearchNextSnap([], 1, 0)
      };
    });

    const collector = createYad2Collector({
      db,
      rootDir: dir,
      settleTimeoutMs: 0,
      sleepImpl: async () => {},
      autoGitCommit: false,
      launchBrowserSessionImpl: harness.launchBrowserSessionImpl,
      captureDomSnapshotImpl: harness.captureDomSnapshotImpl,
      notifyHumanImpl: () => {},
      getOverAreasImpl: async () => ({
        settlement_code: 6300,
        neighbourhoods: [{ name: 'בורוכוב' }, { name: 'גבעת רמבם' }]
      }),
      resolveAutocompleteImpl: async () => {
        autocompleteCalls++;
        return {
          payloads: [{
            data: {
              cities: [{
                cityId: 6300,
                cityText: 'גבעתיים',
                areaSlug: 'tel-aviv-area',
                hoods: [
                  { hoodId: 501, hoodText: 'שכונת בורוכוב מרכז' },
                  { hoodId: 502, hoodText: 'גבעת רמבם' }
                ]
              }]
            }
          }]
        };
      },
      reconcileAliasesImpl: async ({ overNames, yad2Entries }) => {
        llmCalls++;
        expect(overNames).toContain('בורוכוב');
        expect(yad2Entries.map((e) => e.yad2Id)).toEqual([501, 502]);
        return {
          ok: true,
          matches: [{ overName: 'בורוכוב', yad2Id: 501, confidence: 0.93, reason: 'same neighborhood' }]
        };
      }
    });
    collector.saveConfig({ config: { includePass2: false, headless: false } });

    // 1st run: unresolved 'בורוכוב' triggers Phase 0 JIT full-city sweep + LLM alias reconciliation
    const run1 = collector.startCollect({
      searchTargets: [{
        url: 'https://www.yad2.co.il/realestate/forsale?property=1&multiCity=6300&priceOnly=1&sort=price-asc',
        neighbourhoodFilter: ['בורוכוב'],
        cityCode: 6300,
        cityName: 'גבעתיים'
      }]
    });
    const done1 = await waitForJobTerminal(collector, run1.jobId);
    expect(done1.status).toBe('completed');
    expect(autocompleteCalls).toBe(1);
    expect(llmCalls).toBe(1);
    expect(harness.visits.some((u) => u.includes('multiNeighborhood=501') && u.includes('/tel-aviv-area'))).toBe(true);
    expect(db.getListings().map((l) => l.sourceId)).toEqual(['givatayim_hit_1']);

    const cfgFile = JSON.parse(fs.readFileSync(path.join(dir, 'config/yad2-locations.json'), 'utf8'));
    expect(cfgFile.cities['6300'].pathSlug).toBe('tel-aviv-area');
    expect(cfgFile.cities['6300'].syncedAt).toBeTruthy();
    expect(cfgFile.cities['6300'].neighborhoods['501'].aliases).toContain('בורוכוב');
    expect(cfgFile.cities['6300'].neighborhoods['502'].name).toBe('גבעת רמבם');

    // 2nd run: 'בורוכוב' is now resolved from config/yad2-locations.json -> Phase 0 completely skipped!
    const visitsBefore = harness.visits.length;
    const run2 = collector.startCollect({
      searchTargets: [{
        url: 'https://www.yad2.co.il/realestate/forsale?property=1&multiCity=6300&priceOnly=1&sort=price-asc',
        neighbourhoodFilter: ['בורוכוב'],
        cityCode: 6300,
        cityName: 'גבעתיים'
      }]
    });
    const done2 = await waitForJobTerminal(collector, run2.jobId);
    expect(done2.status).toBe('completed');
    expect(autocompleteCalls).toBe(1);
    expect(llmCalls).toBe(1);
    const run2Visits = harness.visits.slice(visitsBefore);
    expect(run2Visits).toHaveLength(1);
    expect(run2Visits[0]).toContain('multiNeighborhood=501');

    // Explicit sync job: startLocationSync refreshes city without visiting Pass 1/Pass 2
    const syncRes = collector.startLocationSync({ city: 'גבעתיים', cityCode: 6300, forceRefresh: true });
    expect(syncRes.jobType).toBe('sync_locations');
    const syncDone = await waitForJobTerminal(collector, syncRes.jobId);
    expect(syncDone.status).toBe('completed');
    expect(autocompleteCalls).toBe(2);

    await collector.close();
    db.close();
  });

  it('Persists confirmed unmappedOverNames from v2 payloads, filters cross-city noise, short-circuits redundant syncs & Phase 0, and avoids sealing on rate limit', async () => {
    const dir = makeTempDir();
    const db = createAppDb({ dbPath: path.join(dir, 'sync_unmapped.db') });
    let autocompleteCalls = 0;
    let llmCalls = 0;
    let simulateRateLimit = false;

    const harness = createMockPlaywrightHarness((url) => {
      if (url.includes('multiCity=8600')) {
        return {
          status: 200,
          snapshot: makeSearchNextSnap([
            {
              token: 'rg_1',
              price: 2200000,
              address: { city: { id: 8600, text: 'רמת גן' }, neighborhood: { id: 1477, text: 'מרכז העיר א' }, street: { text: 'ביאליק' }, house: { number: 5 } },
              additionalDetails: { roomsCount: 3, squareMeter: 70 }
            },
            // Cross-city promoted listing that must NOT leak into Ramat Gan's catalog
            {
              token: 'tlv_promo_1',
              price: 3500000,
              address: { city: { id: 5000, text: 'תל אביב יפו' }, neighborhood: { id: 1518, text: 'בבלי' }, street: { text: 'הרצוג' }, house: { number: 1 } },
              additionalDetails: { roomsCount: 3, squareMeter: 75 }
            }
          ], 1, 1)
        };
      }
      return { status: 200, snapshot: makeSearchNextSnap([], 1, 0) };
    });

    const collector = createYad2Collector({
      db,
      rootDir: dir,
      settleTimeoutMs: 0,
      sleepImpl: async () => {},
      autoGitCommit: false,
      launchBrowserSessionImpl: harness.launchBrowserSessionImpl,
      captureDomSnapshotImpl: harness.captureDomSnapshotImpl,
      notifyHumanImpl: () => {},
      getOverAreasImpl: async () => ({
        settlement_code: 8600,
        neighbourhoods: [{ name: 'הגפן' }, { name: 'איצטדיון' }]
      }),
      resolveAutocompleteImpl: async () => {
        autocompleteCalls++;
        if (simulateRateLimit) {
          return { payloads: [], rateLimited: true, stats: { queriesAttempted: 1, jsonResponses: 0, nonJsonResponses: 1, errorCount: 0 } };
        }
        return {
          payloads: [{
            hoods: [
              { fullTitleText: 'שכונת גפן, רמת גן', cityId: '8600', hoodId: '235' }
            ],
            streets: [
              { fullTitleText: 'הגפן, רמת גן', cityId: '8600', streetId: '0305' }
            ]
          }],
          rateLimited: false,
          stats: { queriesAttempted: 2, jsonResponses: 1, nonJsonResponses: 0, errorCount: 0 }
        };
      },
      reconcileAliasesImpl: async ({ overNames }) => {
        llmCalls++;
        expect(overNames).toContain('הגפן');
        expect(overNames).toContain('איצטדיון');
        return {
          ok: true,
          matches: [{ overName: 'הגפן', yad2Id: 235, confidence: 0.96, reason: 'prefix match' }],
          rejectedCount: 1
        };
      }
    });
    collector.saveConfig({ config: { includePass2: false, headless: true } });

    // 1. Rate-limited run MUST NOT seal unmappedOverNames or block subsequent sync
    simulateRateLimit = true;
    const rateLimitedStart = collector.startLocationSync({ city: 'רמת גן', cityCode: 8600, forceRefresh: false });
    const rateLimitedDone = await waitForJobTerminal(collector, rateLimitedStart.jobId);
    expect(rateLimitedDone.status).toBe('completed');
    const afterRlCfg = JSON.parse(fs.readFileSync(path.join(dir, 'config/yad2-locations.json'), 'utf8'));
    expect(afterRlCfg.cities['5000']).toBeUndefined();
    expect(afterRlCfg.cities['8600'].unmappedOverNames || []).toEqual([]);
    const launchesAfterRl = harness.launchCalls.length;

    // 2. Clean run extracts v2 fullTitleText ('שכונת גפן' -> 235), maps alias 'הגפן', and records 'איצטדיון' in unmappedOverNames
    simulateRateLimit = false;
    const syncStart = collector.startLocationSync({ city: 'רמת גן', cityCode: 8600, forceRefresh: false });
    const syncDone = await waitForJobTerminal(collector, syncStart.jobId);
    expect(syncDone.status).toBe('completed');
    expect(syncDone.syncSummary?.alreadySynced).toBe(false);
    expect(syncDone.syncSummary?.unmappedOverNames).toEqual(['איצטדיון']);
    expect(syncDone.syncSummary?.syncStatus).toMatchObject({
      synced: true,
      mappedCount: 1,
      unmappedCount: 1,
      pendingCount: 0,
      allResolvedOrChecked: true
    });
    expect(harness.launchCalls.length).toBe(launchesAfterRl + 1);

    const savedCfg = JSON.parse(fs.readFileSync(path.join(dir, 'config/yad2-locations.json'), 'utf8'));
    expect(savedCfg.cities['5000']).toBeUndefined();
    expect(savedCfg.cities['8600'].neighborhoods['235'].name).toBe('שכונת גפן');
    expect(savedCfg.cities['8600'].neighborhoods['235'].aliases).toContain('הגפן');
    expect(savedCfg.cities['8600'].unmappedOverNames).toEqual(['איצטדיון']);

    // 3. Subsequent non-forced sync short-circuits with ZERO browser launches / autocomplete / LLM calls
    const launchesBeforeShortCircuit = harness.launchCalls.length;
    const autoBeforeShortCircuit = autocompleteCalls;
    const llmBeforeShortCircuit = llmCalls;
    const shortStart = collector.startLocationSync({ city: 'רמת גן', cityCode: 8600, forceRefresh: false });
    const shortDone = await waitForJobTerminal(collector, shortStart.jobId);
    expect(shortDone.status).toBe('completed');
    expect(shortDone.syncSummary?.alreadySynced).toBe(true);
    expect(harness.launchCalls.length).toBe(launchesBeforeShortCircuit);
    expect(autocompleteCalls).toBe(autoBeforeShortCircuit);
    expect(llmCalls).toBe(llmBeforeShortCircuit);

    // 4. Subsequent scan targeting confirmed-unmapped 'איצטדיון' skips Phase 0 resolution
    const visitsBeforeCollect = harness.visits.length;
    const colStart = collector.startCollect({
      searchTargets: [{
        url: 'https://www.yad2.co.il/realestate/forsale/tel-aviv-area?property=1&multiCity=8600&priceOnly=1&sort=price-asc',
        neighbourhoodFilter: ['איצטדיון'],
        cityCode: 8600,
        cityName: 'רמת גן'
      }]
    });
    const colDone = await waitForJobTerminal(collector, colStart.jobId);
    expect(colDone.status).toBe('completed');
    expect(autocompleteCalls).toBe(autoBeforeShortCircuit);
    expect(llmCalls).toBe(llmBeforeShortCircuit);
    expect(harness.visits.slice(visitsBeforeCollect)).toHaveLength(1);

    // 5. Explicit forceRefresh: true STILL launches Chrome and runs autocomplete even when allResolvedOrChecked is true
    const forceStart = collector.startLocationSync({ city: 'רמת גן', cityCode: 8600, forceRefresh: true });
    const forceDone = await waitForJobTerminal(collector, forceStart.jobId);
    expect(forceDone.status).toBe('completed');
    expect(forceDone.syncSummary?.alreadySynced).toBe(false);
    expect(autocompleteCalls).toBe(autoBeforeShortCircuit + 1);

    await collector.close();
    db.close();
  });

  it('Guards Pass 1 by multiNeighborhood ID + expanded aliases (blocking OR-union leakage from DB & Pass 2) and preserves saved search cityCode', async () => {
    const savedPreserved = sanitizeSavedSearches([
      {
        id: 's_1477',
        label: 'רמת גן · מרכז העיר א',
        url: 'https://www.yad2.co.il/realestate/forsale/tel-aviv-area?property=1&multiNeighborhood=1477&priceOnly=1&sort=price-asc',
        cityCode: 8600,
        cityName: 'רמת גן',
        neighbourhoodFilter: []
      }
    ]);
    expect(savedPreserved[0]).toMatchObject({ cityCode: 8600, cityName: 'רמת גן' });

    const dir = makeTempDir();
    fs.mkdirSync(path.join(dir, 'config'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'config/yad2-locations.json'), JSON.stringify({
      schemaVersion: 1,
      cities: {
        '8600': {
          name: 'רמת גן',
          pathSlug: 'tel-aviv-area',
          syncedAt: '2026-12-08T00:00:00.000Z',
          neighborhoods: {
            '1477': {
              name: 'שכונת חשמונאים, מרכז העיר א',
              aliases: ['מרכז העיר א'],
              source: 'autocomplete',
              verifiedAt: '2026-12-08T00:00:00.000Z'
            },
            '237': {
              name: 'נגבה',
              aliases: [],
              source: 'autocomplete',
              verifiedAt: '2026-12-08T00:00:00.000Z'
            }
          }
        }
      }
    }, null, 2));

    const db = createAppDb({ dbPath: path.join(dir, 'guard_nb.db') });
    const harness = createMockPlaywrightHarness((url) => {
      if (url.includes('/realestate/forsale')) {
        return {
          status: 200,
          snapshot: {
            nextDataText: JSON.stringify({
              props: {
                pageProps: {
                  dehydratedState: {
                    queries: [{
                      state: {
                        data: {
                          feed: {
                            private: [
                              // Matching by ID 1477 -> MUST KEEP
                              {
                                token: 'keep_id_1477',
                                price: 2100000,
                                address: { city: { id: 8600, text: 'רמת גן' }, neighborhood: { id: 1477, text: 'שכונת חשמונאים, מרכז העיר א' }, street: { text: 'ביאליק' }, house: { number: 12 } },
                                additionalDetails: { roomsCount: 3, squareMeter: 70 }
                              },
                              // Matching via alias text without numeric ID -> MUST KEEP
                              {
                                token: 'keep_alias_dom',
                                price: 2150000,
                                address: { city: { id: 8600, text: 'רמת גן' }, neighborhood: { text: 'שכונת חשמונאים' }, street: { text: 'הרוא"ה' }, house: { number: 3 } },
                                additionalDetails: { roomsCount: 3, squareMeter: 68 }
                              },
                              // Out-of-neighborhood leak (id 237 / נגבה) from an OR-union URL -> MUST DROP from DB & Pass 2
                              {
                                token: 'drop_negba_237',
                                price: 1950000,
                                address: { city: { id: 8600, text: 'רמת גן' }, neighborhood: { id: 237, text: 'נגבה' }, street: { text: 'נגבה' }, house: { number: 5 } },
                                additionalDetails: { roomsCount: 3, squareMeter: 66 }
                              }
                            ]
                          },
                          pagination: { currentPage: 1, totalPages: 1, totalResults: 3 }
                        }
                      }
                    }]
                  }
                }
              }
            }),
            title: 'יד2 דירות למכירה',
            bodyText: '',
            feedCards: [],
            itemAnchors: [],
            paginationItems: [],
            hasChallengeWidget: false,
            hasLoginForm: false
          }
        };
      }
      // Pass 2 detail pages
      return {
        status: 200,
        snapshot: {
          nextDataText: JSON.stringify({ props: { pageProps: { dehydratedState: { queries: [] } } } }),
          title: 'מודעה יד2',
          bodyText: 'דירה משופצת',
          descriptionTexts: { testIdDesc: 'תיאור דירה בביאליק' },
          feedCards: [],
          itemAnchors: [],
          paginationItems: [],
          hasChallengeWidget: false,
          hasLoginForm: false
        }
      };
    });

    const collector = createYad2Collector({
      db,
      rootDir: dir,
      settleTimeoutMs: 0,
      sleepImpl: async () => {},
      autoGitCommit: false,
      launchBrowserSessionImpl: harness.launchBrowserSessionImpl,
      captureDomSnapshotImpl: harness.captureDomSnapshotImpl,
      notifyHumanImpl: () => {}
    });
    collector.saveConfig({ config: { includePass2: true, headless: true } });

    // Legacy OR-union URL (multiCity=8600&multiNeighborhood=1477) with EMPTY neighbourhoodFilter must still drop נגבה!
    const startRes = collector.startCollect({
      searchTargets: [{
        url: 'https://www.yad2.co.il/realestate/forsale/tel-aviv-area?property=1&multiCity=8600&multiNeighborhood=1477&priceOnly=1&sort=price-asc',
        neighbourhoodFilter: []
      }]
    });
    const done = await waitForJobTerminal(collector, startRes.jobId);
    expect(done.status).toBe('completed');

    expect(db.getListings().map((l) => l.sourceId).sort()).toEqual(['keep_alias_dom', 'keep_id_1477']);
    expect(harness.visits.some((u) => u.includes('drop_negba_237'))).toBe(false);
    expect(harness.visits.some((u) => u.includes('keep_id_1477'))).toBe(true);

    await collector.close();
    db.close();
  });

  it('Date-sorted Pass 1: completes 8-page baseline full sweep then stops at Seen Watermark on Run 2 ignoring platinum boosted cards', async () => {
    const dir = makeTempDir();
    const db = createAppDb({ dbPath: path.join(dir, 'watermark.db') });
    let runPhase = 1;
    const baseUrl = 'https://www.yad2.co.il/realestate/forsale?multiCity=8600';

    const harness = createMockPlaywrightHarness((url) => {
      const mPage = url.match(/[?&]page=(\d+)/);
      const pNum = mPage ? Number(mPage[1]) : 1;
      const items = [
        {
          token: `wm_p${pNum}`,
          price: 2100000 + pNum * 10000,
          address: { city: { text: 'רמת גן' }, street: { text: 'ביאליק' }, house: { number: pNum } },
          additionalDetails: { roomsCount: 3, squareMeter: 70 }
        }
      ];
      if (runPhase === 2 && pNum === 1) {
        items.unshift({
          token: 'wm_brand_new_top',
          price: 2050000,
          address: { city: { text: 'רמת גן' }, street: { text: 'הרצל' }, house: { number: 3 } },
          additionalDetails: { roomsCount: 3, squareMeter: 72 }
        });
      }
      const nextDataObj = {
        props: {
          pageProps: {
            feed: {
              pagination: { totalPages: 8, totalItems: 320 },
              private: items,
              ...(runPhase === 2 && (pNum === 2 || pNum === 3)
                ? {
                    platinum: [{
                      token: `platinum_unseen_p${pNum}`,
                      price: 3500000,
                      address: { city: { text: 'רמת גן' }, street: { text: 'הרואה' }, house: { number: 99 } },
                      additionalDetails: { roomsCount: 4, squareMeter: 95 }
                    }]
                  }
                : {})
            }
          }
        }
      };
      return {
        status: 200,
        snapshot: {
          nextDataText: JSON.stringify(nextDataObj),
          title: 'דירות למכירה רמת גן | יד2',
          bodyText: 'נמצאו 320 תוצאות',
          feedCards: [],
          itemAnchors: [],
          paginationItems: [],
          hasChallengeWidget: false,
          hasLoginForm: false
        }
      };
    });

    const collector = createYad2Collector({
      db,
      rootDir: dir,
      settleTimeoutMs: 0,
      sleepImpl: async () => {},
      launchBrowserSessionImpl: harness.launchBrowserSessionImpl,
      captureDomSnapshotImpl: harness.captureDomSnapshotImpl,
      notifyHumanImpl: () => {}
    });
    collector.saveConfig({ config: { includePass2: false, watchlistRefreshEnabled: false, headless: true } });

    // Run 1: baseline sweep visits all 8 pages
    const j1 = collector.startCollect({ searchUrls: [baseUrl] });
    const d1 = await waitForJobTerminal(collector, j1.jobId);
    expect(d1.status).toBe('completed');
    expect(d1.searchPagesVisited).toBe(8);
    expect(d1.stoppedReason).toBeNull();

    // Run 2: 1 new item on Page 1, Pages 2-3 only contain known private + unseen platinum boosted -> stops at Page 3 watermark
    runPhase = 2;
    const visitsBeforeRun2 = harness.visits.length;
    const j2 = collector.startCollect({ searchUrls: [baseUrl] });
    const d2 = await waitForJobTerminal(collector, j2.jobId);
    expect(d2.status).toBe('completed');
    expect(d2.stoppedReason).toBe('seen_watermark');
    expect(d2.searchPagesVisited).toBe(3);
    const run2Visits = harness.visits.slice(visitsBeforeRun2);
    expect(run2Visits.some((u) => u.includes('page=4') || u.includes('page=8'))).toBe(false);
    expect(db.getListingById('yad2:wm_brand_new_top')).toBeTruthy();

    await collector.close();
    db.close();
  });

  it('Small-search (<= 6 pages) re-sweeps all pages to catch silent price drops and marks 2x full-sweep absences as delisted', async () => {
    const dir = makeTempDir();
    const db = createAppDb({ dbPath: path.join(dir, 'small-sweep.db') });
    let phase = 1;
    const baseUrl = 'https://www.yad2.co.il/realestate/forsale?multiCity=8600';

    const harness = createMockPlaywrightHarness((url) => {
      const mPage = url.match(/[?&]page=(\d+)/);
      const pNum = mPage ? Number(mPage[1]) : 1;
      let items = [];
      if (pNum === 1) {
        items = [{ token: 'sm_1', price: 2100000, address: { city: { text: 'רמת גן' }, street: { text: 'ביאליק' }, house: { number: 1 } }, additionalDetails: { roomsCount: 3, squareMeter: 70 } }];
      } else if (pNum === 2) {
        items = [{ token: 'sm_2', price: 2150000, address: { city: { text: 'רמת גן' }, street: { text: 'ביאליק' }, house: { number: 2 } }, additionalDetails: { roomsCount: 3, squareMeter: 70 } }];
        if (phase === 1) {
          items.push({ token: 'sm_missing', price: 2080000, address: { city: { text: 'רמת גן' }, street: { text: 'ביאליק' }, house: { number: 9 } }, additionalDetails: { roomsCount: 3, squareMeter: 69 } });
        }
      } else {
        items = [{ token: 'sm_3', price: phase >= 2 ? 2020000 : 2200000, address: { city: { text: 'רמת גן' }, street: { text: 'הרואה' }, house: { number: 3 } }, additionalDetails: { roomsCount: 3, squareMeter: 72 } }];
      }
      return { status: 200, snapshot: makeSearchNextSnap(items, 3, 4) };
    });

    const collector = createYad2Collector({
      db,
      rootDir: dir,
      settleTimeoutMs: 0,
      sleepImpl: async () => {},
      launchBrowserSessionImpl: harness.launchBrowserSessionImpl,
      captureDomSnapshotImpl: harness.captureDomSnapshotImpl,
      notifyHumanImpl: () => {}
    });
    collector.saveConfig({ config: { includePass2: false, watchlistRefreshEnabled: false, smallSearchFullSweepMaxPages: 6 } });

    // Run 1 (baseline)
    const d1 = await waitForJobTerminal(collector, collector.startCollect({ searchUrls: [baseUrl] }).jobId);
    expect(d1.searchPagesVisited).toBe(3);

    // Run 2: sm_missing absent once (missedFullSweeps: 1, active), sm_3 drops price on page 3!
    phase = 2;
    const d2 = await waitForJobTerminal(collector, collector.startCollect({ searchUrls: [baseUrl] }).jobId);
    expect(d2.searchPagesVisited).toBe(3);
    expect(d2.stoppedReason).toBeNull();
    expect(db.getListingById('yad2:sm_3')).toMatchObject({ price: 2020000, hasPriceDrop: true });
    expect(db.getListingById('yad2:sm_missing')).toMatchObject({ listingStatus: 'active', missedFullSweeps: 1 });

    // Run 3: sm_missing absent twice -> delisted
    phase = 3;
    const d3 = await waitForJobTerminal(collector, collector.startCollect({ searchUrls: [baseUrl] }).jobId);
    expect(d3.status).toBe('completed');
    expect(d3.delistedDetected).toBe(1);
    expect(db.getListingById('yad2:sm_missing')).toMatchObject({
      listingStatus: 'delisted',
      delistedReason: 'missing_from_full_sweep',
      missedFullSweeps: 2
    });

    await collector.close();
    db.close();
  });

  it('Value-prioritized Pass 2 visits lowest ₪/m² first, skips >1.15x overpriced tail, and backfills capped items on next run', async () => {
    const dir = makeTempDir();
    const db = createAppDb({ dbPath: path.join(dir, 'triage-backfill.db') });
    const baseUrl = 'https://www.yad2.co.il/realestate/forsale?multiCity=8600';

    const harness = createMockPlaywrightHarness((url) => {
      if (url.includes('/realestate/forsale')) {
        return {
          status: 200,
          snapshot: makeSearchNextSnap([
            { token: 'val_poor', price: 2550000, address: { city: { text: 'רמת גן' }, street: { text: 'ביאליק' }, house: { number: 1 } }, additionalDetails: { roomsCount: 3, squareMeter: 70 } },
            { token: 'val_overpriced', price: 3200000, address: { city: { text: 'רמת גן' }, street: { text: 'הרצל' }, house: { number: 2 } }, additionalDetails: { roomsCount: 3, squareMeter: 70 } },
            { token: 'val_best', price: 2050000, address: { city: { text: 'רמת גן' }, street: { text: 'המבדיל' }, house: { number: 3 } }, additionalDetails: { roomsCount: 3.5, squareMeter: 85 } }
          ], 1, 3)
        };
      }
      const token = url.split('/item/')[1];
      return {
        status: 200,
        snapshot: makeDetailSnap({
          token,
          price: token === 'val_best' ? 2050000 : 2550000,
          street: token === 'val_best' ? 'המבדיל' : 'ביאליק',
          houseNumber: token === 'val_best' ? '3' : '1',
          description: `תיאור מלא עבור ${token}`
        })
      };
    });

    const collector = createYad2Collector({
      db,
      rootDir: dir,
      settleTimeoutMs: 0,
      sleepImpl: async () => {},
      launchBrowserSessionImpl: harness.launchBrowserSessionImpl,
      captureDomSnapshotImpl: harness.captureDomSnapshotImpl,
      notifyHumanImpl: () => {}
    });

    // Run 1: cap at 1 Pass 2 ad -> skips val_overpriced, picks val_best ahead of val_poor
    const d1 = await waitForJobTerminal(
      collector,
      collector.startCollect({ searchUrls: [baseUrl], config: { maxAdPagesPerRun: 1, watchlistRefreshEnabled: false } }).jobId
    );
    expect(d1.status).toBe('completed');
    expect(d1.pass2SkippedOverpriced).toBe(1);
    expect(d1.adPagesVisited).toBe(1);
    expect(harness.visits).toContain('https://www.yad2.co.il/realestate/item/val_best');
    expect(harness.visits).not.toContain('https://www.yad2.co.il/realestate/item/val_poor');
    expect(harness.visits).not.toContain('https://www.yad2.co.il/realestate/item/val_overpriced');
    expect(db.getListingById('yad2:val_best')?.pass2FetchedAt).toBeTruthy();
    expect(db.getListingById('yad2:val_poor')?.pass2FetchedAt).toBeNull();

    // Run 2: same Pass 1 results, higher ad cap -> backfills ONLY val_poor via backfill_missing_pass2
    const visitsBeforeRun2 = harness.visits.length;
    const d2 = await waitForJobTerminal(
      collector,
      collector.startCollect({ searchUrls: [baseUrl], config: { maxAdPagesPerRun: 5, watchlistRefreshEnabled: false } }).jobId
    );
    expect(d2.status).toBe('completed');
    const run2Visits = harness.visits.slice(visitsBeforeRun2);
    expect(run2Visits).toContain('https://www.yad2.co.il/realestate/item/val_poor');
    expect(run2Visits).not.toContain('https://www.yad2.co.il/realestate/item/val_best');
    expect(run2Visits).not.toContain('https://www.yad2.co.il/realestate/item/val_overpriced');
    expect(db.getListingById('yad2:val_poor')?.description).toContain('val_poor');

    await collector.close();
    db.close();
  });

  it('Watchlist Refresh visits stale top/starred ads, catches price drops and 404 delistings without pausing, and short-circuits when empty', async () => {
    const dir = makeTempDir();
    const db = createAppDb({ dbPath: path.join(dir, 'watchlist.db') });
    db.saveRankerMeta({ neighborhoodNewPpsqm: 42000, cityBenchmarks: { 'רמת גן': 42000 } });

    db.upsertListings([
      {
        sourceId: 'wl_star',
        url: 'https://www.yad2.co.il/realestate/item/wl_star',
        city: 'רמת גן',
        street: 'ביאליק',
        houseNumber: '10',
        price: 2250000,
        rooms: 3,
        sqm: 75,
        starred: true,
        pass2FetchedAt: '2026-12-01T10:00:00.000Z',
        lastCheckedAt: '2026-12-01T10:00:00.000Z',
        capturedAt: '2026-12-01T10:00:00.000Z'
      },
      {
        sourceId: 'wl_gone',
        url: 'https://www.yad2.co.il/realestate/item/wl_gone',
        city: 'רמת גן',
        street: 'הרצל',
        houseNumber: '20',
        price: 2100000,
        rooms: 3,
        sqm: 70,
        starred: true,
        pass2FetchedAt: '2026-12-01T10:00:00.000Z',
        lastCheckedAt: '2026-12-01T10:00:00.000Z',
        capturedAt: '2026-12-01T10:00:00.000Z'
      },
      {
        sourceId: 'wl_mid_age_ignored',
        url: 'https://www.yad2.co.il/realestate/item/wl_mid_age_ignored',
        city: 'רמת גן',
        street: 'ארלוזורוב',
        houseNumber: '5',
        price: 2950000,
        rooms: 3,
        sqm: 60,
        starred: false,
        pass2FetchedAt: '2026-12-01T10:00:00.000Z',
        lastCheckedAt: '2026-12-01T10:00:00.000Z',
        capturedAt: '2026-12-01T10:00:00.000Z',
        gov: { status: 'verified', ageClass: 'mid_age', gisStatus: 'outside' }
      }
    ]);

    const harness = createMockPlaywrightHarness((url) => {
      if (url.includes('wl_star')) {
        return {
          status: 200,
          snapshot: makeDetailSnap({
            token: 'wl_star',
            price: 2100000,
            street: 'ביאליק',
            houseNumber: '10',
            description: 'ירידת מחיר במעקב!'
          })
        };
      }
      if (url.includes('wl_gone')) {
        return {
          status: 404,
          snapshot: { nextDataText: null, title: 'לא נמצא', bodyText: 'המודעה הוסרה', hasChallengeWidget: false, hasLoginForm: false }
        };
      }
      return { status: 404, snapshot: { nextDataText: null, title: '404', bodyText: '' } };
    });

    const collector = createYad2Collector({
      db,
      rootDir: dir,
      nowMsImpl: () => Date.parse('2026-12-10T10:00:00.000Z'),
      settleTimeoutMs: 0,
      sleepImpl: async () => {},
      launchBrowserSessionImpl: harness.launchBrowserSessionImpl,
      captureDomSnapshotImpl: harness.captureDomSnapshotImpl,
      notifyHumanImpl: () => {}
    });

    const w1 = await waitForJobTerminal(collector, collector.startWatchlistRefresh().jobId);
    expect(w1.status).toBe('completed');
    expect(w1.pausesCount).toBe(0);
    expect(w1.watchlistQueued).toBe(2);
    expect(w1.watchlistChecked).toBe(2);
    expect(w1.delistedDetected).toBe(1);
    expect(harness.visits).not.toContain('https://www.yad2.co.il/realestate/item/wl_mid_age_ignored');

    expect(db.getListingById('yad2:wl_star')).toMatchObject({ price: 2100000, hasPriceDrop: true, listingStatus: 'active' });
    expect(db.getListingById('yad2:wl_gone')).toMatchObject({ listingStatus: 'delisted', delistedReason: 'yad2_removed' });

    // Immediate second run with 0 stale/active watchlist candidates short-circuits WITHOUT launching browser!
    const launchesBefore = harness.launchCalls.length;
    const w2 = await waitForJobTerminal(collector, collector.startWatchlistRefresh().jobId);
    expect(w2.status).toBe('completed');
    expect(w2.watchlistQueued).toBe(0);
    expect(harness.launchCalls.length).toBe(launchesBefore);

    await collector.close();
    db.close();
  });
});
