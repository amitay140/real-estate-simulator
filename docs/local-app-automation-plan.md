# Local App & Full-Automation Master Plan (Orchestrator Review Handoff)

**Date:** 2026-11-28  
**Repo:** `/Users/amitayshaer/develop/real-estate-simulator`  
**Git HEAD before this plan:** `b6fecb2` (`main`) — **61 / 61 tests passing** via:
```bash
/System/Library/Frameworks/JavaScriptCore.framework/Versions/A/Helpers/jsc tests/run-tests.js
```
*(Runtime note: `node` is NOT installed on this Mac; always use macOS `jsc`, `/opt/homebrew/bin/python3`, and `/opt/homebrew/bin/agy` v1.5.14.)*

---

## 1. Problem Statement & User Decisions

Real-world Ramat Gan testing (172 captured ads → 10 Pass-2 listings analyzed via `agy 1.5.14`) proved the financial, GIS, and LLM underwriting pipeline works end-to-end — surfacing genuine **Silent GIS Alpha** (e.g., Uziel 43: inside a declared PB polygon with zero PB hype in the ad) and catching duplicates & unregistered roof flags.

However, the current `file://` architecture still forces unnecessary manual friction:
- Export `shortlist-for-llm.json` → open terminal → run `scripts/analyze_ads_agy.py` → upload `shortlist-enriched.json` back into the browser.
- Manually clicking "Verify" after every extension sync.
- Chrome's fragile *"Allow access to file URLs"* toggle for `file://` bridge sync.
- Reading raw table rows instead of seeing an in-app **Top-3 Executive Verdict** card.
- Sweeping 5+ generic Yad2 pages before knowing which buildings sit inside GIS Urban Renewal polygons.

### Approved User Direction (from interactive survey)
1. **Architecture:** Upgrade to a **Full Local Web App** (`http://127.0.0.1:8787/`) packaged as a real macOS desktop app experience (while keeping pure UMD `js/*.js` testable under `jsc` and optional `file://` fallback intact).
2. **Automation Level:** **Auto-Verify** newly synced unverified listings automatically (2s debounce + 30d Parcel Cache) + **1-click in-app `נתח Top 10 עם agy`** (with optional Auto-LLM toggle) + live **Top-3 Executive Verdict Card**.
3. **App Packaging:** Design the macOS app startup, single-instance server lifecycle, and zero-terminal UX to production standards.
4. **Strict Non-Negotiable Boundary:** **Zero headless Yad2 scraping, zero CAPTCHA/anti-bot evasion.** Yad2 browsing stays strictly human-initiated and passive via the MV3 Chrome Extension (`activeTab` + `storage` only).

---

## 2. Current System Baseline (Verified)

| Layer | Current Modules | Status |
| :--- | :--- | :--- |
| **Observability** | `js/app-logger.js`, `js/debug-ui.js` | 500-event ring buffer, `sessionStorage`, Pipeline Scorecard, `Ctrl+Shift+D` drawer, secret-redacted `Export Debug Bundle (.json)`. |
| **Core Financial & State** | `js/sim-engine.js`, `js/app-store.js`, `real_estate_vs_stock_simulator-v2.html` | Pure 25-year Yad2 PB & Kablan 10/90 math, unified store + pub/sub bus, extensible workspace registry (`registerWorkspace`). |
| **Market, GIS & Ranker** | `js/market-engine.js`, `js/over-api.js`, `js/deal-ranker.js`, `js/deal-ranker-ui.js`, `js/llm-ad-parser.js` | 4-layer cleaning, Standard-21 same-year uplift, 429/5xx backoff + `Retry-After`, 30d/800-building LRU Parcel Cache, 1-shot city GIS, `summarizeUrbanRenewalComplexes` Phase 6 seam, 1-click Pass-2 batch opener. |
| **Passive Chrome Extension** | `chrome-extension/` (`v1.3.3`) | MV3 passive collector (`activeTab` + `storage`), `RE_SIM_PROTOCOL_V2` ACK handshake, atomic `yad2_item:*` & `yad2_page:*` keys, extension log forwarding, context-invalidation guard. |
| **Headless LLM CLI** | `scripts/analyze_ads_agy.py`, `scripts/ad_schema.json` | Verified live on `agy 1.5.14` (`10/10` structured JSON extraction, zero API key). |

---

## 3. Target Local App Architecture

