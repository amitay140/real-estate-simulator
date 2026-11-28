import { describe, it, expect } from 'vitest';
import {
  PRESETS,
  calcIsraeliPurchaseTax,
  getPresetPatch,
  runSimulation
} from '../src/core/sim-engine.js';

describe('SimEngine — Financial Engine Math & Tax Rules', () => {
  it('Bug #1: Family-loan interest is deducted symmetrically from Stock & Real Estate', () => {
    const sim0 = runSimulation({
      capitalSources: [
        { id: 1, name: 'equity', amount: 500000, type: 'equity', costRate: 0.0 },
        { id: 2, name: 'dad', amount: 100000, type: 'loan', costRate: 0.0 }
      ]
    });
    const sim4 = runSimulation({
      capitalSources: [
        { id: 1, name: 'equity', amount: 500000, type: 'equity', costRate: 0.0 },
        { id: 2, name: 'dad', amount: 100000, type: 'loan', costRate: 4.0 }
      ]
    });

    for (let y = 1; y <= 25; y++) {
      const r0 = sim0.yearsData[y - 1];
      const r4 = sim4.yearsData[y - 1];
      const expectedInterest = 100000 * 0.04 * y;

      expect(r0.netWorthRealEstate - r4.netWorthRealEstate).toBeCloseTo(expectedInterest, 5);
      expect(r0.netWorthStock - r4.netWorthStock).toBeCloseTo(expectedInterest, 5);
      expect(r0.netProfitOnSale - r4.netProfitOnSale).toBeCloseTo(expectedInterest, 5);
      expect(r0.netStockProfit - r4.netStockProfit).toBeCloseTo(expectedInterest, 5);

      const spread0 = r0.netWorthRealEstate - r0.netWorthStock;
      const spread4 = r4.netWorthRealEstate - r4.netWorthStock;
      expect(spread4).toBeCloseTo(spread0, 5);
    }

    expect(sim4.yearsData[9].cagrStock).toBeLessThan(sim0.yearsData[9].cagrStock);
  });

  it('Bug #1 edge case: High loan interest cannot produce NaN in cagrStock', () => {
    const sim = runSimulation({
      stockReturn: 2.0,
      capitalSources: [
        { id: 1, name: 'equity', amount: 100000, type: 'equity', costRate: 0.0 },
        { id: 2, name: 'expensive loan', amount: 500000, type: 'loan', costRate: 30.0 }
      ]
    });
    for (const r of sim.yearsData) {
      expect(Number.isFinite(r.cagrStock)).toBe(true);
      expect(Number.isFinite(r.cagrTotalCapital)).toBe(true);
    }
  });

  it('Bug #2: Zero-return identity — buyCosts is counted once (no double-counting)', () => {
    const sim = runSimulation({
      mode: 'yad2',
      propertyPrice: 2400000,
      mortgageRate: 0,
      noPb: true,
      stockReturn: 0,
      capitalSources: [{ id: 1, name: 'equity', amount: 600000, type: 'equity', costRate: 0 }],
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

    expect(sim.totalCapital).toBeCloseTo(600000, 5);
    expect(sim.totalCashDeployed).toBeCloseTo(720000, 5);

    const y10 = sim.yearsData[9];
    expect(y10.netProfitOnSale).toBeCloseTo(-120000, 5);
    expect(y10.netWorthRealEstate).toBeCloseTo(600000, 5);
    expect(y10.netStockProfit).toBeCloseTo(0, 5);
    expect(y10.netWorthStock).toBeCloseTo(720000, 5);
    expect(y10.netWorthRealEstate - y10.netWorthStock).toBeCloseTo(-120000, 5);
    expect(y10.netProfitOnSale - y10.netStockProfit).toBeCloseTo(-120000, 5);
  });

  it('Bug #2: Equal-growth 100%-equity opportunity cost equals exact FV of buyCosts', () => {
    const sim = runSimulation({
      mode: 'yad2',
      propertyPrice: 2000000,
      mortgageRate: 0,
      noPb: true,
      stockReturn: 8.0,
      capitalSources: [{ id: 1, name: 'equity', amount: 2000000, type: 'equity', costRate: 0 }],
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
    expect(y10.netWorthStock - y10.netWorthRealEstate).toBeCloseTo(expectedFvBuyCosts, 3);
    expect(y10.netStockProfit - y10.netProfitOnSale).toBeCloseTo(expectedFvBuyCosts, 3);
  });

  it('Bug #2: Default 2.4M scenario — stock base includes 120k buyCosts & identities hold', () => {
    const sim = runSimulation({ advanced: { cashflowDca: false, sellingCostPct: 0 } });
    expect(sim.totalCapital).toBeCloseTo(600000, 5);
    expect(sim.totalCashDeployed).toBeCloseTo(720000, 5);

    const y10 = sim.yearsData[9];
    const expectedStockProfit = 720000 * (Math.pow(1.10, 10) - 1) * 0.75;
    expect(y10.netStockProfit).toBeCloseTo(expectedStockProfit, 3);
    expect(y10.netWorthStock).toBeCloseTo(720000 + expectedStockProfit, 3);
    expect(y10.netWorthRealEstate).toBeCloseTo(720000 + y10.netProfitOnSale, 3);
    expect(y10.pureInvestorEquityEnd).toBeCloseTo(y10.netWorthRealEstate - sim.familyLoans, 3);
    expect(y10.netWorthRealEstate - y10.netWorthStock).toBeCloseTo(y10.netProfitOnSale - y10.netStockProfit, 3);
  });

  it('Bug #3: Kablan 10/90 idle cash subtracts buyCosts (600k - 240k - 120k = 240k)', () => {
    const sim = runSimulation({
      mode: 'kablan',
      keyYears: 2,
      paymentPlanUpfront: 0.10
    });

    expect(sim.upfrontPaymentToContractor).toBeCloseTo(240000, 5);
    expect(sim.idleCashDuringConstruction).toBeCloseTo(240000, 5);

    const expectedIdleProfitY2 = 240000 * (Math.pow(1.0275, 2) - 1);
    expect(sim.yearsData[1].cumulativeIdleCashProfit).toBeCloseTo(expectedIdleProfitY2, 3);
    expect(sim.yearsData[9].cumulativeIdleCashProfit).toBeCloseTo(expectedIdleProfitY2, 3);
  });

  it('Bug #3 edge case: Kablan idle cash floors at 0 when upfront + buyCosts > totalCapital', () => {
    const sim50 = runSimulation({
      mode: 'kablan',
      keyYears: 2,
      paymentPlanUpfront: 0.50
    });
    expect(sim50.idleCashDuringConstruction).toBeCloseTo(0, 5);
    expect(sim50.yearsData[1].cumulativeIdleCashProfit).toBeCloseTo(0, 5);

    const simYad2 = runSimulation({ mode: 'yad2' });
    expect(simYad2.idleCashDuringConstruction).toBeCloseTo(0, 5);
  });

  it('Regression: Zero NaN/Infinity across all 25 years for core scenarios & zero-capital edge case', () => {
    const scenarios = [
      {},
      { mode: 'kablan' },
      { noPb: true, mortgageRate: 6.0, advanced: { buyCosts: 0, exitFee: 0 } },
      { capitalSources: [{ id: 1, name: 'none', amount: 0, type: 'equity', costRate: 0 }], advanced: { buyCosts: 0 } }
    ];
    for (const overrides of scenarios) {
      const sim = runSimulation(overrides);
      expect(sim.yearsData).toHaveLength(25);
      for (const r of sim.yearsData) {
        for (const key of ['propertyValue', 'remainingMortgage', 'netProfitOnSale', 'netWorthRealEstate', 'cagrTotalCapital', 'netWorthStock', 'netStockProfit', 'cagrStock']) {
          expect(Number.isFinite(r[key])).toBe(true);
        }
      }
    }
  });

  it('Israeli purchase tax (מס רכישה): First apartment (progressive) vs Second apartment (8%)', () => {
    expect(calcIsraeliPurchaseTax(1800000, 'single')).toBeCloseTo(0, 3);
    expect(calcIsraeliPurchaseTax(2400000, 'single')).toBeCloseTo(15538.325, 0);
    expect(calcIsraeliPurchaseTax(2400000, 'investor')).toBeCloseTo(192000, 3);
  });

  it('Real Estate Capital Gains Tax (מס שבח): 0% default vs 25% investment apartment', () => {
    const sim0 = runSimulation({ advanced: { reCapGainsTax: 0, sellingCostPct: 2.0 } });
    const sim25 = runSimulation({ advanced: { reCapGainsTax: 25, sellingCostPct: 2.0 } });
    const r0 = sim0.yearsData[9];
    const r25 = sim25.yearsData[9];
    const expectedTax = Math.max(0, (r0.propertyValue - 2400000) - 120000 - r0.sellingCosts) * 0.25;
    expect(expectedTax).toBeGreaterThan(0);
    expect(r25.reCapGainsTaxAmt).toBeCloseTo(expectedTax, 3);
    expect(r0.netWorthRealEstate - r25.netWorthRealEstate).toBeCloseTo(expectedTax, 3);
  });

  it('Monthly Cashflow DCA + IRR: Apples-to-apples accounting identity & exact 10% Stock IRR (0% tax)', () => {
    const simDca = runSimulation({
      stockReturn: 10.0,
      advanced: { cashflowDca: true, stockTax: 0, appreciation: 0, sellingCostPct: 2.0 }
    });
    const simFlat = runSimulation({
      stockReturn: 10.0,
      advanced: { cashflowDca: false, stockTax: 0, appreciation: 0, sellingCostPct: 2.0 }
    });

    for (let y = 1; y <= 25; y++) {
      const r = simDca.yearsData[y - 1];
      expect(r.netWorthRealEstate - r.netWorthStock).toBeCloseTo(r.netProfitOnSale - r.netStockProfit, 3);
    }

    expect(Math.abs(simDca.yearsData[9].cagrStock - 10.0)).toBeLessThanOrEqual(0.03);
    expect(simDca.yearsData[9].netStockProfit).toBeGreaterThan(simFlat.yearsData[9].netStockProfit);
  });

  it('Selling friction (%) and Post-PB Rent Step-Up behave accurately', () => {
    const simNoStep = runSimulation({
      pbYear: 5,
      advanced: { sellingCostPct: 2.0, pbUplift: 30, pbRentStepUp: false, rentGrowth: 0 }
    });
    const simStep = runSimulation({
      pbYear: 5,
      advanced: { sellingCostPct: 2.0, pbUplift: 30, pbRentStepUp: true, rentGrowth: 0 }
    });

    const r5 = simStep.yearsData[4];
    expect(r5.sellingCosts).toBeCloseTo(r5.propertyValue * 0.02, 3);
    expect(simStep.yearsData[4].monthlyNetRent).toBeCloseTo(simNoStep.yearsData[4].monthlyNetRent, 5);
    expect(simStep.yearsData[5].monthlyNetRent).toBeCloseTo(simNoStep.yearsData[5].monthlyNetRent * 1.30, 3);
  });

  it('Supports all built-in presets consistently', () => {
    for (const preset of Object.keys(PRESETS)) {
      const patch = getPresetPatch(preset);
      expect(patch && patch.propertyPrice > 0).toBe(true);
      const sim = runSimulation(patch);
      expect(sim.yearsData).toHaveLength(25);
    }
  });
});
