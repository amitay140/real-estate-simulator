import { describe, it, expect } from 'vitest';
import * as Yad2Parser from '../src/core/yad2-parser.js';
import * as DealRanker from '../src/core/deal-ranker.js';

describe('Yad2Parser — Extraction, Network JSON, Anomaly Detection & Search URL Builder', () => {
  it('Extracts Pass 1 listings from __NEXT_DATA__ and DOM fallback (including stale SPA & stray card guards)', () => {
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
                      additionalDetails: { roomsCount: 3, squareMeter: 70 },
                      contactName: 'מוכר שלא יישמר',
                      phone: '050-1234567'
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
    const rNext = Yad2Parser.extractSearchListingsFromDoc(mockNextDoc, 'https://www.yad2.co.il/realestate/forsale', '2026-11-27T10:00:00Z');
    expect(rNext.ok).toBe(true);
    expect(rNext.source).toBe('next_data');
    expect(rNext.count).toBe(2);
    expect(rNext.listings[0].sourceId).toBe('rg1001');
    expect(rNext.listings[0].street).toBe('החשמונאים');
    expect(rNext.listings[0].houseNumber).toBe('10');
    expect(rNext.listings[0].price).toBe(2150000);
    expect(Object.keys(rNext.listings[0])).not.toContain('phone');
    expect(Object.keys(rNext.listings[0])).not.toContain('contactName');

    const mockDomDoc = {
      getElementById: () => null,
      querySelectorAll: (sel) => (sel.includes('feed-item') ? [{
        tagName: 'DIV',
        innerText: 'ביאליק 10, רמת גן\n3 חדרים • קומה 1 • 68 מ"ר\n2,290,000 ₪',
        querySelector: () => ({ getAttribute: () => '/realestate/item/dom999' })
      }] : [])
    };
    const rDom = Yad2Parser.extractSearchListingsFromDoc(mockDomDoc, 'https://www.yad2.co.il/realestate/forsale', '2026-11-27T10:05:00Z');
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
    const rSpa = Yad2Parser.extractSearchListingsFromDoc(spaPage2Doc, 'https://www.yad2.co.il/realestate/forsale?page=2', '2026-11-27T10:10:00Z');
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
    const rStray = Yad2Parser.extractSearchListingsFromDoc(strayCardDoc, 'https://www.yad2.co.il/realestate/forsale?page=1', '2026-11-28T12:00:00Z');
    expect(rStray.ok).toBe(true);
    expect(rStray.source).toBe('next_data');
    expect(rStray.count).toBe(2);
  });

  it('Extracts from captured network JSON payloads & handles stale __NEXT_DATA__ across pagination', () => {
    const page1Payload = {
      props: {
        pageProps: {
          feed: {
            pagination: { totalItems: 80, totalPages: 2, currentPage: 1 },
            private: [
              { token: 'p1_a', price: 2050000, address: { city: { text: 'רמת גן' }, street: { text: 'ביאליק' }, house: { number: 10, floor: 2 } }, additionalDetails: { roomsCount: 3, squareMeter: 68 } }
            ]
          }
        }
      }
    };

    const page1Snap = {
      nextDataText: JSON.stringify(page1Payload),
      title: 'דירות למכירה רמת גן',
      bodyText: 'נמצאו 80 תוצאות',
      feedCards: [],
      itemAnchors: [],
      paginationItems: [{ href: '?page=1', text: '1' }, { href: '?page=2', text: '2' }]
    };

    const p1Res = Yad2Parser.extractSearchPageData({
      snapshot: page1Snap,
      networkPayloads: [],
      pageUrl: 'https://www.yad2.co.il/realestate/forsale?multiCity=8600'
    });
    expect(p1Res.ok).toBe(true);
    expect(p1Res.source).toBe('next_data');
    expect(p1Res.paginationMeta.totalPages).toBe(2);
    expect(p1Res.paginationMeta.totalResults).toBe(80);

    // Page 2 has stale __NEXT_DATA__ from page 1, while network response delivered fresh page 2 JSON
    const netPage2Payload = {
      data: {
        pagination: { totalItems: 80, totalPages: 2, currentPage: 2 },
        markers: [
          { token: 'p2_net_1', price: 2290000, address: { city: { text: 'רמת גן' }, street: { text: 'הרואה' }, house: { number: 18, floor: 3 } }, additionalDetails: { roomsCount: 3.5, squareMeter: 75 } },
          { token: 'p2_yad1_skip', price: 2900000, projectName: 'פרויקט חדש', additionalDetails: { roomsCount: 4, squareMeter: 95 } }
        ]
      }
    };

    const p2Res = Yad2Parser.extractSearchPageData({
      snapshot: page1Snap,
      networkPayloads: [netPage2Payload],
      pageUrl: 'https://www.yad2.co.il/realestate/forsale?multiCity=8600&page=2',
      prevPageSignature: p1Res.signature
    });
    expect(p2Res.ok).toBe(true);
    expect(p2Res.source).toBe('network_json');
    expect(p2Res.count).toBe(1);
    expect(p2Res.listings[0].sourceId).toBe('p2_net_1');
    expect(p2Res.skippedCommercialCount).toBe(1);
  });

  it('Pass 2 detail extraction combines DOM & network JSON without phone/contact fields and merges into DealRanker', () => {
    const snap = {
      nextDataText: null,
      h1Text: 'החשמונאים 10, רמת גן',
      bodyText: 'החשמונאים 10, רמת גן\n3 חדרים · 70 מ"ר · קומה 3\n2,100,000 ₪',
      descriptionTexts: {
        testIdDesc: 'בניין ותיק במתחם פינוי בינוי עם 85% חתימות ויזם נבחר.'
      }
    };

    const p2 = Yad2Parser.extractAdDetailData({
      snapshot: snap,
      networkPayloads: [{
        item: {
          token: 'rg1001',
          price: 2100000,
          address: { city: { text: 'רמת גן' }, street: { text: 'החשמונאים' }, house: { number: 10, floor: 3 } },
          additionalDetails: { roomsCount: 3, squareMeter: 70 },
          metaData: { description: 'בניין ותיק במתחם פינוי בינוי עם 85% חתימות ויזם נבחר.' },
          phone: '052-9999999'
        }
      }],
      pageUrl: 'https://www.yad2.co.il/realestate/item/rg1001',
      nowIso: '2026-11-27T12:00:00Z'
    });
    expect(p2.ok && p2.listing.sourceId === 'rg1001').toBe(true);
    expect(p2.listing.description).toContain('85% חתימות');
    expect(p2.listing.street).toBe('החשמונאים');
    expect(p2.listing.houseNumber).toBe('10');
    expect(Object.keys(p2.listing)).not.toContain('phone');

    const dr = DealRanker.mergeListingSnapshots([], [p2.listing]);
    expect(dr.listings).toHaveLength(1);
    expect(dr.listings[0].canonicalId).toBe('yad2:rg1001');
    expect(dr.listings[0].hasExactAddress).toBe(true);
  });

  it('Classifies 403/429, CAPTCHA/challenge, login wall, and empty/unexpected pages accurately', () => {
    expect(Yad2Parser.classifyYad2PageAnomaly({ httpStatus: 403, mode: 'search', extractedOk: true, listingsCount: 5 })).toMatchObject({
      blocked: true,
      code: 'http_blocked',
      httpStatus: 403
    });
    expect(Yad2Parser.classifyYad2PageAnomaly({ httpStatus: 429, mode: 'detail', extractedOk: true, detailListing: { price: 100 } })).toMatchObject({
      blocked: true,
      code: 'http_blocked',
      httpStatus: 429
    });
    expect(Yad2Parser.classifyYad2PageAnomaly({
      httpStatus: 200,
      url: 'https://www.yad2.co.il/realestate/forsale',
      title: 'ShieldSquare Captcha',
      hasChallengeWidget: true,
      mode: 'search',
      extractedOk: false,
      listingsCount: 0
    })).toMatchObject({
      blocked: true,
      code: 'captcha_or_challenge'
    });
    // Passive (invisible) captcha widget on a successfully extracted page must not block
    expect(Yad2Parser.classifyYad2PageAnomaly({
      httpStatus: 200,
      url: 'https://www.yad2.co.il/realestate/forsale/tel-aviv-area',
      title: 'יד2',
      hasChallengeWidget: true,
      mode: 'search',
      extractedOk: true,
      listingsCount: 5
    })).toMatchObject({ blocked: false });
    expect(Yad2Parser.classifyYad2PageAnomaly({
      httpStatus: 200,
      url: 'https://validate.perfdrive.com/abc/?ssa=1',
      title: 'יד2',
      mode: 'detail',
      extractedOk: true,
      detailListing: { price: 100 }
    })).toMatchObject({ blocked: true, code: 'captcha_or_challenge' });
    expect(Yad2Parser.classifyYad2PageAnomaly({
      httpStatus: 200,
      url: 'https://www.yad2.co.il/auth/login',
      hasLoginForm: true,
      mode: 'search',
      extractedOk: false,
      listingsCount: 0
    })).toMatchObject({
      blocked: true,
      code: 'login_wall'
    });
    expect(Yad2Parser.classifyYad2PageAnomaly({
      httpStatus: 200,
      url: 'https://www.yad2.co.il/realestate/forsale',
      title: 'יד2 נדלן',
      mode: 'search',
      extractedOk: false,
      listingsCount: 0
    })).toMatchObject({
      blocked: true,
      code: 'empty_or_unexpected_structure'
    });
    expect(Yad2Parser.classifyYad2PageAnomaly({
      httpStatus: 200,
      url: 'https://www.yad2.co.il/realestate/item/ad1',
      mode: 'detail',
      extractedOk: true,
      detailListing: { sourceId: 'ad1', price: 2100000, address: 'ביאליק 10, רמת גן', description: '' }
    })).toMatchObject({
      blocked: false,
      code: null
    });
  });

  it('Records URL params & builds filtered search URLs in both minmax and range syntax', () => {
    const urlMinMax = 'https://www.yad2.co.il/realestate/forsale?topArea=2&area=1&city=8600&neighborhood=123&minPrice=1500000&page=4';
    const info1 = Yad2Parser.parseSearchUrlParams(urlMinMax);
    expect(info1.params.city).toBe('8600');
    expect(info1.paramStyle.price).toBe('minmax');

    const built1 = Yad2Parser.buildFilteredSearchUrl(urlMinMax, { maxPrice: 2400000, minRooms: 2.5, maxRooms: 3.5 });
    expect(built1).toContain('city=8600');
    expect(built1).not.toContain('page=');
    expect(built1).toContain('maxPrice=2400000');

    const urlRange = 'https://www.yad2.co.il/realestate/forsale?city=8600&price=1000000-4000000&rooms=2-5&page=2';
    const info2 = Yad2Parser.parseSearchUrlParams(urlRange);
    expect(info2.paramStyle.price).toBe('range');
    const built2 = Yad2Parser.buildFilteredSearchUrl(urlRange, { minPrice: 1800000, maxPrice: 2500000, minRooms: 3, maxRooms: 3.5 });
    expect(built2).toContain('price=1800000-2500000');
    expect(built2).toContain('rooms=3-3.5');

    const slices = Yad2Parser.generateSearchSliceLinks(urlMinMax);
    expect(slices).toHaveLength(4);
    expect(slices.every((s) => s.url.includes('city=8600'))).toBe(true);

    const liveUrl = 'https://www.yad2.co.il/realestate/forsale/tel-aviv-area?property=1&minRooms=2.5&maxRooms=4&maxPrice=2700000&maxFloor=4&priceOnly=1&multiCity=8600&multiNeighborhood=1477%2C235&propertyCondition=2%2C3%2C5&sort=price-asc';
    const liveBuilt = Yad2Parser.buildFilteredSearchUrl(liveUrl, { property: '1', propertyCondition: '5', priceOnly: 1, sort: 'price-asc', maxFloor: 4, maxPrice: 2400000 });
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
    const meta = Yad2Parser.extractSearchPaginationMeta(mockPagDoc, liveUrl + '&page=2');
    expect(meta.currentPage).toBe(2);
    expect(meta.totalResults).toBe(348);
    expect(meta.totalPages).toBe(10);
    expect(meta.searchKey).not.toContain('page=');

    const ceil = Yad2Parser.computeSearchBreakEvenCeiling(36000, { refSqm: 68, extraInteriorSqm: 12, minUpliftPct: 25 });
    expect(ceil && ceil.maxAskingPrice).toBe(2300000);

    expect(Yad2Parser.hasReachedPriceThreshold([], 2690000)).toEqual({ reached: false, referencePrice: 0, maxPrice: 0 });
    expect(Yad2Parser.hasReachedPriceThreshold([{ price: 3400000 }, { price: 1900000 }], 2690000)).toEqual({
      reached: false,
      referencePrice: 1900000,
      maxPrice: 3400000
    });
    expect(Yad2Parser.hasReachedPriceThreshold(
      [{ price: 3400000 }, { price: 1900000 }, { price: 2050000 }, { price: 2150000 }, { price: 2200000 }],
      2690000
    )).toEqual({
      reached: false,
      referencePrice: 2200000,
      maxPrice: 3400000
    });
    expect(Yad2Parser.hasReachedPriceThreshold(
      [{ price: 2400000 }, { price: 2650000 }, { price: 2710000 }],
      2690000
    )).toEqual({
      reached: true,
      referencePrice: 2710000,
      maxPrice: 2710000
    });

    expect(Yad2Parser.pickNextPagesToOpen(0, [], 3).join(',')).toBe('1,2,3');
    expect(Yad2Parser.pickNextPagesToOpen(10, [1], 5).join(',')).toBe('2,3,4,5');
    expect(Yad2Parser.pickNextPagesToOpen(10, [1, 2, 3, 4, 5], 5).join(',')).toBe('6,7,8,9,10');
  });

  it('Filters out commercial/sponsored/Yad1 project ads in both __NEXT_DATA__ and live DOM while keeping private & broker resale', () => {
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
    const rNext = Yad2Parser.extractSearchListingsFromDoc(mockNextDoc, 'https://www.yad2.co.il/realestate/forsale', '2026-11-27T12:00:00Z');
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
    const rDom = Yad2Parser.extractSearchListingsFromDoc(mockDomDoc, 'https://www.yad2.co.il/realestate/forsale?page=2', '2026-11-27T12:05:00Z');
    expect(rDom.ok && rDom.count === 1).toBe(true);
    expect(rDom.listings[0].sourceId).toBe('real_dom_1');
    expect(rDom.skippedCommercialCount).toBe(2);
  });
});