```text
+-----------------------------------------------------------------------------+
|  macOS Desktop Entrypoint: RE-Equity-Simulator.app (zero-deps native wrap)  |
|   1. Checks http://127.0.0.1:8787/api/health (single-instance PID lock)     |
|   2. Starts scripts/app_server.py in background if not running              |
|   3. Launches Chrome (standard tab or --app=http://127.0.0.1:8787/)         |
+------------------------------------+----------------------------------------+
                                     |
         +---------------------------v---------------------------+
         |  Chrome Browser (Full MV3 Extension Support!)         |
         |  - App UI: http://127.0.0.1:8787/ (WS1, WS2, WS3, WS4)|
         |  - Passive Ext v1.4.0 bridges localhost:8787 directly |
         |    (NO "Allow access to file URLs" needed!)           |
         +---------+------------------------------+--------------+
                   | REST (127.0.0.1 only)        | Open CORS (or local cache)
                   v                              v
+--------------------------------------+   +----------------------------------+
| scripts/app_server.py (Python stdlib)|   | over.org.il Public Gov Data API  |
| - Static files (HTML/JS)             |   | - Tax Authority Deals & Parcels  |
| - GET  /api/health                   |   | - Declared Urban Renewal GIS     |
| - POST /api/analyze-agy (fixed argv) |   +----------------------------------+
| - GET/PUT /api/state (SQLite store)  |
| - GET/POST /api/cache/parcels        |
| - GET/POST /api/debug-bundles        |
+------------------+-------------------+
                   | subprocess (fixed argv, strict JSON schema, timeout)
                   v
       /opt/homebrew/bin/agy --output-format json --json-schema ... --print
```

### Why Chrome + Native `.app` Wrapper (Instead of Electron / Tauri WebView)?
- **Critical Constraint:** Standalone WebViews (Tauri/WKWebView, PyWebView, Electron) **cannot load or share sessions/storage with Chrome MV3 extensions** (`chrome.storage.local` + Yad2 browsing session).
- Launching a lightweight native macOS `.app` bundle (built with a tiny shell/Swift launcher + custom icon, zero Electron/npm bloat) that boots the local `127.0.0.1:8787` Python daemon and opens Chrome cleanly gives:
  1. **Real macOS App UX:** Lives in Dock / Spotlight / `/Applications`, double-click to launch, zero terminal windows.
  2. **Seamless Passive Extension Sync:** Because the UI runs in Chrome on `http://127.0.0.1:8787/`, `simulator-bridge.js` connects automatically **without** needing *"Allow access to file URLs"*.
  3. **Tiny Footprint:** Python 3 stdlib + SQLite (~15 MB RAM, 0 external packages, instant startup < 200ms).

---

## 4. Core Components to Design & Review

### Component 1: Local App Server (`scripts/app_server.py`) & Durability (`data/simulator.db`)
- **Bind & Security:**
  - Strictly `127.0.0.1:8787` (never `0.0.0.0`).
  - Strict Origin/Host validation (`http://127.0.0.1:8787`, `http://localhost:8787`, plus `null` only if `file://` fallback is enabled) to block DNS rebinding / cross-site browser requests.
  - Per-session random bearer token injected into served HTML (or `/api/session` bootstrap) for mutating endpoints (`POST /api/analyze-agy`, `PUT /api/state`) — **orchestrator to review exact CSRF defense**.
  - `POST /api/analyze-agy` executes **only** a hardcoded argv array calling `analyze_ads_agy` logic with `ad_schema.json` (zero `shell=True`, max 15 listings/request, single-flight concurrency lock + job status polling or streaming progress so UI never hangs).
- **SQLite Persistence (`data/simulator.db`, stdlib `sqlite3`):**
  - Replaces fragile browser `localStorage` quotas with durable local tables: `app_state`, `listings_snapshots`, `parcel_cache` (30d TTL, unlimited capacity), `gis_city_cache` (24h TTL), `llm_analyses`, `debug_runs`.
  - One-time automatic migration of existing `localStorage` state + `re_sim_deal_ranker_store_v1` + `re_sim_parcel_cache_v1` on first launch.
  - Server-side `over.org.il` cache/queue proxy (`GET /api/over/*`) optional so multiple tabs/refreshes share rate-limit backoff cleanly.

### Component 2: macOS App Packaging & Lifecycle (`RE-Equity-Simulator.app` / Optional Menu Bar)
- **Single-Instance Server Lifecycle:**
  - Lockfile + PID at `~/Library/Application Support/RE-Equity-Simulator/server.pid` (or repo `.local/server.pid`).
  - On app launch: probe `GET http://127.0.0.1:8787/api/health`. If healthy -> focus/open `http://127.0.0.1:8787/` in Chrome immediately. If not running -> start daemon detached with rotating log file (`server.log`), wait up to 3s for `/api/health`, then open Chrome.
  - **Lifecycle Option to Review:** Idle auto-shutdown after N minutes of no browser heartbeat vs. optional macOS LaunchAgent / lightweight menu-bar controller (`Open App`, `Server Status`, `Restart`, `Quit`).

### Component 3: Extension `v1.4.0` Localhost Bridge
- Add `"http://127.0.0.1:8787/*"` and `"http://localhost:8787/*"` to `chrome-extension/manifest.json` (`simulator-bridge.js` content script) while keeping `"file:///*"` for backward compatibility.
- Guard `simulator-bridge.js` to run on `real_estate_vs_stock_simulator` OR `location.hostname === '127.0.0.1' && location.port === '8787'`.
- Keep permissions strictly `["activeTab", "storage"]` (zero `host_permissions`, zero background crawler).

