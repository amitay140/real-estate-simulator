# Architecture & Phased Development Roadmap

## 1. Goal
Upgrade the Real Estate vs. Stock Simulator with **real Israeli market data** so an investor can:
1. Measure true market prices (median price & price/sqm) for **Old** (`<=1980`) vs. **New** (`>=2015` / off-plan) apartments by city, neighborhood, and room count.
2. Compute the **empirical Pinui-Binui value jump (%)** in a neighborhood (e.g., 3-room old apartment vs. 4-room new apartment) and inject it into the simulator in one click.
3. Inspect a specific address or `gush/chelka` to view deal history, `קומבינציה` renewal signals, and whether the parcel falls inside a declared **Urban Renewal (Pinui-Binui)** GIS polygon.

## 2. Modular File Architecture (Zero-Server `file://` Compatible)
To prevent the single HTML file (~1,600 lines) from becoming an unmaintainable monolith while preserving double-click `file://` compatibility (no bundler/server required):

```text
real-estate-simulator/
├── AGENTS.md                                # Concise agent & domain rules
├── real_estate_vs_stock_simulator-v2.html   # Simulator UI & layout
├── plan-viewer.html                         # Reusable RTL Hebrew reader
├── review.md                                # Financial engine audit
├── docs/
│   ├── architecture-and-roadmap.md          # This document
│   ├── over-api-reference.md                # Verified over.org.il endpoints & schemas
│   └── testing-strategy.md                  # Unit, dataset, contract & smoke tests
├── js/                                      # Pure browser-safe modules (UMD/global)
│   ├── market-engine.js                     # Pure cleaning, stats & GIS math
│   ├── over-api.js                          # Live API client + cache + fallback
│   └── market-ui.js                         # Simulator panel & "Inject" bridge
└── tests/
    ├── run-tests.html / run-tests.js        # Automated test runner
    └── fixtures/
        └── rg-edge-cases.json               # Real edge-case rows from 8600.csv
```

> **Note on `file://` Loading:** ES `<script type="module">` triggers CORS errors under `file://`. Therefore `js/*.js` files must use an IIFE/UMD pattern (attaching to `window.MarketEngine` / `window.OverAPI` in browsers, and `module.exports` if run in Node/JSC).

## 3. Data Cleaning Pipeline (4 Layers in `js/market-engine.js`)

| Layer | Rule | Rationale (Verified on 84,697 rows of `8600.csv`) |
|---|---|---|
| **1. Nature Filter** | Keep `דירה בבית קומות` (toggle for `ד. מגורים`). Exclude `משרד`, `מחסנים`, `חנות`, `חניה`, `קרקע`, `בניין`. Keep `קומבינציה` count separately as a renewal signal. | `8600.csv` has 4,875 `קומבינציה`, 2,647 offices, 1,317 storage rooms, etc. |
| **2. Portion Resolution** | **Merge splits:** Group rows with identical `(gush, chelka, sub_chelka)` within `<= 7` days; if `sum(portion)` is `0.98–1.02`, combine into 1 full deal (`sum(amount)`).<br>**Exclude lone partials:** Drop single rows with `portion < 0.95` by default (optional toggle for normalized view). | 45% of rows (38,245) have `portion < 1.0`. Many are technical splits (e.g., `0.310 + 0.690` or `0.940 + 0.060`), while lone `0.500` rows are often family/divorce transfers. |
| **3. Safe `year_built` & Age Buckets** | If `year_built == 0`, infer from other deals on the same parcel **only if** the parcel is not mixed-era (no renewal transition).<br>Buckets:<br>• **Old:** `<= 1980` (pre-seismic code / no Mamad)<br>• **Mid:** `1981–2014`<br>• **New (Yad 2):** `>= 2015` and `<= dealYear`<br>• **Off-plan (Kablan):** `year_built > dealYear` | 15,969 rows have `year_built == 0`. 454 parcels in Ramat Gan alone contain both `<=1975` and `>=2018` apartments (Tama 38/2 & Pinui-Binui). |
| **4. Outlier Filtering (IQR)** | Require `25 <= area <= 300` sqm and valid positive amount. Compute `pricePerSqm` and drop extreme outliers outside `[Q1 - 1.5*IQR, Q3 + 1.5*IQR]` (plus hard sanity bounds ₪10k–₪120k/sqm). | Removes nominal gifts, typos, and mislabeled commercial bundles. |

## 4. Phased Implementation Plan

### Phase 0 — Financial Engine Bug Fixes (Recommended First)
Fix Critical Bugs #1–#3 from `review.md`:
- **#1:** Deduct `cumulativeFamilyLoanInterest` symmetrically from `netWorthStock` as well as real estate.
- **#2:** Include `buyCosts` in the stock-market investment base (apples-to-apples Day-1 cash comparison).
- **#3:** Subtract `buyCosts` from `idleCashDuringConstruction` in Kablan mode.
- **Exit Criteria:** Math unit tests pass; clean Git commit.

### Phase 1 — Core Data Engine & Test Suite (`js/market-engine.js` + `tests/`)
- Unified normalizer for both local CSV (`8600.csv` schema) and `over.org.il` JSON schema.
- Full 4-layer cleaning pipeline + transparency counters (`raw`, `mergedSplits`, `droppedNonApt`, `droppedPartial`, `droppedOutliers`, `clean`).
- Old vs. New aggregation (medians, price/sqm, empirical uplift %) + `ParcelRenewalDetector` + Point-in-Polygon helper.
- **Exit Criteria:** All golden edge-case unit tests pass + full 84,697-row `8600.csv` sanity test runs in `< 1s` with zero `NaN`s; clean Git commit.

### Phase 2 — Live API Client & Market Explorer UI (`js/over-api.js` + `js/market-ui.js`)
- `over-api.js` client with in-memory/`sessionStorage` caching, pagination (up to 600 deals), timeout, and offline fallback.
- Add collapsible **"🔎 חוקר שוק אמת (רשות המסים)"** panel to the simulator:
  - Live mode: City $\rightarrow$ Neighborhood $\rightarrow$ Years $\rightarrow$ Old rooms vs. New rooms.
  - Offline mode: Local CSV upload (`📂 טען CSV`).
  - Comparison table (Old / Mid / New / Off-plan) + Filter Transparency bar + historical annual appreciation from `/api/deals/series`.
  - **"⚡ הזרק לסימולטור"** button setting `propertyPrice` and `pbUplift` (and syncing `localStorage`).
- **Exit Criteria:** Verified live on Ramat Gan (`הלל`, `הגפן`) and offline on `8600.csv`; DOM ID check passes; clean Git commit.

### Phase 3 — Building / Address Inspector & Pinui-Binui GIS Detector
- Search by street address (`city + street + house`) or `gush + chelka`.
- Display Parcel Dossier (Gazetteer units/floors/year, socio-economic cluster, full deal timeline, `קומבינציה` & renewal transition alert).
- Fetch declared Urban Renewal GIS polygons (`append_gis_urban_renewal_fbc765da_a225ac29`) around the parcel's `lat/lon` bounding box and run Point-in-Polygon to show Pinui-Binui status, unit multiplier, approval date, and direct links to Mavat & GovMap.
- **Exit Criteria:** Verified against known Ramat Gan parcels (declared Pinui-Binui parcel, renewed parcel `6203/138`, and regular parcel); clean Git commit.
