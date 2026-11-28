import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as MarketEngine from '../src/core/market-engine.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const fixtures = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'rg-edge-cases.json'), 'utf8'));

describe('MarketEngine — Cleaning, Standard-21 Uplift, GIS & Parcels', () => {
  it('Golden #1: Same-Day Split Merge (6179/238/001: 0.310 + 0.690 -> ₪7,300,000)', () => {
    const normalized = fixtures.sameDaySplit.map(MarketEngine.normalizeDeal);
    const merged = MarketEngine.mergeSplitDeals(normalized);
    expect(merged.mergedSplits).toBe(1);
    expect(merged.deals).toHaveLength(1);
    expect(merged.deals[0].amount).toBeCloseTo(7300000, 5);
    expect(merged.deals[0].portion).toBeCloseTo(1.0, 5);
    expect(merged.deals[0].isMergedSplit).toBe(true);
  });

  it('Golden #2: Multi-Day Split Merge <= 7 days (6203/203/002: 0.940 + 0.060 -> ₪5,150,000)', () => {
    const cleaned = MarketEngine.cleanDeals(fixtures.multiDaySplit, { applyIqrFilter: false });
    expect(cleaned.stats.mergedSplits).toBe(1);
    expect(cleaned.deals).toHaveLength(1);
    expect(cleaned.deals[0].amount).toBeCloseTo(5150000, 5);
    expect(cleaned.deals[0].portion).toBeCloseTo(1.0, 5);
  });

  it('Golden #3: Lone Partial Sale Exclusion (6203/98/006: portion 0.500 dropped)', () => {
    const cleaned = MarketEngine.cleanDeals(fixtures.lonePartial);
    expect(cleaned.deals).toHaveLength(0);
    expect(cleaned.stats.droppedPartial).toBe(1);
  });

  it('Golden #4: Non-Apartment Filtering + Combination Renewal Signal Retention', () => {
    const cleaned = MarketEngine.cleanDeals(fixtures.nonApartmentsAndCombination);
    expect(cleaned.deals).toHaveLength(0);
    expect(cleaned.stats.combinationDeals).toBe(1);
    expect(cleaned.stats.droppedNonApt).toBe(6);
    const p6210 = cleaned.parcels.get('6210/79');
    expect(p6210 && p6210.hasCombinationDeal).toBe(true);
  });

  it('Golden #5: Safe year_built = 0 Inference Guard (single-era inherits, mixed-era 6203/138 blocks)', () => {
    const single = MarketEngine.cleanDeals(fixtures.singleEraParcel, { applyIqrFilter: false });
    expect(single.deals).toHaveLength(2);
    const inferred = single.deals.find((d) => d.subParcel === '002');
    expect(inferred && inferred.yearBuilt).toBe(1965);
    expect(inferred.yearBuiltInferred).toBe(true);
    expect(inferred.ageBucket).toBe('old');

    const mixed = MarketEngine.cleanDeals(fixtures.mixedEraParcel6203_138, { applyIqrFilter: false });
    const pInfo = mixed.parcels.get('6203/138');
    expect(pInfo && pInfo.isMixedEra).toBe(true);
    expect(pInfo.safeInferredYearBuilt).toBeNull();
    const unknownRow = mixed.deals.find((d) => d.subParcel === '012');
    expect(unknownRow && unknownRow.yearBuilt).toBe(0);
    expect(unknownRow.ageBucket).toBe('unknown');
  });

  it('Golden #6: Age Bucket Classification (old / mid / new_yad2 / off_plan / unknown)', () => {
    expect(MarketEngine.classifyAgeBucket(1980, 2024)).toBe('old');
    expect(MarketEngine.classifyAgeBucket(1981, 2024)).toBe('mid');
    expect(MarketEngine.classifyAgeBucket(2014, 2024)).toBe('mid');
    expect(MarketEngine.classifyAgeBucket(2015, 2024)).toBe('new_yad2');
    expect(MarketEngine.classifyAgeBucket(2024, 2024)).toBe('new_yad2');
    expect(MarketEngine.classifyAgeBucket(2026, 2024)).toBe('off_plan');
    expect(MarketEngine.classifyAgeBucket(0, 2024)).toBe('unknown');
  });

  it('Golden #7: IQR & Sanity Outlier Removal drops ₪100k nominal transfer cleanly', () => {
    const baseDeals = [
      { deal_date: '01/02/2024', deal_amount: 2500000, deal_nature: 'דירה בבית קומות', portion: 1, year_built: 1970, asset_area: 80, room_num: 3, gush: '6100', chelka: '1', sub_chelka: '1' },
      { deal_date: '02/02/2024', deal_amount: 2650000, deal_nature: 'דירה בבית קומות', portion: 1, year_built: 1972, asset_area: 82, room_num: 3, gush: '6100', chelka: '2', sub_chelka: '1' },
      { deal_date: '03/02/2024', deal_amount: 2800000, deal_nature: 'דירה בבית קומות', portion: 1, year_built: 1975, asset_area: 85, room_num: 3, gush: '6100', chelka: '3', sub_chelka: '1' },
      { deal_date: '04/02/2024', deal_amount: 2950000, deal_nature: 'דירה בבית קומות', portion: 1, year_built: 1976, asset_area: 88, room_num: 3, gush: '6100', chelka: '4', sub_chelka: '1' },
      { deal_date: '05/02/2024', deal_amount: 3000000, deal_nature: 'דירה בבית קומות', portion: 1, year_built: 1978, asset_area: 90, room_num: 3, gush: '6100', chelka: '5', sub_chelka: '1' },
      { deal_date: '06/02/2024', deal_amount: 100000, deal_nature: 'דירה בבית קומות', portion: 1, year_built: 1970, asset_area: 100, room_num: 3, gush: '6100', chelka: '6', sub_chelka: '1' },
      { deal_date: '07/02/2024', deal_amount: 8000000, deal_nature: 'דירה בבית קומות', portion: 1, year_built: 1970, asset_area: 100, room_num: 3, gush: '6100', chelka: '7', sub_chelka: '1' }
    ];
    const cleaned = MarketEngine.cleanDeals(baseDeals);
    expect(cleaned.deals).toHaveLength(5);
    expect(cleaned.stats.droppedOutliers).toBe(2);
    const summary = MarketEngine.summarizeBucket(cleaned.deals);
    expect(summary.medianPrice).toBeCloseTo(2800000, 5);
  });

  it('Golden #8: Point-in-Polygon (Polygon with hole + MultiPolygon)', () => {
    const polyWithHole = {
      type: 'Polygon',
      coordinates: [
        [[34.80, 32.06], [34.84, 32.06], [34.84, 32.10], [34.80, 32.10], [34.80, 32.06]],
        [[34.815, 32.075], [34.825, 32.075], [34.825, 32.085], [34.815, 32.085], [34.815, 32.075]]
      ]
    };
    expect(MarketEngine.pointInPolygon(34.81, 32.07, polyWithHole)).toBe(true);
    expect(MarketEngine.pointInPolygon(34.82, 32.08, polyWithHole)).toBe(false);
    expect(MarketEngine.pointInPolygon(34.90, 32.15, polyWithHole)).toBe(false);

    const multiPoly = {
      type: 'MultiPolygon',
      coordinates: [
        [[[34.70, 32.00], [34.71, 32.00], [34.71, 32.01], [34.70, 32.01], [34.70, 32.00]]],
        [[[34.80, 32.06], [34.84, 32.06], [34.84, 32.10], [34.80, 32.10], [34.80, 32.06]]]
      ]
    };
    expect(MarketEngine.pointInPolygon(34.82, 32.08, multiPoly)).toBe(true);
    expect(MarketEngine.pointInPolygon(34.75, 32.05, multiPoly)).toBe(false);
  });

  it('Unified normalizer handles over.org.il JSON schema & computeSeriesCagr computes valid CAGR', () => {
    const cleaned = MarketEngine.cleanDeals(fixtures.overApiSample, { applyIqrFilter: false });
    expect(cleaned.deals).toHaveLength(2);
    expect(cleaned.deals[0].dateIso).toBe('2026-07-08');
    expect(cleaned.deals[0].ageBucket).toBe('new_yad2');

    const series = [
      { year: 1999, deals: 1, median_amount: 1639468, median_ppsqm_normalized: null },
      { year: 2016, deals: 25, median_amount: 1700000, median_ppsqm_normalized: 22000 },
      { year: 2021, deals: 30, median_amount: 2150000, median_ppsqm_normalized: 29000 },
      { year: 2026, deals: 20, median_amount: 2600000, median_ppsqm_normalized: 36000 }
    ];
    const cagr = MarketEngine.computeSeriesCagr(series);
    expect(cagr && cagr.fromYear === 2016 && cagr.toYear === 2026).toBe(true);
    const expectedCagr = (Math.pow(36000 / 22000, 1 / 10) - 1) * 100;
    expect(cagr.cagrPct).toBeCloseTo(expectedCagr, 3);
  });

  const csv8600Path = '/Users/amitayshaer/Downloads/8600.csv';
  const has8600 = fs.existsSync(csv8600Path);
  it.skipIf(!has8600)('Full-Dataset Sanity Benchmark: 8600.csv (84,697 rows) cleans in <1000ms with realistic medians & zero NaNs', () => {
    const csv8600 = fs.readFileSync(csv8600Path, 'utf8');
    const t0 = Date.now();
    const rawRows = MarketEngine.parseCSV(csv8600);
    const cleaned = MarketEngine.cleanDeals(rawRows, { minYear: 2024, maxYear: 2026 });
    const analysis = MarketEngine.analyzeMarket(cleaned.deals, { oldRooms: 3, newRooms: 4 });
    const elapsed = Date.now() - t0;

    expect(rawRows.length).toBeGreaterThan(80000);
    expect(elapsed).toBeLessThan(1000);
    expect(cleaned.deals.length).toBeGreaterThan(500);
    expect(cleaned.stats.mergedSplits).toBeGreaterThan(0);
    expect(cleaned.stats.combinationDeals).toBeGreaterThan(100);

    for (const d of cleaned.deals) {
      expect(Number.isFinite(d.amount) && Number.isFinite(d.pricePerSqm) && Number.isFinite(d.areaSqm)).toBe(true);
    }

    const pb = analysis.pbComparison;
    expect(pb.old.medianPrice).toBeGreaterThan(1500000);
    expect(pb.old.medianPrice).toBeLessThan(3500000);
    expect(pb.new.medianPrice).toBeGreaterThan(pb.old.medianPrice);
    expect(pb.upliftPct).toBeGreaterThan(10);
    expect(pb.upliftPct).toBeLessThan(100);
  });

  it('findUrbanRenewalMatches detects inside complex, unit multiplier, and nearby complexes', () => {
    const fc = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {
            MisparProj: '4145',
            ShemMitcha: 'המבדיל',
            Yeshuv: 'רמת גן',
            plan_name: '506-0185744',
            Kishur: 'https://mavat.iplan.gov.il/SV4/1/5000293063/310',
            TeurMaslul: 'פינוי בינוי',
            TeurSugMas: 'מיסוי',
            taarichTok: '2017-07-18',
            yachadKaya: '55',
            yachadMutz: '180',
            YachadTosa: '125'
          },
          geometry: {
            type: 'Polygon',
            coordinates: [[[34.815, 32.091], [34.818, 32.091], [34.818, 32.093], [34.815, 32.093], [34.815, 32.091]]]
          }
        },
        {
          type: 'Feature',
          properties: {
            ShemMitcha: 'מתחם סמוך',
            Yeshuv: 'רמת גן',
            yachadKaya: '40',
            yachadMutz: '120',
            YachadTosa: '80'
          },
          geometry: {
            type: 'Polygon',
            coordinates: [[[34.819, 32.091], [34.820, 32.091], [34.820, 32.092], [34.819, 32.092], [34.819, 32.091]]]
          }
        }
      ]
    };

    const resInside = MarketEngine.findUrbanRenewalMatches(34.8163, 32.0921, fc);
    expect(resInside.inside).toHaveLength(1);
    expect(resInside.inside[0].name).toBe('המבדיל');
    expect(resInside.inside[0].existingUnits).toBe(55);
    expect(resInside.inside[0].proposedUnits).toBe(180);
    expect(resInside.inside[0].unitMultiplier).toBeCloseTo(180 / 55, 3);
    expect(resInside.nearby).toHaveLength(1);
    expect(resInside.nearby[0].name).toBe('מתחם סמוך');

    const resOutside = MarketEngine.findUrbanRenewalMatches(34.810, 32.080, fc);
    expect(resOutside.inside).toHaveLength(0);
  });

  it('buildParcelSummary extracts Gazetteer, socio-economic, mixed-era & combination signals', () => {
    const mockDossier = {
      identity: {
        gush: 6203,
        helka: 138,
        settlement: { code: 8600, name: 'רמת גן' },
        point: { lat: 32.09416, lon: 34.81424 },
        streets: ['סמדר'],
        addresses: [{ street: 'סמדר', house: 3 }, { street: 'סמדר', house: 5 }]
      },
      sources: {
        parcels: { fields: { legal_area: 920 } },
        gazetteer: { fields: { n_dwellings: 32, floors_max: 9, building_year_min: 1951, building_year_max: 2025 } }
      },
      stat_area: { code: 112, population: 4367, socio: { eshkol: 8 } }
    };
    const mockDeals = [
      { date: '2026-03-08', amount: 5300000, nature: 'דירה בבית קומות', area_sqm: 113, rooms: 4, year_built: 2025, portion_fraction: 1.0 },
      { date: '2020-02-01', amount: 900000, nature: 'קומבינציה', area_sqm: 80, rooms: 0, year_built: 0, portion_fraction: 0.2 },
      { date: '2005-06-15', amount: 1100000, nature: 'דירה בבית קומות', area_sqm: 60, rooms: 3, year_built: 1951, portion_fraction: 1.0 }
    ];

    const summary = MarketEngine.buildParcelSummary(mockDossier, mockDeals);
    expect(summary.identity.parcelKey).toBe('6203/138');
    expect(summary.identity.govMapUrl).toContain('6203%2F138');
    expect(summary.gazetteer.dwellings).toBe(32);
    expect(summary.gazetteer.floorsMax).toBe(9);
    expect(summary.socioEconomic.eshkol).toBe(8);
    expect(summary.socioEconomic.population).toBe(4367);
    expect(summary.renewalSignals.hasCombinationDeal).toBe(true);
    expect(summary.renewalSignals.combinationCount).toBe(1);
    expect(summary.renewalSignals.isMixedEra).toBe(true);
    expect(summary.timeline).toHaveLength(3);
    expect(summary.timeline[0].dateIso).toBe('2026-03-08');
  });

  it('Same-year matching eliminates multi-year market inflation skew', () => {
    const raw = [];
    for (let i = 0; i < 6; i++) {
      raw.push({ date: '2023-06-0' + (i + 1), amount: 1200000, nature: 'דירה בבית קומות', area_sqm: 60, rooms: 3, year_built: 1970, portion_fraction: 1 });
    }
    for (let i = 0; i < 2; i++) {
      raw.push({ date: '2023-07-0' + (i + 1), amount: 1800000, nature: 'דירה בבית קומות', area_sqm: 90, rooms: 4, year_built: 2020, portion_fraction: 1 });
    }
    for (let i = 0; i < 2; i++) {
      raw.push({ date: '2026-03-0' + (i + 1), amount: 1500000, nature: 'דירה בבית קומות', area_sqm: 60, rooms: 3, year_built: 1970, portion_fraction: 1 });
    }
    for (let i = 0; i < 10; i++) {
      raw.push({ date: '2026-04-' + String(i + 10), amount: 2250000, nature: 'דירה בבית קומות', area_sqm: 90, rooms: 4, year_built: 2024, portion_fraction: 1 });
    }

    const cleaned = MarketEngine.cleanDeals(raw, { applyIqrFilter: false });
    const analysis = MarketEngine.analyzeMarket(cleaned.deals, { oldRooms: 3, newRooms: 4, extraInteriorSqm: 12, offPlanDiscountPct: 0 });
    const real = analysis.pbComparison.realistic;

    expect(real.sameYearMatched).toBe(true);
    expect(real.matchedYears.join(',')).toBe('2026,2023');
    expect(real.p50).toBeCloseTo(20.0, 3);
    expect(real.p25).toBeCloseTo(20.0, 3);
    expect(analysis.pbComparison.upliftPct).toBeGreaterThan(80);
  });

  it('Deal-by-deal P25/P50/P75 captures approved-PB vs early-stage dispersion + off-plan discount scaling', () => {
    const raw = [
      { date: '2025-02-01', amount: 1500000, nature: 'דירה בבית קומות', area_sqm: 60, rooms: 3, year_built: 1970, portion_fraction: 1 },
      { date: '2025-03-01', amount: 1500000, nature: 'דירה בבית קומות', area_sqm: 60, rooms: 3, year_built: 1970, portion_fraction: 1 },
      { date: '2025-04-01', amount: 2000000, nature: 'דירה בבית קומות', area_sqm: 60, rooms: 3, year_built: 1970, portion_fraction: 1 },
      { date: '2025-05-01', amount: 2000000, nature: 'דירה בבית קומות', area_sqm: 60, rooms: 3, year_built: 1970, portion_fraction: 1 },
      { date: '2025-06-01', amount: 1450000, nature: 'דירה בבית קומות', area_sqm: 60, rooms: 3, year_built: 1970, portion_fraction: 1 },
      { date: '2025-07-01', amount: 2050000, nature: 'דירה בבית קומות', area_sqm: 60, rooms: 3, year_built: 1970, portion_fraction: 1 },
      { date: '2025-02-10', amount: 3000000, nature: 'דירה בבית קומות', area_sqm: 100, rooms: 4, year_built: 2029, portion_fraction: 1 },
      { date: '2025-03-10', amount: 3000000, nature: 'דירה בבית קומות', area_sqm: 100, rooms: 4, year_built: 2029, portion_fraction: 1 },
      { date: '2025-04-10', amount: 3000000, nature: 'דירה בבית קומות', area_sqm: 100, rooms: 4, year_built: 2029, portion_fraction: 1 },
      { date: '2025-05-10', amount: 3000000, nature: 'דירה בבית קומות', area_sqm: 100, rooms: 4, year_built: 2029, portion_fraction: 1 }
    ];

    const cleaned = MarketEngine.cleanDeals(raw, { applyIqrFilter: false });
    const a0 = MarketEngine.analyzeMarket(cleaned.deals, { extraInteriorSqm: 12, offPlanDiscountPct: 0 });
    const a5 = MarketEngine.analyzeMarket(cleaned.deals, { extraInteriorSqm: 12, offPlanDiscountPct: 5 });

    expect(a0.pbComparison.realistic.p25).toBeLessThan(a0.pbComparison.realistic.p50);
    expect(a0.pbComparison.realistic.p50).toBeLessThan(a0.pbComparison.realistic.p75);
    expect(a0.pbComparison.realistic.expectedNewValueP50).toBeCloseTo(2160000, 3);
    expect(a5.pbComparison.realistic.expectedNewValueP50).toBeCloseTo(2052000, 3);

    const codes = a0.pbComparison.warnings.map((w) => w.code);
    expect(codes).toContain('area_gap_inflation');
    expect(codes).toContain('high_offplan_share');
    expect(codes).toContain('hope_value_spread');
  });

  it('No same-year overlap falls back gracefully and emits year_skew warning', () => {
    const raw = [
      { date: '2023-05-01', amount: 1800000, nature: 'דירה בבית קומות', area_sqm: 70, rooms: 3, year_built: 1970, portion_fraction: 1 },
      { date: '2023-06-01', amount: 1850000, nature: 'דירה בבית קומות', area_sqm: 70, rooms: 3, year_built: 1970, portion_fraction: 1 },
      { date: '2026-02-01', amount: 2800000, nature: 'דירה בבית קומות', area_sqm: 85, rooms: 4, year_built: 2024, portion_fraction: 1 },
      { date: '2026-03-01', amount: 2850000, nature: 'דירה בבית קומות', area_sqm: 85, rooms: 4, year_built: 2024, portion_fraction: 1 }
    ];
    const cleaned = MarketEngine.cleanDeals(raw, { applyIqrFilter: false });
    const a = MarketEngine.analyzeMarket(cleaned.deals, { extraInteriorSqm: 12 });
    expect(a.pbComparison.realistic.sameYearMatched).toBe(false);
    expect(Number.isFinite(a.pbComparison.realistic.p50)).toBe(true);
    expect(a.pbComparison.warnings.some((w) => w.code === 'year_skew')).toBe(true);
  });

  it('summarizeUrbanRenewalComplexes ranks approved & high-multiplier complexes cleanly (Phase 6 seam)', () => {
    const fc = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { MisparProj: '101', ShemMitcha: 'מתחם בהליך גבוה', Yeshuv: 'רמת גן', taarichTok: '', yachadKaya: '50', yachadMutz: '250' },
          geometry: { type: 'Polygon', coordinates: [[[34.81, 32.08], [34.82, 32.08], [34.82, 32.09], [34.81, 32.09], [34.81, 32.08]]] }
        },
        {
          type: 'Feature',
          properties: { MisparProj: '102', ShemMitcha: 'המבדיל מאושר', Yeshuv: 'רמת גן', taarichTok: '2019-03-01', yachadKaya: '55', yachadMutz: '180' },
          geometry: { type: 'Polygon', coordinates: [[[34.815, 32.091], [34.818, 32.091], [34.818, 32.093], [34.815, 32.093], [34.815, 32.091]]] }
        },
        {
          type: 'Feature',
          properties: { MisparProj: '103', ShemMitcha: 'מתחם תל אביב', Yeshuv: 'תל אביב', taarichTok: '2020-01-01', yachadKaya: '100', yachadMutz: '400' },
          geometry: { type: 'Polygon', coordinates: [[[34.77, 32.07], [34.78, 32.07], [34.78, 32.08], [34.77, 32.08], [34.77, 32.07]]] }
        }
      ]
    };

    const rgAll = MarketEngine.summarizeUrbanRenewalComplexes(fc, { city: 'רמת גן' });
    expect(rgAll.total).toBe(2);
    expect(rgAll.approvedCount).toBe(1);
    expect(rgAll.inProgressCount).toBe(1);
    expect(rgAll.complexes[0].projectId).toBe('102');
    expect(rgAll.complexes[0].status).toBe('approved');
    expect(rgAll.complexes[0].centroid).toBeTruthy();
    expect(rgAll.complexes[0].bbox.minLon).toBe(34.815);

    const approvedOnly = MarketEngine.summarizeUrbanRenewalComplexes(fc, { city: 'רמת גן', approvedOnly: true });
    expect(approvedOnly.total).toBe(1);
    expect(approvedOnly.complexes[0].projectId).toBe('102');
  });

  it('Phase N5: CITY_CATALOG, buildNationalYad2SearchUrl, enrichAndClassifyComplexes (4 stages + WS3 match) & extractComplexParcels', () => {
    expect(MarketEngine.CITY_CATALOG.length).toBeGreaterThanOrEqual(20);
    expect(MarketEngine.resolveCityCatalogEntry('פתח תקוה')?.semelYeshuv).toBe('7900');
    expect(MarketEngine.resolveCityCatalogEntry('תל אביב יפו')?.semelYeshuv).toBe('5000');
    expect(MarketEngine.resolveCityCatalogEntry('גבעתים')?.semelYeshuv).toBe('6300');

    const yad2Url = MarketEngine.buildNationalYad2SearchUrl('8600', { maxPrice: 2700000 });
    expect(yad2Url).toContain('https://www.yad2.co.il/realestate/forsale?');
    expect(yad2Url).toContain('multiCity=8600');
    expect(yad2Url).not.toContain('tel-aviv-area');

    const fc = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { MisparProj: '4054', ShemMitcha: 'מגדלי הגפן 2', Yeshuv: 'רמת גן', taarichTok: '2010-09-08', yachadKaya: '43', yachadMutz: '268' },
          geometry: { type: 'Polygon', coordinates: [[[34.810, 32.080], [34.812, 32.080], [34.812, 32.082], [34.810, 32.082], [34.810, 32.080]]] }
        },
        {
          type: 'Feature',
          properties: { MisparProj: '4105', ShemMitcha: 'ביאליק בנימין', Yeshuv: 'רמת גן', taarichTok: '2023-05-01', yachadKaya: '72', yachadMutz: '170' },
          geometry: { type: 'Polygon', coordinates: [[[34.814, 32.084], [34.818, 32.084], [34.818, 32.088], [34.814, 32.088], [34.814, 32.084]]] }
        },
        {
          type: 'Feature',
          properties: { MisparProj: '4200', ShemMitcha: 'מתחם שלבי', Yeshuv: 'רמת גן', taarichTok: '2022-01-01', yachadKaya: '60', yachadMutz: '200' },
          geometry: { type: 'Polygon', coordinates: [[[34.820, 32.080], [34.824, 32.080], [34.824, 32.084], [34.820, 32.084], [34.820, 32.080]]] }
        },
        {
          type: 'Feature',
          properties: { MisparProj: '4300', ShemMitcha: 'מתחם בתכנון', Yeshuv: 'רמת גן', taarichTok: '', yachadKaya: '40', yachadMutz: '150' },
          geometry: { type: 'Polygon', coordinates: [[[34.830, 32.080], [34.834, 32.080], [34.834, 32.084], [34.830, 32.084], [34.830, 32.080]]] }
        },
        {
          type: 'Feature',
          properties: { MisparProj: '4205', ShemMitcha: 'בן גוריון שכן', Yeshuv: 'גבעת שמואל', taarichTok: '2023-01-01', yachadKaya: '30', yachadMutz: '120' },
          geometry: { type: 'Polygon', coordinates: [[[34.840, 32.078], [34.844, 32.078], [34.844, 32.082], [34.840, 32.082], [34.840, 32.078]]] }
        }
      ]
    };

    const tabRows = [
      { MisparMitham: '4054', Yeshuv: 'רמת גן', SemelYeshuv: '8600', ShemMitcham: 'מגדלי הגפן 2', SachHeterim: '268', YachadMutza: '268', Bebitzua: 'לא', Status: 'תכנית מאושרת - אחרי רישוי' },
      { MisparMitham: '4105', Yeshuv: 'רמת גן', SemelYeshuv: '8600', ShemMitcham: 'ביאליק בנימין', SachHeterim: '', YachadMutza: '170', Bebitzua: 'לא', Status: 'תכנית מאושרת לפני מימוש' },
      { MisparMitham: '4200', Yeshuv: 'רמת גן', SemelYeshuv: '8600', ShemMitcham: 'מתחם שלבי', SachHeterim: '60', YachadMutza: '200', Bebitzua: 'כן', Status: 'תכנית מאושרת במימוש' },
      { MisparMitham: '4300', Yeshuv: 'רמת גן', SemelYeshuv: '8600', ShemMitcham: 'מתחם בתכנון', SachHeterim: '', YachadMutza: '150', Bebitzua: 'לא', Status: 'תכנון סטטוטורי' }
    ];

    const ws3Listings = [
      {
        canonicalId: 'yad2:ws3_1',
        displayAddress: 'ביאליק 20, רמת גן',
        price: 2100000,
        rooms: 3,
        sqm: 68,
        gov: { status: 'verified', lon: 34.816, lat: 32.086 },
        score: { dealGrade: 'A', pbIrrPct: 14.5 }
      }
    ];

    const resDefault = MarketEngine.enrichAndClassifyComplexes(fc, tabRows, {
      city: 'רמת גן',
      listings: ws3Listings
    });
    expect(resDefault.totalAll).toBe(4);
    expect(resDefault.total).toBe(3); // Stage 4 hidden by default!
    expect(resDefault.approvedPrePermitCount).toBe(1);
    expect(resDefault.phasedExecutionCount).toBe(1);
    expect(resDefault.inPlanningCount).toBe(1);
    expect(resDefault.completedCount).toBe(1);
    expect(resDefault.matchedListingsCount).toBe(1);

    expect(resDefault.complexes[0].projectId).toBe('4105');
    expect(resDefault.complexes[0].stage).toBe('approved_pre_permit');
    expect(resDefault.complexes[0].matchedListings).toHaveLength(1);
    expect(resDefault.complexes[0].yad2SearchUrl).toContain('multiCity=8600');

    expect(resDefault.complexes[1].projectId).toBe('4200');
    expect(resDefault.complexes[1].stage).toBe('phased_execution');
    expect(resDefault.complexes[1].stageLabelHe).toBe('ביצוע שלבי — בדוק תת-מתחם');

    expect(resDefault.complexes[2].projectId).toBe('4300');
    expect(resDefault.complexes[2].stage).toBe('in_planning');

    const resWithCompleted = MarketEngine.enrichAndClassifyComplexes(fc, tabRows, {
      city: 'רמת גן',
      includeCompleted: true
    });
    expect(resWithCompleted.total).toBe(4);
    expect(resWithCompleted.complexes[3].projectId).toBe('4054');
    expect(resWithCompleted.complexes[3].stage).toBe('completed_or_fully_permitted');

    // extractComplexParcels filters only parcels inside the polygon
    const parcelsFc = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: { GUSH_NUM: '6126', PARCEL: '10', LEGAL_AREA: '650', LOCALITY_N: 'רמת גן' },
          geometry: { type: 'Polygon', coordinates: [[[34.815, 32.085], [34.816, 32.085], [34.816, 32.086], [34.815, 32.086], [34.815, 32.085]]] }
        },
        {
          type: 'Feature',
          properties: { GUSH_NUM: '6126', PARCEL: '99', LEGAL_AREA: '700', LOCALITY_N: 'רמת גן' },
          geometry: { type: 'Polygon', coordinates: [[[34.850, 32.095], [34.851, 32.095], [34.851, 32.096], [34.850, 32.096], [34.850, 32.095]]] }
        }
      ]
    };
    const insideParcels = MarketEngine.extractComplexParcels(parcelsFc, resDefault.complexes[0].geometry);
    expect(insideParcels).toHaveLength(1);
    expect(insideParcels[0].parcelKey).toBe('6126/10');
  });

  it('enrichAndClassifyComplexes guards against column-shifted tabular rows (live over.org.il 5009236 regression) & non-HTTP URLs', () => {
    const fc = {
      type: 'FeatureCollection',
      features: [
        {
          type: 'Feature',
          properties: {
            MisparProj: '5009236',
            ShemMitcha: 'רג/1811 - קריניצי 109, 111; יוסף הגלילי 20 ; פינוי בינוי',
            Yeshuv: 'רמת גן',
            plan_name: '506-0696336',
            Kishur: 'https://mavat.iplan.gov.il/SV4/1/5000969891/310',
            TeurMaslul: 'פינוי בינוי',
            TeurSugMas: 'מיסוי',
            taarichTok: '2025-06-22',
            yachadKaya: '59',
            yachadMutz: '190',
            YachadTosa: '131'
          },
          geometry: { type: 'Polygon', coordinates: [[[34.815, 32.080], [34.817, 32.080], [34.817, 32.082], [34.815, 32.082], [34.815, 32.080]]] }
        }
      ]
    };

    const shiftedRows = [
      {
        MisparMitham: '5009236',
        Yeshuv: 'רמת גן',
        SemelYeshuv: '8600',
        ShemMitcham: 'רג/1811 - קריניצי 109, 111',
        YachadKayam: 'יוסף הגלילי 20',
        YachadTosafti: 'פינוי בינוי',
        YachadMutza: '59',
        TaarichHachraza: '118',
        MisparTochnit: '190',
        KishurLatar: '29/04/2026',
        SachHeterim: '506-0696336',
        KishurLaMapa: 'https://mavat.iplan.gov.il/SV4/1/5000969891/310',
        Maslul: '',
        ShnatMatanTokef: 'https://www.govmap.gov.il/map.html?lay=ADD_PROJECTS_UR_MUCHRAZ&bs=moch_projects|MISPARPROJECT~5009236',
        Bebitzua: 'מיסוי',
        Status: '2025'
      }
    ];

    const res = MarketEngine.enrichAndClassifyComplexes(fc, shiftedRows, { city: 'רמת גן' });
    expect(res.totalAll).toBe(1);
    const c = res.complexes[0];
    expect(c.stage).toBe('approved_pre_permit');
    expect(c.existingUnits).toBe(59);
    expect(c.proposedUnits).toBe(190);
    expect(c.addedUnits).toBe(131);
    expect(c.unitMultiplier).toBeCloseTo(190 / 59, 2);
    expect(c.approvalYear).toBe('2025');
    expect(c.planName).toBe('506-0696336');
    expect(c.mavatUrl).toBe('https://mavat.iplan.gov.il/SV4/1/5000969891/310');
    expect(c.govMapUrl).toContain('https://www.govmap.gov.il/');
    expect(c.tabularStatus).toBe('');
  });
});
