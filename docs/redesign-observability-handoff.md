# Architectural Redesign & Observability Handoff Report

**Date:** 2026-11-27  
**Repo:** `/Users/amitayshaer/develop/real-estate-simulator`  
**Git HEAD before this doc:** `8b56d63` (`main`) — **49 / 49 unit tests passing** via:
```bash
/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc tests/run-tests.js
```
*(Note: `node` is NOT installed on this Mac; always use macOS `jsc` and `/opt/homebrew/bin/python3`.)*

---

## 1. Current System Inventory (What Is Built & Working)

| Layer | Files | Responsibilities |
| :--- | :--- | :--- |
| **Main App & Financial Engine** | `real_estate_vs_stock_simulator-v2.html` (~2,490 lines, inline JS + 3 workspaces) | Hebrew RTL Quant Terminal UI (`#0d0e12`, zero emojis, `tabular-nums`), 25-year Yad2 PB & Kablan 10/90 simulator, Israeli Purchase Tax & Mas Shevach, monthly cashflow DCA + exact bisection IRR, heatmap, `localStorage` persistence (`re_vs_stock_simulator_v2_state`), `window.SimulatorBridge`. |
| **Pure Market & GIS Math** | `js/market-engine.js` (42 KB, UMD) | 4-layer Tax Authority cleaning, split-deal merging (`<=7d`, `portion=1.00±0.02`), safe `year_built=0` guard, IQR outlier filter, same-year Standard-21 PB uplift (`P25/P50/P75`), Point-in-Polygon & `findUrbanRenewalMatches`, `buildParcelSummary`. |
| **Gov Data REST Client** | `js/over-api.js` (15 KB, UMD) | `over.org.il` public CORS API client (`/deals/search`, `/deals/areas`, `/nadlan/address?number=`, `/nadlan/parcel/{g}/{h}/deals`, `/tables/append_gis_urban_renewal_.../features?bbox=`), in-memory + `localStorage` cache, `getUrbanRenewalPolygonsInBbox`. |
| **Market Explorer UI (Tab 2)** | `js/market-ui.js` (47 KB, UMD) | Live city/neighborhood explorer, offline CSV upload (`8600.csv`), Parcel Inspector & GIS banner, 1-click inject into Simulator. |
| **Deal Ranker Engine & UI (Tab 3)** | `js/deal-ranker.js` (39 KB), `js/deal-ranker-ui.js` (42 KB) | Yad2 address parsing, timestamped snapshot history (price drops & days on market), 1-shot city GIS prefetch, per-neighborhood `over.org.il` benchmarks, `sqm` inflation guard, suspicious price flag & 4-tier ranking (`6/8/12` conservative PB horizons at `0%` appreciation), dynamic `totalPages` + Break-Even price cutoff + 1-click next-pages batch opener. |
| **LLM Description Parser** | `js/llm-ad-parser.js`, `scripts/ad_schema.json`, `scripts/analyze_ads_agy.py` | Headless `agy --print --output-format json --json-schema` (zero API key) + optional browser Gemini API (`sessionStorage` only), explicit `דייר מוגן / זכות מגורים` red-flag rules, GIS vs claim contradiction detection. |
| **Passive Chrome Extension** | `chrome-extension/` (`manifest.json` v1.2.0, `parser.js`, `content.js`, `popup.*`, `simulator-bridge.js`) | Strictly passive MV3 (`activeTab` + `storage` only, zero background crawler). Auto-Record (Play/Pause), SPA Page 2+ stale `__NEXT_DATA__` detection, atomic per-item parallel-tab keys (`yad2_item:*`), commercial/Yad1 ad filter, `squareMeterBuild` priority, 0-click live sync & two-way Clear to `file://` simulator. |
| **Docs & Tests** | `tests/run-tests.js` (84 KB, 49 tests), `docs/architecture-and-roadmap.md`, `docs/over-api-reference.md`, `docs/testing-strategy.md`, `docs/yad2-filter-reference.md` | Automated unit + DOM integrity + Zero-Emoji Guard + 84,697-row `8600.csv` benchmark + Phase 5F real-world Ramat Gan audit regressions. |

---

## 2. Architectural Debt & Pain Points Exposed by Real-World Usage

1. **Zero Structured Observability / Debug Mode (Primary Trigger for Redesign):**
   - Silent `catch (e) {}` blocks exist across `over-api.js`, `deal-ranker.js`, `deal-ranker-ui.js`, `market-ui.js`, `simulator-bridge.js`, and `content.js`.
   - When real failures occurred (e.g., `over.org.il` GIS rate-limiting during the 180-ad Ramat Gan sweep, or the `file://` bridge handshake race), nothing surfaced in-app — we had to diagnose them with external Python scripts.
   - No per-run telemetry scorecard, no latency/cache hit-rate tracking, no error counter badge, and no exportable debug bundle.
