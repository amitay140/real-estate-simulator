# Real Estate vs. Stock Simulator — AGENTS.md

## App Essence
A local, zero-server Israeli real-estate investment simulator ([real_estate_vs_stock_simulator-v2.html](real_estate_vs_stock_simulator-v2.html)) that compares leveraged apartment purchases (**Yad 2 with Pinui-Binui** or **Kablan 10/90**) against the stock market, enriched with real Israeli Tax Authority deals & Urban Renewal GIS data from `over.org.il` (plus offline CSV upload and a strictly passive Yad2 Chrome extension).

## Architecture & File Map
- `real_estate_vs_stock_simulator-v2.html` — Quant Terminal 3-workspace RTL Hebrew UI shell (Tailwind CDN, Chart.js, `#0d0e12`/`#13151c`, zero emojis, `tabular-nums`, slim Workspace 1 DOM controller).
- `js/` — Modular pure-JS UMD modules loaded deterministically via `<script>` tags (`file://` + `jsc` compatible, zero build step):
  - `js/app-logger.js` — Observability spine (loaded first): structured JSON logs, 500-event ring buffer + `sessionStorage`, `?debug=1` mode, `window.onerror`/`unhandledrejection`, per-run Pipeline Scorecard, extension log ingestion, secret redaction & Debug Bundle builder.
  - `js/sim-engine.js` — Pure 25-year financial engine (`DEFAULT_STATE`, `PRESETS`, `calcIsraeliPurchaseTax`, `solveAnnualIRR`, `runSimulation`, zero DOM deps).
  - `js/app-store.js` — Unified state store (`re_vs_stock_simulator_v2_state`), safe storage persistence, extensible workspace registry (Phase 6 seam), and typed pub/sub event bus (`SimulatorBridge` facade).
  - `js/market-engine.js` — Pure data-cleaning, `portion` merge, IQR outlier filter, same-year Standard-21 PB uplift (`P25/P50/P75`), Point-in-Polygon, `summarizeUrbanRenewalComplexes` (Phase 6 seam), `buildParcelSummary`.
  - `js/over-api.js` — `over.org.il` public REST client (open CORS, in-memory + `sessionStorage` TTL cache, HTTP 429/5xx exponential backoff + `Retry-After`, telemetry logging).
  - `js/market-ui.js` — Workspace 2 (Market & GIS Explorer + Parcel Inspector + 1-click inject into Simulator).
  - `js/deal-ranker.js` — Yad2 address parser, snapshot merger, persistent 30-day / 800-building LRU Parcel Verification Cache (`re_sim_parcel_cache_v1`), 1-shot city GIS prefetch, per-neighborhood benchmarks, 4-tier conservative ranker & Pipeline Scorecard emitter.
  - `js/deal-ranker-ui.js` — Workspace 3 UI controller, `RE_SIM_PROTOCOL_V2` acknowledged sync & log ingestion, partial-failure Retry Failed Addresses recovery.
  - `js/llm-ad-parser.js` — Optional LLM ad description extractor (`agy` CLI / browser Gemini API with `sessionStorage`-only key) & GIS contradiction checker.
  - `js/debug-ui.js` — Hidden-by-default Quant Terminal Debug Drawer (`Ctrl+Shift+D`, `?debug=1`, subtle header pill + error badge, 1-click `Export Debug Bundle (.json)`).
- `chrome-extension/` (v1.3.0) — Strictly passive MV3 extension (`activeTab` + `storage` only, zero background crawler) with `RE_SIM_PROTOCOL_V2` ACK handshake & extension log forwarding (`parser.js`, `content.js`, `simulator-bridge.js`, `popup.*`).
- `scripts/` — Headless `agy` CLI ad enrichment (`analyze_ads_agy.py`, `ad_schema.json`).
- `tests/` — Automated verification suite (`tests/run-tests.js`, run via macOS `jsc tests/run-tests.js`) + golden edge-case fixtures (`tests/fixtures/rg-edge-cases.json`).
- `docs/` — Architecture, API reference, testing strategy, Yad2 filter reference, redesign handoff, and Phase 0 financial review (`docs/review.md`).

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
- **Zero-server constraint:** Must work opened directly from disk (`file://`) in modern Chrome/Safari without `npm` or a local backend. Keep JS browser-compatible (no bare ES module imports that fail under `file://`; use UMD/global namespace pattern for `js/*.js` so both browser `<script>` and `jsc` test runner load them).
- **Pure logic first, UI second:** Never bury complex financial or statistical math inside DOM handlers. Write pure functions + automated tests before wiring UI.
- **Zero silent catches & zero emojis:** Every error path logs structured telemetry via `AppLogger` (enforced by static test guard). All UI files remain strictly zero-emoji Quant Terminal style.
- **Hebrew UX & CLI rules:** All user-facing UI text is RTL Hebrew (`dir="rtl"`). Keep CLI text concise in English; use `explainer` skill for interactive Hebrew plans/reviews and `hebrew-summary` skill for lightweight Hebrew recaps.
- **State & Git:** Preserve `localStorage` persistence (`re_vs_stock_simulator_v2_state`). Run `/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc tests/run-tests.js` before every commit, and make one clean Git commit per completed phase.
