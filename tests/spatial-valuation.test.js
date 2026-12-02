import { describe, it, expect } from 'vitest';
import * as MarketEngine from '../src/core/market-engine.js';
import * as SimEngine from '../src/core/sim-engine.js';
import { createClient as createOverClient } from '../src/core/over-api.js';
import {
  buildParcelTaintIndex,
  computeAdaptiveRingBenchmark,
  computeListingSpatialValuation,
  estimateMicroLocationAlpha,
  indexPointParcels,
  resolveSpatialBenchmarkForRadius,
  buildListingExplanation,
  renderStandaloneExplainHtml
} from '../src/core/spatial-valuation.js';
import * as DealRanker from '../src/core/deal-ranker.js';

const REF_TS = Date.UTC(2026, 5, 1); // 2026-06-01

describe('Spatial-Temporal Valuation, PB De-Contamination, Micro-Location Alpha & Explainability', () => {
  it('OverAPI.getParcelsAroundPoint queries /nadlan/point with rounded params and validates coordinates', async () => {
    const requestedUrls = [];
    const client = createOverClient({
      fetchImpl: async (url) => {
        requestedUrls.push(String(url));
        return {
          ok: true,
          status: 200,
          json: async () => ({
            query: { radius_m: 300 },
            data: [{ parcel_key: '6204-0-410', identity: { gush: 6204, helka: 410 } }]
          })
        };
      }
    });

    const bad = await client.getParcelsAroundPoint({ lat: NaN, lon: 34.81 });
    expect(bad.ok).toBe(false);
    expect(bad.status).toBe(400);

    const res = await client.getParcelsAroundPoint({ lat: 32.0812345, lon: 34.8123456, radiusMeters: 300 });
    expect(res.ok).toBe(true);
    expect(res.data).toHaveLength(1);
    expect(requestedUrls[0]).toContain('/nadlan/point?');
    expect(requestedUrls[0]).toContain('radius_m=300');
    expect(requestedUrls[0]).toContain('lat=32.081235');
  });

  it('Strips Pinui-Binui hope-value tainted deals (24m pre-declaration / combination) and auto-expands ring when N_eff < 8', () => {
    // Target at (34.8140, 32.0820)
    // Pure old parcel at ~90m: (34.8148, 32.0822), deals at ~28,000/sqm
    // PB GIS parcel at ~70m: (34.8146, 32.0820), declared 2025 -> taintStart ~ 2023, deals at 38,000/sqm
    // Outer ring pure old at ~440m: (34.8185, 32.0820), additional deals at ~29,000/sqm
    const gisFeature = {
      type: 'Feature',
      properties: {
        MisparProj: 'P100',
        ShemMitcha: 'מתחם הכרעה',
        Yeshuv: 'רמת גן',
        TaarichHachraza: '2025-01-01'
      },
      geometry: {
        type: 'Polygon',
        coordinates: [[[34.8144, 32.0818], [34.8149, 32.0818], [34.8149, 32.0822], [34.8144, 32.0822], [34.8144, 32.0818]]]
      }
    };

    const parcelsByKey = indexPointParcels([
      { identity: { gush: 6127, helka: 10, point: { lon: 34.8140, lat: 32.0820 }, streets: ['המבדיל'] }, sources: { gazetteer: { fields: { building_year_min: 1965 } } }, stat_area: { code: '86001' } },
      { identity: { gush: 6127, helka: 11, point: { lon: 34.8148, lat: 32.0823 }, streets: ['המעגל'] }, sources: { gazetteer: { fields: { building_year_min: 1968 } } }, stat_area: { code: '86001' } },
      { identity: { gush: 6127, helka: 12, point: { lon: 34.8146, lat: 32.0820 }, streets: ['פרוג'] }, sources: { gazetteer: { fields: { building_year_min: 1960 } } }, stat_area: { code: '86001' } },
      { identity: { gush: 6128, helka: 20, point: { lon: 34.8185, lat: 32.0820 }, streets: ['קריניצי'] }, sources: { gazetteer: { fields: { building_year_min: 1970 } } }, stat_area: { code: '86002' } }
    ]);

    const rawDeals = [
      // 3 pure old deals inside 300m -> N_eff < 8, triggers expansion to 550m!
      { gush: '6127', helka: '11', sub_parcel: '1', date: '2025-11-01', amount: 1960000, area_sqm: 70, rooms: 3, year_built: 1968, portion: 1, nature: 'דירה בבית קומות' },
      { gush: '6127', helka: '11', sub_parcel: '2', date: '2025-09-01', amount: 1960000, area_sqm: 70, rooms: 3, year_built: 1968, portion: 1, nature: 'דירה בבית קומות' },
      { gush: '6127', helka: '11', sub_parcel: '3', date: '2025-07-01', amount: 1960000, area_sqm: 70, rooms: 3, year_built: 1968, portion: 1, nature: 'דירה בבית קומות' },
      // 4 PB-tainted old deals inside GIS complex at 38,000/sqm (2024–2025, after 2023 taint cutoff)
      { gush: '6127', helka: '12', sub_parcel: '1', date: '2025-10-01', amount: 2660000, area_sqm: 70, rooms: 3, year_built: 1960, portion: 1, nature: 'דירה בבית קומות' },
      { gush: '6127', helka: '12', sub_parcel: '2', date: '2025-05-01', amount: 2660000, area_sqm: 70, rooms: 3, year_built: 1960, portion: 1, nature: 'דירה בבית קומות' },
      { gush: '6127', helka: '12', sub_parcel: '3', date: '2024-08-01', amount: 2660000, area_sqm: 70, rooms: 3, year_built: 1960, portion: 1, nature: 'דירה בבית קומות' },
      { gush: '6127', helka: '12', sub_parcel: '4', date: '2024-02-01', amount: 2660000, area_sqm: 70, rooms: 3, year_built: 1960, portion: 1, nature: 'דירה בבית קומות' },
      // 6 outer pure old deals at ~425m -> 29,000/sqm
      { gush: '6128', helka: '20', sub_parcel: '1', date: '2025-12-01', amount: 2030000, area_sqm: 70, rooms: 3, year_built: 1970, portion: 1, nature: 'דירה בבית קומות' },
      { gush: '6128', helka: '20', sub_parcel: '2', date: '2025-08-01', amount: 2030000, area_sqm: 70, rooms: 3, year_built: 1970, portion: 1, nature: 'דירה בבית קומות' },
      { gush: '6128', helka: '20', sub_parcel: '3', date: '2025-04-01', amount: 2030000, area_sqm: 70, rooms: 3, year_built: 1970, portion: 1, nature: 'דירה בבית קומות' },
      { gush: '6128', helka: '20', sub_parcel: '4', date: '2024-11-01', amount: 2030000, area_sqm: 70, rooms: 3, year_built: 1970, portion: 1, nature: 'דירה בבית קומות' },
      { gush: '6128', helka: '20', sub_parcel: '5', date: '2024-06-01', amount: 2030000, area_sqm: 70, rooms: 3, year_built: 1970, portion: 1, nature: 'דירה בבית קומות' },
      { gush: '6128', helka: '20', sub_parcel: '6', date: '2024-01-01', amount: 2030000, area_sqm: 70, rooms: 3, year_built: 1970, portion: 1, nature: 'דירה בבית קומות' }
    ];

    const cleaned = MarketEngine.cleanDeals(rawDeals, { includeResidentialLegacy: true, applyIqrFilter: false });
    const taintIndex = buildParcelTaintIndex({
      parcelsByKey,
      gisFeatureCollection: { type: 'FeatureCollection', features: [gisFeature] },
      tabularRows: [{ MisparMitham: 'P100', ShemMitcham: 'מתחם הכרעה', TaarichHachraza: '2025-01-01', MisparTochnit: '506-1' }],
      rawDeals,
      refTimestampMs: REF_TS
    });

    expect(taintIndex.get('6127/12')?.insideGis).toBe(true);
    expect(taintIndex.get('6127/11')?.insideGis).toBe(false);

    const ring = computeAdaptiveRingBenchmark({
      targetLon: 34.8140,
      targetLat: 32.0820,
      targetParcelKey: '6127/10',
      targetRooms: 3,
      targetStatArea: '86001',
      baseRadiusM: 300,
      parcelsByKey,
      cleanedDeals: cleaned.deals,
      taintIndex,
      refTimestampMs: REF_TS
    });

    expect(ring.expandedOld).toBe(true);
    expect(ring.radiusUsedOldMeters).toBe(550);
    expect(ring.pureOld.count).toBe(9);
    expect(ring.pbTainted.count).toBe(4);
    expect(Math.round(ring.pbTainted.p50)).toBeCloseTo(38000, -1);
    expect(ring.pureOld.p50).toBeLessThan(29500);
    expect(ring.pureOld.p50).toBeGreaterThan(27500);
  });

  it('Computes historical Micro-Location Alpha (lambda_loc) ignoring post-taint years and applies Empirical Bayes shrinkage', () => {
    const parcelsByKey = indexPointParcels([
      { identity: { gush: 6127, helka: 10, point: { lon: 34.8140, lat: 32.0820 }, streets: ['המבדיל'] }, sources: { gazetteer: { fields: { building_year_min: 1965 } } } },
      { identity: { gush: 6127, helka: 11, point: { lon: 34.8145, lat: 32.0822 }, streets: ['שמעון פרוג'] }, sources: { gazetteer: { fields: { building_year_min: 1965 } } } }
    ]);

    // Parcel 6127/10 entered PB combo deal in 2024 (taint from 2022)
    // From 2016–2021 (pure years), parcel 6127/10 consistently traded at 0.85x of surrounding baseline
    // In 2024 (tainted year), it traded at 1.35x -> MUST be excluded from lambda_loc!
    const rawDeals = [
      { gush: '6127', helka: '10', sub_parcel: '0', date: '2024-03-01', amount: 900000, area_sqm: 70, rooms: 0, year_built: 0, portion: 0.2, nature: 'קומבינציה' },
      { gush: '6127', helka: '10', sub_parcel: '5', date: '2024-06-01', amount: 2646000, area_sqm: 70, rooms: 3, year_built: 1965, portion: 1, nature: 'דירה בבית קומות' },
      ...[2018, 2019, 2020, 2021].flatMap((yr, idx) => ([
        { gush: '6127', helka: '10', sub_parcel: String(idx + 1), date: `${yr}-06-15`, amount: 1190000, area_sqm: 70, rooms: 3, year_built: 1965, portion: 1, nature: 'דירה בבית קומות' }, // 17,000/sqm
        { gush: '6127', helka: '11', sub_parcel: '1' + idx, date: `${yr}-05-10`, amount: 1400000, area_sqm: 70, rooms: 3, year_built: 1965, portion: 1, nature: 'דירה בבית קומות' }, // 20,000/sqm
        { gush: '6127', helka: '11', sub_parcel: '2' + idx, date: `${yr}-07-10`, amount: 1400000, area_sqm: 70, rooms: 3, year_built: 1965, portion: 1, nature: 'דירה בבית קומות' },
        { gush: '6127', helka: '11', sub_parcel: '3' + idx, date: `${yr}-09-10`, amount: 1400000, area_sqm: 70, rooms: 3, year_built: 1965, portion: 1, nature: 'דירה בבית קומות' }
      ]))
    ];

    const cleaned = MarketEngine.cleanDeals(rawDeals, { includeResidentialLegacy: true, applyIqrFilter: false });
    const taintIndex = buildParcelTaintIndex({ parcelsByKey, rawDeals, refTimestampMs: REF_TS });
    const micro = estimateMicroLocationAlpha({
      targetLon: 34.8140,
      targetLat: 32.0820,
      targetParcelKey: '6127/10',
      targetStreet: 'המבדיל',
      targetRooms: 3,
      baseRadiusM: 550,
      parcelsByKey,
      cleanedDeals: cleaned.deals,
      taintIndex,
      refTimestampMs: REF_TS
    });

    expect(micro.dealCount).toBe(4);
    expect(micro.lambdaRaw).toBeCloseTo(0.85, 2);
    // Empirical Bayes shrinkage toward 1.0 (N_eff ~ 3.87, k = 5)
    expect(micro.lambdaLoc).toBeGreaterThan(0.85);
    expect(micro.lambdaLoc).toBeLessThan(0.96);
    expect(micro.microLocationPct).toBeLessThan(-4);
    // 65% transfer to new building
    expect(micro.lambdaNew).toBeGreaterThan(micro.lambdaLoc);
    expect(micro.lambdaNew).toBeLessThan(1.0);
  });

  it('End-to-end DealRanker enriches spatial valuation, switches cleanly between naive & spatial, flags Hope Share > 55%, and builds explainability HTML', async () => {
    const gisFc = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { MisparProj: 'P200', ShemMitcha: 'הבילויים', Yeshuv: 'רמת גן', TaarichHachraza: '2024-06-01', taarichTok: '2025-01-01', MisparTochnit: '506-200', KishurLatar: 'https://mavat.example/200' },
          geometry: { type: 'Polygon', coordinates: [[[34.8135, 32.0815], [34.8148, 32.0815], [34.8148, 32.0825], [34.8135, 32.0825], [34.8135, 32.0815]]] }
        }
      ]
    };

    const gushDeals = [
      // Pure old deals outside polygon (~28,000/sqm)
      ...Array.from({ length: 9 }, (_, i) => ({
        gush: '6127',
        helka: '20',
        sub_parcel: String(i + 1),
        date: `2025-0${Math.min(9, i + 1)}-10`,
        amount: 1960000,
        area_sqm: 70,
        rooms: 3,
        year_built: 1965,
        portion: 1,
        nature: 'דירה בבית קומות'
      })),
      // Tainted old deals inside PB polygon (36,000/sqm)
      ...Array.from({ length: 6 }, (_, i) => ({
        gush: '6127',
        helka: '10',
        sub_parcel: String(i + 1),
        date: `2025-0${i + 1}-15`,
        amount: 2520000,
        area_sqm: 70,
        rooms: 3,
        year_built: 1965,
        portion: 1,
        nature: 'דירה בבית קומות'
      })),
      // New apartments around ring (44,000/sqm)
      ...Array.from({ length: 6 }, (_, i) => ({
        gush: '6127',
        helka: '30',
        sub_parcel: String(i + 1),
        date: `2025-0${i + 1}-20`,
        amount: 3960000,
        area_sqm: 90,
        rooms: 4,
        year_built: 2024,
        portion: 1,
        nature: 'דירה בבית קומות'
      }))
    ];

    const mockOverApi = {
      searchDeals: async (params) => {
        if (params.gush) return { ok: true, data: gushDeals };
        // Naive neighborhood benchmark contaminated by 36,000/sqm PB deals
        return { ok: true, data: gushDeals };
      },
      lookupAddress: async () => ({
        ok: true,
        first: {
          identity: { gush: 6127, helka: 10, point: { lon: 34.8140, lat: 32.0820 }, settlement: 'רמת גן', addresses: ['הבילויים 12'] },
          sources: { gazetteer: { fields: { building_year_min: 1965, n_dwellings: 18, floors_max: 3 } } },
          stat_area: { code: '86001', socio: { eshkol: 7 } }
        }
      }),
      getParcelDeals: async () => ({ ok: true, data: gushDeals.filter((d) => d.helka === '10') }),
      getUrbanRenewalPolygonsInBbox: async () => ({ ok: true, data: gisFc }),
      getUrbanRenewalTabularRows: async () => ({ ok: true, data: [{ MisparMitham: 'P200', ShemMitcham: 'הבילויים', TaarichHachraza: '2024-06-01', MisparTochnit: '506-200' }] }),
      getParcelsAroundPoint: async () => ({
        ok: true,
        data: [
          { identity: { gush: 6127, helka: 10, point: { lon: 34.8140, lat: 32.0820 }, streets: ['הבילויים'] }, sources: { gazetteer: { fields: { building_year_min: 1965, n_dwellings: 18 } } }, stat_area: { code: '86001' } },
          { identity: { gush: 6127, helka: 20, point: { lon: 34.8148, lat: 32.0829 }, streets: ['קריניצי'] }, sources: { gazetteer: { fields: { building_year_min: 1965, n_dwellings: 16 } } }, stat_area: { code: '86001' } },
          { identity: { gush: 6127, helka: 30, point: { lon: 34.8152, lat: 32.0826 }, streets: ['הרצל'] }, sources: { gazetteer: { fields: { building_year_min: 2024, n_dwellings: 24 } } }, stat_area: { code: '86001' } }
        ]
      })
    };

    // Expensive Hope-Trap listing asking 2.95M for 70 sqm (Floor ~1.96M, Exit ~3.61M -> ~60% Hope Share!)
    const rawListing = DealRanker.normalizeListing({
      id: 'hope1',
      url: 'https://www.yad2.co.il/realestate/item/hope1',
      street: 'הבילויים',
      houseNumber: '12',
      city: 'רמת גן',
      neighbourhood: 'מרכז העיר',
      price: 2950000,
      sqm: 70,
      rooms: 3,
      description: 'במתחם הבילויים המאושר.'
    });

    const enriched = await DealRanker.enrichListingsWithGovData([rawListing], {
      overApi: mockOverApi,
      marketEngine: MarketEngine,
      nowMs: REF_TS
    });

    expect(enriched[0].gov.spatial?.status).toBe('ok');

    const baseScoreCfg = {
      runSimulation: SimEngine.runSimulation,
      calcIsraeliPurchaseTax: SimEngine.calcIsraeliPurchaseTax,
      neighborhoodNewPpsqm: 44000,
      extraInteriorSqm: 12
    };

    const [scoredSpatial] = DealRanker.scoreAndRankListings(enriched, { ...baseScoreCfg, valuationMode: 'spatial', compRadiusMeters: 300 });
    const [scoredNaive] = DealRanker.scoreAndRankListings(enriched, { ...baseScoreCfg, valuationMode: 'naive', compRadiusMeters: 300 });

    expect(scoredSpatial.score.valuationMode).toBe('spatial');
    expect(scoredNaive.score.valuationMode).toBe('naive');
    expect(scoredSpatial.score.usedOldPpsqm).toBeCloseTo(28000, -1);
    expect(scoredSpatial.score.pbTaintedExcludedCount).toBe(6);
    expect(scoredSpatial.score.impliedHopeSharePct).toBeGreaterThan(55);
    expect(scoredSpatial.dataQualityWarnings.some((w) => w.includes('גילום פ"ב גבוה'))).toBe(true);
    expect(scoredSpatial.score.dealGrade).not.toBe('A');
    expect(scoredSpatial.score.noPbIrrPct).toBeLessThan(scoredNaive.score.noPbIrrPct);

    const exSpatial = DealRanker.buildListingExplanation(scoredSpatial, { ...baseScoreCfg, valuationMode: 'spatial', compRadiusMeters: 300 });
    expect(exSpatial.steps.length).toBeGreaterThanOrEqual(4);
    expect(exSpatial.comparison.spatial).not.toBeNull();
    expect(exSpatial.verificationLinks.some((l) => l.id === 'over-point-ring')).toBe(true);
    expect(exSpatial.verificationLinks.some((l) => l.id === 'over-parcel-deals')).toBe(true);
    expect(exSpatial.verificationLinks.some((l) => l.id === 'over-sql-parcel')).toBe(true);
    expect(exSpatial.verificationLinks.every((l) => l.explanationHe && l.url)).toBe(true);

    const exNaive = DealRanker.buildListingExplanation(scoredNaive, { ...baseScoreCfg, valuationMode: 'naive', compRadiusMeters: 300 });
    expect(exNaive.mode).toBe('naive');
    expect(exNaive.verificationLinks.some((l) => l.id === 'over-nb-deals')).toBe(true);

    const htmlReport = DealRanker.renderStandaloneExplainHtml(exSpatial);
    expect(htmlReport).toContain('דוח שקיפות חישוב מלא');
    expect(htmlReport).toContain('6127/10');
    expect(htmlReport).not.toMatch(/\sonclick=/i);
    expect(htmlReport).not.toMatch(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B50}\u{26A0}]/u);
  });
});
