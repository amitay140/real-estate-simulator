# Testing & Quality Strategy

Because government real-estate datasets contain heavy noise (45% partial portions, commercial rows, missing `year_built`, nominal transfers), **silent statistical bugs are the #1 risk**. Every phase must ship with automated verification.

---

## 1. Golden Unit Tests (`tests/fixtures/rg-edge-cases.json`)
Built directly from verified edge-case rows in `8600.csv` so tests verify real-world Israeli Tax Authority quirks:

1. **Same-Day Split Merge (`portion` sum = 1.0):**
   - Parcel `6179/238/001` (`10/01/2024`): `0.310` (₪2,292,000) + `0.690` (₪5,008,000) $\rightarrow$ **1 merged deal** of `₪7,300,000` (`portion = 1.0`).
2. **Multi-Day Split Merge ($\le 7$ days apart):**
   - Parcel `6203/203/002` (`02/08/2023` `0.940` ₪4,846,000 + `03/08/2023` `0.060` ₪304,000) $\rightarrow$ **1 merged deal** of `₪5,150,000`.
3. **Lone Partial Sale Exclusion:**
   - Parcel `6203/98/006` (`portion = 0.500` alone) $\rightarrow$ **excluded** from market medians and counted under `stats.droppedPartial`.
4. **Non-Apartment Filtering + Renewal Signal Retention:**
   - `משרד`, `מחסנים`, `חניה`, `חנות`, `קרקע` $\rightarrow$ excluded from medians.
   - `קומבינציה` $\rightarrow$ excluded from price medians, **retained** in parcel renewal metadata (`hasCombinationDeal = true`).
5. **Safe `year_built = 0` Inference Guard:**
   - On a single-era parcel (all known deals `1965`), a row with `year_built = 0` inherits `1965`.
   - On a renewed mixed-era parcel (e.g., `6203/138` having both `1950` and `2025`), a row with `year_built = 0` is **NOT** guessed blindly.
6. **Age Bucket Classification:**
   - `year_built <= 1980` $\rightarrow$ `old`
   - `1981..2014` $\rightarrow$ `mid`
   - `year_built >= 2015 && year_built <= dealYear` $\rightarrow$ `new_yad2`
   - `year_built > dealYear` $\rightarrow$ `off_plan`
7. **IQR Outlier Removal:**
   - Injecting a ₪100,000 nominal family transfer for a 100 sqm apartment into a ₪2.5M–₪3.0M neighborhood dataset must drop the outlier without skewing medians.
8. **Point-in-Polygon (Phase 3):**
   - Coordinate strictly inside a GeoJSON polygon $\rightarrow$ `true`; coordinate outside $\rightarrow$ `false`; supports `Polygon` (with holes) and `MultiPolygon`.

## 2. Full-Dataset Sanity Benchmark (`8600.csv`)
Run `market-engine.js` against all **84,697 rows** of `/Users/amitayshaer/Downloads/8600.csv`:
- Execution time `< 1,000 ms`.
- Zero `NaN`, `Infinity`, or uncaught exceptions (including `asset_area = 0` and empty strings).
- Medians for Ramat Gan 2024–2026 apartments fall within realistic market bounds (e.g., Old 3-4r median < New 3-4r median; positive empirical PB uplift).

## 3. API Contract & Resilience Tests (`over-api.js`)
- Verify graceful degradation when offline or when `over.org.il` returns non-200 / malformed JSON (no uncaught rejections; UI displays clear fallback message pointing to local CSV upload).
- Verify response caching prevents duplicate network requests for the same neighborhood query.

## 4. DOM & Simulator Integration Smoke Tests
After any UI edit to `real_estate_vs_stock_simulator-v2.html` or `js/market-ui.js`:
- Verify every `getElementById(...)` in JS has a matching `id="..."` in the HTML.
- Verify JS syntax parses cleanly.
- Verify **"Inject into Simulator"** updates `state.propertyPrice`, `state.advanced.pbUplift`, sliders, Heatmap, and `localStorage` consistently.