describe('Yad2Parser — area search helpers', () => {
  it('matches neighbourhood names tolerantly', () => {
    expect(Yad2Parser.matchesNeighbourhoodFilter('נווה יהושע, ערמונים', ['נווה יהושע'])).toBe(true);
    expect(Yad2Parser.matchesNeighbourhoodFilter('הגפן', ['מרכז העיר א'])).toBe(false);
    expect(Yad2Parser.matchesNeighbourhoodFilter('', ['הגפן'])).toBe(false);
    expect(Yad2Parser.matchesNeighbourhoodFilter('כל דבר', [])).toBe(true);
  });

  it('builds area URL and resolves IDs from catalog with city-wide fallback', () => {
    const nbUrl = Yad2Parser.buildAreaSearchUrl({ cityCode: 8600, neighbourhoodIds: [1477, 235] });
    expect(nbUrl).toBe('https://www.yad2.co.il/realestate/forsale?property=1&multiNeighborhood=1477%2C235&priceOnly=1');
    expect(nbUrl).not.toContain('multiCity=');
    expect(Yad2Parser.buildAreaSearchUrl({ cityCode: 5000 })).toContain('multiCity=5000&priceOnly=1');
    const catalog = { 8600: { 'מרכז העיר א': 1477, 'הגפן': 235 } };
    expect(Yad2Parser.resolveAreaSearch({ cityCode: 8600, selectedNames: [], catalog }))
      .toEqual({ neighbourhoodIds: [], unresolvedNames: [], neighbourhoodFilter: [] });
    expect(Yad2Parser.resolveAreaSearch({ cityCode: 8600, selectedNames: ['מרכז העיר א', 'הגפן'], catalog }))
      .toEqual({ neighbourhoodIds: [1477, 235], unresolvedNames: [], neighbourhoodFilter: [] });
    expect(Yad2Parser.resolveAreaSearch({ cityCode: 8600, selectedNames: ['מרכז העיר א', 'הלל'], catalog }))
      .toEqual({ neighbourhoodIds: [], unresolvedNames: ['הלל'], neighbourhoodFilter: ['מרכז העיר א', 'הלל'] });
  });

  it('learns neighbourhood IDs from listings and single-ID searches', () => {
    expect(Yad2Parser.extractNeighbourhoodIdPairs(
      [{ neighbourhood: 'הגפן', neighbourhoodId: 999, cityCode: 8600 }]
    )).toEqual([{ cityCode: 8600, name: 'הגפן', yad2Id: 999 }]);
    const url = 'https://www.yad2.co.il/realestate/forsale?multiCity=8600&multiNeighborhood=1477';
    expect(Yad2Parser.extractNeighbourhoodIdPairs(
      [{ neighbourhood: 'מרכז העיר א' }, { neighbourhood: 'מרכז העיר א' }], { searchUrl: url }
    )).toEqual([{ cityCode: 8600, name: 'מרכז העיר א', yad2Id: 1477 }]);
    expect(Yad2Parser.extractNeighbourhoodIdPairs(
      [{ neighbourhood: 'מרכז העיר א' }, { neighbourhood: 'הגפן' }], { searchUrl: url }
    )).toEqual([]);
    expect(Yad2Parser.extractNeighbourhoodIdPairs(
      [{ neighbourhood: 'מרכז העיר א' }],
      { searchUrl: 'https://www.yad2.co.il/realestate/forsale/tel-aviv-area?multiNeighborhood=1477', fallbackCityCode: 8600 }
    )).toEqual([{ cityCode: 8600, name: 'מרכז העיר א', yad2Id: 1477 }]);
  });

  it('Defaults to date-sorted search URLs, supports opt-in price-asc, and extracts feedBucket/isBoosted/yad2UpdatedAt', () => {
    const defaultUrl = Yad2Parser.buildAreaSearchUrl({ cityCode: 8600 });
    expect(defaultUrl).toBe('https://www.yad2.co.il/realestate/forsale?property=1&multiCity=8600&priceOnly=1');
    expect(defaultUrl).not.toContain('sort=');

    const ascUrl = Yad2Parser.buildAreaSearchUrl({ cityCode: 8600, sort: 'price-asc' });
    expect(ascUrl).toContain('&sort=price-asc');

    expect(Yad2Parser.buildFilteredSearchUrl(ascUrl, { sort: 'date' })).not.toContain('sort=');
    expect(Yad2Parser.buildFilteredSearchUrl(ascUrl, { sort: '' })).not.toContain('sort=');
    expect(Yad2Parser.buildFilteredSearchUrl(defaultUrl, { sort: 'price-asc' })).toContain('sort=price-asc');

    const payload = {
      props: {
        pageProps: {
          feed: {
            private: [
              {
                token: 'priv_1',
                price: 2100000,
                updatedAt: '2026-12-07T08:00:00Z',
                address: { city: { text: 'רמת גן' }, street: { text: 'ביאליק' }, house: { number: 5 } },
                additionalDetails: { roomsCount: 3, squareMeter: 72 }
              }
            ],
            platinum: [
              {
                token: 'boost_1',
                price: 3400000,
                address: { city: { text: 'רמת גן' }, street: { text: 'הרצל' }, house: { number: 1 } },
                additionalDetails: { roomsCount: 4, squareMeter: 95 }
              }
            ],
            agency: [
              {
                token: 'ag_top_1',
                isTop: true,
                price: 2600000,
                address: { city: { text: 'רמת גן' }, street: { text: 'הרואה' }, house: { number: 9 } },
                additionalDetails: { roomsCount: 3, squareMeter: 68 }
              }
            ]
          }
        }
      }
    };
    const res = Yad2Parser.extractSearchPageData({
      pageUrl: defaultUrl,
      nowIso: '2026-12-08T10:00:00Z',
      snapshot: { nextDataText: JSON.stringify(payload), title: 'יד2', bodyText: '3 תוצאות' }
    });
    expect(res.ok).toBe(true);
    const priv = res.listings.find((l) => l.sourceId === 'priv_1');
    const boost = res.listings.find((l) => l.sourceId === 'boost_1');
    const agTop = res.listings.find((l) => l.sourceId === 'ag_top_1');
    expect(priv).toMatchObject({ feedBucket: 'private', isBoosted: false, yad2UpdatedAt: '2026-12-07T08:00:00Z' });
    expect(boost).toMatchObject({ feedBucket: 'boosted', isBoosted: true });
    expect(agTop).toMatchObject({ feedBucket: 'boosted', isBoosted: true });
  });

  it('Classifies delisted / removed detail pages cleanly without false human-gate blocks', () => {
    const targetUrl = 'https://www.yad2.co.il/realestate/item/gone123';
    expect(Yad2Parser.classifyYad2PageAnomaly({
      mode: 'detail',
      httpStatus: 404,
      targetUrl,
      url: targetUrl,
      extractedOk: false
    })).toMatchObject({ blocked: false, delisted: true, code: 'listing_removed' });

    expect(Yad2Parser.classifyYad2PageAnomaly({
      mode: 'detail',
      httpStatus: 410,
      targetUrl,
      url: targetUrl,
      extractedOk: false
    })).toMatchObject({ blocked: false, delisted: true, code: 'listing_removed' });

    expect(Yad2Parser.classifyYad2PageAnomaly({
      mode: 'detail',
      httpStatus: 200,
      targetUrl,
      url: 'https://www.yad2.co.il/realestate/forsale',
      extractedOk: false
    })).toMatchObject({ blocked: false, delisted: true, code: 'listing_removed' });

    expect(Yad2Parser.classifyYad2PageAnomaly({
      mode: 'detail',
      httpStatus: 200,
      targetUrl,
      url: targetUrl,
      title: 'המודעה הוסרה | יד2',
      bodyText: 'אופס, המודעה הוסרה או אינה פעילה',
      extractedOk: false
    })).toMatchObject({ blocked: false, delisted: true, code: 'listing_removed' });

    // Real anti-bot / rate-limit blocks must still pause
    expect(Yad2Parser.classifyYad2PageAnomaly({
      mode: 'detail',
      httpStatus: 403,
      targetUrl,
      url: targetUrl,
      extractedOk: false
    })).toMatchObject({ blocked: true, delisted: false, code: 'http_blocked' });

    expect(Yad2Parser.classifyYad2PageAnomaly({
      mode: 'detail',
      httpStatus: 200,
      targetUrl,
      url: targetUrl,
      title: 'ShieldSquare Captcha',
      hasChallengeWidget: true,
      extractedOk: false
    })).toMatchObject({ blocked: true, delisted: false, code: 'captcha_or_challenge' });
  });

  it('evaluatePass1PageStop enforces baseline full sweep, 40:1 small-search full re-sweep, and seen watermark ignoring boosted ads', () => {
    const known = new Set(['yad2:k1', 'yad2:k2']);

    // 1. Baseline not completed -> always baseline_full, never stops early
    expect(Yad2Parser.evaluatePass1PageStop({
      pageNum: 2,
      totalPages: 12,
      listings: [{ sourceId: 'k1', isBoosted: false }],
      preRunKnownIds: known,
      baselineCompleted: false,
      isDateSorted: true,
      consecutiveSeenPagesSoFar: 1
    })).toMatchObject({ stop: false, mode: 'baseline_full', reason: null });

    // 2. Small search (<= 6 pages) after baseline -> always small_full
    expect(Yad2Parser.evaluatePass1PageStop({
      pageNum: 3,
      totalPages: 5,
      listings: [{ sourceId: 'k1', isBoosted: false }],
      preRunKnownIds: known,
      baselineCompleted: true,
      isDateSorted: true,
      smallSearchMaxPages: 6,
      consecutiveSeenPagesSoFar: 1
    })).toMatchObject({ stop: false, mode: 'small_full', reason: null });

    // 3. Large date-sorted search (> 6 pages): unseen boosted item + seen non-boosted items increments watermark streak and stops on page 2
    const step1 = Yad2Parser.evaluatePass1PageStop({
      pageNum: 2,
      totalPages: 10,
      listings: [
        { sourceId: 'unseen_boosted', isBoosted: true },
        { sourceId: 'k1', isBoosted: false }
      ],
      preRunKnownIds: known,
      baselineCompleted: true,
      isDateSorted: true,
      smallSearchMaxPages: 6,
      watermarkConsecutivePages: 2,
      consecutiveSeenPagesSoFar: 0
    });
    expect(step1).toMatchObject({
      stop: false,
      mode: 'incremental_watermark',
      nextConsecutiveSeenPages: 1,
      newNonBoostedCount: 0
    });

    const step2 = Yad2Parser.evaluatePass1PageStop({
      pageNum: 3,
      totalPages: 10,
      listings: [
        { sourceId: 'unseen_boosted_2', isBoosted: true },
        { sourceId: 'k2', isBoosted: false }
      ],
      preRunKnownIds: known,
      baselineCompleted: true,
      isDateSorted: true,
      smallSearchMaxPages: 6,
      watermarkConsecutivePages: 2,
      consecutiveSeenPagesSoFar: step1.nextConsecutiveSeenPages
    });
    expect(step2).toMatchObject({
      stop: true,
      reason: 'seen_watermark',
      mode: 'incremental_watermark',
      nextConsecutiveSeenPages: 2
    });
  });
});
