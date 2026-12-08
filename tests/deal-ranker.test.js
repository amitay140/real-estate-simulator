import { describe, it, expect } from 'vitest';
import * as DealRanker from '../src/core/deal-ranker.js';
import * as MarketEngine from '../src/core/market-engine.js';
import * as SimEngine from '../src/core/sim-engine.js';
import { createLogger } from '../src/core/app-logger.js';

describe('DealRanker — Address Parsing, Snapshots, Gov Enrichment, Cache Adapters & Ranking', () => {
  it('parseIsraeliAddress splits Hebrew streets, house numbers, suffixes & detects incomplete addresses', () => {
    const p1 = DealRanker.parseIsraeliAddress('רחוב החשמונאים 10, רמת גן');
    expect(p1.street).toBe('החשמונאים');
    expect(p1.houseNumber).toBe('10');
    expect(p1.city).toBe('רמת גן');
    expect(p1.hasExactAddress).toBe(true);

    const p2 = DealRanker.parseIsraeliAddress('ביאליק 25א, רמת גן');
    expect(p2.street).toBe('ביאליק');
    expect(p2.houseNumber).toBe('25');
    expect(p2.suffix).toBe('א');
    expect(p2.hasExactAddress).toBe(true);

    const p3 = DealRanker.parseIsraeliAddress('מרכז העיר א, רמת גן');
    expect(p3.hasExactAddress).toBe(false);
    expect(p3.houseNumber).toBe('');
  });

  it('mergeListingSnapshots tracks price drops, days on market & preserves Pass-2 descriptions', () => {
    const week1 = [{
      url: 'https://www.yad2.co.il/item/abc123',
      address: 'החשמונאים 10, רמת גן',
      price: '₪2,350,000',
      sqm: 68,
      rooms: 3,
      description: 'דירה ישנה עם 80% חתימות לפינוי בינוי',
      capturedAt: '2026-10-01T10:00:00Z'
    }];
    const r1 = DealRanker.mergeListingSnapshots([], week1);
    expect(r1.listings).toHaveLength(1);
    expect(r1.addedCount).toBe(1);
    expect(r1.listings[0].canonicalId).toBe('yad2:abc123');

    const week3 = [{
      url: 'https://www.yad2.co.il/item/abc123',
      address: 'החשמונאים 10, רמת גן',
      price: 2200000,
      sqm: 68,
      rooms: 3,
      description: '',
      capturedAt: '2026-10-15T10:00:00Z'
    }];
    const r2 = DealRanker.mergeListingSnapshots(r1.listings, week3);
    expect(r2.listings).toHaveLength(1);
    expect(r2.priceDropsCount).toBe(1);
    const item = r2.listings[0];
    expect(item.snapshots).toHaveLength(2);
    expect(item.priceDeltaIls).toBeCloseTo(-150000, 5);
    expect(item.daysOnMarket).toBe(14);
    expect(item.description).toContain('80% חתימות');
  });

  it('Enriches via OverAPI + ranks GIS-approved old above unapproved & disqualifies already-renewed', async () => {
    const mockOverApi = {
      lookupAddress: async ({ street, number }) => {
        if (street === 'המבדיל' && number === '22') {
          return { ok: true, first: { identity: { gush: 6204, helka: 410, point: { lon: 34.8163, lat: 32.0921 } }, sources: { gazetteer: { fields: { building_year_min: 1965, n_dwellings: 19 } } }, stat_area: { socio: { eshkol: 7 } } } };
        }
        if (street === 'סמדר' && number === '3') {
          return { ok: true, first: { identity: { gush: 6203, helka: 138, point: { lon: 34.8142, lat: 32.0941 } }, sources: { gazetteer: { fields: { building_year_min: 2024, n_dwellings: 67 } } }, stat_area: { socio: { eshkol: 9 } } } };
        }
        if (street === 'החשמונאים' && number === '10') {
          return { ok: true, first: { identity: { gush: 6128, helka: 733, point: { lon: 34.8120, lat: 32.0810 } }, sources: { gazetteer: { fields: { building_year_min: 1968, n_dwellings: 12 } } }, stat_area: { socio: { eshkol: 8 } } } };
        }
        return { ok: true, first: null };
      },
      getParcelDeals: async () => ({ ok: true, data: [] }),
      getUrbanRenewalPolygons: async (lon, lat, opts) => {
        const d = (opts && opts.delta) || 0.005;
        if (Math.abs(lon - 34.8163) <= d) {
          return {
            ok: true,
            data: {
              type: 'FeatureCollection',
              features: [{
                type: 'Feature',
                properties: { ShemMitcha: 'המבדיל', TeurMaslul: 'פינוי בינוי', taarichTok: '2017-07-18', yachadKaya: '55', yachadMutz: '180' },
                geometry: { type: 'Polygon', coordinates: [[[34.815, 32.091], [34.818, 32.091], [34.818, 32.093], [34.815, 32.093], [34.815, 32.091]]] }
              }]
            }
          };
        }
        return { ok: true, data: { type: 'FeatureCollection', features: [] } };
      }
    };

    const batch = DealRanker.mergeListingSnapshots([], [
      { id: '1', address: 'המבדיל 22, רמת גן', price: 1850000, sqm: 65, rooms: 3 },
      { id: '2', address: 'סמדר 3, רמת גן', price: 3200000, sqm: 95, rooms: 4 },
      { id: '3', address: 'החשמונאים 10, רמת גן', price: 2250000, sqm: 68, rooms: 3, llm: { pb_stage_claimed: 'approved' } }
    ]).listings;

    const enriched = await DealRanker.enrichListingsWithGovData(batch, {
      overApi: mockOverApi,
      marketEngine: MarketEngine,
      neighborhoodOldMedianPpsqm: 31000
    });

    const ranked = DealRanker.scoreAndRankListings(enriched, {
      runSimulation: SimEngine.runSimulation,
      calcIsraeliPurchaseTax: SimEngine.calcIsraeliPurchaseTax,
      neighborhoodNewPpsqm: 38000,
      extraInteriorSqm: 12
    });

    expect(ranked).toHaveLength(3);
    expect(ranked[0].street).toBe('המבדיל');
    expect(ranked[0].gov.gisStatus).toBe('approved');
    expect(ranked[0].score.inferredPbYear).toBe(6);
    expect(['A', 'B']).toContain(ranked[0].score.dealGrade);

    expect(ranked[1].street).toBe('החשמונאים');
    expect(ranked[1].score.inferredPbYear).toBe(12);
    expect(ranked[1].credibilityWarning).toContain('סתירה');

    expect(ranked[2].street).toBe('סמדר');
    expect(ranked[2].disqualified).toBe(true);
    expect(ranked[2].score.dealGrade).toBe('Disqualified');
  });

  it('Phase 5F Real-World Audit Regressions: 1-shot city GIS, per-neighborhood benchmarks, sqm cap, suspicious price & duplicate demotion', async () => {
    let gisCalls = 0;
    const mockOverApi5F = {
      searchDeals: async ({ neighbourhood }) => {
        if (neighbourhood === 'מרכז העיר ג') {
          return {
            ok: true,
            data: [
              { date: '2025-05-01', amount: 2200000, nature: 'דירה בבית קומות', area_sqm: 70, rooms: 3, year_built: 1965, portion_fraction: 1 },
              { date: '2025-06-01', amount: 3650000, nature: 'דירה בבית קומות', area_sqm: 90, rooms: 4, year_built: 2024, portion_fraction: 1 },
              { date: '2025-07-01', amount: 3700000, nature: 'דירה בבית קומות', area_sqm: 90, rooms: 4, year_built: 2024, portion_fraction: 1 },
              { date: '2025-08-01', amount: 2250000, nature: 'דירה בבית קומות', area_sqm: 70, rooms: 3, year_built: 1968, portion_fraction: 1 },
              { date: '2025-09-01', amount: 3680000, nature: 'דירה בבית קומות', area_sqm: 90, rooms: 4, year_built: 2025, portion_fraction: 1 }
            ]
          };
        }
        if (neighbourhood === 'רמת עמידר') {
          return {
            ok: true,
            data: [
              { date: '2025-05-01', amount: 2000000, nature: 'דירה בבית קומות', area_sqm: 68, rooms: 3, year_built: 1960, portion_fraction: 1 },
              { date: '2025-06-01', amount: 2600000, nature: 'דירה בבית קומות', area_sqm: 90, rooms: 4, year_built: 2024, portion_fraction: 1 },
              { date: '2025-07-01', amount: 2650000, nature: 'דירה בבית קומות', area_sqm: 90, rooms: 4, year_built: 2024, portion_fraction: 1 },
              { date: '2025-08-01', amount: 2050000, nature: 'דירה בבית קומות', area_sqm: 68, rooms: 3, year_built: 1965, portion_fraction: 1 },
              { date: '2025-09-01', amount: 2610000, nature: 'דירה בבית קומות', area_sqm: 90, rooms: 4, year_built: 2025, portion_fraction: 1 }
            ]
          };
        }
        return { ok: true, data: [] };
      },
      lookupAddress: async ({ street, number }) => {
        if (street === 'דרך בן גוריון' && number === '104') {
          return { ok: true, first: { identity: { gush: 6125, helka: 492, point: { lon: 34.8215, lat: 32.0842 } }, sources: { gazetteer: { fields: { building_year_min: 1950, n_dwellings: 12 } } } } };
        }
        if (street === 'שדרות הרב לוין' && number === '16') {
          return { ok: true, first: { identity: { gush: 6183, helka: 71, point: { lon: 34.8348, lat: 32.0700 } }, sources: { gazetteer: { fields: { building_year_min: 1980, n_dwellings: 16 } } } } };
        }
        return { ok: true, first: null };
      },
      getParcelDeals: async (gush, helka) => {
        if (String(gush) === '6125' && String(helka) === '492') {
          return { ok: true, data: [{ date: '2016-06-20', amount: 600000, nature: 'דירה בבית קומות', area_sqm: 47, rooms: 2.5, year_built: 1950, portion_fraction: 0.5 }] };
        }
        return { ok: true, data: [{ date: '2021-07-01', amount: 1800000, nature: 'דירה בבית קומות', area_sqm: 74, rooms: 4, year_built: 1980, portion_fraction: 1 }] };
      },
      getUrbanRenewalPolygonsInBbox: async () => {
        gisCalls++;
        return {
          ok: true,
          data: {
            type: 'FeatureCollection',
            features: [{
              type: 'Feature',
              properties: { ShemMitcha: 'הרואה הגת רמת גן', TeurMaslul: 'פינוי בינוי', taarichTok: '', yachadKaya: '107', yachadMutz: '326' },
              geometry: { type: 'Polygon', coordinates: [[[34.820, 32.083], [34.823, 32.083], [34.823, 32.085], [34.820, 32.085], [34.820, 32.083]]] }
            }]
          }
        };
      }
    };

    const batch = DealRanker.mergeListingSnapshots([], [
      { id: 'levin', address: 'שדרות הרב לוין 16, רמת גן', neighbourhood: 'רמת עמידר', price: 1000000, sqm: 76, rooms: 3 },
      { id: 'bg104', address: 'דרך בן גוריון 104, רמת גן', neighbourhood: "שכונת בן גוריון, מרכז העיר ג'", price: 1899000, sqm: 95, rooms: 3 },
      { id: 'unv1', address: 'רמת גן, רמת עמידר, רמת גן', neighbourhood: 'רמת עמידר', price: 1990000, sqm: 110, rooms: 4 },
      { id: 'unv2', address: 'אריה בן אליעזר, רמת גן', neighbourhood: 'רמת עמידר', price: 1990000, sqm: 110, rooms: 4 }
    ]).listings;

    const unv1Norm = batch.find((b) => b.sourceId === 'unv1');
    expect(unv1Norm.street).toBe('');
    expect(unv1Norm.hasExactAddress).toBe(false);

    const enriched = await DealRanker.enrichListingsWithGovData(batch, {
      overApi: mockOverApi5F,
      marketEngine: MarketEngine
    });
    expect(gisCalls).toBe(1);

    const ranked = DealRanker.scoreAndRankListings(enriched, {
      runSimulation: SimEngine.runSimulation,
      calcIsraeliPurchaseTax: SimEngine.calcIsraeliPurchaseTax,
      neighborhoodNewPpsqm: 36000,
      extraInteriorSqm: 12
    });

    expect(ranked[0].sourceId).toBe('bg104');
    expect(ranked[0].gov.gisStatus).toBe('declared_in_progress');
    expect(ranked[0].isSqmInflated).toBe(true);
    expect(ranked[0].score.effectiveSqm).toBe(54);
    expect(ranked[0].score.usedNewPpsqm).toBeGreaterThan(40000);

    const levin = ranked.find((r) => r.sourceId === 'levin');
    expect(levin.isSuspiciousPrice).toBe(true);
    expect(levin.score.rankTier).toBe(2);
    expect(levin.score.usedNewPpsqm).toBeLessThan(31000);

    const unv1 = ranked.find((r) => r.sourceId === 'unv1');
    const unv2 = ranked.find((r) => r.sourceId === 'unv2');
    expect(unv1.isLikelyDuplicate).toBe(true);
    expect(unv1.score.rankTier).toBe(2);
    expect(unv2.isLikelyDuplicate).toBe(false);
    expect(unv2.score.rankTier).toBe(1);
  });

  it('Persistent 30d/LRU Parcel Cache avoids repeat API calls, enforces TTL & LRU cap, and emits Pipeline Scorecard', async () => {
    const storeMem = {};
    const mockParcelStore = {
      getItem: (k) => (k in storeMem ? storeMem[k] : null),
      setItem: (k, v) => { storeMem[k] = String(v); },
      removeItem: (k) => { delete storeMem[k]; }
    };
    let lookupCalls = 0;
    const mockApi = {
      lookupAddress: async ({ number }) => {
        lookupCalls++;
        return {
          ok: true,
          first: {
            identity: { gush: 6204, helka: Number(number) || 10, point: { lon: 34.8163, lat: 32.0921 } },
            sources: { gazetteer: { fields: { building_year_min: 1965, n_dwellings: 16 } } }
          }
        };
      },
      getParcelDeals: async () => ({ ok: true, data: [{ date: '2025-05-01', amount: 2200000, nature: 'דירה בבית קומות', area_sqm: 68, rooms: 3, year_built: 1965, portion_fraction: 1 }] }),
      getUrbanRenewalPolygonsInBbox: async () => ({ ok: true, data: { type: 'FeatureCollection', features: [] } })
    };

    const batch = DealRanker.mergeListingSnapshots([], [
      { id: 'c1', address: 'המבדיל 22, רמת גן', price: 1950000, sqm: 68, rooms: 3 }
    ]).listings;

    const testLogger = createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
    const t0 = 1700000000000;

    const r1 = await DealRanker.enrichListingsWithGovData(batch, {
      overApi: mockApi,
      marketEngine: MarketEngine,
      parcelStorageImpl: mockParcelStore,
      logger: testLogger,
      nowMs: t0
    });
    expect(lookupCalls).toBe(1);
    expect(r1.scorecard.cacheMisses).toBe(1);
    expect(r1.scorecard.cacheHits).toBe(0);

    const r2 = await DealRanker.enrichListingsWithGovData(batch, {
      overApi: mockApi,
      marketEngine: MarketEngine,
      parcelStorageImpl: mockParcelStore,
      logger: testLogger,
      nowMs: t0 + 10 * 24 * 60 * 60 * 1000
    });
    expect(lookupCalls).toBe(1);
    expect(r2[0].gov.fromParcelCache).toBe(true);
    expect(r2.scorecard.cacheHits).toBe(1);
    expect(r2.scorecard.cacheHitRate).toBe(100);
    expect(testLogger.getLatestRun().cacheHitRate).toBe(100);

    const r3 = await DealRanker.enrichListingsWithGovData(batch, {
      overApi: mockApi,
      marketEngine: MarketEngine,
      parcelStorageImpl: mockParcelStore,
      logger: testLogger,
      nowMs: t0 + 31 * 24 * 60 * 60 * 1000
    });
    expect(lookupCalls).toBe(2);
    expect(r3.scorecard.cacheMisses).toBe(1);

    const stats = DealRanker.getParcelCacheStats(mockParcelStore, t0 + 31 * 24 * 60 * 60 * 1000);
    expect(stats.active).toBe(1);
    expect(stats.maxEntries).toBe(800);
    expect(stats.ttlDays).toBe(30);
  });

  it('Pluggable parcelCacheAdapter + gisCacheAdapter + canonical cityBbox reuse across delta runs', async () => {
    const parcelMap = new Map();
    const gisMap = new Map();
    let gisCalls = 0;
    let parcelLookups = 0;
    /** @type {{ minLon: number, minLat: number, maxLon: number, maxLat: number } | null} */
    let lastGisBbox = null;

    const parcelCacheAdapter = {
      get: async (key) => parcelMap.get(key) || null,
      set: async (key, entry) => { parcelMap.set(key, entry); }
    };
    const gisCacheAdapter = {
      get: async (cityKey) => gisMap.get(cityKey) || null,
      set: async (cityKey, fc) => { gisMap.set(cityKey, fc); }
    };

    const mockApi = {
      lookupAddress: async ({ street, number }) => {
        parcelLookups++;
        return {
          ok: true,
          first: {
            identity: { gush: 6204, helka: Number(number), point: { lon: 34.8163, lat: 32.0921 } },
            sources: { gazetteer: { fields: { building_year_min: 1965, n_dwellings: 12 } } }
          }
        };
      },
      getParcelDeals: async () => ({ ok: true, data: [] }),
      getUrbanRenewalPolygonsInBbox: async (minLon, minLat, maxLon, maxLat) => {
        gisCalls++;
        lastGisBbox = { minLon, minLat, maxLon, maxLat };
        return {
          ok: true,
          data: {
            type: 'FeatureCollection',
            features: [{
              type: 'Feature',
              properties: { ShemMitcha: 'המבדיל', taarichTok: '2017-07-18', yachadKaya: '55', yachadMutz: '180' },
              geometry: { type: 'Polygon', coordinates: [[[34.815, 32.091], [34.818, 32.091], [34.818, 32.093], [34.815, 32.093], [34.815, 32.091]]] }
            }]
          }
        };
      }
    };

    expect(DealRanker.resolveCanonicalCity('תל-אביב')).toBe('תל אביב -יפו');
    expect(DealRanker.getCanonicalCityBbox('רמת גן')).toBeTruthy();

    const batch1 = DealRanker.mergeListingSnapshots([], [
      { id: 'p1', address: 'המבדיל 22, רמת גן', price: 1900000, sqm: 65, rooms: 3 }
    ]).listings;
    await DealRanker.enrichListingsWithGovData(batch1, {
      overApi: mockApi,
      marketEngine: MarketEngine,
      parcelCacheAdapter,
      gisCacheAdapter
    });
    expect(gisCalls).toBe(1);
    expect(parcelLookups).toBe(1);
    // Expanded to canonical Ramat Gan bbox even for a 1-building batch
    expect(lastGisBbox.minLon).toBeLessThanOrEqual(34.795);
    expect(lastGisBbox.maxLon).toBeGreaterThanOrEqual(34.858);

    // Second run with a DIFFERENT building in Ramat Gan reuses city-wide GIS cache -> 0 GIS calls!
    const batch2 = DealRanker.mergeListingSnapshots([], [
      { id: 'p2', address: 'המבדיל 24, רמת גן', price: 1950000, sqm: 67, rooms: 3 }
    ]).listings;
    const res2 = await DealRanker.enrichListingsWithGovData(batch2, {
      overApi: mockApi,
      marketEngine: MarketEngine,
      parcelCacheAdapter,
      gisCacheAdapter
    });
    expect(gisCalls).toBe(1);
    expect(parcelLookups).toBe(2);
    expect(res2[0].gov.gisStatus).toBe('approved');
  });

  it('Phase N4: Unified GIS contradictions, negation-safe severe red-flag demotion & buildExecutiveVerdict', () => {
    const listings = DealRanker.mergeListingSnapshots([], [
      {
        id: 'silent_alpha',
        address: 'המבדיל 22, רמת גן',
        price: 1750000,
        sqm: 68,
        rooms: 3,
        description: 'דירת ירושה שמורה, ללא דייר מוגן, ללא דמי מפתח, אין דייר מוגן, לא דייר מוגן, נקייה מדייר מוגן, אין דמי מפתח.',
        gov: { status: 'verified', ageClass: 'verified_old', gisStatus: 'approved', parcelKey: '6204/410', govMapUrl: 'https://www.govmap.gov.il/?q=6204/410', gisComplex: { name: 'המבדיל', planName: '506-111' } },
        llm: { pb_stage_claimed: 'none', claimed_extra_sqm: null, claimed_developer: null, condition: 'livable', red_flags: [], summary_he: 'דירה שקטה.' }
      },
      {
        id: 'severe_trap_raw',
        address: 'ביאליק 10, רמת גן',
        price: 1650000,
        sqm: 70,
        rooms: 3,
        description: 'הזדמנות! דירה עם דייר מוגן בדמי מפתח וזכות מגורים לכל החיים במתחם מאושר.',
        gov: { status: 'verified', ageClass: 'verified_old', gisStatus: 'approved', parcelKey: '6128/10' }
      },
      {
        id: 'severe_trap_llm',
        address: 'הרצל 20, רמת גן',
        price: 1700000,
        sqm: 70,
        rooms: 3,
        description: 'ללא דייר מוגן, נמכרת בשותפות במושע וחלק מדירה.',
        gov: { status: 'verified', ageClass: 'verified_old', gisStatus: 'approved', parcelKey: '6128/20' },
        llm: { pb_stage_claimed: 'approved', claimed_extra_sqm: 15, claimed_developer: null, condition: 'livable', red_flags: ['בעלות חלקית'], summary_he: 'חלק מדירה.' }
      },
      {
        id: 'contradiction_permit',
        address: 'הרואה 30, רמת גן',
        price: 2050000,
        sqm: 68,
        rooms: 3,
        description: 'היתר בקרוב ממש! פינוי בינוי.',
        gov: { status: 'verified', ageClass: 'verified_old', gisStatus: 'outside', parcelKey: '6129/30' },
        llm: { pb_stage_claimed: 'permit_soon', claimed_extra_sqm: 12, claimed_developer: null, condition: 'livable', red_flags: [], summary_he: 'טוען להיתר.' }
      },
      {
        id: 'contradiction_deposited',
        address: 'עוזיאל 40, רמת גן',
        price: 2100000,
        sqm: 68,
        rooms: 3,
        description: 'תב"ע הופקדה.',
        gov: { status: 'verified', ageClass: 'verified_old', gisStatus: 'outside', parcelKey: '6130/40' },
        llm: { pb_stage_claimed: 'deposited', claimed_extra_sqm: null, claimed_developer: null, condition: 'unknown', red_flags: [], summary_he: 'טוען להפקדה.' }
      },
      {
        id: 'renewed_claiming_pb',
        address: 'סמדר 3, רמת גן',
        price: 2900000,
        sqm: 85,
        rooms: 4,
        description: 'בניין בפינוי בינוי מתקדם.',
        gov: { status: 'verified', ageClass: 'already_new_or_renewed', isMixedEra: true, gisStatus: 'outside', parcelKey: '6203/138' },
        llm: { pb_stage_claimed: 'early_talk', claimed_extra_sqm: null, claimed_developer: null, condition: 'renovated', red_flags: [], summary_he: 'טוען לפ"ב.' }
      }
    ]).listings;

    const scored = DealRanker.scoreAndRankListings(listings, {
      runSimulation: SimEngine.runSimulation,
      calcIsraeliPurchaseTax: SimEngine.calcIsraeliPurchaseTax,
      neighborhoodNewPpsqm: 42000,
      extraInteriorSqm: 12
    });

    const alpha = scored.find((l) => l.sourceId === 'silent_alpha');
    expect(alpha.hasSevereRedFlag).toBe(false);
    expect(alpha.isSilentGisAlpha).toBe(true);
    expect(alpha.score.rankTier).toBe(0);
    expect(['A', 'B']).toContain(alpha.score.dealGrade);

    const trapRaw = scored.find((l) => l.sourceId === 'severe_trap_raw');
    expect(trapRaw.hasSevereRedFlag).toBe(true);
    expect(trapRaw.score.rankTier).toBe(2);
    expect(trapRaw.score.dealGrade).toBe('C');
    expect(trapRaw.dataQualityWarnings.some((w) => w.includes('דגל סיכון חמור'))).toBe(true);

    const trapLlm = scored.find((l) => l.sourceId === 'severe_trap_llm');
    expect(trapLlm.hasSevereRedFlag).toBe(true);
    expect(trapLlm.score.rankTier).toBe(2);
    expect(trapLlm.score.dealGrade).toBe('C');
    expect(trapLlm.severeRedFlags).toContain('בעלות חלקית');
    expect(trapLlm.severeRedFlags).toContain('שותפות במושע');

    const cPermit = scored.find((l) => l.sourceId === 'contradiction_permit');
    expect(cPermit.credibilityStatus).toBe('mismatch');
    expect(cPermit.credibilityWarning).toContain('סתירה');

    const cDep = scored.find((l) => l.sourceId === 'contradiction_deposited');
    expect(cDep.credibilityStatus).toBe('mismatch');
    expect(cDep.credibilityWarning).toContain('סתירה');

    const cRenewed = scored.find((l) => l.sourceId === 'renewed_claiming_pb');
    expect(cRenewed.disqualified).toBe(true);
    expect(cRenewed.credibilityStatus).toBe('mismatch');
    expect(cRenewed.credibilityWarning).toContain('סתירה');

    const verdict = DealRanker.buildExecutiveVerdict(scored);
    expect(verdict.counts).toEqual({
      total: 6,
      verified: 6,
      silentAlphaCount: 1,
      contradictionsCount: 3,
      severeFlagsCount: 2,
      duplicatesCount: 0
    });
    expect(verdict.topPicks[0].sourceId).toBe('silent_alpha');
    expect(verdict.topPicks.some((p) => p.hasSevereRedFlag)).toBe(false);
    expect(verdict.topPicks[0].nextStepHe).toContain('506-111');
  });

  it('detectSevereRedFlags handles Hebrew plurals, masculine נקי, and chained negations accurately', () => {
    expect(DealRanker.detectSevereRedFlags({ description: 'דירה עם דיירים מוגנים בבניין' })).toEqual({
      hasSevereRedFlag: true,
      matchedFlags: ['דייר מוגן']
    });
    expect(DealRanker.detectSevereRedFlags({ description: 'נמכר חלק מהדירה בלבד' })).toEqual({
      hasSevereRedFlag: true,
      matchedFlags: ['חלק מדירה']
    });
    expect(DealRanker.detectSevereRedFlags({ description: 'נכס נקי מדייר מוגן, ללא דייר מוגן ודמי מפתח, ללא זכות מגורים לכל החיים' })).toEqual({
      hasSevereRedFlag: false,
      matchedFlags: []
    });
    // Positive trap after negated clause must still trigger!
    const mixed = DealRanker.detectSevereRedFlags({ description: 'ללא דייר מוגן, אך נמכרת בדמי מפתח' });
    expect(mixed.hasSevereRedFlag).toBe(true);
    expect(mixed.matchedFlags).toEqual(['דמי מפתח']);
  });

  it('Area-scope filtering expands location aliases, retains blank-neighborhood same-city ads, counts cities, and scores per cityBenchmarks', () => {
    const locationsCities = {
      '8600': {
        name: 'רמת גן',
        neighborhoods: {
          '1477': { name: 'מרכז העיר א', aliases: ["מרכז העיר א'", 'חשמונאים'] },
          '235': { name: 'הגפן', aliases: [] }
        }
      }
    };
    const listings = [
      { sourceId: 'rg_syn', city: 'רמת גן', neighbourhood: 'חשמונאים', price: 2100000, sqm: 70, rooms: 3 },
      { sourceId: 'rg_blank', city: 'רמת גן', neighbourhood: '', price: 2200000, sqm: 70, rooms: 3 },
      { sourceId: 'rg_other', city: 'רמת גן', neighbourhood: 'נווה יהושע', price: 2050000, sqm: 68, rooms: 3 },
      { sourceId: 'rh_1', city: 'רחובות', neighbourhood: 'שעריים', price: 1850000, sqm: 75, rooms: 3 }
    ];

    const expanded = DealRanker.expandSelectedNeighbourhoodTerms(['מרכז העיר א'], 8600, locationsCities);
    expect(expanded).toContain('חשמונאים');

    const activeScoped = DealRanker.filterListingsByAreaScope(listings, {
      mode: 'active',
      city: 'רמת גן',
      cityCode: 8600,
      selectedNeighbourhoods: ['מרכז העיר א'],
      locationsCities
    });
    expect(activeScoped.map((x) => x.sourceId)).toEqual(['rg_syn', 'rg_blank']);

    const cityScoped = DealRanker.filterListingsByAreaScope(listings, { mode: 'city', city: 'רחובות' });
    expect(cityScoped.map((x) => x.sourceId)).toEqual(['rh_1']);

    const allScoped = DealRanker.filterListingsByAreaScope(listings, { mode: 'all' });
    expect(allScoped).toHaveLength(4);

    expect(DealRanker.summarizeListingCityCounts(listings)).toEqual([
      { city: 'רמת גן', count: 3 },
      { city: 'רחובות', count: 1 }
    ]);

    const scored = DealRanker.scoreAndRankListings(listings, {
      neighborhoodNewPpsqm: 42000,
      cityBenchmarks: { 'רמת גן': 42000, 'רחובות': 28000 }
    });
    const rgScored = scored.find((x) => x.sourceId === 'rg_syn');
    const rhScored = scored.find((x) => x.sourceId === 'rh_1');
    expect(rgScored?.score?.usedNewPpsqm).toBe(42000);
    expect(rhScored?.score?.usedNewPpsqm).toBe(28000);
  });

  it('prioritizePass2Candidates ranks best ₪/m² first across pages, exempts price_changed/starred/GIS, and skips overpriced & renewed ads', () => {
    const candidates = [
      {
        canonicalId: 'yad2:tiny_p1',
        url: 'https://www.yad2.co.il/realestate/item/tiny_p1',
        reason: 'new',
        listing: { canonicalId: 'yad2:tiny_p1', city: 'רמת גן', price: 1950000, sqm: 55, hasExactAddress: true }
      },
      {
        canonicalId: 'yad2:low_ppsqm_p3',
        url: 'https://www.yad2.co.il/realestate/item/low_ppsqm_p3',
        reason: 'new',
        listing: { canonicalId: 'yad2:low_ppsqm_p3', city: 'רמת גן', price: 2050000, sqm: 85, hasExactAddress: true }
      },
      {
        canonicalId: 'yad2:overpriced_tail',
        url: 'https://www.yad2.co.il/realestate/item/overpriced_tail',
        reason: 'new',
        listing: { canonicalId: 'yad2:overpriced_tail', city: 'רמת גן', price: 3200000, sqm: 70, hasExactAddress: true }
      },
      {
        canonicalId: 'yad2:overpriced_drop',
        url: 'https://www.yad2.co.il/realestate/item/overpriced_drop',
        reason: 'price_changed',
        prevPrice: 3250000,
        listing: { canonicalId: 'yad2:overpriced_drop', city: 'רמת גן', price: 3000000, sqm: 70 }
      },
      {
        canonicalId: 'yad2:overpriced_starred',
        url: 'https://www.yad2.co.il/realestate/item/overpriced_starred',
        reason: 'new',
        listing: { canonicalId: 'yad2:overpriced_starred', city: 'רמת גן', price: 3000000, sqm: 70, starred: true }
      },
      {
        canonicalId: 'yad2:overpriced_gis',
        url: 'https://www.yad2.co.il/realestate/item/overpriced_gis',
        reason: 'new',
        listing: { canonicalId: 'yad2:overpriced_gis', city: 'רמת גן', price: 3000000, sqm: 70, gov: { gisStatus: 'approved', ageClass: 'verified_old' } }
      },
      {
        canonicalId: 'yad2:renewed',
        url: 'https://www.yad2.co.il/realestate/item/renewed',
        reason: 'new',
        listing: { canonicalId: 'yad2:renewed', city: 'רמת גן', price: 2100000, sqm: 80, gov: { ageClass: 'already_new_or_renewed' } }
      },
      {
        canonicalId: 'yad2:delisted',
        url: 'https://www.yad2.co.il/realestate/item/delisted',
        reason: 'new',
        listing: { canonicalId: 'yad2:delisted', city: 'רמת גן', price: 2000000, sqm: 80, listingStatus: 'delisted' }
      }
    ];

    const res = DealRanker.prioritizePass2Candidates(candidates, {
      defaultNewPpsqm: 42000,
      cityBenchmarks: { 'רמת גן': 42000 },
      skipOverpricedRatio: 1.15
    });

    expect(res.skippedOverpriced.map((x) => x.canonicalId)).toEqual(['yad2:overpriced_tail']);
    expect(res.skippedDisqualified.map((x) => x.canonicalId)).toEqual(['yad2:renewed', 'yad2:delisted']);

    const ids = res.queue.map((x) => x.canonicalId);
    expect(ids.indexOf('yad2:low_ppsqm_p3')).toBeLessThan(ids.indexOf('yad2:tiny_p1'));
    expect(ids).toContain('yad2:overpriced_drop');
    expect(ids).toContain('yad2:overpriced_starred');
    expect(ids).toContain('yad2:overpriced_gis');
  });

  it('selectWatchlistRefreshCandidates filters by cohort, staleness, excludeIds & forceAllFresh; mergeListingSnapshots revives & scoreAndRankListings disqualifies delisted', () => {
    const nowMs = Date.parse('2026-12-10T10:00:00.000Z');
    const staleIso = '2026-12-03T10:00:00.000Z';
    const freshIso = '2026-12-09T10:00:00.000Z';

    const pool = [
      {
        canonicalId: 'yad2:wl_starred',
        url: 'https://www.yad2.co.il/realestate/item/wl_starred',
        starred: true,
        lastCheckedAt: staleIso,
        disqualified: false,
        listingStatus: 'active',
        score: { dealGrade: 'C', irrSpreadPct: -5.0, isGisBacked: false, askingVsCompsPct: 18 }
      },
      {
        canonicalId: 'yad2:wl_grade_a',
        url: 'https://www.yad2.co.il/realestate/item/wl_grade_a',
        starred: false,
        lastCheckedAt: staleIso,
        disqualified: false,
        listingStatus: 'active',
        score: { dealGrade: 'A', irrSpreadPct: 3.2, isGisBacked: true, askingVsCompsPct: -8 }
      },
      {
        canonicalId: 'yad2:wl_gis_near',
        url: 'https://www.yad2.co.il/realestate/item/wl_gis_near',
        starred: false,
        lastCheckedAt: staleIso,
        disqualified: false,
        listingStatus: 'active',
        score: { dealGrade: 'C', irrSpreadPct: -4.2, isGisBacked: true, askingVsCompsPct: 12 }
      },
      {
        canonicalId: 'yad2:wl_near_c',
        url: 'https://www.yad2.co.il/realestate/item/wl_near_c',
        starred: false,
        lastCheckedAt: staleIso,
        disqualified: false,
        listingStatus: 'active',
        score: { dealGrade: 'C', irrSpreadPct: -2.1, isGisBacked: false, askingVsCompsPct: 5 }
      },
      {
        canonicalId: 'yad2:wl_deep_c',
        url: 'https://www.yad2.co.il/realestate/item/wl_deep_c',
        starred: false,
        lastCheckedAt: staleIso,
        disqualified: false,
        listingStatus: 'active',
        score: { dealGrade: 'C', irrSpreadPct: -6.5, isGisBacked: false, askingVsCompsPct: 22 }
      },
      {
        canonicalId: 'yad2:wl_fresh_b',
        url: 'https://www.yad2.co.il/realestate/item/wl_fresh_b',
        starred: false,
        lastCheckedAt: freshIso,
        disqualified: false,
        listingStatus: 'active',
        score: { dealGrade: 'B', irrSpreadPct: 0.5, isGisBacked: false, askingVsCompsPct: -2 }
      },
      {
        canonicalId: 'yad2:wl_delisted',
        url: 'https://www.yad2.co.il/realestate/item/wl_delisted',
        starred: true,
        lastCheckedAt: staleIso,
        disqualified: true,
        listingStatus: 'delisted',
        score: { dealGrade: 'Disqualified', irrSpreadPct: 4.0 }
      }
    ];

    const selected = DealRanker.selectWatchlistRefreshCandidates(pool, {
      nowMs,
      staleDays: 4,
      maxCandidates: 10,
      excludeIds: new Set(['yad2:wl_grade_a'])
    });
    expect(selected.map((c) => c.canonicalId)).toEqual([
      'yad2:wl_starred',
      'yad2:wl_gis_near',
      'yad2:wl_near_c'
    ]);
    expect(selected[0].cohortTag).toBe('starred');

    const forceSelected = DealRanker.selectWatchlistRefreshCandidates(pool, {
      nowMs,
      staleDays: 4,
      forceAllFresh: true
    });
    expect(forceSelected.map((c) => c.canonicalId)).toContain('yad2:wl_fresh_b');
    expect(forceSelected.map((c) => c.canonicalId)).not.toContain('yad2:wl_deep_c');
    expect(forceSelected.map((c) => c.canonicalId)).not.toContain('yad2:wl_delisted');

    // Lifecycle preservation & revival in mergeListingSnapshots + delisted disqualification in scoreAndRankListings
    const m1 = DealRanker.mergeListingSnapshots([], [{
      sourceId: 'rev1',
      url: 'https://www.yad2.co.il/realestate/item/rev1',
      city: 'רמת גן',
      street: 'ביאליק',
      houseNumber: '5',
      price: 2100000,
      sqm: 70,
      rooms: 3,
      starred: true,
      pass2FetchedAt: '2026-12-01T10:00:00Z',
      sourceSearchKeys: ['search_a'],
      listingStatus: 'delisted',
      delistedAt: '2026-12-02T10:00:00Z',
      delistedReason: 'yad2_removed',
      capturedAt: '2026-12-01T10:00:00Z'
    }]);
    const scoredDelisted = DealRanker.scoreAndRankListings(m1.listings, { neighborhoodNewPpsqm: 42000 });
    expect(scoredDelisted[0].disqualified).toBe(true);
    expect(scoredDelisted[0].isDelisted).toBe(true);
    expect(scoredDelisted[0].score.rankTier).toBe(3);

    // Seeing live again revives active state while preserving starred & pass2FetchedAt
    const m2 = DealRanker.mergeListingSnapshots(m1.listings, [{
      sourceId: 'rev1',
      price: 2050000,
      sqm: 70,
      rooms: 3,
      sourceSearchKeys: ['search_b'],
      capturedAt: '2026-12-05T10:00:00Z'
    }]);
    expect(m2.listings[0]).toMatchObject({
      starred: true,
      pass2FetchedAt: '2026-12-01T10:00:00Z',
      listingStatus: 'active',
      delistedAt: null,
      sourceSearchKeys: ['search_a', 'search_b']
    });
  });
});
