/**
 * js/sim-engine.js
 * Pure Financial Simulation Engine for Real Estate vs. Stock Simulator.
 *
 * Contains:
 *  - DEFAULT_STATE & built-in scenario PRESETS
 *  - calcIsraeliPurchaseTax (2024-2026 frozen single vs. investor brackets)
 *  - solveAnnualIRR (exact money-weighted IRR via safe bisection)
 *  - runSimulation (25-year Yad2 PB & Kablan 10/90 vs. Stock DCA engine)
 *
 * Zero DOM dependencies, zero network dependencies.
 * Pure UMD (window.SimEngine / module.exports), file:// & jsc compatible.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  }
  root.SimEngine = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const DEFAULT_STATE = {
    activeWorkspace: 'simulator', // 'simulator' | 'market' | 'ranker'
    heatmapOpen: true,
    mode: 'yad2', // 'yad2' | 'kablan'
    propertyPrice: 2400000,
    mortgageRate: 3.75,
    pbYear: 5,
    noPb: false,
    keyYears: 2,
    paymentPlanUpfront: 0.10, // 10/90 default
    stockReturn: 10.0,
    horizon: 10,
    equityPct: 25,
    chartMetric: 'cagr', // 'cagr' | 'networth' | 'profit'
    capitalSources: [
      { id: 1, name: 'הון עצמי', amount: 500000, type: 'equity', costRate: 0.0 },
      { id: 2, name: 'הלוואה מאבא', amount: 100000, type: 'loan', costRate: 0.0 }
    ],
    advanced: {
      monthlyRent: 6500,
      appreciation: 2.0,
      rentGrowth: 2.0,
      maintenance: 0,
      buyCosts: 120000,
      exitFee: 18000,
      sellingCostPct: 2.0,
      pbUplift: 30,
      idleYield: 2.75,
      mortgageYears: 25,
      mortgageMethod: 'spitzer', // 'spitzer' | 'interest_only'
      pbReplace: 'replace', // 'replace' | 'compound'
      stockTax: 25,
      taxProfile: 'single', // 'single' | 'investor'
      reCapGainsTax: 0, // 0% (single apt exemption) | 25% (investment apt)
      cashflowDca: true, // model monthly shortfall as DCA into stocks + IRR
      pbRentStepUp: true // step up rent after PB completion when holding past pbYear
    }
  };

  function cloneDeep(obj) {
    return JSON.parse(JSON.stringify(obj));
  }

  function createDefaultState() {
    return cloneDeep(DEFAULT_STATE);
  }

  const PRESETS = {
    sheet: {
      mode: 'yad2',
      propertyPrice: 2400000,
      mortgageRate: 3.75,
      pbYear: 5,
      noPb: false,
      keyYears: 2,
      paymentPlanUpfront: 0.10,
      stockReturn: 10.0,
      horizon: 10,
      equityPct: 25,
      capitalSources: [
        { id: 1, name: 'הון עצמי', amount: 500000, type: 'equity', costRate: 0.0 },
        { id: 2, name: 'הלוואה מאבא', amount: 100000, type: 'loan', costRate: 0.0 }
      ],
      advanced: {
        monthlyRent: 6500,
        appreciation: 2.0,
        rentGrowth: 2.0,
        maintenance: 0,
        buyCosts: 120000,
        exitFee: 18000,
        sellingCostPct: 2.0,
        pbUplift: 30,
        idleYield: 2.75,
        mortgageYears: 25,
        mortgageMethod: 'interest_only',
        pbReplace: 'replace',
        stockTax: 25,
        taxProfile: 'single',
        reCapGainsTax: 0,
        cashflowDca: true,
        pbRentStepUp: true
      }
    },
    test1: {
      mode: 'yad2',
      propertyPrice: 2000000,
      mortgageRate: 4.0,
      pbYear: 5,
      noPb: true,
      stockReturn: 8.0,
      horizon: 10,
      equityPct: 100,
      capitalSources: [
        { id: 1, name: 'הון עצמי מלא (ללא משכנתא)', amount: 2000000, type: 'equity', costRate: 0.0 }
      ],
      advanced: {
        monthlyRent: 0,
        appreciation: 8.0,
        rentGrowth: 0,
        maintenance: 0,
        buyCosts: 0,
        exitFee: 0,
        sellingCostPct: 0,
        pbUplift: 0,
        idleYield: 0,
        mortgageYears: 25,
        mortgageMethod: 'spitzer',
        pbReplace: 'replace',
        stockTax: 25,
        taxProfile: 'single',
        reCapGainsTax: 0,
        cashflowDca: true,
        pbRentStepUp: true
      }
    },
    test2: {
      mode: 'yad2',
      propertyPrice: 2000000,
      mortgageRate: 4.0,
      pbYear: 5,
      noPb: true,
      stockReturn: 10.0,
      horizon: 10,
      equityPct: 25,
      capitalSources: [
        { id: 1, name: 'הון עצמי', amount: 400000, type: 'equity', costRate: 0.0 },
        { id: 2, name: 'הלוואה מאבא 0%', amount: 100000, type: 'loan', costRate: 0.0 }
      ],
      advanced: {
        monthlyRent: 7918,
        appreciation: 5.0,
        rentGrowth: 0.0,
        maintenance: 0,
        buyCosts: 0,
        exitFee: 0,
        sellingCostPct: 0,
        pbUplift: 30,
        idleYield: 2.75,
        mortgageYears: 25,
        mortgageMethod: 'spitzer',
        pbReplace: 'replace',
        stockTax: 25,
        taxProfile: 'single',
        reCapGainsTax: 0,
        cashflowDca: true,
        pbRentStepUp: true
      }
    },
    test3: {
      mode: 'kablan',
      propertyPrice: 2400000,
      mortgageRate: 3.75,
      keyYears: 2,
      paymentPlanUpfront: 0.10,
      stockReturn: 10.0,
      horizon: 10,
      equityPct: 25,
      capitalSources: [
        { id: 1, name: 'הון עצמי', amount: 500000, type: 'equity', costRate: 0.0 },
        { id: 2, name: 'הלוואה מאבא', amount: 100000, type: 'loan', costRate: 0.0 }
      ],
      advanced: {
        monthlyRent: 6500,
        appreciation: 2.0,
        rentGrowth: 2.0,
        maintenance: 0,
        buyCosts: 120000,
        exitFee: 18000,
        sellingCostPct: 2.0,
        pbUplift: 30,
        idleYield: 2.75,
        mortgageYears: 25,
        mortgageMethod: 'spitzer',
        pbReplace: 'replace',
        stockTax: 25,
        taxProfile: 'single',
        reCapGainsTax: 0,
        cashflowDca: true,
        pbRentStepUp: true
      }
    },
    test4: {
      mode: 'yad2',
      propertyPrice: 2500000,
      mortgageRate: 6.0,
      noPb: true,
      stockReturn: 10.0,
      horizon: 10,
      equityPct: 25,
      capitalSources: [
        { id: 1, name: 'הון עצמי', amount: 625000, type: 'equity', costRate: 0.0 }
      ],
      advanced: {
        monthlyRent: 5500,
        appreciation: 1.0,
        rentGrowth: 1.0,
        maintenance: 5,
        buyCosts: 100000,
        exitFee: 20000,
        sellingCostPct: 2.0,
        pbUplift: 30,
        idleYield: 2.75,
        mortgageYears: 25,
        mortgageMethod: 'spitzer',
        pbReplace: 'replace',
        stockTax: 25,
        taxProfile: 'single',
        reCapGainsTax: 0,
        cashflowDca: true,
        pbRentStepUp: true
      }
    }
  };

  function getPresetPatch(presetName) {
    return PRESETS[presetName] ? cloneDeep(PRESETS[presetName]) : null;
  }

  // --- Israeli Purchase Tax (מס רכישה) Calculator (2024-2026 frozen brackets) ---
  function calcIsraeliPurchaseTax(price, taxProfile) {
    const profile = taxProfile || 'single';
    const p = Math.max(0, Number(price) || 0);
    if (p <= 0) return 0;
    if (profile === 'investor') {
      const b1 = 6055070;
      if (p <= b1) return p * 0.08;
      return b1 * 0.08 + (p - b1) * 0.10;
    }
    const brackets = [
      { limit: 1978745, rate: 0.00 },
      { limit: 2347040, rate: 0.035 },
      { limit: 6055070, rate: 0.05 },
      { limit: 20183565, rate: 0.08 },
      { limit: Infinity, rate: 0.10 }
    ];
    let tax = 0;
    let prev = 0;
    for (let i = 0; i < brackets.length; i++) {
      const b = brackets[i];
      if (p <= prev) break;
      const slice = Math.min(p, b.limit) - prev;
      tax += slice * b.rate;
      prev = b.limit;
    }
    return tax;
  }

  // --- Exact Money-Weighted Annualized Return (IRR) via Safe Bisection ---
  // Outflows: initialOutflow at t=0, annualShortfalls[k] at t = k + 13/24 (end-of-month DCA center)
  // Inflow: endingWealth at t = horizonYears
  function solveAnnualIRR(initialOutflow, annualShortfalls, endingWealth, horizonYears) {
    const y = Math.max(1, horizonYears);
    const shortfalls = Array.isArray(annualShortfalls) ? annualShortfalls : [];
    const totalShortfall = shortfalls.reduce(function (a, b) { return a + b; }, 0);
    const base = initialOutflow > 0 ? initialOutflow : 1;

    if (totalShortfall <= 1e-6) {
      const ratio = Math.max(0.0001, endingWealth / base);
      return (Math.pow(ratio, 1 / y) - 1) * 100;
    }

    if (endingWealth <= 0) return -99.99;

    function npv(r) {
      const onePlusR = 1 + r;
      let val = -initialOutflow;
      for (let k = 0; k < y; k++) {
        const s = shortfalls[k] || 0;
        if (s > 0) val -= s / Math.pow(onePlusR, k + 13 / 24);
      }
      val += endingWealth / Math.pow(onePlusR, y);
      return val;
    }

    let lo = -0.95;
    let hi = 5.0;
    if (npv(lo) < 0) return -95.0;
    if (npv(hi) > 0) return 500.0;

    for (let iter = 0; iter < 40; iter++) {
      const mid = (lo + hi) / 2;
      if (npv(mid) > 0) lo = mid;
      else hi = mid;
    }
    return ((lo + hi) / 2) * 100;
  }

  // --- Core Financial Simulation Engine (Pure Function) ---
  function runSimulation(baseState, customOverrides) {
    const hasTwoArgs = arguments.length >= 2;
    const base = (hasTwoArgs && baseState && typeof baseState === 'object') ? baseState : DEFAULT_STATE;
    const overrides = hasTwoArgs ? (customOverrides || {}) : (baseState || {});

    const cfg = {
      mode: overrides.mode ?? base.mode,
      propertyPrice: overrides.propertyPrice ?? base.propertyPrice,
      mortgageRate: overrides.mortgageRate ?? base.mortgageRate,
      pbYear: overrides.pbYear ?? base.pbYear,
      noPb: overrides.noPb ?? base.noPb,
      keyYears: overrides.keyYears ?? base.keyYears,
      paymentPlanUpfront: overrides.paymentPlanUpfront ?? base.paymentPlanUpfront,
      stockReturn: overrides.stockReturn ?? base.stockReturn,
      capitalSources: overrides.capitalSources ?? base.capitalSources,
      ...(base.advanced || DEFAULT_STATE.advanced),
      ...(overrides.advanced || {})
    };

    const totalCapital = cfg.capitalSources.reduce(function (acc, s) {
      return acc + Math.max(0, Number(s.amount) || 0);
    }, 0);
    const pureEquity = cfg.capitalSources
      .filter(function (s) { return s.type === 'equity'; })
      .reduce(function (acc, s) { return acc + Math.max(0, Number(s.amount) || 0); }, 0);
    const familyLoans = cfg.capitalSources
      .filter(function (s) { return s.type === 'loan'; })
      .reduce(function (acc, s) { return acc + Math.max(0, Number(s.amount) || 0); }, 0);

    const weightedCostSum = cfg.capitalSources.reduce(function (acc, s) {
      return acc + (Math.max(0, Number(s.amount) || 0) * (Number(s.costRate) || 0));
    }, 0);
    const wacc = totalCapital > 0 ? weightedCostSum / totalCapital : 0;

    const mortgagePrincipal = Math.max(0, cfg.propertyPrice - totalCapital);

    const nMonths = cfg.mortgageYears * 12;
    const rMonthly = (cfg.mortgageRate / 100) / 12;
    let monthlyMortgagePmt = 0;
    if (mortgagePrincipal > 0) {
      if (cfg.mortgageMethod === 'spitzer') {
        if (rMonthly === 0) {
          monthlyMortgagePmt = mortgagePrincipal / nMonths;
        } else {
          monthlyMortgagePmt = mortgagePrincipal * (rMonthly * Math.pow(1 + rMonthly, nMonths)) / (Math.pow(1 + rMonthly, nMonths) - 1);
        }
      } else {
        monthlyMortgagePmt = mortgagePrincipal * rMonthly;
      }
    }

    const buyCosts = Number(cfg.buyCosts) || 0;
    const sellingCostPct = Math.max(0, Number(cfg.sellingCostPct) || 0);
    const reCapGainsTaxRate = Math.max(0, Number(cfg.reCapGainsTax) || 0) / 100;
    const useCashflowDca = cfg.cashflowDca !== false;
    const usePbRentStepUp = cfg.pbRentStepUp !== false;
    const totalCashDeployed = totalCapital + buyCosts;

    const upfrontPaymentToContractor = cfg.mode === 'kablan' ? cfg.propertyPrice * cfg.paymentPlanUpfront : cfg.propertyPrice;
    const idleCashDuringConstruction = cfg.mode === 'kablan'
      ? Math.max(0, totalCapital - upfrontPaymentToContractor - buyCosts)
      : 0;

    function getRemainingMortgage(activeMonths) {
      if (mortgagePrincipal <= 0 || activeMonths <= 0) return mortgagePrincipal;
      if (cfg.mortgageMethod === 'interest_only') return mortgagePrincipal;
      if (activeMonths >= nMonths) return 0;
      if (rMonthly === 0) return Math.max(0, mortgagePrincipal * (1 - activeMonths / nMonths));
      return mortgagePrincipal * (Math.pow(1 + rMonthly, nMonths) - Math.pow(1 + rMonthly, activeMonths)) / (Math.pow(1 + rMonthly, nMonths) - 1);
    }

    const rStockMonthly = Math.pow(1 + (cfg.stockReturn / 100), 1 / 12) - 1;
    const yearsData = [];
    let currentPropertyVal = cfg.propertyPrice;
    let cumulativeNetRentMinusMortgage = 0;
    let cumulativeIdleCashProfit = 0;
    let cumulativeFamilyLoanInterest = 0;

    let stockPortfolio = totalCashDeployed;
    let stockCostBasis = totalCashDeployed;
    let reSurplusPortfolio = 0;
    let reSurplusCostBasis = 0;
    let cumulativeShortfall = 0;
    const annualShortfalls = [];

    const annualSuppLoanInterest = cfg.capitalSources
      .filter(function (s) { return s.type === 'loan'; })
      .reduce(function (acc, s) { return acc + (Number(s.amount) || 0) * ((Number(s.costRate) || 0) / 100); }, 0);

    for (let y = 1; y <= 25; y++) {
      const isPbYear = (cfg.mode === 'yad2' && !cfg.noPb && y === Number(cfg.pbYear));
      if (isPbYear) {
        const pbMult = 1 + (cfg.pbUplift / 100);
        if (cfg.pbReplace === 'replace') {
          currentPropertyVal = currentPropertyVal * pbMult;
        } else {
          currentPropertyVal = currentPropertyVal * (1 + cfg.appreciation / 100) * pbMult;
        }
      } else {
        currentPropertyVal = currentPropertyVal * (1 + cfg.appreciation / 100);
      }

      const isConstructionPeriod = (cfg.mode === 'kablan' && y <= cfg.keyYears);
      let activeMortgageYears = 0;
      let monthlyNetRent = 0;
      let monthlyMtgOutflow = 0;

      if (isConstructionPeriod) {
        cumulativeIdleCashProfit = idleCashDuringConstruction * (Math.pow(1 + cfg.idleYield / 100, y) - 1);
        activeMortgageYears = 0;
      } else {
        activeMortgageYears = cfg.mode === 'kablan' ? (y - cfg.keyYears) : y;
        const rentGrowthFactor = Math.pow(1 + cfg.rentGrowth / 100, activeMortgageYears - 1);
        const isPostPb = (cfg.mode === 'yad2' && !cfg.noPb && usePbRentStepUp && y > Number(cfg.pbYear));
        const pbRentMult = isPostPb && cfg.pbUplift > 0 ? (1 + cfg.pbUplift / 100) : 1;
        monthlyNetRent = cfg.monthlyRent * rentGrowthFactor * pbRentMult * (1 - cfg.maintenance / 100);
        monthlyMtgOutflow = monthlyMortgagePmt;
      }

      const monthlyCF = monthlyNetRent - monthlyMtgOutflow;
      let yearShortfall = 0;

      for (let m = 0; m < 12; m++) {
        cumulativeNetRentMinusMortgage += monthlyCF;
        stockPortfolio *= (1 + rStockMonthly);
        if (useCashflowDca) {
          reSurplusPortfolio *= (1 + rStockMonthly);
          if (monthlyCF < 0) {
            const s = -monthlyCF;
            yearShortfall += s;
            cumulativeShortfall += s;
            stockPortfolio += s;
            stockCostBasis += s;
          } else if (monthlyCF > 0) {
            reSurplusPortfolio += monthlyCF;
            reSurplusCostBasis += monthlyCF;
          }
        }
      }
      annualShortfalls.push(yearShortfall);

      cumulativeFamilyLoanInterest += annualSuppLoanInterest;

      const remainingMortgage = getRemainingMortgage(activeMortgageYears * 12);
      const principalPaidDown = mortgagePrincipal - remainingMortgage;

      const capitalGain = currentPropertyVal - cfg.propertyPrice;
      const sellingCosts = currentPropertyVal * (sellingCostPct / 100);
      const taxableReGain = Math.max(0, capitalGain - buyCosts - sellingCosts);
      const reCapGainsTaxAmt = taxableReGain * reCapGainsTaxRate;

      const stockGrossGain = stockPortfolio - stockCostBasis;
      const stockTaxAmt = stockGrossGain > 0 ? stockGrossGain * (cfg.stockTax / 100) : 0;
      const netStockProfit = (stockGrossGain - stockTaxAmt) - cumulativeFamilyLoanInterest;
      const netWorthStock = stockCostBasis + netStockProfit;

      let netWorthRealEstate;
      let netProfitOnSale;
      let totalOutOfPocket;
      let pureInvestorEquityEnd;

      if (useCashflowDca) {
        const reSurplusGain = reSurplusPortfolio - reSurplusCostBasis;
        const reSurplusAfterTax = reSurplusPortfolio - (reSurplusGain > 0 ? reSurplusGain * (cfg.stockTax / 100) : 0);
        totalOutOfPocket = totalCashDeployed + cumulativeShortfall;
        netWorthRealEstate = totalCapital + capitalGain + principalPaidDown + reSurplusAfterTax + cumulativeIdleCashProfit - sellingCosts - cfg.exitFee - reCapGainsTaxAmt - cumulativeFamilyLoanInterest;
        netProfitOnSale = netWorthRealEstate - totalOutOfPocket;
        pureInvestorEquityEnd = netWorthRealEstate - familyLoans;
      } else {
        totalOutOfPocket = totalCashDeployed;
        netProfitOnSale = capitalGain + principalPaidDown + cumulativeNetRentMinusMortgage + cumulativeIdleCashProfit - buyCosts - sellingCosts - cfg.exitFee - reCapGainsTaxAmt - cumulativeFamilyLoanInterest;
        netWorthRealEstate = totalCashDeployed + netProfitOnSale;
        pureInvestorEquityEnd = pureEquity + buyCosts + netProfitOnSale;
      }

      const cagrTotalCapital = solveAnnualIRR(totalCashDeployed, annualShortfalls, netWorthRealEstate, y);
      const cagrStock = solveAnnualIRR(totalCashDeployed, annualShortfalls, netWorthStock, y);

      yearsData.push({
        year: y,
        propertyValue: currentPropertyVal,
        remainingMortgage,
        principalPaidDown,
        cumulativeNetRentMinusMortgage,
        cumulativeIdleCashProfit,
        sellingCosts,
        reCapGainsTaxAmt,
        totalOutOfPocket,
        monthlyNetRent,
        netProfitOnSale,
        netWorthRealEstate,
        pureInvestorEquityEnd,
        cagrTotalCapital,
        netWorthStock,
        netStockProfit,
        cagrStock,
        isMilestone: isPbYear || (cfg.mode === 'kablan' && y === Number(cfg.keyYears))
      });
    }

    return {
      cfg,
      totalCapital,
      totalCashDeployed,
      pureEquity,
      familyLoans,
      wacc,
      mortgagePrincipal,
      monthlyMortgagePmt,
      upfrontPaymentToContractor,
      idleCashDuringConstruction,
      yearsData
    };
  }

  return {
    DEFAULT_STATE,
    PRESETS,
    createDefaultState,
    getPresetPatch,
    calcIsraeliPurchaseTax,
    solveAnnualIRR,
    runSimulation
  };
});
