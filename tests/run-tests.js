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
      return fs.readFileSync(path.resolve(__dirname, '..', relPath), 'utf8');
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

  function test(name, fn) {
    try {
      fn();
      passed++;
      log('  ✓ ' + name);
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

  log('\nSummary: ' + passed + ' passed, ' + failed + ' failed\n');
  exitWith(failed === 0 ? 0 : 1);
})();