2. **Monolithic `real_estate_vs_stock_simulator-v2.html` (~2,490 lines):**
   - Financial simulation math (`runSimulation`, `solveAnnualIRR`, `calcIsraeliPurchaseTax`), application state management, Chart.js rendering, and Workspace 1/2/3 DOM markup are tightly coupled inside a single HTML file.
   - Extracting the core financial engine (`js/sim-engine.js`) and state store (`js/app-store.js`) into pure UMD modules would make the whole app cleaner, faster to test, and easier to instrument with logging.
3. **Cross-Module State Fragmentation:**
   - State is split across 3 separate `localStorage` keys (`re_vs_stock_simulator_v2_state`, `re_sim_deal_ranker_store_v1`, `over_api_cache_*`) plus `chrome.storage.local` (`yad2_item:*`, `re_sim_yad2_search_meta_v1`, `re_sim_yad2_captured_searches_v1`) with ad-hoc `window.SimulatorBridge` and `window.postMessage` wiring.
   - Needs a clean, typed/documented event contract and unified diagnostic inspection.
4. **Silent Partial Failures in Batch Pipelines (180+ Ads):**
   - `enrichListingsWithGovData` has no retry/backoff on HTTP 429/5xx, no persistent cross-session address/parcel dossier cache for already-verified buildings, and no partial-failure resume UI.
5. **Untracked / Scratch Files Still in Root:**
   - `plan-viewer.html` (modified) and `ui-mocks.html` (untracked) are scratch artifacts from earlier iterations.
6. **Planned Next Functional Feature (Phase 6 — Parked Until After Redesign):**
   - **GIS-First PB Complex Explorer (via `over.org.il`):** Pull all approved/declared Urban Renewal complexes for a city, rank by unit multiplier & spread, and derive targeted street lists before opening Yad2.

---

## 3. Target Engineering Standards for the Redesign

Every redesign decision MUST preserve the non-negotiable constraints in `AGENTS.md`:
- **Zero-server (`file://`) execution:** Double-click `real_estate_vs_stock_simulator-v2.html` in Chrome/Safari with zero build step (UMD `js/*.js` loaded via `<script>` tags).
- **Pure logic first, automated tests before UI:** All tests runnable via macOS `jsc tests/run-tests.js` (and Python stdlib for CLI scripts).
- **Quant Terminal RTL Hebrew UI:** Matte graphite (`#0d0e12` / `#13151c`, `1px #22252f`), `tabular-nums`, **zero emojis** (enforced by test).
- **Strictly passive Chrome extension:** Zero headless scraping, zero CAPTCHA/anti-bot evasion, minimal permissions (`activeTab`, `storage`).
- **Communication rules (`~/.gemini/GEMINI.md`):** Concise **English** in CLI text; use **`explainer`** skill for interactive Hebrew architecture plans & surveys; use **`hebrew-summary`** skill (iTerm2 built-in browser pane) for lightweight Hebrew recaps.

### Core Redesign Pillars to Plan & Implement in Phases
1. **Standardized Observability Layer (`js/app-logger.js`):**
   - Structured JSON log schema (`{ ts, level, module, event, runId, durationMs, meta }`).
   - 500-event ring buffer (memory + `sessionStorage` persistence across reloads) + global `window.onerror` / `unhandledrejection` capture.
   - `Normal` vs `Debug Mode` (`localStorage` toggle + `?debug=1` URL flag) with console mirroring.
   - Per-run **Pipeline Scorecard** (`total`, `verified`, `unverified`, `apiErrors`, `cacheHitRate`, `gisCallMs`, `gisInside`, `benchmarksLoaded`, `outliers`, `duplicates`, `elapsedMs`).
   - Extension log forwarding from `chrome-extension/content.js` & `simulator-bridge.js` over `RE_SIM_EXTENSION_SYNC`.
   - Collapsible **Quant Terminal Debug Drawer** (level/module filters, error-count badge, 1-click **Export Debug Bundle `.json`**).
2. **Modular Decoupling & Clean Architecture:**
   - Extract core financial math (`js/sim-engine.js`) and unified state/event bus (`js/app-store.js`) out of `real_estate_vs_stock_simulator-v2.html`.
   - Replace every silent `catch (e) {}` with explicit `AppLogger.warn/error` calls.
   - Add resilient retry/backoff (429/5xx) & persistent parcel verification cache in `js/over-api.js` / `js/deal-ranker.js`.
3. **Unified Contract Between Extension ↔ Simulator:**
   - Versioned message protocol (`RE_SIM_PROTOCOL_V2`) with explicit handshake ACK, sync health telemetry, and extension log streaming.
4. **Phased Verification & Clean Git Commits:**
   - Present the full redesign architecture & phased plan first using the **`explainer`** skill (with visual architecture diagram + ranked expert survey) before writing code.
   - Execute phase-by-phase with 100% passing `jsc tests/run-tests.js` and one clean commit per phase.
