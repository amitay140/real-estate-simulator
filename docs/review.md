# 🔍 Code Review — Real Estate vs Stock Market Simulator v2

> [!NOTE]
> This review analyzes the financial engine logic, UI architecture, and data integrity of
> [`real_estate_vs_stock_simulator-v2.html`](file:///C:/Users/amita/Downloads/real_estate_vs_stock_simulator-v2.html)
> against the 6-module specification provided by the author.

---

## Executive Summary

The simulator is a well-structured **single-file SPA** (~1,370 lines) with a clean separation between state management, financial engine, and rendering. The UI is polished (dark glass-card Tailwind theme, interactive heatmap, Chart.js).

However, the **financial engine contains several logical asymmetries** that can skew the comparison between real estate and stock market returns, potentially misleading the user's investment decision. These are detailed below, ranked by severity.

---

## 🔴 Critical — Logic / Calculation Bugs

### 1. Asymmetric Family-Loan Interest (Unfair to Real Estate)

**Location:** [`runSimulation()`](file:///C:/Users/amita/Downloads/real_estate_vs_stock_simulator-v2.html#L717-L770)

Family-loan interest (`cumulativeFamilyLoanInterest`) is deducted from the **real estate** net worth but is **never deducted from the stock-market** net worth — even though both paths deploy the same `totalCapital` (which includes the borrowed money).

```javascript
// Real estate — interest IS subtracted ✓
const netProfitOnSale = capitalGain + principalPaidDown
  + cumulativeNetRentMinusMortgage + cumulativeIdleCashProfit
  - cfg.buyCosts - cfg.exitFee
  - cumulativeFamilyLoanInterest;            // ← penalised

// Stock market — interest is NOT subtracted ✗
const grossStockVal = baseCapitalForCagr * Math.pow(1 + cfg.stockReturn / 100, y);
const stockProfit = grossStockVal - baseCapitalForCagr;
const netStockProfit = stockProfit * (1 - cfg.stockTax / 100);
const netWorthStock = baseCapitalForCagr + netStockProfit;
// ← no family-loan interest deducted!
```

**Impact:** With the default preset (dad's loan at 0%), the bug is dormant. But set the loan to 4 % and it silently tips the comparison **against** real estate by tens of thousands of ₪ over 10 years.

**Fix:**
```javascript
const netWorthStock = baseCapitalForCagr + netStockProfit
                    - cumulativeFamilyLoanInterest;  // ← add this
```

---

### 2. `buyCosts` Not Reflected in the Opportunity-Cost Base

**Location:** [`runSimulation()`](file:///C:/Users/amita/Downloads/real_estate_vs_stock_simulator-v2.html#L756-L769)

The real estate path requires **totalCapital + buyCosts** (e.g. ₪600k + ₪120k = ₪720k) of actual cash on Day 1, but the stock-market alternative only invests `totalCapital` (₪600k). The ₪120k sunk into stamp duty, lawyers, etc. is subtracted from real estate profit yet **never enters the stock-market base**.

This means you're comparing a ₪720k real-estate play against a ₪600k stock-market play — not apples-to-apples.

**Fix option A** (recommended): Add `buyCosts` to the stock-market investment base:
```javascript
const stockBase = baseCapitalForCagr + cfg.buyCosts;
const grossStockVal = stockBase * Math.pow(1 + cfg.stockReturn / 100, y);
// recompute CAGR relative to stockBase
```

**Fix option B:** Increase the mortgage by `buyCosts` so total Day-1 cash stays at `totalCapital` for both paths.

---

### 3. Kablan Idle-Cash Overstated (Missing `buyCosts` Deduction)

**Location:** [`runSimulation()`](file:///C:/Users/amita/Downloads/real_estate_vs_stock_simulator-v2.html#L699-L703)

```javascript
const idleCashDuringConstruction = cfg.mode === 'kablan'
  ? Math.max(0, totalCapital - upfrontPaymentToContractor)  // ← buyCosts missing
  : 0;
```

In the 10/90 default: `600k − 240k = 360k` idle cash, but ₪120k in purchase costs are also due on Day 1, so actual idle cash should be **₪240k**.

The display label [`lbl-kablan-upfront`](file:///C:/Users/amita/Downloads/real_estate_vs_stock_simulator-v2.html#L939) correctly shows `upfront + buyCosts`, but the idle-cash **calculation** doesn't subtract `buyCosts`.

**Fix:**
```javascript
const idleCashDuringConstruction = cfg.mode === 'kablan'
  ? Math.max(0, totalCapital - upfrontPaymentToContractor - cfg.buyCosts)
  : 0;
```

---

### 4. Negative Cashflow Funding Cost Not Modelled

**Location:** [`runSimulation()` accumulation loop](file:///C:/Users/amita/Downloads/real_estate_vs_stock_simulator-v2.html#L746-L749)

```javascript
cumulativeNetRentMinusMortgage += (annualNetRent - annualMortgageOutflow);
```

When rent < mortgage, the shortfall must be funded from somewhere (savings, overdraft). That funding has an opportunity cost (it could be invested in stocks). Conversely, when cashflow is positive, the surplus could be reinvested. Currently **both sit at 0% return** — a flat accumulation.

**Impact with default values:** Monthly cashflow ≈ −₪1,860. Over 10 years that's ~₪223k of out-of-pocket funding whose opportunity cost (10% stock CAGR) is completely ignored. This **overstates** real-estate attractiveness.

**Suggested enhancement** (compound positive CF at a user-defined rate, compound negative CF at the stock benchmark):
```javascript
// Each year, grow accumulated CF before adding new:
cumulativeNetRentMinusMortgage =
  cumulativeNetRentMinusMortgage * (1 + cfReinvestRate / 100)
  + (annualNetRent - annualMortgageOutflow);
```

---

## 🟡 Medium — Modelling Gaps & Inconsistencies

### 5. WACC Is Computed but Never Used

**Location:** [`runSimulation()`](file:///C:/Users/amita/Downloads/real_estate_vs_stock_simulator-v2.html#L678-L679)

```javascript
const wacc = totalCapital > 0 ? weightedCostSum / totalCapital : 0;
```

WACC is displayed in the Capital Summary banner, but **has zero effect on any calculation**. Equity `costRate` (default 8 %) does nothing — the stock return slider (10 %) is the sole benchmark.

This can confuse users who adjust equity `costRate` expecting it to influence results.

**Recommendation:** Either:
- Use WACC as the stock-market benchmark (removing the separate slider), **or**
- Add a tooltip / note clarifying that `costRate` is informational only and the stock return slider is the true benchmark.

---

### 6. Missing Real-Estate Capital Gains Tax ("מס שבח")

Stock market has a 25 % capital gains tax toggle, but real estate has no equivalent `mas shevach`. In Israel, the primary-residence exemption covers many cases, but investment properties are typically subject to ~25 % on the appreciation.

**Recommendation:** Add an optional `reCapGainsTax` parameter (default 0 % with a note: "פטור לדירה יחידה"), applied to `capitalGain` in the real-estate path.

---

### 7. Chart Capped at 20 Years, Simulation Runs to 25

**Location:** [`renderChart()`](file:///C:/Users/amita/Downloads/real_estate_vs_stock_simulator-v2.html#L983) and [`renderYearlyTable()`](file:///C:/Users/amita/Downloads/real_estate_vs_stock_simulator-v2.html#L1204)

```javascript
sim.yearsData.slice(0, 20).map(...)
```

The horizon slider goes to 25, and the simulation engine produces 25 years of data. But the chart and table both hard-cap at 20. If a user sets horizon = 22, the KPIs show year-22 data but the chart/table stop at year 20 — a confusing mismatch.

**Fix:** Replace `20` with `Math.max(state.horizon, 20)` or simply use the full 25.

---

## 🟢 Minor — Code Quality & UX

### 8. Hacky Mortgage-Method Read

**Location:** [`onInputChange()`](file:///C:/Users/amita/Downloads/real_estate_vs_stock_simulator-v2.html#L823)

```javascript
state.advanced.mortgageMethod =
  Number(document.getElementById('adv-mortgage-method').value)
  || document.getElementById('adv-mortgage-method').value;
```

`Number('spitzer')` → `NaN`, then `NaN || 'spitzer'` → `'spitzer'`. It works by accident. Should just be:
```javascript
state.advanced.mortgageMethod = document.getElementById('adv-mortgage-method').value;
```

---

### 9. No Debounce on Slider `oninput`

Each slider tick fires `onInputChange()` → `recalculateAndRender()` → `renderHeatmap()`, which runs **42 full simulations** (7 rates × 6 columns). On a fast desktop this is fine, but on mobile it may cause jank.

**Suggestion:** Debounce `recalculateAndRender` at ~60 ms, or defer heatmap re-render to `onchange` (mouse-up) instead of `oninput`.

---

### 10. Hardcoded Placeholder KPI Values in HTML

The HTML contains hardcoded initial display values (e.g. `13.4%`, `₪2,193,000`) that only match if the JS defaults are loaded and computed first. There's a brief FOUC (flash of incorrect content) before `DOMContentLoaded` fires.

**Suggestion:** Set initial HTML values to `—` or a loading skeleton, then let JS populate.

---

## ✅ What Works Well

| Aspect | Notes |
|---|---|
| **Spitzer amortisation** | Correctly implements the standard annuity formula with monthly compounding. |
| **Interest-only fallback** | Clean toggle; `getRemainingMortgage` correctly returns full principal. |
| **Pinui-binui replace vs. compound** | Both modes are mathematically correct. |
| **Kablan construction period** | Mortgage + rent correctly deferred; idle cash compounds. |
| **Heatmap interaction** | Click-to-load + auto-close is excellent UX. |
| **Preset / test-case system** | Good coverage of edge cases (zero friction, negative leverage, 10/90 split). |
| **RTL layout** | Proper `dir="rtl"`, Heebo font, Hebrew formatting throughout. |
| **State → UI sync** | `syncInputsFromState()` ↔ `onInputChange()` round-trip is reliable. |

---

## Priority Fix Roadmap

```mermaid
flowchart LR
    A["🔴 #1 Symmetric<br/>loan interest"] --> B["🔴 #2 buyCosts in<br/>stock base"]
    B --> C["🔴 #3 Kablan idle<br/>cash fix"]
    C --> D["🔴 #4 CF compounding"]
    D --> E["🟡 #5-7 Model<br/>refinements"]
    E --> F["🟢 #8-10 Code<br/>quality"]
```

> [!IMPORTANT]
> Bugs **#1–#3** are straightforward 1–3 line fixes each. Bug **#4** (cashflow compounding) is a design decision that changes results meaningfully and should be discussed before implementation.
