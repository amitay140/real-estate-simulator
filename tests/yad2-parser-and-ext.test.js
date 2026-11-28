import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';
import * as Yad2PassiveParser from '../src/core/yad2-parser.js';
import * as DealRanker from '../src/core/deal-ranker.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function loadExtensionParserViaNewFunction() {
  const src = fs.readFileSync(path.join(rootDir, 'chrome-extension', 'parser.js'), 'utf8');
  const scope = {};
  const fn = new Function('globalThis', 'window', src + '\nreturn globalThis.Yad2PassiveParser;');
  return fn(scope, scope);
}

describe('Yad2PassiveParser & Chrome Extension MV3 Guards', () => {
  it('Extension manifest.json v1.4.0 is strictly passive MV3 scoped to yad2.co.il and portless 127.0.0.1/localhost', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(rootDir, 'chrome-extension', 'manifest.json'), 'utf8'));
    const contentJs = fs.readFileSync(path.join(rootDir, 'chrome-extension', 'content.js'), 'utf8');
    const popupHtml = fs.readFileSync(path.join(rootDir, 'chrome-extension', 'popup.html'), 'utf8');
    const popupJs = fs.readFileSync(path.join(rootDir, 'chrome-extension', 'popup.js'), 'utf8');

    expect(manifest.manifest_version).toBe(3);
    expect(manifest.version).toBe('1.4.0');
    expect(manifest.background).toBeUndefined();
    expect(manifest.host_permissions).toBeUndefined();
    expect(manifest.permissions).toEqual(['activeTab', 'storage']);
    expect(manifest.content_scripts[0].matches.every((m) => m.includes('yad2.co.il'))).toBe(true);

    const bridgeCs = manifest.content_scripts[1];
    expect(bridgeCs.matches).toEqual(['http://127.0.0.1/*', 'http://localhost/*']);
    expect(bridgeCs.matches.some((m) => m.includes(':8787'))).toBe(false);
    expect(bridgeCs.run_at).toBe('document_end');

    expect(popupHtml).toContain('id="btn-open-simulator"');
    expect(popupHtml).not.toContain('btn-fix-file-perm');
    expect(popupHtml).not.toContain('Allow access to file URLs');
    expect(popupJs).not.toContain('isAllowedFileSchemeAccess');
    expect(popupJs).toContain('http://127.0.0.1:8787/');

    expect(contentJs).not.toContain('.click(');
    expect(contentJs).not.toContain('window.open(');
    expect(contentJs).not.toContain('fetch(');
  });

  it('simulator-bridge.js guards on data-re-simulator="v2", deduplicates ACKed focus pushes, persists status, and clears batch cleanly', () => {
    const bridgeSrc = fs.readFileSync(path.join(rootDir, 'chrome-extension', 'simulator-bridge.js'), 'utf8');

    // 1. Non-simulator page must NOT run bridge
    const nonSimDom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'http://127.0.0.1:3000/' });
    const nonSimMsgs = [];
    nonSimDom.window.postMessage = (m) => nonSimMsgs.push(m);
    const nonSimChrome = {
      runtime: { id: 'ext1', getManifest: () => ({ version: '1.4.0' }) },
      storage: { local: { get: (_k, cb) => cb({}), set: (_p, cb) => cb?.() } }
    };
    new Function('window', 'document', 'chrome', bridgeSrc)(nonSimDom.window, nonSimDom.window.document, nonSimChrome);
    expect(nonSimMsgs).toHaveLength(0);

    // 2. Simulator page with data-re-simulator="v2" connects, ACKs, dedups focus, still pushes on REQUEST_SYNC & storage change, and clears batch
    const simDom = new JSDOM('<!doctype html><html data-re-simulator="v2"><body></body></html>', { url: 'http://127.0.0.1:8787/' });
    const storeData = {
      'yad2_item:abc1': { sourceId: 'abc1', price: 2100000, street: 'ביאליק', houseNumber: '10', city: 'רמת גן' },
      'yad2_page:k1#p1': { searchKey: 'k1', page: 1, totalPages: 2 },
      re_sim_yad2_autorecord_v1: true
    };
    const onChangedListeners = [];
    const posted = [];
    const origPost = simDom.window.postMessage.bind(simDom.window);
    simDom.window.postMessage = (msg, target) => {
      if (msg && (msg.type === 'RE_SIM_EXTENSION_SYNC' || msg.type === 'RE_SIM_CLEAR_ACK')) {
        posted.push(msg);
      }
      return origPost(msg, target || '*');
    };

    const simChrome = {
      runtime: { id: 'ext1', getManifest: () => ({ version: '1.4.0' }), lastError: null },
      storage: {
        local: {
          get: (_keys, cb) => cb({ ...storeData }),
          set: (patch, cb) => { Object.assign(storeData, patch); cb?.(); },
          remove: (keys, cb) => {
            keys.forEach((k) => delete storeData[k]);
            cb?.();
          }
        },
        onChanged: {
          addListener: (fn) => onChangedListeners.push(fn)
        }
      }
    };

    new Function('window', 'document', 'chrome', bridgeSrc)(simDom.window, simDom.window.document, simChrome);
    const sync1 = posted.find((m) => m.type === 'RE_SIM_EXTENSION_SYNC');
    expect(sync1).toBeDefined();
    expect(sync1.listings).toHaveLength(1);

    // Simulate RE_SIM_SYNC_ACK -> persists re_sim_bridge_status_v1
    const msgListeners = [];
    const origAdd = simDom.window.addEventListener.bind(simDom.window);
    // Dispatch MessageEvent directly to window
    simDom.window.dispatchEvent(new simDom.window.MessageEvent('message', {
      data: { type: 'RE_SIM_SYNC_ACK', protocolVersion: 2, ackMsgId: sync1.msgId, totalStored: 1 }
    }));
    expect(storeData.re_sim_bridge_status_v1.connected).toBe(true);
    expect(storeData.re_sim_bridge_status_v1.origin).toBe('http://127.0.0.1:8787');
    expect(storeData.re_sim_bridge_status_v1.totalStored).toBe(1);

    // Focus with identical payload digest must be deduplicated!
    const countBeforeFocus = posted.filter((m) => m.type === 'RE_SIM_EXTENSION_SYNC').length;
    simDom.window.dispatchEvent(new simDom.window.Event('focus'));
    expect(posted.filter((m) => m.type === 'RE_SIM_EXTENSION_SYNC').length).toBe(countBeforeFocus);

    // RE_SIM_REQUEST_SYNC must STILL push immediately even with identical digest!
    simDom.window.dispatchEvent(new simDom.window.MessageEvent('message', {
      data: { type: 'RE_SIM_REQUEST_SYNC', protocolVersion: 2 }
    }));
    expect(posted.filter((m) => m.type === 'RE_SIM_EXTENSION_SYNC').length).toBe(countBeforeFocus + 1);

    // RE_SIM_CLEAR_EXTENSION_BATCH removes yad2_item:* and yad2_page:* and updates bridge status
    simDom.window.dispatchEvent(new simDom.window.MessageEvent('message', {
      data: { type: 'RE_SIM_CLEAR_EXTENSION_BATCH', protocolVersion: 2, requestId: 'clr_99' }
    }));
    expect(storeData['yad2_item:abc1']).toBeUndefined();
    expect(storeData['yad2_page:k1#p1']).toBeUndefined();
    expect(storeData.re_sim_bridge_status_v1.totalStored).toBe(0);
    const clearAck = posted.find((m) => m.type === 'RE_SIM_CLEAR_ACK');
    expect(clearAck?.requestId).toBe('clr_99');
    void msgListeners;
    void origAdd;
  });

  it('All chrome-extension/*.js files parse cleanly with new Function, contain zero ES import/export, and zero emojis', () => {
    const extFiles = ['parser.js', 'content.js', 'popup.js', 'simulator-bridge.js'];
    const esmSyntaxRe = /(?:^|\n)\s*(?:import\s+|export\s+)/;
    const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B50}\u{26A0}]/gu;

    for (const file of extFiles) {
      const src = fs.readFileSync(path.join(rootDir, 'chrome-extension', file), 'utf8');
      expect(() => new Function(src)).not.toThrow();
      expect(esmSyntaxRe.test(src)).toBe(false);
      expect(src.match(emojiRe) || []).toHaveLength(0);
    }
    const popupHtml = fs.readFileSync(path.join(rootDir, 'chrome-extension', 'popup.html'), 'utf8');
    expect(popupHtml.match(emojiRe) || []).toHaveLength(0);

    const bundledParser = loadExtensionParserViaNewFunction();
    expect(typeof bundledParser.extractSearchListingsFromDoc).toBe('function');
    expect(typeof bundledParser.extractAdDetailFromDoc).toBe('function');
  });

  it('Extracts Pass 1 listings from __NEXT_DATA__ and DOM fallback (including stale SPA & stray card guards)', () => {
    const Parser = loadExtensionParserViaNewFunction();
    const nextPayload = {
      props: {
        pageProps: {
          dehydratedState: {
            queries: [{
              state: {
                data: {
                  private: [
                    {
                      token: 'rg1001',
                      price: 2150000,
                      address: {
                        city: { text: 'רמת גן' },
                        neighborhood: { text: 'מרכז העיר א' },
                        street: { text: 'החשמונאים' },
                        house: { number: 10, floor: 3 }
                      },
                      additionalDetails: { roomsCount: 3, squareMeter: 70 }
                    },
                    {
                      token: 'rg1002',
                      price: 1950000,
                      address: {
                        city: { text: 'רמת גן' },
                        neighborhood: { text: 'רמת גן' },
                        street: { text: 'המבדיל' },
                        house: { number: 22, floor: 2 }
                      },
                      additionalDetails: { roomsCount: 3, squareMeter: 64 }
                    }
                  ]
                }
              }
            }]
          }
        }
      }
    };

    const mockNextDoc = {
      getElementById: (id) => (id === '__NEXT_DATA__' ? { textContent: JSON.stringify(nextPayload) } : null)
    };
    const rNext = Parser.extractSearchListingsFromDoc(mockNextDoc, 'https://www.yad2.co.il/realestate/forsale', '2026-11-27T10:00:00Z');
    expect(rNext.ok).toBe(true);
    expect(rNext.source).toBe('next_data');
    expect(rNext.count).toBe(2);
    expect(rNext.listings[0].sourceId).toBe('rg1001');
    expect(rNext.listings[0].street).toBe('החשמונאים');
    expect(rNext.listings[0].houseNumber).toBe('10');
    expect(rNext.listings[0].price).toBe(2150000);

    const mockDomDoc = {
      getElementById: () => null,
      querySelectorAll: (sel) => (sel.includes('feed-item') ? [{
        tagName: 'DIV',
        innerText: 'ביאליק 10, רמת גן\n3 חדרים • קומה 1 • 68 מ"ר\n2,290,000 ₪',
        querySelector: () => ({ getAttribute: () => '/realestate/item/dom999' })
      }] : [])
    };
    const rDom = Parser.extractSearchListingsFromDoc(mockDomDoc, 'https://www.yad2.co.il/realestate/forsale', '2026-11-27T10:05:00Z');
    expect(rDom.ok).toBe(true);
    expect(rDom.source).toBe('dom');
    expect(rDom.count).toBe(1);
    expect(rDom.listings[0].sourceId).toBe('dom999');

    const spaPage2Doc = {
      getElementById: (id) => (id === '__NEXT_DATA__' ? { textContent: JSON.stringify(nextPayload) } : null),
      querySelectorAll: (sel) => (sel.includes('feed-item') ? [
        {
          tagName: 'DIV',
          innerText: 'ז׳בוטינסקי 44\nדירה, מרכז העיר א, רמת גן\n3 חדרים • קומה 2 • 66 מ"ר\n1,980,000 ₪',
          querySelector: () => ({ getAttribute: () => '/realestate/item/page2_a' })
        },
        {
          tagName: 'DIV',
          innerText: 'ארלוזורוב 12\nדירה, מרכז העיר א, רמת גן\n3.5 חדרים • קומה 3 • 74 מ"ר\n2,120,000 ₪',
          querySelector: () => ({ getAttribute: () => '/realestate/item/page2_b' })
        }
      ] : [])
    };
    const rSpa = Parser.extractSearchListingsFromDoc(spaPage2Doc, 'https://www.yad2.co.il/realestate/forsale?page=2', '2026-11-27T10:10:00Z');
    expect(rSpa.ok).toBe(true);
    expect(rSpa.source).toBe('dom_spa');
    expect(rSpa.count).toBe(2);
    expect(rSpa.listings[0].sourceId).toBe('page2_a');

    const strayCardDoc = {
      getElementById: (id) => (id === '__NEXT_DATA__' ? { textContent: JSON.stringify(nextPayload) } : null),
      querySelectorAll: (sel) => (sel.includes('feed-item') ? [{
        tagName: 'DIV',
        innerText: 'אלרואי 47\nדירה, תל יהודה, רמת גן\n3 חדרים • קומה 2 • 70 מ"ר\n2,100,000 ₪',
        querySelector: () => ({ getAttribute: () => '/realestate/item/stray_sidebar_1' })
      }] : [])
    };
    const rStray = Parser.extractSearchListingsFromDoc(strayCardDoc, 'https://www.yad2.co.il/realestate/forsale?page=1', '2026-11-28T12:00:00Z');
    expect(rStray.ok).toBe(true);
    expect(rStray.source).toBe('next_data');
    expect(rStray.count).toBe(2);
  });

  it('Pass 2 detail extraction merges cleanly into batch, atomic storage & DealRanker', () => {
    const detailDoc = {
      getElementById: () => null,
      body: { innerText: 'החשמונאים 10, רמת גן\n3 חדרים · 70 מ"ר · קומה 3\n2,100,000 ₪' },
      querySelector: (sel) => {
        if (sel === 'h1') return { innerText: 'החשמונאים 10, רמת גן' };
        if (sel.includes('description')) return { innerText: 'בניין ותיק במתחם פינוי בינוי עם 85% חתימות ויזם נבחר.' };
        return null;
      }
    };

    const p2 = Yad2PassiveParser.extractAdDetailFromDoc(detailDoc, 'https://www.yad2.co.il/realestate/item/rg1001', '2026-11-27T12:00:00Z');
    expect(p2.ok && p2.listing.sourceId === 'rg1001').toBe(true);
    expect(p2.listing.description).toContain('85% חתימות');

    const batch = Yad2PassiveParser.mergeIntoExtensionBatch(
      [{ sourceId: 'rg1001', url: 'https://www.yad2.co.il/realestate/item/rg1001', address: 'החשמונאים 10, רמת גן', street: 'החשמונאים', houseNumber: '10', city: 'רמת גן', price: 2150000, sqm: 70, rooms: 3, floor: 3, description: '', capturedAt: '2026-11-27T10:00:00Z' }],
      [p2.listing]
    );
    expect(batch.listings).toHaveLength(1);
    expect(batch.totalWithDescription).toBe(1);
    expect(batch.listings[0].street).toBe('החשמונאים');
    expect(batch.listings[0].price).toBe(2100000);

    const dr = DealRanker.mergeListingSnapshots([], batch.listings);
    expect(dr.listings).toHaveLength(1);
    expect(dr.listings[0].canonicalId).toBe('yad2:rg1001');
    expect(dr.listings[0].hasExactAddress).toBe(true);

    const sharedStorage = {};
    const pTab1 = Yad2PassiveParser.buildAtomicStoragePatch(sharedStorage, [{ sourceId: 'tab1_a', price: 1900000, sqm: 62, rooms: 3, description: '' }]);
    const pTab2 = Yad2PassiveParser.buildAtomicStoragePatch(sharedStorage, [{ sourceId: 'tab2_b', price: 2050000, sqm: 68, rooms: 3, description: 'תיאור מלא מטאב 2' }]);
    Object.assign(sharedStorage, pTab1.patch, pTab2.patch);
    const collected = Yad2PassiveParser.collectListingsFromStorageMap(sharedStorage);
    expect(collected.listings).toHaveLength(2);
    expect(collected.totalWithDescription).toBe(1);

    const sk = 'https://www.yad2.co.il/realestate/forsale?multiCity=8600';
    const pageStore = {};
    [1, 2, 3, 4, 5].forEach((p) => {
      const pk = Yad2PassiveParser.getPageMetaStorageKey(sk, p);
      pageStore[pk] = { searchKey: sk, page: p, url: sk + '&page=' + p, totalResults: 200, totalPages: 6, maxPriceOnPage: 1800000 + p * 100000, updatedAt: '2026-11-28T15:00:0' + p + 'Z' };
    });
    const mergedMeta = Yad2PassiveParser.collectSearchMetaFromStorageMap(pageStore);
    expect(mergedMeta[sk].capturedPages.join(',')).toBe('1,2,3,4,5');
    expect(mergedMeta[sk].highestCapturedPrice).toBe(2300000);
    expect(mergedMeta[sk].totalPages).toBe(6);
  });

  it('Records URL params & builds filtered search URLs in both minmax and range syntax', () => {
    const urlMinMax = 'https://www.yad2.co.il/realestate/forsale?topArea=2&area=1&city=8600&neighborhood=123&minPrice=1500000&page=4';
    const info1 = Yad2PassiveParser.parseSearchUrlParams(urlMinMax);
    expect(info1.params.city).toBe('8600');
    expect(info1.paramStyle.price).toBe('minmax');

    const built1 = Yad2PassiveParser.buildFilteredSearchUrl(urlMinMax, { maxPrice: 2400000, minRooms: 2.5, maxRooms: 3.5 });
    expect(built1).toContain('city=8600');
    expect(built1).not.toContain('page=');
    expect(built1).toContain('maxPrice=2400000');

    const urlRange = 'https://www.yad2.co.il/realestate/forsale?city=8600&price=1000000-4000000&rooms=2-5&page=2';
    const info2 = Yad2PassiveParser.parseSearchUrlParams(urlRange);
    expect(info2.paramStyle.price).toBe('range');
    const built2 = Yad2PassiveParser.buildFilteredSearchUrl(urlRange, { minPrice: 1800000, maxPrice: 2500000, minRooms: 3, maxRooms: 3.5 });
    expect(built2).toContain('price=1800000-2500000');
    expect(built2).toContain('rooms=3-3.5');

    const slices = Yad2PassiveParser.generateSearchSliceLinks(urlMinMax);
    expect(slices).toHaveLength(4);
    expect(slices.every((s) => s.url.includes('city=8600'))).toBe(true);

    const liveUrl = 'https://www.yad2.co.il/realestate/forsale/tel-aviv-area?property=1&minRooms=2.5&maxRooms=4&maxPrice=2700000&maxFloor=4&priceOnly=1&multiCity=8600&multiNeighborhood=1477%2C235&propertyCondition=2%2C3%2C5&sort=price-asc';
    const liveBuilt = Yad2PassiveParser.buildFilteredSearchUrl(liveUrl, { property: '1', propertyCondition: '5', priceOnly: 1, sort: 'price-asc', maxFloor: 4, maxPrice: 2400000 });
    expect(liveBuilt).toContain('multiCity=8600');
    expect(liveBuilt).toContain('multiNeighborhood=1477%2C235');

    const mockPagDoc = {
      getElementById: () => null,
      body: { innerText: 'נמצאו 348 תוצאות עבור רמת גן' },
      querySelectorAll: () => [
        { getAttribute: () => '?page=1', innerText: '1' },
        { getAttribute: () => '?page=2', innerText: '2' },
        { getAttribute: () => '?page=10', innerText: '10' }
      ]
    };
    const meta = Yad2PassiveParser.extractSearchPaginationMeta(mockPagDoc, liveUrl + '&page=2');
    expect(meta.currentPage).toBe(2);
    expect(meta.totalResults).toBe(348);
    expect(meta.totalPages).toBe(10);
    expect(meta.searchKey).not.toContain('page=');

    const ceil = Yad2PassiveParser.computeSearchBreakEvenCeiling(36000, { refSqm: 68, extraInteriorSqm: 12, minUpliftPct: 25 });
    expect(ceil && ceil.maxAskingPrice).toBe(2300000);

    expect(Yad2PassiveParser.pickNextPagesToOpen(0, [], 3).join(',')).toBe('1,2,3');
    expect(Yad2PassiveParser.pickNextPagesToOpen(10, [1], 5).join(',')).toBe('2,3,4,5');
    expect(Yad2PassiveParser.pickNextPagesToOpen(10, [1, 2, 3, 4, 5], 5).join(',')).toBe('6,7,8,9,10');
  });

  it('Filters out commercial/sponsored/Yad1 project ads in both __NEXT_DATA__ and live DOM', () => {
    const mixedNext = {
      props: {
        pageProps: {
          private: [
            {
              token: 'real_old_1',
              adType: 'private',
              price: 2050000,
              address: { city: { text: 'רמת גן' }, street: { text: 'החשמונאים' }, house: { number: 12, floor: 2 } },
              additionalDetails: { roomsCount: 3, squareMeter: 68, propertyCondition: { id: 3 } }
            },
            {
              token: 'fake_sponsor_1',
              adType: 'commercial',
              isSponsored: true,
              price: 2490000,
              priceText: 'החל מ-2,490,000 ₪',
              address: { city: { text: 'רמת גן' }, street: { text: 'ביאליק' } },
              additionalDetails: { roomsCount: 3, squareMeter: 75 }
            },
            {
              token: 'fake_kablan_1',
              price: 2650000,
              address: { city: { text: 'רמת גן' }, street: { text: 'ז׳בוטינסקי' } },
              additionalDetails: { roomsCount: 3, squareMeter: 78, propertyCondition: { id: 1 } }
            }
          ],
          agency: [
            {
              token: 'real_broker_1',
              adType: 'commercial',
              isPromoted: true,
              price: 2180000,
              address: { city: { text: 'רמת גן' }, street: { text: 'ביאליק' }, house: { number: 20, floor: 3 } },
              additionalDetails: { roomsCount: 3, squareMeter: 72, propertyCondition: { id: 3 } }
            }
          ],
          yad1: [
            { token: 'yad1_proj_99', price: 2300000, projectName: 'מגדלי רמת גן', additionalDetails: { roomsCount: 4, squareMeter: 95 } }
          ]
        }
      }
    };
    const mockNextDoc = {
      getElementById: (id) => (id === '__NEXT_DATA__' ? { textContent: JSON.stringify(mixedNext) } : null)
    };
    const rNext = Yad2PassiveParser.extractSearchListingsFromDoc(mockNextDoc, 'https://www.yad2.co.il/realestate/forsale', '2026-11-27T12:00:00Z');
    expect(rNext.ok && rNext.count === 2).toBe(true);
    expect(rNext.listings.some((l) => l.sourceId === 'real_old_1')).toBe(true);
    expect(rNext.listings.some((l) => l.sourceId === 'real_broker_1')).toBe(true);
    expect(rNext.skippedCommercialCount).toBe(2);

    const mockDomDoc = {
      getElementById: () => null,
      querySelectorAll: (sel) => (sel.includes('feed-item') ? [
        {
          tagName: 'DIV',
          getAttribute: () => 'feed-item-real',
          innerText: 'ביאליק 10\nדירה, מרכז העיר א, רמת גן\n3 חדרים · קומה 2 · 66 מ"ר\n2,100,000 ₪',
          querySelector: () => ({ getAttribute: () => '/realestate/item/real_dom_1' })
        },
        {
          tagName: 'DIV',
          getAttribute: () => 'feed-item-project',
          innerText: 'פרויקט חדש בלב רמת גן\nדירות 3-5 חדרים · תנאי מימון קבלן\nהחל מ-2,390,000 ₪',
          querySelector: () => ({ getAttribute: () => '/realestate/project/proj123' })
        },
        {
          tagName: 'DIV',
          getAttribute: () => 'feed-item-sponsored',
          innerText: 'מודעה ממומנת · השאירו פרטים\n3 חדרים · 70 מ"ר\n2,250,000 ₪',
          querySelector: () => ({ getAttribute: () => '/realestate/item/sponsor_sneaky' })
        }
      ] : [])
    };
    const rDom = Yad2PassiveParser.extractSearchListingsFromDoc(mockDomDoc, 'https://www.yad2.co.il/realestate/forsale?page=2', '2026-11-27T12:05:00Z');
    expect(rDom.ok && rDom.count === 1).toBe(true);
    expect(rDom.listings[0].sourceId).toBe('real_dom_1');
    expect(rDom.skippedCommercialCount).toBe(2);
  });
});
