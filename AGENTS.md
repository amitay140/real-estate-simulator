# Real Estate vs. Stock Simulator — AGENTS.md

## App Essence
A local, zero-server Israeli real-estate investment simulator ([real_estate_vs_stock_simulator-v2.html](real_estate_vs_stock_simulator-v2.html)) that compares leveraged apartment purchases (**Yad 2 with Pinui-Binui** or **Kablan 10/90**) against the stock market, enriched with real Israeli Tax Authority deals & Urban Renewal GIS data from `over.org.il` (plus offline CSV upload).

## Architecture & File Map
- `real_estate_vs_stock_simulator-v2.html` — Main app UI & financial simulator (Hebrew RTL, Tailwind CDN, Chart.js, `localStorage` persistence).
- `js/` *(planned)* — Modular pure JS files loaded via `<script>` tags so the app still runs via double-click (`file://`) with zero build step:
  - `js/market-engine.js` — Pure data-cleaning, `portion` merge, IQR outlier filter, Old-vs-New uplift math, Point-in-Polygon (zero DOM/network deps).
  - `js/over-api.js` — `over.org.il` public REST client (open CORS, caching, graceful offline fallback).
  - `js/market-ui.js` — Connects `market-engine` + `over-api` to simulator controls (`Inject into Simulator`).
- `tests/` *(planned)* — Automated unit tests & real golden edge-case fixtures from `8600.csv`.
- `docs/` — Architecture, API reference, phased roadmap, and testing strategy (`docs/architecture-and-roadmap.md`, `docs/over-api-reference.md`, `docs/testing-strategy.md`).
- `plan-viewer.html` — Reusable RTL Hebrew Markdown viewer (dump Hebrew docs into `<script id="md-source">` and `open plan-viewer.html` for readable review).
- `review.md` — Financial engine code review (bugs #1–#3 are Phase 0 targets).

## Non-Negotiable Domain Rules
1. **Israeli Mortgage & Equity Rules:** Max mortgage is 75% (default equity = **25%**, adjustable 25%–100%). Changing property price or equity % auto-syncs the primary equity source; capital sources drawer supports gap detection and reverse-calculating property price from entered equity.
2. **Financial Defaults:** Equity `costRate` = **0%**, Stock capital gains tax = **25%**, Horizon min = **2 years** (year 1 dropped as tax-equivalent to year 2).
3. **Heatmap Semantics:** In Yad 2 mode, each Pinui-Binui column evaluates CAGR/net worth at **that PB year** (exit right after PB completes), not a fixed 10-year horizon. "No PB" uses the global horizon slider.
4. **Dirty Gov Data Rules (Market Engine):**
   - Never average raw rows blindly: **always use medians** and keep only residential apartments (`דירה בבית קומות`, optional `ד. מגורים`). Preserve `קומבינציה` separately as a renewal signal.
   - **Split-deal merging:** Merge rows sharing `(gush, chelka, sub_chelka)` within `<= 7` days whose `portion` sums to `1.00 ± 0.02`. Exclude lone partial sales (`portion < 0.95`) by default.
   - **Safe `year_built = 0` fill:** Only infer from parcel history if the parcel has NOT undergone renewal (no mixed `<=1980` and `>=2015` years).
   - **Transparency:** Always report raw count vs. cleaned count and breakdown of filtered rows.

## Engineering & Workflow Rules
- **Zero-server constraint:** Must work opened directly from disk (`file://`) in modern Chrome/Safari without `npm` or a local backend. Keep JS browser-compatible (no bare ES module imports that fail under `file://`; use UMD/global namespace pattern for `js/*.js` so both browser `<script>` and test runners can load them).
- **Pure logic first, UI second:** Never bury complex financial or statistical math inside DOM handlers. Write pure functions + automated tests before wiring UI.
- **Hebrew UX:** All user-facing UI text is RTL Hebrew (`dir="rtl"`). When presenting long Hebrew plans/explanations to the user, render via `plan-viewer.html` and open it in the browser instead of dumping walls of Hebrew text in CLI.
- **State & Git:** Preserve `localStorage` persistence (`re_vs_stock_simulator_v2_state`). Work phase-by-phase (see `docs/architecture-and-roadmap.md`), run verification checks (JS syntax, DOM ID integrity, unit tests), and make one clean Git commit per completed phase.
