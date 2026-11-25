#!/usr/bin/env node
/**
 * Automated Verification Suite — Real Estate vs. Stock Simulator
 *
 * Compatible with BOTH macOS JavaScriptCore (`jsc`) and Node.js (`node`),
 * requiring zero external dependencies.
 *
 * Usage:
 *   /System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc tests/run-tests.js
 *   node tests/run-tests.js
 */
(function () {
  'use strict';

  const isNode = typeof process !== 'undefined' && process.versions && process.versions.node;

  function loadTextFile(relPath) {
    if (isNode) {
      const fs = require('fs');
      const path = require('path');
      const target = path.isAbsolute(relPath) ? relPath : path.resolve(__dirname, '..', relPath);
      return fs.readFileSync(target, 'utf8');
    }
    if (typeof readFile === 'function') {
      try {
        return readFile(relPath);
      } catch (e) {
        return readFile('../' + relPath);
      }
    }
    throw new Error('Unsupported JS runtime: cannot read files');
  }

  function loadModule(relPath, globalName) {
    if (isNode) {
      const path = require('path');
      return require(path.resolve(__dirname, '..', relPath));
    }
    const src = loadTextFile(relPath);
    const scope = {};
    const fn = new Function('globalThis', src + '\nreturn globalThis.' + globalName + ';');
    return fn(scope);
  }

  function log(msg) {
    if (typeof print === 'function' && !isNode) {
      print(msg);
    } else {
      console.log(msg);
    }
  }

  function exitWith(code) {
    if (isNode) {
      process.exit(code);
    } else if (typeof quit === 'function') {
      quit(code);
    } else if (code !== 0) {
      throw new Error('Tests failed with exit code ' + code);
    }
  }

  let passed = 0;
  let failed = 0;
  const asyncQueue = [];

  function test(name, fn) {
    try {
      const res = fn();
      if (res && typeof res.then === 'function') {
        asyncQueue.push({ name, promise: res });
      } else {
        passed++;
        log('  ✓ ' + name);
      }
    } catch (err) {
      failed++;
      log('  ✗ ' + name);
      log('    → ' + (err && err.message ? err.message : String(err)));
    }
  }

  function assert(cond, msg) {
    if (!cond) throw new Error(msg || 'Assertion failed');
  }

  function assertClose(actual, expected, tol, label) {
    const diff = Math.abs(actual - expected);
    if (!(diff <= tol) || Number.isNaN(actual)) {
      throw new Error(
        (label ? label + ': ' : '') +
        'expected ' + expected + ' (±' + tol + '), got ' + actual + ' (diff ' + diff + ')'
      );
    }
  }

  // --- Load Simulator HTML & Extract Inline Script ---
  const html = loadTextFile('real_estate_vs_stock_simulator-v2.html');
  const scriptMatches = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)];
  assert(scriptMatches.length > 0, 'No inline <script> tag found in simulator HTML');
  const appJs = scriptMatches[scriptMatches.length - 1][1];

  // Instantiate the simulator engine in an isolated scope with minimal DOM stubs
  function createSimulatorSandbox() {
    const windowStub = { addEventListener: function () {} };
    const documentStub = { getElementById: function () { return null; } };
    const localStorageStub = {
      getItem: function () { return null; },
      setItem: function () {},
      removeItem: function () {}
    };

    const factory = new Function(
      'window',
      'document',
      'localStorage',
      appJs + '\nreturn { state, DEFAULT_STATE, runSimulation };'
    );
    return factory(windowStub, documentStub, localStorageStub);
  }

  log('\n=== Phase 0: Syntax & DOM Integrity Checks ===');

  let sandbox;
  test('Inline JS parses and initializes cleanly without syntax errors', () => {
    sandbox = createSimulatorSandbox();
    assert(typeof sandbox.runSimulation === 'function', 'runSimulation should be a function');
    assert(sandbox.state && sandbox.state.propertyPrice === 2400000, 'Default propertyPrice should be 2,400,000');
  });

  test('All getElementById(...) references in JS match an id="..." in HTML', () => {
    const htmlIds = new Set();
    for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
      htmlIds.add(m[1]);
    }

    const missing = [];
    // Static string literal calls: document.getElementById('...')
    for (const m of appJs.matchAll(/getElementById\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      const id = m[1];
      if (!htmlIds.has(id)) missing.push(id);
    }

    // Known dynamic ID patterns used in the app
    const dynamicIds = [
      'btn-plan-10', 'btn-plan-15', 'btn-plan-20', 'btn-plan-50',
      'btn-chart-cagr', 'btn-chart-networth', 'btn-chart-profit',
      'icn-drawer-capital', 'icn-drawer-advanced',
      'btn-drawer-capital', 'btn-drawer-advanced',
      'capital-sources-panel', 'advanced-settings-panel'
    ];
    for (const id of dynamicIds) {
      if (!htmlIds.has(id)) missing.push(id);
    }

    assert(missing.length === 0, 'Missing HTML element IDs: ' + missing.join(', '));
  });

  log('\n=== Phase 0: Financial Engine Math Tests (Bugs #1, #2, #3) ===');

  test('Bug #1: Family-loan interest is deducted symmetrically from Stock & Real Estate', () => {
    const sim0 = createSimulatorSandbox().runSimulation({
      capitalSources: [
        { id: 1, name: 'equity', amount: 500000, type: 'equity', costRate: 0.0 },
        { id: 2, name: 'dad', amount: 100000, type: 'loan', costRate: 0.0 }
      ]
    });
    const sim4 = createSimulatorSandbox().runSimulation({
      capitalSources: [
        { id: 1, name: 'equity', amount: 500000, type: 'equity', costRate: 0.0 },
        { id: 2, name: 'dad', amount: 100000, type: 'loan', costRate: 4.0 }
      ]
    });

    for (let y = 1; y <= 25; y++) {
      const r0 = sim0.yearsData[y - 1];
      const r4 = sim4.yearsData[y - 1];
      const expectedInterest = 100000 * 0.04 * y;

      assertClose(r0.netWorthRealEstate - r4.netWorthRealEstate, expectedInterest, 1e-6, 'RE netWorth delta yr ' + y);
      assertClose(r0.netWorthStock - r4.netWorthStock, expectedInterest, 1e-6, 'Stock netWorth delta yr ' + y);
      assertClose(r0.netProfitOnSale - r4.netProfitOnSale, expectedInterest, 1e-6, 'RE netProfit delta yr ' + y);
      assertClose(r0.netStockProfit - r4.netStockProfit, expectedInterest, 1e-6, 'Stock netProfit delta yr ' + y);

      const spread0 = r0.netWorthRealEstate - r0.netWorthStock;
      const spread4 = r4.netWorthRealEstate - r4.netWorthStock;
      assertClose(spread4, spread0, 1e-6, 'RE-vs-Stock spread invariance yr ' + y);
    }

    // Stock CAGR must drop when loan interest > 0
    assert(sim4.yearsData[9].cagrStock < sim0.yearsData[9].cagrStock, 'cagrStock should decrease with 4% loan interest');
  });

  test('Bug #1 edge case: High loan interest cannot produce NaN in cagrStock', () => {
    const sim = createSimulatorSandbox().runSimulation({
      stockReturn: 2.0,
      capitalSources: [
        { id: 1, name: 'equity', amount: 100000, type: 'equity', costRate: 0.0 },
        { id: 2, name: 'expensive loan', amount: 500000, type: 'loan', costRate: 30.0 }
      ]
    });
    for (const r of sim.yearsData) {
      assert(Number.isFinite(r.cagrStock), 'cagrStock must remain finite at yr ' + r.year);
      assert(Number.isFinite(r.cagrTotalCapital), 'cagrTotalCapital must remain finite at yr ' + r.year);
    }
  });

  test('Bug #2: Zero-return identity — buyCosts is counted once (no double-counting)', () => {
    const sim = createSimulatorSandbox().runSimulation({
      mode: 'yad2',
      propertyPrice: 2400000,
      mortgageRate: 0,
      noPb: true,
      stockReturn: 0,
      capitalSources: [
        { id: 1, name: 'equity', amount: 600000, type: 'equity', costRate: 0 }
      ],
      advanced: {
        monthlyRent: 0,
        appreciation: 0,
        rentGrowth: 0,
        maintenance: 0,
        buyCosts: 120000,
        exitFee: 0,
        mortgageMethod: 'interest_only',
        stockTax: 25
      }
    });

    assertClose(sim.totalCapital, 600000, 1e-6, 'totalCapital');
    assertClose(sim.totalCashDeployed, 720000, 1e-6, 'totalCashDeployed');

    const y10 = sim.yearsData[9];
    assertClose(y10.netProfitOnSale, -120000, 1e-6, 'RE netProfitOnSale');
    assertClose(y10.netWorthRealEstate, 600000, 1e-6, 'RE netWorth (exact cash returned on sale)');
    assertClose(y10.netStockProfit, 0, 1e-6, 'Stock netStockProfit');
    assertClose(y10.netWorthStock, 720000, 1e-6, 'Stock netWorth (totalCapital + buyCosts)');
    assertClose(y10.netWorthRealEstate - y10.netWorthStock, -120000, 1e-6, 'Net worth diff equals -buyCosts');
    assertClose(y10.netProfitOnSale - y10.netStockProfit, -120000, 1e-6, 'Net profit diff equals -buyCosts');
  });

  test('Bug #2: Equal-growth 100%-equity opportunity cost equals exact FV of buyCosts', () => {
    const sim = createSimulatorSandbox().runSimulation({
      mode: 'yad2',
      propertyPrice: 2000000,
      mortgageRate: 0,
      noPb: true,
      stockReturn: 8.0,
      capitalSources: [
        { id: 1, name: 'equity', amount: 2000000, type: 'equity', costRate: 0 }
      ],
      advanced: {
        monthlyRent: 0,
        appreciation: 8.0,
        rentGrowth: 0,
        maintenance: 0,
        buyCosts: 100000,
        exitFee: 0,
        stockTax: 0
      }
    });

    const y10 = sim.yearsData[9];
    const expectedFvBuyCosts = 100000 * Math.pow(1.08, 10);
    assertClose(y10.netWorthStock - y10.netWorthRealEstate, expectedFvBuyCosts, 1e-4, 'Wealth gap = FV(buyCosts)');
    assertClose(y10.netStockProfit - y10.netProfitOnSale, expectedFvBuyCosts, 1e-4, 'Profit gap = FV(buyCosts)');
  });

  test('Bug #2: Default 2.4M scenario — stock base includes 120k buyCosts & identities hold', () => {
    const sim = createSimulatorSandbox().runSimulation();
    assertClose(sim.totalCapital, 600000, 1e-6, 'totalCapital');
    assertClose(sim.totalCashDeployed, 720000, 1e-6, 'totalCashDeployed');

    const y10 = sim.yearsData[9];
    const expectedStockProfit = 720000 * (Math.pow(1.10, 10) - 1) * 0.75;
    assertClose(y10.netStockProfit, expectedStockProfit, 1e-4, 'netStockProfit on 720k base');
    assertClose(y10.netWorthStock, 720000 + expectedStockProfit, 1e-4, 'netWorthStock');
    assertClose(y10.netWorthRealEstate, 720000 + y10.netProfitOnSale, 1e-4, 'netWorthRealEstate = deployed + profit');
    assertClose(y10.pureInvestorEquityEnd, y10.netWorthRealEstate - sim.familyLoans, 1e-4, 'pureInvestorEquityEnd');
    assertClose(
      y10.netWorthRealEstate - y10.netWorthStock,
      y10.netProfitOnSale - y10.netStockProfit,
      1e-4,
      'NetWorth diff === NetProfit diff'
    );
  });

  test('Bug #3: Kablan 10/90 idle cash subtracts buyCosts (600k - 240k - 120k = 240k)', () => {
    const sim = createSimulatorSandbox().runSimulation({
      mode: 'kablan',
      keyYears: 2,
      paymentPlanUpfront: 0.10
    });

    assertClose(sim.upfrontPaymentToContractor, 240000, 1e-6, 'upfrontPaymentToContractor');
    assertClose(sim.idleCashDuringConstruction, 240000, 1e-6, 'idleCashDuringConstruction');

    const expectedIdleProfitY2 = 240000 * (Math.pow(1.0275, 2) - 1);
    assertClose(sim.yearsData[1].cumulativeIdleCashProfit, expectedIdleProfitY2, 1e-4, 'Idle cash profit at yr 2');
    assertClose(sim.yearsData[9].cumulativeIdleCashProfit, expectedIdleProfitY2, 1e-4, 'Idle cash profit frozen after key handover');
  });

  test('Bug #3 edge case: Kablan idle cash floors at 0 when upfront + buyCosts > totalCapital', () => {
    const sim50 = createSimulatorSandbox().runSimulation({
      mode: 'kablan',
      keyYears: 2,
      paymentPlanUpfront: 0.50
    });
    assertClose(sim50.idleCashDuringConstruction, 0, 1e-6, '50/50 idle cash floors at 0');
    assertClose(sim50.yearsData[1].cumulativeIdleCashProfit, 0, 1e-6, '50/50 idle cash profit is 0');

    const simYad2 = createSimulatorSandbox().runSimulation({ mode: 'yad2' });
    assertClose(simYad2.idleCashDuringConstruction, 0, 1e-6, 'Yad2 idle cash is 0');
  });

  test('Regression: Zero NaN/Infinity across all 25 years for core scenarios & zero-capital edge case', () => {
    const scenarios = [
      {},
      { mode: 'kablan' },
      { noPb: true, mortgageRate: 6.0, advanced: { buyCosts: 0, exitFee: 0 } },
      { capitalSources: [{ id: 1, name: 'none', amount: 0, type: 'equity', costRate: 0 }], advanced: { buyCosts: 0 } }
    ];
    for (const overrides of scenarios) {
      const sim = createSimulatorSandbox().runSimulation(overrides);
      assert(sim.yearsData.length === 25, 'Expected 25 years');
      for (const r of sim.yearsData) {
        for (const key of ['propertyValue', 'remainingMortgage', 'netProfitOnSale', 'netWorthRealEstate', 'cagrTotalCapital', 'netWorthStock', 'netStockProfit', 'cagrStock']) {
          assert(Number.isFinite(r[key]), key + ' should be finite at yr ' + r.year);
        }
      }
    }
  });

  log('\n=== Phase 1: Core Data Engine (js/market-engine.js) & Golden Fixtures ===');

  const MarketEngine = loadModule('js/market-engine.js', 'MarketEngine');
  const fixtures = JSON.parse(loadTextFile('tests/fixtures/rg-edge-cases.json'));

  test('Golden #1: Same-Day Split Merge (6179/238/001: 0.310 + 0.690 -> ₪7,300,000)', () => {
    const normalized = fixtures.sameDaySplit.map(MarketEngine.normalizeDeal);
    const merged = MarketEngine.mergeSplitDeals(normalized);
    assert(merged.mergedSplits === 1, 'Expected 1 merged split, got ' + merged.mergedSplits);
    assert(merged.deals.length === 1, 'Expected 1 combined deal, got ' + merged.deals.length);
    assertClose(merged.deals[0].amount, 7300000, 1e-6, 'Combined amount');
    assertClose(merged.deals[0].portion, 1.0, 1e-6, 'Combined portion');
    assert(merged.deals[0].isMergedSplit === true, 'isMergedSplit flag');
  });

  test('Golden #2: Multi-Day Split Merge <= 7 days (6203/203/002: 0.940 + 0.060 -> ₪5,150,000)', () => {
    const cleaned = MarketEngine.cleanDeals(fixtures.multiDaySplit, { applyIqrFilter: false });
    assert(cleaned.stats.mergedSplits === 1, 'Expected 1 merged split');
    assert(cleaned.deals.length === 1, 'Expected 1 clean merged deal');
    assertClose(cleaned.deals[0].amount, 5150000, 1e-6, 'Combined multi-day amount');
    assertClose(cleaned.deals[0].portion, 1.0, 1e-6, 'Combined portion');
  });

  test('Golden #3: Lone Partial Sale Exclusion (6203/98/006: portion 0.500 dropped)', () => {
    const cleaned = MarketEngine.cleanDeals(fixtures.lonePartial);
    assert(cleaned.deals.length === 0, 'Lone partial should be excluded by default');
    assert(cleaned.stats.droppedPartial === 1, 'droppedPartial should be 1');
  });

  test('Golden #4: Non-Apartment Filtering + Combination Renewal Signal Retention', () => {
    const cleaned = MarketEngine.cleanDeals(fixtures.nonApartmentsAndCombination);
    assert(cleaned.deals.length === 0, 'All non-apartments should be excluded from price medians');
    assert(cleaned.stats.combinationDeals === 1, 'combinationDeals should count 1');
    assert(cleaned.stats.droppedNonApt === 6, 'All 6 non-apartment rows counted in droppedNonApt');
    const p6210 = cleaned.parcels.get('6210/79');
    assert(p6210 && p6210.hasCombinationDeal === true, 'Parcel 6210/79 must retain hasCombinationDeal = true');
  });

  test('Golden #5: Safe year_built = 0 Inference Guard (single-era inherits, mixed-era 6203/138 blocks)', () => {
    // Single-era parcel (all known deals 1965) -> year_built=0 inherits 1965
    const single = MarketEngine.cleanDeals(fixtures.singleEraParcel, { applyIqrFilter: false });
    assert(single.deals.length === 2, 'Expected 2 clean deals on single-era parcel');
    const inferred = single.deals.find(d => d.subParcel === '002');
    assert(inferred && inferred.yearBuilt === 1965, 'Single-era parcel should infer 1965, got ' + (inferred && inferred.yearBuilt));
    assert(inferred.yearBuiltInferred === true, 'yearBuiltInferred flag should be true');
    assert(inferred.ageBucket === 'old', 'Inferred 1965 deal should bucket as old');

    // Mixed-era renewed parcel 6203/138 (1951 + 2025) -> year_built=0 MUST NOT be guessed
    const mixed = MarketEngine.cleanDeals(fixtures.mixedEraParcel6203_138, { applyIqrFilter: false });
    const pInfo = mixed.parcels.get('6203/138');
    assert(pInfo && pInfo.isMixedEra === true, 'Parcel 6203/138 must be flagged isMixedEra = true');
    assert(pInfo.safeInferredYearBuilt === null, 'Mixed-era parcel must NOT infer year_built');
    const unknownRow = mixed.deals.find(d => d.subParcel === '012');
    assert(unknownRow && unknownRow.yearBuilt === 0, 'Unknown row on mixed-era parcel stays yearBuilt=0');
    assert(unknownRow.ageBucket === 'unknown', 'Unknown row stays in unknown bucket');
  });

  test('Golden #6: Age Bucket Classification (old / mid / new_yad2 / off_plan / unknown)', () => {
    assert(MarketEngine.classifyAgeBucket(1980, 2024) === 'old', '1980 -> old');
    assert(MarketEngine.classifyAgeBucket(1981, 2024) === 'mid', '1981 -> mid');
    assert(MarketEngine.classifyAgeBucket(2014, 2024) === 'mid', '2014 -> mid');
    assert(MarketEngine.classifyAgeBucket(2015, 2024) === 'new_yad2', '2015 in 2024 -> new_yad2');
    assert(MarketEngine.classifyAgeBucket(2024, 2024) === 'new_yad2', '2024 in 2024 -> new_yad2');
    assert(MarketEngine.classifyAgeBucket(2026, 2024) === 'off_plan', '2026 in 2024 -> off_plan');
    assert(MarketEngine.classifyAgeBucket(0, 2024) === 'unknown', '0 -> unknown');
  });

  test('Golden #7: IQR & Sanity Outlier Removal drops ₪100k nominal transfer cleanly', () => {
    const baseDeals = [
      { deal_date: '01/02/2024', deal_amount: 2500000, deal_nature: 'דירה בבית קומות', portion: 1, year_built: 1970, asset_area: 80, room_num: 3, gush: '6100', chelka: '1', sub_chelka: '1' },
      { deal_date: '02/02/2024', deal_amount: 2650000, deal_nature: 'דירה בבית קומות', portion: 1, year_built: 1972, asset_area: 82, room_num: 3, gush: '6100', chelka: '2', sub_chelka: '1' },
      { deal_date: '03/02/2024', deal_amount: 2800000, deal_nature: 'דירה בבית קומות', portion: 1, year_built: 1975, asset_area: 85, room_num: 3, gush: '6100', chelka: '3', sub_chelka: '1' },
      { deal_date: '04/02/2024', deal_amount: 2950000, deal_nature: 'דירה בבית קומות', portion: 1, year_built: 1976, asset_area: 88, room_num: 3, gush: '6100', chelka: '4', sub_chelka: '1' },
      { deal_date: '05/02/2024', deal_amount: 3000000, deal_nature: 'דירה בבית קומות', portion: 1, year_built: 1978, asset_area: 90, room_num: 3, gush: '6100', chelka: '5', sub_chelka: '1' },
      // Extreme nominal gift (1,000 ₪/sqm) + IQR outlier (80,000 ₪/sqm inside 33k neighborhood)
      { deal_date: '06/02/2024', deal_amount: 100000, deal_nature: 'דירה בבית קומות', portion: 1, year_built: 1970, asset_area: 100, room_num: 3, gush: '6100', chelka: '6', sub_chelka: '1' },
      { deal_date: '07/02/2024', deal_amount: 8000000, deal_nature: 'דירה בבית קומות', portion: 1, year_built: 1970, asset_area: 100, room_num: 3, gush: '6100', chelka: '7', sub_chelka: '1' }
    ];
    const cleaned = MarketEngine.cleanDeals(baseDeals);
    assert(cleaned.deals.length === 5, 'Both nominal gift & extreme high outlier should be dropped, got ' + cleaned.deals.length);
    assert(cleaned.stats.droppedOutliers === 2, 'droppedOutliers should be 2');
    const summary = MarketEngine.summarizeBucket(cleaned.deals);
    assertClose(summary.medianPrice, 2800000, 1e-6, 'Clean median unaffected by outliers');
  });

  test('Golden #8: Point-in-Polygon (Polygon with hole + MultiPolygon)', () => {
    const polyWithHole = {
      type: 'Polygon',
      coordinates: [
        [[34.80, 32.06], [34.84, 32.06], [34.84, 32.10], [34.80, 32.10], [34.80, 32.06]],
        [[34.815, 32.075], [34.825, 32.075], [34.825, 32.085], [34.815, 32.085], [34.815, 32.075]]
      ]
    };
    assert(MarketEngine.pointInPolygon(34.81, 32.07, polyWithHole) === true, 'Point inside outer ring -> true');
    assert(MarketEngine.pointInPolygon(34.82, 32.08, polyWithHole) === false, 'Point inside hole -> false');
    assert(MarketEngine.pointInPolygon(34.90, 32.15, polyWithHole) === false, 'Point outside polygon -> false');

    const multiPoly = {
      type: 'MultiPolygon',
      coordinates: [
        [[[34.70, 32.00], [34.71, 32.00], [34.71, 32.01], [34.70, 32.01], [34.70, 32.00]]],
        [[[34.80, 32.06], [34.84, 32.06], [34.84, 32.10], [34.80, 32.10], [34.80, 32.06]]]
      ]
    };
    assert(MarketEngine.pointInPolygon(34.82, 32.08, multiPoly) === true, 'Point in 2nd polygon of MultiPolygon -> true');
    assert(MarketEngine.pointInPolygon(34.75, 32.05, multiPoly) === false, 'Point outside MultiPolygon -> false');
  });

  test('Unified normalizer handles over.org.il JSON schema & computeSeriesCagr computes valid CAGR', () => {
    const cleaned = MarketEngine.cleanDeals(fixtures.overApiSample, { applyIqrFilter: false });
    assert(cleaned.deals.length === 2, 'Both over.org.il API rows should clean cleanly');
    assert(cleaned.deals[0].dateIso === '2026-07-08', 'YYYY-MM-DD parsed correctly');
    assert(cleaned.deals[0].ageBucket === 'new_yad2', '2016 in 2026 -> new_yad2');

    const series = [
      { year: 1999, deals: 1, median_amount: 1639468, median_ppsqm_normalized: null },
      { year: 2016, deals: 25, median_amount: 1700000, median_ppsqm_normalized: 22000 },
      { year: 2021, deals: 30, median_amount: 2150000, median_ppsqm_normalized: 29000 },
      { year: 2026, deals: 20, median_amount: 2600000, median_ppsqm_normalized: 36000 }
    ];
    const cagr = MarketEngine.computeSeriesCagr(series);
    assert(cagr && cagr.fromYear === 2016 && cagr.toYear === 2026, 'Should skip noisy 1999 row and span 2016..2026');
    const expectedCagr = (Math.pow(36000 / 22000, 1 / 10) - 1) * 100;
    assertClose(cagr.cagrPct, expectedCagr, 1e-4, 'Historical series CAGR');
  });

  // Full 84,697-row 8600.csv sanity benchmark (runs automatically if local dataset exists)
  let csv8600 = null;
  try {
    csv8600 = loadTextFile('/Users/amitayshaer/Downloads/8600.csv');
  } catch (e) {
    csv8600 = null;
  }
  if (csv8600) {
    test('Full-Dataset Sanity Benchmark: 8600.csv (84,697 rows) cleans in <1000ms with realistic medians & zero NaNs', () => {
      const t0 = Date.now();
      const rawRows = MarketEngine.parseCSV(csv8600);
      const cleaned = MarketEngine.cleanDeals(rawRows, { minYear: 2024, maxYear: 2026 });
      const analysis = MarketEngine.analyzeMarket(cleaned.deals, { oldRooms: 3, newRooms: 4 });
      const elapsed = Date.now() - t0;

      assert(rawRows.length > 80000, 'Expected >80k raw rows, got ' + rawRows.length);
      assert(elapsed < 1000, 'Pipeline took ' + elapsed + 'ms (budget < 1000ms)');
      assert(cleaned.deals.length > 500, 'Expected >500 clean 2024-2026 deals, got ' + cleaned.deals.length);
      assert(cleaned.stats.mergedSplits > 0, 'Expected merged splits > 0 on real data');
      assert(cleaned.stats.combinationDeals > 100, 'Expected combination deals > 100 on real data');

      for (const d of cleaned.deals) {
        assert(Number.isFinite(d.amount) && Number.isFinite(d.pricePerSqm) && Number.isFinite(d.areaSqm), 'Zero NaN/Infinity in clean deals');
      }

      const pb = analysis.pbComparison;
      assert(pb.old.medianPrice > 1500000 && pb.old.medianPrice < 3500000, 'Old 3r median realistic: ' + pb.old.medianPrice);
      assert(pb.new.medianPrice > pb.old.medianPrice, 'New 4r median > Old 3r median');
      assert(pb.upliftPct > 10 && pb.upliftPct < 100, 'Empirical PB uplift realistic: ' + pb.upliftPct.toFixed(1) + '%');
      log(
        '    [8600.csv benchmark: ' + rawRows.length + ' raw -> ' + cleaned.deals.length +
        ' clean (2024-26) in ' + elapsed + 'ms | Old 3r: ₪' + Math.round(pb.old.medianPrice).toLocaleString() +
        ' -> New 4r: ₪' + Math.round(pb.new.medianPrice).toLocaleString() +
        ' (+' + pb.upliftPct.toFixed(1) + '% uplift)]'
      );
    });
  }

  log('\n=== Phase 2: OverAPI Client, Caching, Resilience & MarketUI Integration ===');

  const OverAPI = loadModule('js/over-api.js', 'OverAPI');
  const MarketUI = loadModule('js/market-ui.js', 'MarketUI');
  const marketUiSrc = loadTextFile('js/market-ui.js');

  test('DOM Integrity (Phase 2): All getEl(...) IDs in js/market-ui.js exist in simulator HTML', () => {
    const htmlIds = new Set();
    for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
      htmlIds.add(m[1]);
    }
    const missing = [];
    for (const m of marketUiSrc.matchAll(/getEl\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (!htmlIds.has(m[1])) missing.push(m[1]);
    }
    for (const id of ['me-old-rooms', 'me-new-rooms', 'me-chk-legacy', 'me-chk-exclude-partial', 'me-years']) {
      if (!htmlIds.has(id)) missing.push(id);
    }
    assert(missing.length === 0, 'Missing MarketUI HTML IDs: ' + missing.join(', '));
  });

  test('OverAPI: Caching prevents duplicate network requests for identical queries', async () => {
    let fetchCalls = 0;
    const mockFetch = async (url) => {
      fetchCalls++;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          settlement: 'רמת גן',
          settlement_code: 8600,
          neighbourhoods: [{ name: 'הלל', parcels: 120 }],
          stat_areas: []
        })
      };
    };

    const client = OverAPI.createClient({ fetchImpl: mockFetch, storageImpl: null });
    const r1 = await client.getAreas('רמת גן');
    const r2 = await client.getAreas('רמת גן');
    assert(r1.ok && r2.ok, 'Both calls should succeed');
    assert(r1.fromCache === false, 'First call hits network');
    assert(r2.fromCache === true, 'Second call hits cache');
    assert(fetchCalls === 1, 'Expected exactly 1 network call, got ' + fetchCalls);
  });

  test('OverAPI: Pagination stops cleanly at maxRows or short final page', async () => {
    const urls = [];
    const mockFetch = async (url) => {
      urls.push(url);
      const isSecondPage = url.includes('offset=2');
      const data = isSecondPage
        ? [{ amount: 3000000 }]
        : [{ amount: 2100000 }, { amount: 2500000 }];
      return {
        ok: true,
        status: 200,
        json: async () => ({ data, total: 3 })
      };
    };

    const client = OverAPI.createClient({ fetchImpl: mockFetch, storageImpl: null });
    const res = await client.searchDeals({ settlement: 'רמת גן', neighbourhood: 'הלל' }, { pageSize: 2, maxRows: 6 });
    assert(res.ok === true, 'Paginated search should succeed');
    assert(res.data.length === 3, 'Expected 3 aggregated deals, got ' + res.data.length);
    assert(urls.length === 2, 'Expected 2 page requests, got ' + urls.length);

    // Second call with same params hits aggregate cache (0 extra requests)
    const cachedRes = await client.searchDeals({ settlement: 'רמת גן', neighbourhood: 'הלל' }, { pageSize: 2, maxRows: 6 });
    assert(cachedRes.fromCache === true && urls.length === 2, 'Aggregate search result should be cached');
  });

  test('OverAPI: Graceful degradation when offline, HTTP 500, or malformed JSON (zero rejections)', async () => {
    const offlineClient = OverAPI.createClient({
      fetchImpl: async () => { throw new Error('Network unreachable'); },
      storageImpl: null
    });
    const rOff = await offlineClient.getSettlements();
    assert(rOff.ok === false && rOff.offline === true, 'Offline error should return {ok:false, offline:true}');

    const http500Client = OverAPI.createClient({
      fetchImpl: async () => ({ ok: false, status: 500, statusText: 'Server Error' }),
      storageImpl: null
    });
    const r500 = await http500Client.getSeries({ settlement: 'רמת גן' });
    assert(r500.ok === false && r500.status === 500, 'HTTP 500 should return structured failure');

    const badJsonClient = OverAPI.createClient({
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Bad JSON'); } }),
      storageImpl: null
    });
    const rBad = await badJsonClient.getAreas('רמת גן');
    assert(rBad.ok === false && rBad.error.includes('JSON'), 'Malformed JSON should return structured failure');
  });

  test('MarketUI: "Inject into Simulator" updates propertyPrice, pbUplift, and invokes sync/render callbacks', () => {
    const mockState = {
      propertyPrice: 2400000,
      equityPct: 25,
      capitalSources: [{ id: 1, name: 'equity', amount: 600000, type: 'equity', costRate: 0 }],
      advanced: { pbUplift: 30, appreciation: 2.0 }
    };
    const calls = [];
    const res = MarketUI.injectIntoSimulator(
      { propertyPrice: 2272500, pbUplift: 49.62, injectAppreciation: true, appreciation: 5.38 },
      {
        state: mockState,
        syncDefaultEquityToRequired: () => calls.push('syncEquity'),
        syncInputsFromState: () => calls.push('syncInputs'),
        recalculateAndRender: () => calls.push('recalc')
      }
    );

    assert(res.injected === true, 'Injection should succeed');
    assertClose(mockState.propertyPrice, 2270000, 1e-6, 'propertyPrice rounded to nearest 10k');
    assertClose(mockState.advanced.pbUplift, 49.6, 1e-6, 'pbUplift rounded to 0.1%');
    assertClose(mockState.advanced.appreciation, 5.5, 1e-6, 'appreciation rounded to 0.25% step');
    assert(calls.join(',') === 'syncEquity,syncInputs,recalc', 'Expected syncEquity,syncInputs,recalc; got ' + calls.join(','));
  });

  Promise.all(
    asyncQueue.map(item =>
      item.promise.then(
        () => {
          passed++;
          log('  ✓ ' + item.name);
        },
        (err) => {
          failed++;
          log('  ✗ ' + item.name);
          log('    → ' + (err && err.message ? err.message : String(err)));
        }
      )
    )
  ).then(() => {
    log('\nSummary: ' + passed + ' passed, ' + failed + ' failed\n');
    exitWith(failed === 0 ? 0 : 1);
  });
})();
