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

  const SimEngineMod = loadModule('js/sim-engine.js', 'SimEngine');
  const AppStoreMod = loadModule('js/app-store.js', 'AppStore');

  // Instantiate the simulator engine in an isolated scope with minimal DOM stubs
  function createSimulatorSandbox() {
    const localStorageStub = {
      getItem: function () { return null; },
      setItem: function () {},
      removeItem: function () {}
    };
    const storeInstance = AppStoreMod.createStore({ simEngine: SimEngineMod, storageImpl: localStorageStub });
    const windowStub = {
      addEventListener: function () {},
      SimEngine: SimEngineMod,
      AppStore: storeInstance
    };
    const documentStub = { getElementById: function () { return null; } };

    const factory = new Function(
      'window',
      'document',
      'localStorage',
      appJs + '\nreturn { state, DEFAULT_STATE, runSimulation, calcIsraeliPurchaseTax, solveAnnualIRR, SimulatorBridge: window.SimulatorBridge };'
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
        sellingCostPct: 0,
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
        sellingCostPct: 0,
        stockTax: 0
      }
    });

    const y10 = sim.yearsData[9];
    const expectedFvBuyCosts = 100000 * Math.pow(1.08, 10);
    assertClose(y10.netWorthStock - y10.netWorthRealEstate, expectedFvBuyCosts, 1e-4, 'Wealth gap = FV(buyCosts)');
    assertClose(y10.netStockProfit - y10.netProfitOnSale, expectedFvBuyCosts, 1e-4, 'Profit gap = FV(buyCosts)');
  });

  test('Bug #2: Default 2.4M scenario — stock base includes 120k buyCosts & identities hold', () => {
    const sim = createSimulatorSandbox().runSimulation({ advanced: { cashflowDca: false, sellingCostPct: 0 } });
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
    for (const id of ['me-old-rooms', 'me-new-rooms', 'me-chk-legacy', 'me-chk-exclude-partial', 'me-years', 'me-pb-extra-sqm', 'me-pb-offplan-discount', 'me-btn-sqm-12', 'me-btn-sqm-20', 'me-btn-sqm-25']) {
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

  log('\n=== Phase 3: Parcel Inspector, Renewal Signals & Pinui-Binui GIS Detector ===');

  test('MarketEngine.findUrbanRenewalMatches detects inside complex, unit multiplier, and nearby complexes', () => {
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
    assert(resInside.inside.length === 1, 'Expected 1 containing PB complex');
    assert(resInside.inside[0].name === 'המבדיל', 'Expected complex name המבדיל');
    assert(resInside.inside[0].existingUnits === 55 && resInside.inside[0].proposedUnits === 180, 'String unit counts parsed cleanly');
    assertClose(resInside.inside[0].unitMultiplier, 180 / 55, 1e-4, 'Unit multiplier = 3.27x');
    assert(resInside.nearby.length === 1 && resInside.nearby[0].name === 'מתחם סמוך', 'Nearby complex detected within 500m');

    const resOutside = MarketEngine.findUrbanRenewalMatches(34.810, 32.080, fc);
    assert(resOutside.inside.length === 0, 'Point far outside should not match');
  });

  test('MarketEngine.buildParcelSummary extracts Gazetteer, socio-economic, mixed-era & combination signals', () => {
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
    assert(summary.identity.parcelKey === '6203/138', 'Parcel key 6203/138');
    assert(summary.identity.govMapUrl.includes('6203%2F138'), 'GovMap URL built');
    assert(summary.gazetteer.dwellings === 32 && summary.gazetteer.floorsMax === 9, 'Gazetteer parsed');
    assert(summary.socioEconomic.eshkol === 8 && summary.socioEconomic.population === 4367, 'Socio-economic parsed');
    assert(summary.renewalSignals.hasCombinationDeal === true && summary.renewalSignals.combinationCount === 1, 'Combination signal retained');
    assert(summary.renewalSignals.isMixedEra === true, 'Mixed-era 1951->2025 detected');
    assert(summary.timeline.length === 3 && summary.timeline[0].dateIso === '2026-03-08', 'Timeline sorted newest-first');
  });

  test('OverAPI Phase 3 endpoints: lookupAddress uses `number=`, parcel dossier/deals & GIS bbox work and cache', async () => {
    const requestedUrls = [];
    const mockFetch = async (url) => {
      requestedUrls.push(url);
      if (url.includes('/nadlan/address')) {
        return { ok: true, status: 200, json: async () => ({ data: [{ identity: { gush: 6126, helka: 622 } }] }) };
      }
      if (url.includes('/deals')) {
        return { ok: true, status: 200, json: async () => ({ data: [{ amount: 2500000 }], total: 1 }) };
      }
      if (url.includes('/nadlan/parcel/')) {
        return { ok: true, status: 200, json: async () => ({ data: [{ identity: { gush: 6204, helka: 410 } }] }) };
      }
      if (url.includes('append_gis_urban_renewal')) {
        return { ok: true, status: 200, json: async () => ({ type: 'FeatureCollection', features: [] }) };
      }
      return { ok: false, status: 404 };
    };

    const client = OverAPI.createClient({ fetchImpl: mockFetch, storageImpl: null });
    const aRes = await client.lookupAddress({ city: 'רמת גן', street: 'ביאליק', number: '10' });
    assert(aRes.ok && aRes.first.identity.gush === 6126, 'lookupAddress returns first match');
    assert(requestedUrls[0].includes('number=10') && !requestedUrls[0].includes('house='), 'Uses number= param (not house=)');

    const pRes = await client.getParcelDossier(6204, 410);
    assert(pRes.ok && pRes.data.identity.helka === 410, 'getParcelDossier returns dossier');

    const dRes = await client.getParcelDeals(6204, 410, { limit: 200 });
    assert(dRes.ok && dRes.data.length === 1, 'getParcelDeals returns deals');

    const gRes1 = await client.getUrbanRenewalPolygons(34.8163, 32.0921, { delta: 0.005 });
    const gRes2 = await client.getUrbanRenewalPolygons(34.8163, 32.0921, { delta: 0.005 });
    assert(gRes1.ok && gRes2.ok && gRes2.fromCache === true, 'GIS polygons fetched & cached');
    assert(requestedUrls[3].includes('bbox='), 'GIS request includes bbox');
    assert(requestedUrls.length === 4, 'Expected 4 total network calls, got ' + requestedUrls.length);
  });

  log('\n=== Phase 4A: Same-Year Deal-by-Deal Standard-21 (P25/P50/P75) & Guardrails ===');

  test('Same-year matching eliminates multi-year market inflation skew', () => {
    // Market rose +25% from 2023 to 2026; in BOTH years New ppsqm === Old ppsqm (so +12m2 on 60m2 = exact +20.0%)
    // Skewed counts: 6 Old in 2023 + 2 Old in 2026 vs 2 New in 2023 + 10 New in 2026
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

    assert(real.sameYearMatched === true, 'Should match same-year (2023 & 2026)');
    assert(real.matchedYears.join(',') === '2026,2023', 'Matched years descending: 2026,2023');
    // Every single old deal is 60m2 @ 20k/m2 (2023) or 25k/m2 (2026) -> 72m2 @ same ppsqm = EXACTLY +20.0%
    assertClose(real.p50, 20.0, 1e-4, 'Same-year P50 eliminates 2023->2026 inflation skew');
    assertClose(real.p25, 20.0, 1e-4, 'Same-year P25 exact');
    // Meanwhile naive raw pooled gap is inflated way above 50% (2.25M vs 1.2M = +87.5%)
    assert(analysis.pbComparison.upliftPct > 80, 'Naive pooled uplift was inflated by time-shift + area');
  });

  test('Deal-by-deal P25/P50/P75 captures approved-PB vs early-stage dispersion + off-plan discount scaling', () => {
    const raw = [
      // 4 Old 3r in 2025: 2 cheap early-stage (1.5M), 2 expensive approved-PB (2.0M) — all 60m2
      { date: '2025-02-01', amount: 1500000, nature: 'דירה בבית קומות', area_sqm: 60, rooms: 3, year_built: 1970, portion_fraction: 1 },
      { date: '2025-03-01', amount: 1500000, nature: 'דירה בבית קומות', area_sqm: 60, rooms: 3, year_built: 1970, portion_fraction: 1 },
      { date: '2025-04-01', amount: 2000000, nature: 'דירה בבית קומות', area_sqm: 60, rooms: 3, year_built: 1970, portion_fraction: 1 },
      { date: '2025-05-01', amount: 2000000, nature: 'דירה בבית קומות', area_sqm: 60, rooms: 3, year_built: 1970, portion_fraction: 1 },
      // 2 extra Old deals for hope_value_spread (n >= 6)
      { date: '2025-06-01', amount: 1450000, nature: 'דירה בבית קומות', area_sqm: 60, rooms: 3, year_built: 1970, portion_fraction: 1 },
      { date: '2025-07-01', amount: 2050000, nature: 'דירה בבית קומות', area_sqm: 60, rooms: 3, year_built: 1970, portion_fraction: 1 },
      // 4 New 4r in 2025: all off-plan (yb=2029), 100m2 @ 3,000,000 (30,000/m2)
      { date: '2025-02-10', amount: 3000000, nature: 'דירה בבית קומות', area_sqm: 100, rooms: 4, year_built: 2029, portion_fraction: 1 },
      { date: '2025-03-10', amount: 3000000, nature: 'דירה בבית קומות', area_sqm: 100, rooms: 4, year_built: 2029, portion_fraction: 1 },
      { date: '2025-04-10', amount: 3000000, nature: 'דירה בבית קומות', area_sqm: 100, rooms: 4, year_built: 2029, portion_fraction: 1 },
      { date: '2025-05-10', amount: 3000000, nature: 'דירה בבית קומות', area_sqm: 100, rooms: 4, year_built: 2029, portion_fraction: 1 }
    ];

    const cleaned = MarketEngine.cleanDeals(raw, { applyIqrFilter: false });
    const a0 = MarketEngine.analyzeMarket(cleaned.deals, { extraInteriorSqm: 12, offPlanDiscountPct: 0 });
    const a5 = MarketEngine.analyzeMarket(cleaned.deals, { extraInteriorSqm: 12, offPlanDiscountPct: 5 });

    // With 0% discount: 72m2 * 30k = 2,160,000
    // On 2.0M deal -> +8%; on 1.5M deal -> +44%
    assert(a0.pbComparison.realistic.p25 < a0.pbComparison.realistic.p50, 'P25 < P50');
    assert(a0.pbComparison.realistic.p50 < a0.pbComparison.realistic.p75, 'P50 < P75');
    assertClose(a0.pbComparison.realistic.expectedNewValueP50, 2160000, 1e-4, 'Expected new value at 0% discount');

    // With 5% off-plan discount on 100% off-plan sample: effective ppsqm = 28,500 -> 72 * 28,500 = 2,052,000
    assertClose(a5.pbComparison.realistic.expectedNewValueP50, 2052000, 1e-4, 'Expected new value at 5% discount');

    // Check guardrails triggered: area_gap_inflation (40m2 vs 12m2), high_offplan_share (100%), hope_value_spread (Q3/Q1 >= 1.25)
    const codes = a0.pbComparison.warnings.map(w => w.code);
    assert(codes.includes('area_gap_inflation'), 'Expected area_gap_inflation warning');
    assert(codes.includes('high_offplan_share'), 'Expected high_offplan_share warning');
    assert(codes.includes('hope_value_spread'), 'Expected hope_value_spread warning');
  });

  test('No same-year overlap falls back gracefully and emits year_skew warning', () => {
    const raw = [
      { date: '2023-05-01', amount: 1800000, nature: 'דירה בבית קומות', area_sqm: 70, rooms: 3, year_built: 1970, portion_fraction: 1 },
      { date: '2023-06-01', amount: 1850000, nature: 'דירה בבית קומות', area_sqm: 70, rooms: 3, year_built: 1970, portion_fraction: 1 },
      { date: '2026-02-01', amount: 2800000, nature: 'דירה בבית קומות', area_sqm: 85, rooms: 4, year_built: 2024, portion_fraction: 1 },
      { date: '2026-03-01', amount: 2850000, nature: 'דירה בבית קומות', area_sqm: 85, rooms: 4, year_built: 2024, portion_fraction: 1 }
    ];
    const cleaned = MarketEngine.cleanDeals(raw, { applyIqrFilter: false });
    const a = MarketEngine.analyzeMarket(cleaned.deals, { extraInteriorSqm: 12 });
    assert(a.pbComparison.realistic.sameYearMatched === false, 'No overlapping year -> sameYearMatched = false');
    assert(Number.isFinite(a.pbComparison.realistic.p50), 'Pooled fallback still yields finite P50');
    assert(a.pbComparison.warnings.some(w => w.code === 'year_skew'), 'Should emit year_skew warning');
  });

  log('\n=== Phase 4B: Conservative Underwriting (Taxes, Cashflow DCA + IRR, Selling %, Post-PB Rent) ===');

  test('Israeli purchase tax (מס רכישה): First apartment (progressive) vs Second apartment (8%)', () => {
    const sb = createSimulatorSandbox();
    assertClose(sb.calcIsraeliPurchaseTax(1800000, 'single'), 0, 1e-4, 'Single apt <= 1.978M is 0%');
    // 2.4M single: 3.5% * (2347040 - 1978745) + 5% * (2400000 - 2347040) = 12890.325 + 2648 = 15538.325
    assertClose(sb.calcIsraeliPurchaseTax(2400000, 'single'), 15538.325, 0.5, 'Single apt 2.4M progressive tax');
    assertClose(sb.calcIsraeliPurchaseTax(2400000, 'investor'), 192000, 1e-4, 'Second apt 2.4M flat 8%');
  });

  test('Real Estate Capital Gains Tax (מס שבח): 0% default vs 25% investment apartment', () => {
    const sim0 = createSimulatorSandbox().runSimulation({ advanced: { reCapGainsTax: 0, sellingCostPct: 2.0 } });
    const sim25 = createSimulatorSandbox().runSimulation({ advanced: { reCapGainsTax: 25, sellingCostPct: 2.0 } });
    const r0 = sim0.yearsData[9];
    const r25 = sim25.yearsData[9];
    const expectedTax = Math.max(0, (r0.propertyValue - 2400000) - 120000 - r0.sellingCosts) * 0.25;
    assert(expectedTax > 0, 'Expected positive taxable RE gain');
    assertClose(r25.reCapGainsTaxAmt, expectedTax, 1e-4, 'Exact 25% mas shevach');
    assertClose(r0.netWorthRealEstate - r25.netWorthRealEstate, expectedTax, 1e-4, 'Net worth drops by exact mas shevach');
  });

  test('Monthly Cashflow DCA + IRR: Apples-to-apples accounting identity & exact 10% Stock IRR (0% tax)', () => {
    const simDca = createSimulatorSandbox().runSimulation({
      stockReturn: 10.0,
      advanced: { cashflowDca: true, stockTax: 0, appreciation: 0, sellingCostPct: 2.0 }
    });
    const simFlat = createSimulatorSandbox().runSimulation({
      stockReturn: 10.0,
      advanced: { cashflowDca: false, stockTax: 0, appreciation: 0, sellingCostPct: 2.0 }
    });

    for (let y = 1; y <= 25; y++) {
      const r = simDca.yearsData[y - 1];
      assertClose(r.netWorthRealEstate - r.netWorthStock, r.netProfitOnSale - r.netStockProfit, 1e-4, 'DCA wealth diff === profit diff yr ' + y);
    }

    // With 0% stock tax and 10% return, exact money-weighted IRR on Day-0 + monthly DCA shortfalls must be ~10.00%
    assertClose(simDca.yearsData[9].cagrStock, 10.0, 0.03, 'Stock IRR with monthly DCA equals 10.00%');
    // Negative CF funding opportunity cost makes stock net profit strictly higher under DCA than flat
    assert(simDca.yearsData[9].netStockProfit > simFlat.yearsData[9].netStockProfit, 'DCA captures shortfall opportunity cost');
  });

  test('Selling friction (%) and Post-PB Rent Step-Up behave accurately', () => {
    const simNoStep = createSimulatorSandbox().runSimulation({
      pbYear: 5,
      advanced: { sellingCostPct: 2.0, pbUplift: 30, pbRentStepUp: false, rentGrowth: 0 }
    });
    const simStep = createSimulatorSandbox().runSimulation({
      pbYear: 5,
      advanced: { sellingCostPct: 2.0, pbUplift: 30, pbRentStepUp: true, rentGrowth: 0 }
    });

    // Selling cost at yr 5 is exactly 2% of propertyValue
    const r5 = simStep.yearsData[4];
    assertClose(r5.sellingCosts, r5.propertyValue * 0.02, 1e-4, '2% selling friction');

    // Rent at yr 5 (PB year) unchanged; rent at yr 6 (post-PB) steps up by +30%
    assertClose(simStep.yearsData[4].monthlyNetRent, simNoStep.yearsData[4].monthlyNetRent, 1e-6, 'Yr 5 rent before step-up');
    assertClose(simStep.yearsData[5].monthlyNetRent, simNoStep.yearsData[5].monthlyNetRent * 1.30, 1e-4, 'Yr 6 rent steps up by +30%');
  });

  test('Premium UI Guard: Zero emojis in simulator HTML, js/market-ui.js, js/deal-ranker-ui.js, js/llm-ad-parser.js & chrome-extension', () => {
    const dealRankerUiSrc = loadTextFile('js/deal-ranker-ui.js');
    const llmParserSrc = loadTextFile('js/llm-ad-parser.js');
    const extPopupHtml = loadTextFile('chrome-extension/popup.html');
    const extPopupJs = loadTextFile('chrome-extension/popup.js');
    const extContentJs = loadTextFile('chrome-extension/content.js');
    const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B50}\u{26A0}]/gu;
    const htmlEmojis = html.match(emojiRe) || [];
    const uiEmojis = marketUiSrc.match(emojiRe) || [];
    const drEmojis = dealRankerUiSrc.match(emojiRe) || [];
    const llmEmojis = llmParserSrc.match(emojiRe) || [];
    const extHtmlEmojis = extPopupHtml.match(emojiRe) || [];
    const extJsEmojis = extPopupJs.match(emojiRe) || [];
    const extContentEmojis = extContentJs.match(emojiRe) || [];
    assert(htmlEmojis.length === 0, 'Found emojis in HTML: ' + [...new Set(htmlEmojis)].join(' '));
    assert(uiEmojis.length === 0, 'Found emojis in js/market-ui.js: ' + [...new Set(uiEmojis)].join(' '));
    assert(drEmojis.length === 0, 'Found emojis in js/deal-ranker-ui.js: ' + [...new Set(drEmojis)].join(' '));
    assert(llmEmojis.length === 0, 'Found emojis in js/llm-ad-parser.js: ' + [...new Set(llmEmojis)].join(' '));
    assert(extHtmlEmojis.length === 0, 'Found emojis in chrome-extension/popup.html: ' + [...new Set(extHtmlEmojis)].join(' '));
    assert(extJsEmojis.length === 0, 'Found emojis in chrome-extension/popup.js: ' + [...new Set(extJsEmojis)].join(' '));
    assert(extContentEmojis.length === 0, 'Found emojis in chrome-extension/content.js: ' + [...new Set(extContentEmojis)].join(' '));
  });

  test('DOM Integrity (Phase 5B): All getEl(...) IDs in js/deal-ranker-ui.js exist in simulator HTML', () => {
    const dealRankerUiSrc = loadTextFile('js/deal-ranker-ui.js');
    const htmlIds = new Set();
    for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
      htmlIds.add(m[1]);
    }
    const missing = [];
    for (const m of dealRankerUiSrc.matchAll(/getEl\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (!htmlIds.has(m[1])) missing.push(m[1]);
    }
    for (const id of ['dr-btn-sqm-12', 'dr-btn-sqm-20', 'dr-btn-sqm-25', 'dr-flt-all', 'dr-flt-old', 'dr-flt-gis', 'dr-flt-winners', 'dr-flt-drops', 'dr-new-ppsqm', 'dr-extra-sqm', 'dr-conservative-zero']) {
      if (!htmlIds.has(id)) missing.push(id);
    }
    assert(missing.length === 0, 'Missing DealRankerUI HTML IDs: ' + missing.join(', '));
  });

  log('\n=== Phase 5A: Deal Ranker, Snapshots & Ground-Truth Enrichment (js/deal-ranker.js) ===');

  const DealRanker = loadModule('js/deal-ranker.js', 'DealRanker');

  test('DealRanker.parseIsraeliAddress splits Hebrew streets, house numbers, suffixes & detects incomplete addresses', () => {
    const p1 = DealRanker.parseIsraeliAddress('רחוב החשמונאים 10, רמת גן');
    assert(p1.street === 'החשמונאים' && p1.houseNumber === '10' && p1.city === 'רמת גן' && p1.hasExactAddress === true, 'Full address parsed');

    const p2 = DealRanker.parseIsraeliAddress('ביאליק 25א, רמת גן');
    assert(p2.street === 'ביאליק' && p2.houseNumber === '25' && p2.suffix === 'א' && p2.hasExactAddress === true, 'Suffix handled');

    const p3 = DealRanker.parseIsraeliAddress('מרכז העיר א, רמת גן');
    assert(p3.hasExactAddress === false && p3.houseNumber === '', 'Missing house number flagged');
  });

  test('DealRanker.mergeListingSnapshots tracks price drops, days on market & preserves Pass-2 descriptions', () => {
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
    assert(r1.listings.length === 1 && r1.addedCount === 1, 'First capture added');
    assert(r1.listings[0].canonicalId === 'yad2:abc123', 'Canonical Yad2 ID extracted');

    // Re-capture 14 days later from search page (empty description) with ₪150k price drop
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
    assert(r2.listings.length === 1 && r2.priceDropsCount === 1, 'Deduplicated & price drop counted');
    const item = r2.listings[0];
    assert(item.snapshots.length === 2, '2 timestamped snapshots recorded');
    assertClose(item.priceDeltaIls, -150000, 1e-6, 'Exact -150k price drop');
    assert(item.daysOnMarket === 14, 'Exact 14 days on market');
    assert(item.description.includes('80% חתימות'), 'Pass-2 description preserved across search-page re-scan');
  });

  test('DealRanker: Enriches via OverAPI + ranks GIS-approved old above unapproved & disqualifies already-renewed', async () => {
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

    const sb = createSimulatorSandbox();
    const ranked = DealRanker.scoreAndRankListings(enriched, {
      runSimulation: sb.runSimulation,
      calcIsraeliPurchaseTax: sb.calcIsraeliPurchaseTax,
      neighborhoodNewPpsqm: 38000,
      extraInteriorSqm: 12
    });

    assert(ranked.length === 3, 'All 3 listings returned');
    // #1 must be GIS-approved המבדיל 22 (6yr conservative horizon, Grade A/B, beats stocks)
    assert(ranked[0].street === 'המבדיל', 'GIS-approved old deal ranked #1, got ' + ranked[0].street);
    assert(ranked[0].gov.gisStatus === 'approved', 'GIS approved detected');
    assert(ranked[0].score.inferredPbYear === 6, 'Locked conservative 6-year horizon for GIS approved');
    assert(ranked[0].score.dealGrade === 'A' || ranked[0].score.dealGrade === 'B', 'Top deal gets A/B grade');

    // #2 is old outside GIS (12yr horizon) + credibility mismatch flagged because ad claimed approved!
    assert(ranked[1].street === 'החשמונאים', 'Unapproved old deal ranked #2');
    assert(ranked[1].score.inferredPbYear === 12, 'Locked conservative 12-year horizon outside GIS');
    assert(ranked[1].credibilityWarning && ranked[1].credibilityWarning.includes('סתירה'), 'Credibility warning flagged');

    // #3 is already-new סמדר 3 -> auto-disqualified!
    assert(ranked[2].street === 'סמדר' && ranked[2].disqualified === true && ranked[2].score.dealGrade === 'Disqualified', 'Already-new building disqualified');
  });

  test('Phase 5F Real-World Audit Regressions: 1-shot city GIS, per-neighborhood benchmarks, sqm cap, suspicious price & duplicate demotion', async () => {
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

    // street === city guard
    const unv1Norm = batch.find(b => b.sourceId === 'unv1');
    assert(unv1Norm.street === '' && unv1Norm.hasExactAddress === false, 'Blocked city name parsed as street');

    const enriched = await DealRanker.enrichListingsWithGovData(batch, {
      overApi: mockOverApi5F,
      marketEngine: MarketEngine
    });
    assert(gisCalls === 1, 'Expected exactly 1 city-wide GIS request for whole batch, got ' + gisCalls);

    const sb = createSimulatorSandbox();
    const ranked = DealRanker.scoreAndRankListings(enriched, {
      runSimulation: sb.runSimulation,
      calcIsraeliPurchaseTax: sb.calcIsraeliPurchaseTax,
      neighborhoodNewPpsqm: 36000,
      extraInteriorSqm: 12
    });

    // #1 MUST be verified GIS-backed Ben Gurion 104 (with capped effectiveSqm ~54m2 & neighborhood 40.9k/m2)
    assert(ranked[0].sourceId === 'bg104', 'Verified GIS-backed Ben Gurion 104 ranked #1, got ' + ranked[0].sourceId);
    assert(ranked[0].gov.gisStatus === 'declared_in_progress', 'Ben Gurion 104 detected inside GIS polygon');
    assert(ranked[0].isSqmInflated === true && ranked[0].score.effectiveSqm === 54, 'Inflated 95m2 capped to 54m2 (47*1.15), got ' + ranked[0].score.effectiveSqm);
    assert(ranked[0].score.usedNewPpsqm > 40000, 'Used real Merkaz HaIr C ~40.9k/m2 benchmark, got ' + ranked[0].score.usedNewPpsqm);

    // Levin 16 (₪1.0M) flagged suspicious price & demoted to Tier 2 (below verified AND unverified clean)
    const levin = ranked.find(r => r.sourceId === 'levin');
    assert(levin.isSuspiciousPrice === true && levin.score.rankTier === 2, 'Levin 16 flagged suspicious & demoted to Tier 2');
    assert(levin.score.usedNewPpsqm < 31000, 'Levin 16 valued at real Ramat Amidar ~29k/m2 (not 36k), got ' + levin.score.usedNewPpsqm);

    // Identical broker duplicate flagged & demoted to Tier 2 while richer copy stays Tier 1
    const unv1 = ranked.find(r => r.sourceId === 'unv1');
    const unv2 = ranked.find(r => r.sourceId === 'unv2');
    assert(unv1.isLikelyDuplicate === true && unv1.score.rankTier === 2, 'Less-complete duplicate demoted');
    assert(unv2.isLikelyDuplicate === false && unv2.score.rankTier === 1, 'Richer unverified listing kept in Tier 1');
  });

  log('\n=== Phase 5C: Passive Chrome Collector Extension (chrome-extension/) ===');

  const Yad2PassiveParser = loadModule('chrome-extension/parser.js', 'Yad2PassiveParser');

  test('Extension manifest.json is strictly passive Manifest V3 scoped to yad2.co.il', () => {
    const manifest = JSON.parse(loadTextFile('chrome-extension/manifest.json'));
    const contentJs = loadTextFile('chrome-extension/content.js');
    assert(manifest.manifest_version === 3, 'Must be Manifest V3');
    assert(!manifest.background, 'Must have no background auto-crawler');
    assert(!manifest.host_permissions, 'Must not request broad host_permissions');
    assert(Array.isArray(manifest.permissions) && manifest.permissions.includes('activeTab') && !manifest.permissions.includes('tabs') && !manifest.permissions.includes('clipboardWrite'), 'Minimal permissions: activeTab + storage only');
    assert(manifest.content_scripts[0].matches.every(m => m.includes('yad2.co.il')), 'Scoped strictly to yad2.co.il');
    assert(manifest.content_scripts[1].matches.every(m => m.startsWith('file://')), 'Bridge scoped strictly to local file:// simulator');
    const bridgeJs = loadTextFile('chrome-extension/simulator-bridge.js');
    assert(bridgeJs.includes('real_estate_vs_stock_simulator'), 'Bridge self-guards to simulator filename only');
    assert(!contentJs.includes('.click(') && !contentJs.includes('window.open(') && !contentJs.includes('fetch('), 'content.js is strictly read-only passive');
  });

  test('Yad2PassiveParser extracts Pass 1 listings from __NEXT_DATA__ and DOM fallback', () => {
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
      getElementById: (id) => id === '__NEXT_DATA__' ? { textContent: JSON.stringify(nextPayload) } : null
    };
    const rNext = Yad2PassiveParser.extractSearchListingsFromDoc(mockNextDoc, 'https://www.yad2.co.il/realestate/forsale', '2026-11-27T10:00:00Z');
    assert(rNext.ok && rNext.source === 'next_data' && rNext.count === 2, 'Extracted 2 listings via __NEXT_DATA__');
    assert(rNext.listings[0].sourceId === 'rg1001' && rNext.listings[0].street === 'החשמונאים' && rNext.listings[0].houseNumber === '10', 'Exact street + houseNumber parsed');
    assert(rNext.listings[0].price === 2150000 && rNext.listings[0].sqm === 70 && rNext.listings[0].rooms === 3 && rNext.listings[0].floor === 3, 'Numeric specs exact');

    // DOM fallback test (no __NEXT_DATA__)
    const mockDomDoc = {
      getElementById: () => null,
      querySelectorAll: (sel) => sel.includes('feed-item') ? [
        {
          tagName: 'DIV',
          innerText: 'ביאליק 10, רמת גן\n3 חדרים • קומה 1 • 68 מ"ר\n2,290,000 ₪',
          querySelector: () => ({ getAttribute: () => '/realestate/item/dom999' })
        }
      ] : []
    };
    const rDom = Yad2PassiveParser.extractSearchListingsFromDoc(mockDomDoc, 'https://www.yad2.co.il/realestate/forsale', '2026-11-27T10:05:00Z');
    assert(rDom.ok && rDom.source === 'dom' && rDom.count === 1, 'DOM fallback extracted 1 listing');
    assert(rDom.listings[0].sourceId === 'dom999' && rDom.listings[0].price === 2290000 && rDom.listings[0].sqm === 68 && rDom.listings[0].rooms === 3, 'DOM fallback parsed price/sqm/rooms/id');
    // SPA pagination regression: stale Page-1 __NEXT_DATA__ must be ignored when Page-2 live DOM has new item IDs
    const spaPage2Doc = {
      getElementById: (id) => id === '__NEXT_DATA__' ? { textContent: JSON.stringify(nextPayload) } : null,
      querySelectorAll: (sel) => sel.includes('feed-item') ? [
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
      ] : []
    };
    const rSpa = Yad2PassiveParser.extractSearchListingsFromDoc(spaPage2Doc, 'https://www.yad2.co.il/realestate/forsale?page=2', '2026-11-27T10:10:00Z');
    assert(rSpa.ok && rSpa.source === 'dom_spa' && rSpa.count === 2, 'Auto-detected stale __NEXT_DATA__ on SPA Page 2 and read live DOM');
    assert(rSpa.listings[0].sourceId === 'page2_a' && rSpa.listings[0].city === 'רמת גן' && rSpa.listings[0].neighbourhood === 'מרכז העיר א', 'Parsed Page 2 ID, city & neighbourhood from live DOM');

    // Regression: 1 stray non-overlapping DOM card must NEVER override a valid SSR __NEXT_DATA__ feed!
    const strayCardDoc = {
      getElementById: (id) => id === '__NEXT_DATA__' ? { textContent: JSON.stringify(nextPayload) } : null,
      querySelectorAll: (sel) => sel.includes('feed-item') ? [
        {
          tagName: 'DIV',
          innerText: 'אלרואי 47\nדירה, תל יהודה, רמת גן\n3 חדרים • קומה 2 • 70 מ"ר\n2,100,000 ₪',
          querySelector: () => ({ getAttribute: () => '/realestate/item/stray_sidebar_1' })
        }
      ] : []
    };
    const rStray = Yad2PassiveParser.extractSearchListingsFromDoc(strayCardDoc, 'https://www.yad2.co.il/realestate/forsale?page=1', '2026-11-28T12:00:00Z');
    assert(rStray.ok && rStray.source === 'next_data' && rStray.count === 2, 'Single stray DOM card must not discard SSR __NEXT_DATA__ feed, got ' + rStray.source + ' count=' + rStray.count);
  });

  test('Yad2PassiveParser Pass 2 detail extraction merges cleanly into batch & DealRanker', () => {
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
    assert(p2.ok && p2.listing.sourceId === 'rg1001', 'Pass 2 matched item ID');
    assert(p2.listing.description.includes('85% חתימות'), 'Pass 2 captured full description');

    const batch = Yad2PassiveParser.mergeIntoExtensionBatch(
      [{ sourceId: 'rg1001', url: 'https://www.yad2.co.il/realestate/item/rg1001', address: 'החשמונאים 10, רמת גן', street: 'החשמונאים', houseNumber: '10', city: 'רמת גן', price: 2150000, sqm: 70, rooms: 3, floor: 3, description: '', capturedAt: '2026-11-27T10:00:00Z' }],
      [p2.listing]
    );
    assert(batch.listings.length === 1 && batch.totalWithDescription === 1, 'Pass 2 merged into existing Pass 1 listing');
    assert(batch.listings[0].street === 'החשמונאים' && batch.listings[0].price === 2100000, 'Preserved street while updating latest price');

    // Verify seamless handoff into DealRanker.mergeListingSnapshots
    const dr = DealRanker.mergeListingSnapshots([], batch.listings);
    assert(dr.listings.length === 1 && dr.listings[0].canonicalId === 'yad2:rg1001' && dr.listings[0].hasExactAddress === true, 'Seamless handoff to DealRanker');

    // Parallel-tab atomic storage test: Tab 1 & Tab 2 writing concurrently never overwrite each other
    const sharedStorage = {};
    const pTab1 = Yad2PassiveParser.buildAtomicStoragePatch(sharedStorage, [
      { sourceId: 'tab1_a', price: 1900000, sqm: 62, rooms: 3, description: '' }
    ]);
    const pTab2 = Yad2PassiveParser.buildAtomicStoragePatch(sharedStorage, [
      { sourceId: 'tab2_b', price: 2050000, sqm: 68, rooms: 3, description: 'תיאור מלא מטאב 2' }
    ]);
    Object.assign(sharedStorage, pTab1.patch);
    Object.assign(sharedStorage, pTab2.patch);
    const collected = Yad2PassiveParser.collectListingsFromStorageMap(sharedStorage);
    assert(collected.listings.length === 2 && collected.totalWithDescription === 1, 'Parallel tabs preserved both items atomically without clobbering');

    // Parallel-tab atomic page metadata test: Tabs 2, 3, 4, 5 writing simultaneously never clobber capturedPages!
    const sk = 'https://www.yad2.co.il/realestate/forsale?multiCity=8600';
    const pageStore = {};
    [1, 2, 3, 4, 5].forEach((p) => {
      const pk = Yad2PassiveParser.getPageMetaStorageKey(sk, p);
      pageStore[pk] = { searchKey: sk, page: p, url: sk + '&page=' + p, totalResults: 200, totalPages: 6, maxPriceOnPage: 1800000 + p * 100000, updatedAt: '2026-11-28T15:00:0' + p + 'Z' };
    });
    const mergedMeta = Yad2PassiveParser.collectSearchMetaFromStorageMap(pageStore);
    assert(mergedMeta[sk] && mergedMeta[sk].capturedPages.join(',') === '1,2,3,4,5', 'All 5 parallel tabs preserved in capturedPages without race clobbering');
    assert(mergedMeta[sk].highestCapturedPrice === 2300000 && mergedMeta[sk].totalPages === 6, 'Aggregated max price & totalPages accurately');
  });

  test('Yad2PassiveParser records URL params & builds filtered search URLs in both minmax and range syntax', () => {
    const urlMinMax = 'https://www.yad2.co.il/realestate/forsale?topArea=2&area=1&city=8600&neighborhood=123&minPrice=1500000&page=4';
    const info1 = Yad2PassiveParser.parseSearchUrlParams(urlMinMax);
    assert(info1.params.city === '8600' && info1.params.neighborhood === '123', 'Preserved city & neighborhood');
    assert(info1.paramStyle.price === 'minmax', 'Detected minmax price style');

    const built1 = Yad2PassiveParser.buildFilteredSearchUrl(urlMinMax, { maxPrice: 2400000, minRooms: 2.5, maxRooms: 3.5 });
    assert(built1.includes('city=8600') && built1.includes('neighborhood=123'), 'Kept location params');
    assert(!built1.includes('page='), 'Dropped page= so slice starts at page 1');
    assert(built1.includes('maxPrice=2400000') && built1.includes('minRooms=2.5') && built1.includes('maxRooms=3.5'), 'Applied minmax filters');

    const urlRange = 'https://www.yad2.co.il/realestate/forsale?city=8600&price=1000000-4000000&rooms=2-5&page=2';
    const info2 = Yad2PassiveParser.parseSearchUrlParams(urlRange);
    assert(info2.paramStyle.price === 'range' && info2.paramStyle.rooms === 'range', 'Detected range style');
    const built2 = Yad2PassiveParser.buildFilteredSearchUrl(urlRange, { minPrice: 1800000, maxPrice: 2500000, minRooms: 3, maxRooms: 3.5 });
    assert(built2.includes('price=1800000-2500000') && built2.includes('rooms=3-3.5') && !built2.includes('page='), 'Applied range syntax cleanly');

    const slices = Yad2PassiveParser.generateSearchSliceLinks(urlMinMax);
    assert(slices.length === 4 && slices.every(s => s.url.includes('city=8600')), 'Generated 4 slice links preserving city');

    // Verify live 2026 Yad2 Ramat Gan URL schema (multiCity=8600, multiNeighborhood=1477,235, priceOnly=1, sort=price-asc, maxFloor=4, propertyCondition=2,3,5)
    const liveUrl = 'https://www.yad2.co.il/realestate/forsale/tel-aviv-area?property=1&minRooms=2.5&maxRooms=4&maxPrice=2700000&maxFloor=4&priceOnly=1&multiCity=8600&multiNeighborhood=1477%2C235&propertyCondition=2%2C3%2C5&sort=price-asc';
    const liveBuilt = Yad2PassiveParser.buildFilteredSearchUrl(liveUrl, { property: '1', propertyCondition: '5', priceOnly: 1, sort: 'price-asc', maxFloor: 4, maxPrice: 2400000 });
    assert(liveBuilt.includes('multiCity=8600') && liveBuilt.includes('multiNeighborhood=1477%2C235'), 'Preserved multiCity & comma-separated multiNeighborhood');
    assert(liveBuilt.includes('maxFloor=4') && liveBuilt.includes('property=1') && liveBuilt.includes('propertyCondition=5') && liveBuilt.includes('priceOnly=1') && liveBuilt.includes('sort=price-asc'), 'Applied floor, property, condition, priceOnly & sort=price-asc filters');

    // Verify dynamic pagination telemetry extraction & break-even price ceiling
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
    assert(meta.currentPage === 2 && meta.totalResults === 348 && meta.totalPages === 10, 'Extracted real totalResults=348, totalPages=10, currentPage=2');
    assert(!meta.searchKey.includes('page='), 'Normalized searchKey strips page=');

    const ceil = Yad2PassiveParser.computeSearchBreakEvenCeiling(36000, { refSqm: 68, extraInteriorSqm: 12, minUpliftPct: 25 });
    // (68 + 12) * 36000 = 2,880,000 -> / 1.25 = 2,304,000 -> rounded to 2,300,000
    assert(ceil && ceil.maxAskingPrice === 2300000, 'Break-even max asking price = 2.30M, got ' + (ceil && ceil.maxAskingPrice));

    // Dynamic next-pages batch picker (bookmark-folder style, capped at 5)
    assert(Yad2PassiveParser.pickNextPagesToOpen(0, [], 3).join(',') === '1,2,3', 'Starter batch opens 1,2,3');
    assert(Yad2PassiveParser.pickNextPagesToOpen(10, [1], 5).join(',') === '2,3,4,5', 'After page 1 of 10, picks pages 2..5 (up to 50%)');
    assert(Yad2PassiveParser.pickNextPagesToOpen(10, [1, 2, 3, 4, 5], 5).join(',') === '6,7,8,9,10', 'Next batch picks remaining 6..10');
  });

  test('Yad2PassiveParser filters out commercial/sponsored/Yad1 project ads in both __NEXT_DATA__ and live DOM', () => {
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
      getElementById: (id) => id === '__NEXT_DATA__' ? { textContent: JSON.stringify(mixedNext) } : null
    };
    const rNext = Yad2PassiveParser.extractSearchListingsFromDoc(mockNextDoc, 'https://www.yad2.co.il/realestate/forsale', '2026-11-27T12:00:00Z');
    assert(rNext.ok && rNext.count === 2, 'Kept both private AND broker (adType=commercial) resale listings, got ' + rNext.count);
    assert(rNext.listings.some(l => l.sourceId === 'real_old_1') && rNext.listings.some(l => l.sourceId === 'real_broker_1'), 'Preserved real_old_1 and real_broker_1');
    assert(rNext.skippedCommercialCount === 2, 'Counted 2 skipped sponsored/contractor items in feed');

    // DOM commercial/project ads test
    const mockDomDoc = {
      getElementById: () => null,
      querySelectorAll: (sel) => sel.includes('feed-item') ? [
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
      ] : []
    };
    const rDom = Yad2PassiveParser.extractSearchListingsFromDoc(mockDomDoc, 'https://www.yad2.co.il/realestate/forsale?page=2', '2026-11-27T12:05:00Z');
    assert(rDom.ok && rDom.count === 1 && rDom.listings[0].sourceId === 'real_dom_1', 'Filtered both commercial/project DOM cards and kept real listing');
    assert(rDom.skippedCommercialCount === 2, 'Reported skippedCommercialCount = 2');
  });

  log('\n=== Phase 5D: Headless agy Schema & LlmAdParser (js/llm-ad-parser.js) ===');

  const LlmAdParser = loadModule('js/llm-ad-parser.js', 'LlmAdParser');

  test('scripts/ad_schema.json is valid strict JSON Schema matching LlmAdParser enums', () => {
    const schema = JSON.parse(loadTextFile('scripts/ad_schema.json'));
    const itemProps = schema.properties.results.items.properties;
    assert(schema.type === 'object' && schema.additionalProperties === false, 'Top-level strict object schema');
    assert(itemProps.pb_stage_claimed.enum.join(',') === LlmAdParser.VALID_PB_STAGES.join(','), 'PB stage enum synced with LlmAdParser');
    assert(itemProps.condition.enum.join(',') === LlmAdParser.VALID_CONDITIONS.join(','), 'Condition enum synced with LlmAdParser');
  });

  test('LlmAdParser.normalizeLlmResult sanitizes invalid enums & evaluateCredibility flags GIS/age mismatches', () => {
    const clean = LlmAdParser.normalizeLlmResult({
      pb_stage_claimed: 'made_up_stage',
      claimed_extra_sqm: 999,
      claimed_developer: '  אזורים  ',
      condition: 'invalid',
      red_flags: ['מושכרת', '', 'חריגת בנייה'],
      summary_he: 'דירה ישנה עם פוטנציאל.'
    });
    assert(clean.pb_stage_claimed === 'none', 'Unknown stage falls back to none');
    assert(clean.claimed_extra_sqm === null, 'Absurd extra sqm (>80) rejected');
    assert(clean.claimed_developer === 'אזורים', 'Developer trimmed');
    assert(clean.condition === 'unknown', 'Unknown condition falls back');
    assert(clean.red_flags.length === 2, 'Empty flags stripped');

    const cMismatch = LlmAdParser.evaluateCredibility({
      gov: { gisStatus: 'outside', ageClass: 'verified_old' },
      llm: { pb_stage_claimed: 'permit_soon' }
    });
    assert(cMismatch.status === 'mismatch' && cMismatch.warning.includes('סתירה'), 'Flags permit_soon claim outside GIS');

    const cOk = LlmAdParser.evaluateCredibility({
      gov: { gisStatus: 'approved', ageClass: 'verified_old' },
      llm: { pb_stage_claimed: 'approved' }
    });
    assert(cOk.status === 'corroborated' && cOk.warning === null, 'Corroborated GIS-approved claim passes cleanly');
  });

  test('LlmAdParser.analyzeListingsWithGeminiApi parses structured JSON and handles missing key/HTTP errors', async () => {
    const noKey = await LlmAdParser.analyzeListingsWithGeminiApi([{ canonicalId: 'yad2:1', description: 'בדיקה ארוכה מספיק' }], { apiKey: '' });
    assert(noKey.ok === false, 'Rejects missing API key gracefully');

    const mockFetchOk = async (url, init) => {
      assert(url.includes('gemini-2.5-flash:generateContent'), 'Calls Gemini generateContent endpoint');
      assert(init.method === 'POST', 'Uses POST');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  results: [{
                    canonicalId: 'yad2:rg1',
                    pb_stage_claimed: 'signatures',
                    claimed_extra_sqm: 15,
                    claimed_developer: 'אאורה',
                    condition: 'livable',
                    red_flags: ['מושכרת'],
                    summary_he: 'בבניין יש 80% חתימות עם יזם אאורה.'
                  }]
                })
              }]
            }
          }]
        })
      };
    };

    const res = await LlmAdParser.analyzeListingsWithGeminiApi(
      [{ canonicalId: 'yad2:rg1', address: 'החשמונאים 10, רמת גן', price: 2150000, sqm: 70, rooms: 3, description: '80% חתימות עם אאורה, תוספת 15 מ"ר, מושכרת.' }],
      { apiKey: 'test-key-only', model: 'gemini-2.5-flash', fetchImpl: mockFetchOk }
    );
    assert(res.ok === true && res.matchedCount === 1, 'Matched 1 enriched record');
    const llm = res.enrichedByCanonicalId['yad2:rg1'];
    assert(llm.pb_stage_claimed === 'signatures' && llm.claimed_extra_sqm === 15 && llm.claimed_developer === 'אאורה', 'Structured fields exact');

    const resErr = await LlmAdParser.analyzeListingsWithGeminiApi(
      [{ canonicalId: 'yad2:rg1', description: 'תיאור בדיקה' }],
      { apiKey: 'test-key', fetchImpl: async () => ({ ok: false, status: 429 }) }
    );
    assert(resErr.ok === false && resErr.error.includes('429'), 'Handles HTTP 429 cleanly without throwing');
  });

  log('\n=== Redesign Phase R1: Observability (js/app-logger.js) & Debug Drawer (js/debug-ui.js) ===');

  const AppLogger = loadModule('js/app-logger.js', 'AppLogger');
  const debugUiSrc = loadTextFile('js/debug-ui.js');

  test('AppLogger: Ring buffer enforces maxEvents, persists to sessionStorage, and hydrates cleanly', () => {
    const memSession = {};
    const mockSession = {
      getItem: (k) => (k in memSession ? memSession[k] : null),
      setItem: (k, v) => { memSession[k] = String(v); },
      removeItem: (k) => { delete memSession[k]; }
    };
    const logger = AppLogger.createLogger({ maxEvents: 25, sessionStorageImpl: mockSession, localStorageImpl: null, consoleImpl: null });
    for (let i = 1; i <= 40; i++) {
      logger.info('test-mod', 'evt_' + i, { idx: i });
    }
    logger.flushPersist();
    const logs = logger.getLogs();
    assert(logs.length === 25, 'Ring buffer capped at 25, got ' + logs.length);
    assert(logs[0].event === 'evt_16' && logs[24].event === 'evt_40', 'Oldest events evicted FIFO');
    assert(logs[0].ts && typeof logs[0].seq === 'number' && logs[0].module === 'test-mod', 'Structured event schema intact');

    // Re-hydrate from sessionStorage
    const logger2 = AppLogger.createLogger({ maxEvents: 25, sessionStorageImpl: mockSession, localStorageImpl: null, consoleImpl: null });
    assert(logger2.getLogs().length === 25 && logger2.getLogs()[24].event === 'evt_40', 'Hydrated persisted logs across reload');
  });

  test('AppLogger: ?debug=1 enables Debug Mode, captures global errors, and redacts secrets in Debug Bundle', () => {
    const consoleCalls = [];
    const mockConsole = {
      info: (...a) => consoleCalls.push(['info', ...a]),
      warn: (...a) => consoleCalls.push(['warn', ...a]),
      error: (...a) => consoleCalls.push(['error', ...a]),
      debug: (...a) => consoleCalls.push(['debug', ...a]),
      log: (...a) => consoleCalls.push(['log', ...a])
    };
    const logger = AppLogger.createLogger({
      sessionStorageImpl: null,
      localStorageImpl: null,
      locationImpl: { protocol: 'file:', pathname: '/sim.html', search: '?debug=1' },
      consoleImpl: mockConsole
    });
    assert(logger.isDebugMode() === true, '?debug=1 activates debug mode');

    // Simulate global window error & unhandledrejection hooks
    const handlers = {};
    logger.installGlobalHandlers({ addEventListener: (t, fn) => { handlers[t] = fn; } });
    handlers.error({ message: 'Boom', filename: 'app.js', lineno: 42 });
    handlers.unhandledrejection({ reason: new Error('Rejected promise') });
    assert(logger.getStats().errors === 2, 'Captured both global error & unhandledrejection');
    assert(consoleCalls.length >= 2, 'Mirrored logs to console in debug mode');

    // Secret redaction in logs & bundle
    logger.info('llm', 'request', { apiKey: 'AIzaSySecretKey123456789012345', url: 'https://api.test/v1?key=SECRET999&x=1' });
    const bundle = logger.buildDebugBundle({ stateSnapshot: { geminiApiKey: 'top-secret' } });
    const serialized = JSON.stringify(bundle);
    assert(!serialized.includes('AIzaSySecretKey') && !serialized.includes('SECRET999') && !serialized.includes('top-secret'), 'All secrets redacted from Debug Bundle');
    assert(bundle.schemaVersion === 1 && Array.isArray(bundle.logs), 'Debug bundle schema valid');
  });

  test('AppLogger: Pipeline Scorecard tracks metrics, cacheHitRate, and extension log dedup', () => {
    const logger = AppLogger.createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
    const runId = logger.startRun('deal-ranker', { city: 'רמת גן' });
    logger.updateRun(runId, { total: 10, verified: 8, unverified: 2, gisInside: 3, gisCallMs: 140, benchmarksLoaded: 2 });
    logger.incRunMetric(runId, 'cacheHits', 6);
    logger.incRunMetric(runId, 'cacheMisses', 4);
    logger.incRunMetric(runId, 'retries', 1);
    const done = logger.endRun(runId);

    assert(done.status === 'completed', 'Status completed when apiErrors === 0');
    assertClose(done.cacheHitRate, 60.0, 1e-6, 'cacheHitRate = 60%');
    assert(done.gisInside === 3 && done.gisCallMs === 140 && done.retries === 1, 'Scorecard fields preserved');

    // Extension log dedup
    const sampleExt = [
      { id: 'ext_1', ts: '2026-11-28T10:00:00Z', level: 'info', module: 'ext-content', event: 'page_captured', meta: { count: 40 } },
      { id: 'ext_2', ts: '2026-11-28T10:00:05Z', level: 'warn', module: 'ext-bridge', event: 'retry_sync', meta: {} }
    ];
    assert(logger.ingestExtensionLogs(sampleExt) === 2, 'Ingested 2 extension logs');
    assert(logger.ingestExtensionLogs(sampleExt) === 0, 'Deduplicated duplicate extension logs');
  });

  test('DOM Integrity & Zero-Emoji Guard (Phase R1): js/debug-ui.js IDs match HTML and contain zero emojis', () => {
    const htmlIds = new Set();
    for (const m of html.matchAll(/\bid="([^"]+)"/g)) {
      htmlIds.add(m[1]);
    }
    const missing = [];
    for (const m of debugUiSrc.matchAll(/getEl\(\s*['"]([^'"]+)['"]\s*\)/g)) {
      if (!htmlIds.has(m[1])) missing.push(m[1]);
    }
    assert(missing.length === 0, 'Missing DebugUI HTML IDs: ' + missing.join(', '));

    const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B50}\u{26A0}]/gu;
    const dbgEmojis = debugUiSrc.match(emojiRe) || [];
    const loggerSrc = loadTextFile('js/app-logger.js');
    const logEmojis = loggerSrc.match(emojiRe) || [];
    assert(dbgEmojis.length === 0, 'Found emojis in js/debug-ui.js: ' + dbgEmojis.join(' '));
    assert(logEmojis.length === 0, 'Found emojis in js/app-logger.js: ' + logEmojis.join(' '));
  });

  log('\n=== Redesign Phase R2: Zero Silent Catches, 429/5xx Backoff & 30d Persistent Parcel Cache ===');

  test('OverAPI: Retries HTTP 429 (honoring Retry-After) & HTTP 503 with backoff, skips retry on HTTP 404', async () => {
    const sleeps = [];
    let calls429 = 0;
    const mockFetch429 = async () => {
      calls429++;
      if (calls429 === 1) {
        return { ok: false, status: 429, statusText: 'Too Many Requests', headers: { get: (k) => (k.toLowerCase() === 'retry-after' ? '2' : null) } };
      }
      if (calls429 === 2) {
        return { ok: false, status: 503, statusText: 'Service Unavailable', headers: { get: () => null } };
      }
      return { ok: true, status: 200, json: async () => ({ settlement: 'רמת גן', neighbourhoods: [] }) };
    };

    const testLogger = AppLogger.createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
    const client = OverAPI.createClient({
      fetchImpl: mockFetch429,
      storageImpl: null,
      logger: testLogger,
      maxRetries: 2,
      retryBaseDelayMs: 100,
      randomImpl: () => 0,
      sleepImpl: async (ms) => { sleeps.push(ms); }
    });

    const res = await client.getAreas('רמת גן');
    assert(res.ok === true && calls429 === 3 && res.retries === 2, 'Recovered on 3rd attempt after 429 + 503');
    assert(sleeps[0] === 2000, 'Honored Retry-After: 2 -> 2000ms, got ' + sleeps[0]);
    assert(sleeps[1] === 200, 'Exponential backoff 100 * 2^1 = 200ms, got ' + sleeps[1]);
    assert(testLogger.getLogs({ module: 'over-api' }).some(l => l.event === 'http_retry'), 'Logged http_retry telemetry');

    // 404 should fail immediately with 0 retries
    let calls404 = 0;
    const c404 = OverAPI.createClient({
      fetchImpl: async () => { calls404++; return { ok: false, status: 404, statusText: 'Not Found' }; },
      storageImpl: null,
      maxRetries: 2,
      sleepImpl: async () => {}
    });
    const r404 = await c404.getAreas('עיר_דמיונית');
    assert(r404.ok === false && r404.status === 404 && calls404 === 1 && r404.retries === 0, 'HTTP 404 fails immediately with 0 retries');
  });

  test('DealRanker: Persistent 30d/LRU Parcel Cache avoids repeat API calls, enforces TTL & LRU cap, and emits Pipeline Scorecard', async () => {
    const storeMem = {};
    const mockParcelStore = {
      getItem: (k) => (k in storeMem ? storeMem[k] : null),
      setItem: (k, v) => { storeMem[k] = String(v); },
      removeItem: (k) => { delete storeMem[k]; }
    };
    let lookupCalls = 0;
    const mockApi = {
      lookupAddress: async ({ street, number }) => {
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

    const testLogger = AppLogger.createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
    const t0 = 1700000000000;

    // Run 1: Cache miss -> calls OverAPI
    const r1 = await DealRanker.enrichListingsWithGovData(batch, {
      overApi: mockApi,
      marketEngine: MarketEngine,
      parcelStorageImpl: mockParcelStore,
      logger: testLogger,
      nowMs: t0
    });
    assert(lookupCalls === 1 && r1.scorecard.cacheMisses === 1 && r1.scorecard.cacheHits === 0, 'Run 1 missed parcel cache');

    // Run 2 (10 days later, within 30d TTL): Cache hit -> 0 address lookups!
    const r2 = await DealRanker.enrichListingsWithGovData(batch, {
      overApi: mockApi,
      marketEngine: MarketEngine,
      parcelStorageImpl: mockParcelStore,
      logger: testLogger,
      nowMs: t0 + 10 * 24 * 60 * 60 * 1000
    });
    assert(lookupCalls === 1, 'Run 2 hit persistent 30d parcel cache (0 extra lookups)');
    assert(r2[0].gov.fromParcelCache === true && r2.scorecard.cacheHits === 1 && r2.scorecard.cacheHitRate === 100, 'Run 2 scorecard reports 100% cacheHitRate');
    assert(testLogger.getLatestRun().cacheHitRate === 100, 'Scorecard persisted in AppLogger');

    // Run 3 (31 days later, past 30d TTL): Expired -> re-fetches!
    const r3 = await DealRanker.enrichListingsWithGovData(batch, {
      overApi: mockApi,
      marketEngine: MarketEngine,
      parcelStorageImpl: mockParcelStore,
      logger: testLogger,
      nowMs: t0 + 31 * 24 * 60 * 60 * 1000
    });
    assert(lookupCalls === 2 && r3.scorecard.cacheMisses === 1, 'Run 3 re-fetched after 30d TTL expired');

    const stats = DealRanker.getParcelCacheStats(mockParcelStore, t0 + 31 * 24 * 60 * 60 * 1000);
    assert(stats.active === 1 && stats.maxEntries === 800 && stats.ttlDays === 30, 'Cache stats match 30d / 800 LRU config');
  });

  test('Static Quality Guard (Phase R2): Zero empty silent catch blocks in js/*.js and simulator HTML', () => {
    const filesToAudit = [
      'js/over-api.js',
      'js/deal-ranker.js',
      'js/deal-ranker-ui.js',
      'js/market-ui.js',
      'js/llm-ad-parser.js',
      'js/debug-ui.js',
      'js/sim-engine.js',
      'js/app-store.js'
    ];
    const emptyCatchRe = /catch\s*\([^)]*\)\s*\{\s*\}/g;
    const violations = [];
    for (const f of filesToAudit) {
      const src = loadTextFile(f);
      const hits = src.match(emptyCatchRe);
      if (hits && hits.length > 0) violations.push(f + ' (' + hits.length + ')');
    }
    const htmlHits = appJs.match(emptyCatchRe);
    if (htmlHits && htmlHits.length > 0) violations.push('real_estate_vs_stock_simulator-v2.html (' + htmlHits.length + ')');
    assert(violations.length === 0, 'Found silent empty catch blocks: ' + violations.join(', '));
  });

  log('\n=== Redesign Phase R3: Pure SimEngine (js/sim-engine.js) & Unified AppStore (js/app-store.js) ===');

  test('SimEngine: Pure standalone UMD execution matches sandbox identically & supports all presets', () => {
    const direct = SimEngineMod.runSimulation({ propertyPrice: 2400000, pbYear: 5 });
    const viaSandbox = createSimulatorSandbox().runSimulation({ propertyPrice: 2400000, pbYear: 5 });
    assertClose(direct.yearsData[9].netWorthRealEstate, viaSandbox.yearsData[9].netWorthRealEstate, 1e-6, 'Standalone SimEngine matches sandbox');
    assertClose(SimEngineMod.calcIsraeliPurchaseTax(2400000, 'investor'), 192000, 1e-6, 'Standalone purchase tax');
    for (const preset of ['sheet', 'test1', 'test2', 'test3', 'test4']) {
      const patch = SimEngineMod.getPresetPatch(preset);
      assert(patch && patch.propertyPrice > 0, 'Preset ' + preset + ' valid');
    }
  });

  test('AppStore: Persists state, emits typed pub/sub events, supports preset/reset, and registers Phase 6 workspaces', () => {
    const mem = {};
    const mockStorage = {
      getItem: (k) => (k in mem ? mem[k] : null),
      setItem: (k, v) => { mem[k] = String(v); },
      removeItem: (k) => { delete mem[k]; }
    };
    const events = [];
    const store = AppStoreMod.createStore({ simEngine: SimEngineMod, storageImpl: mockStorage });
    store.on('preset:loaded', (p) => events.push('preset:' + p.presetName));
    store.on('state:reset', () => events.push('reset'));

    assert(store.applyPreset('test3') === true, 'Applied kablan preset test3');
    assert(store.getState().mode === 'kablan', 'State mutated in place to kablan');
    assert(store.save() === true, 'Saved to storage');

    const store2 = AppStoreMod.createStore({ simEngine: SimEngineMod, storageImpl: mockStorage });
    assert(store2.load() === true && store2.getState().mode === 'kablan', 'Hydrated saved kablan state');

    store.reset();
    assert(store.getState().mode === 'yad2' && store.getState().propertyPrice === 2400000, 'Reset restored DEFAULT_STATE');
    assert(events.join(',') === 'preset:test3,reset', 'Typed pub/sub events fired in order');

    // Phase 6 extensibility seam
    assert(store.resolveWorkspace('complexes') === 'simulator', 'Unregistered workspace falls back to simulator');
    store.registerWorkspace('complexes');
    assert(store.resolveWorkspace('complexes') === 'complexes', 'Registered Phase 6 workspace resolves cleanly');
  });

  log('\n=== Redesign Phase R4: RE_SIM_PROTOCOL_V2 Handshake, ACK & Extension Log Forwarding ===');

  test('RE_SIM_PROTOCOL_V2: Simulator replies with RE_SIM_SYNC_ACK, ingests extLogs, and updates Sync Health telemetry', () => {
    const sentMessages = [];
    const testLogger = AppLogger.createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
    const testStore = AppStoreMod.createStore({ simEngine: SimEngineMod, storageImpl: null });
    const syncedEvents = [];
    testStore.on('extension:synced', (e) => syncedEvents.push(e));

    const drUiSrc = loadTextFile('js/deal-ranker-ui.js');
    const mockScope = {
      AppLogger: testLogger,
      AppStore: testStore,
      DealRanker: DealRanker,
      postMessage: (msg) => sentMessages.push(msg),
      addEventListener: () => {}
    };
    const drUi = (new Function('globalThis', drUiSrc + '\nreturn globalThis.DealRankerUI;'))(mockScope);

    drUi.handleExtensionSyncMessage({
      data: {
        type: 'RE_SIM_EXTENSION_SYNC',
        protocolVersion: 2,
        extVersion: '1.3.0',
        msgId: 'sync_test_42',
        ts: '2026-11-28T12:00:00Z',
        reason: 'init',
        recording: true,
        listings: [],
        extLogs: [
          { id: 'ext_c_1', ts: '2026-11-28T11:59:55Z', level: 'info', module: 'ext-content', event: 'search_page_captured', meta: { count: 40 } }
        ]
      }
    });

    assert(sentMessages.length === 1 && sentMessages[0].type === 'RE_SIM_SYNC_ACK' && sentMessages[0].ackMsgId === 'sync_test_42', 'Sent RE_SIM_SYNC_ACK matching msgId');
    const sh = testLogger.getSyncHealth();
    assert(sh.connected === true && sh.protocolVersion === 2 && sh.extVersion === '1.3.0' && sh.lastAckMsgId === 'sync_test_42', 'Sync health updated accurately');
    assert(testLogger.getLogs({ module: 'ext-content' }).length === 1, 'Ingested extension log into AppLogger');
    assert(syncedEvents.length === 1 && syncedEvents[0].protocolVersion === 2, 'Emitted extension:synced on AppStore');

    // Verify Clear ACK handling & bridge static invariants
    drUi.handleExtensionSyncMessage({ data: { type: 'RE_SIM_CLEAR_ACK', protocolVersion: 2, requestId: 'clr_1', removedCount: 5 } });
    assert(testLogger.getLogs({ module: 'deal-ranker-ui' }).some(l => l.event === 'extension_clear_acked'), 'Logged RE_SIM_CLEAR_ACK');

    const bridgeSrc = loadTextFile('chrome-extension/simulator-bridge.js');
    const extManifest = JSON.parse(loadTextFile('chrome-extension/manifest.json'));
    assert(extManifest.version === '1.3.3', 'Extension manifest bumped to v1.3.3');
    assert(bridgeSrc.includes('RE_SIM_SYNC_ACK') && bridgeSrc.includes('RE_SIM_CLEAR_ACK') && bridgeSrc.includes('extLogs'), 'Bridge implements full PROTOCOL_V2');

    // Verify 1-click Pass-2 batch opener picks only non-disqualified top ads missing descriptions (capped at 5)
    const openedUrls = [];
    mockScope.open = (u) => { openedUrls.push(u); return {}; };
    drUi.rankerState.ranked = [
      { canonicalId: '1', url: 'https://www.yad2.co.il/realestate/item/a1', description: 'תיאור קיים ארוך מספיק', disqualified: false },
      { canonicalId: '2', url: 'https://www.yad2.co.il/realestate/item/a2', description: '', disqualified: true },
      { canonicalId: '3', url: 'https://www.yad2.co.il/realestate/item/a3', description: '', disqualified: false },
      { canonicalId: '4', url: 'https://www.yad2.co.il/realestate/item/a4', description: '', disqualified: false }
    ];
    const openRes = drUi.openTopAdsForPass2(5);
    assert(openRes.opened === 2 && openedUrls.length === 2 && openedUrls[0].endsWith('/a3') && openedUrls[1].endsWith('/a4'), 'Opened only active top ads missing Pass-2 descriptions');
  });

  log('\n=== Redesign Phase R5: Phase 6 GIS-First Explorer Seam & Full Guardrails ===');

  test('MarketEngine.summarizeUrbanRenewalComplexes ranks approved & high-multiplier complexes cleanly (Phase 6 seam)', () => {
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
    assert(rgAll.total === 2 && rgAll.approvedCount === 1 && rgAll.inProgressCount === 1, 'Filtered to 2 Ramat Gan complexes');
    assert(rgAll.complexes[0].projectId === '102' && rgAll.complexes[0].status === 'approved', 'Approved complex ranked #1');
    assert(rgAll.complexes[0].centroid && rgAll.complexes[0].bbox && rgAll.complexes[0].bbox.minLon === 34.815, 'Centroid & bbox extracted');

    const approvedOnly = MarketEngine.summarizeUrbanRenewalComplexes(fc, { city: 'רמת גן', approvedOnly: true });
    assert(approvedOnly.total === 1 && approvedOnly.complexes[0].projectId === '102', 'approvedOnly filter works');
  });

  test('Full Zero-Emoji Guard (Phase R5): All new modules & extension bridge contain zero emojis', () => {
    const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B50}\u{26A0}]/gu;
    const files = ['js/sim-engine.js', 'js/app-store.js', 'js/app-logger.js', 'js/debug-ui.js', 'chrome-extension/simulator-bridge.js'];
    for (const f of files) {
      const hits = loadTextFile(f).match(emojiRe) || [];
      assert(hits.length === 0, 'Found emojis in ' + f + ': ' + hits.join(' '));
    }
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