### Component 4: Workspace 3 Auto-Pipeline & Executive Verdict (`js/deal-ranker.js`, `js/deal-ranker-ui.js`, `js/llm-ad-parser.js`)
- **Auto-Verify on Sync:**
  - When `RE_SIM_EXTENSION_SYNC` adds new listings (or unverified listings exist), start a 2-second debounce timer (resetting as parallel tabs stream in) and automatically enrich **only** listings with `!gov || gov.status === 'pending'` (respecting 30d Parcel Cache, non-blocking progress indicator, toggleable `Auto-Verify` switch ON by default).
- **1-Click In-App `agy` Pass-2 Analysis:**
  - Auto-detect `/api/health` on load (`agy מקומי מחובר` green pill in Workspace 3).
  - Primary button: **`נתח Top 10 עם agy`** -> sends active listings with descriptions (skipping already-analyzed unchanged descriptions!) to `POST /api/analyze-agy` -> merges results directly into state, re-scores, updates table & Verdict Card — **zero JSON export, zero terminal, zero upload**.
  - Optional toggle: **`Auto-LLM`** (off by default to protect quota; when ON, auto-runs `agy` 4s after new Pass-2 descriptions arrive).
  - Fallback: when opened via `file://` without the local server, keeps Direct Gemini API + Export/Upload intact.
- **Live Top-3 Executive Verdict Card (`DealRanker.buildExecutiveVerdict`):**
  - Pure, `jsc`-tested function generating top 3–4 actionable opportunities with explicit badges:
    - **`Silent GIS Alpha`**: `gisStatus ∈ {approved, declared_in_progress}` AND `llm.pb_stage_claimed === 'none'` (unpriced renewal upside).
    - **Critical Red Flags & Contradictions**: `דייר מוגן`, unregistered roof, inflated Yad2 sqm vs Tax Authority parcel median, broker duplicates, GIS vs ad mismatch.
    - **Next Due-Diligence Action**: concise Hebrew checklist item per deal + 1-click **`טען לסימולטור`**.

### Component 5: Phase 6 — GIS-First Pinui-Binui Complex Explorer (Workspace 4)
- Uses the already-built seams: `MarketEngine.summarizeUrbanRenewalComplexes` (`js/market-engine.js`) and `AppStore.registerWorkspace('complexes')` (`js/app-store.js`).
- Pulls all Urban Renewal polygons for a chosen city from `over.org.il` (cached 24h in SQLite/localStorage), ranks by `approved` → `unitMultiplier` → `addedUnits`, resolves constituent streets/neighborhoods, and offers 1-click focused Yad2 search links so the user scans 1–2 high-conviction pages instead of 5–10 random pages.

---

## 5. Proposed Phased Implementation Roadmap (5 Clean Commits)

| Phase | Scope | Verification |
| :--- | :--- | :--- |
| **A1** | `scripts/app_server.py` (localhost static + `/api/health` + secured `/api/analyze-agy` reusing `analyze_ads_agy.py` + unit tests in Python `unittest`) | Python unit + HTTP contract tests + `jsc` 61/61 |
| **A2** | Extension `v1.4.0` localhost bridge + Workspace 3 **Auto-Verify** + **1-Click In-App `agy`** (with graceful `file://` fallback) | `jsc` unit tests + live browser test |
| **A3** | Pure `DealRanker.buildExecutiveVerdict` + live **Top-3 Executive Verdict Card** (Silent GIS Alpha, Red Flags, Duplicates) | `jsc` unit tests + DOM/Zero-Emoji guards |
| **A4** | Durable SQLite persistence (`data/simulator.db` + 1-time `localStorage` migration) + macOS **`RE-Equity-Simulator.app`** bundle & lifecycle scripts | Cold-start / restart / migration tests |
| **A5** | **Phase 6: GIS-First PB Complex Explorer** (Workspace 4 tab using `summarizeUrbanRenewalComplexes` + targeted Yad2 links) | `jsc` tests + live Ramat Gan GIS sweep |

---

## 6. Key Questions for the Orchestrator Review Session

1. **CSRF / Localhost Auth Hardening:** Should `app_server.py` inject a per-boot random CSRF token into served HTML (`window.__APP_TOKEN__`) and enforce `Origin` + `X-App-Token` on all `POST/PUT` endpoints?
2. **State Source of Truth:** Migrate fully to SQLite (`data/simulator.db`) with `localStorage` as offline fallback, or keep `localStorage` as primary and use SQLite only for caches + LLM results + backups?
3. **macOS App UX:** Standard Chrome tab (`open -a "Google Chrome" http://127.0.0.1:8787/`) vs. Chrome standalone app window (`--app=http://127.0.0.1:8787/`), and idle auto-exit vs. macOS Menu Bar / LaunchAgent?
4. **Long-Running `agy` UX:** Synchronous `POST /api/analyze-agy` (15–30s) vs. async job (`POST /api/analyze-agy` -> `jobId` + `GET /api/jobs/:id` polling / SSE) with per-listing progress and cancel support?
5. **Phase Sequencing:** Confirm `A1 → A2 → A3 → A4 → A5` vs. moving `A5` (Phase 6 GIS-First Explorer) ahead of `A4` (SQLite + `.app` packaging).
