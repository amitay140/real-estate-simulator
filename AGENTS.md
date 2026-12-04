# Real Estate vs. Stock Simulator — AGENTS.md

## App Essence
A local Node.js 24 LTS + Vite ESM Israeli real-estate investment simulator (`http://127.0.0.1:8787/`) that compares leveraged apartment purchases (**Yad 2 with Pinui-Binui** or **Kablan 10/90**) against the stock market, enriched with real Israeli Tax Authority deals & Urban Renewal GIS data from `over.org.il` (plus offline CSV upload, SQLite WAL persistence, and an in-app Playwright Yad2 collector).

## Architecture & File Map
- `package.json` / `tsconfig.json` — Node.js 24 LTS (`"type": "module"`, installed via `fnm`), Vite 6, Vitest 3, TypeScript `checkJs` (`npm run typecheck`), Tailwind CSS `^3.4`, Chart.js `^4.4`, and `playwright-core`.
- `src/core/` — 100% pure ES modules shared across Node server, Vite browser client, Vitest, and CLI:
  - `src/core/app-logger.js` — Observability spine: structured JSON log events, 500-event ring buffer, `?debug=1` mode, global error capture, per-run Pipeline Scorecard, collector health telemetry, secret redaction & Debug Bundle builder.
  - `src/core/sim-engine.js` — Pure 25-year financial engine (`DEFAULT_STATE`, `PRESETS`, `calcIsraeliPurchaseTax`, `solveAnnualIRR`, `runSimulation`, zero DOM/network deps).
  - `src/core/app-store.js` — Unified state store, workspace registry (Phase 6 seam), typed pub/sub event bus (`state:saved`, `state:loaded`, `state:reset`, `preset:loaded`).
  - `src/core/router.js` — Pure HTML5 SPA URL router (`parseRoute`, `serializeRoute`, `formatDocumentTitle`, `createNavigationController`) with `pushState`/`replaceState`/`popstate`, manual scroll restoration, and deep-link hydration.
  - `src/core/market-engine.js` — Pure 4-layer data-cleaning, split-deal `portion` merge, IQR outlier filter, same-year Standard-21 PB uplift (`P25/P50/P75`), Point-in-Polygon, `summarizeUrbanRenewalComplexes` (Phase 6 seam), `buildParcelSummary`.
  - `src/core/over-api.js` — `over.org.il` public REST client (also wired to `/api/over` shared proxy in browser), in-memory + pluggable cache adapter, HTTP 429/5xx exponential backoff + `Retry-After`, telemetry logging.
  - `src/core/yad2-parser.js` — Canonical read-only Yad2 Pass 1/Pass 2 extractor (`__NEXT_DATA__`, network JSON payloads, DOM fallback), `classifyYad2PageAnomaly` gate classifier, search URL parameter builder, break-even search ceiling, and `hasReachedPriceThreshold`.
  - `src/core/llm-ad-parser.js` — Single source of truth for per-ad extraction prompts (`buildSingleAdPrompt`), `computeDescriptionHash`, result normalization, GIS credibility evaluation, and `agy` CLI JSON output extraction.
  - `src/core/spatial-valuation.js` — Pure adaptive spatial-temporal valuation (`indexPointParcels`, `buildParcelTaintIndex`, `computeAdaptiveRingBenchmark`, `estimateMicroLocationAlpha`, `computeListingSpatialValuation`, `resolveSpatialBenchmarkForRadius`) + per-listing step-by-step explainability (`buildListingExplanation`, `renderStandaloneExplainHtml`).
  - `src/core/deal-ranker.js` — Yad2 address parser, snapshot merger, pluggable Parcel/GIS cache adapters, canonical `cityBbox` support, per-neighborhood & spatial-decontaminated benchmarks, and 4-tier conservative ranker.
  - `src/core/guide-content.js` — Pure Pinui-Binui domain guide data, 7-stage statutory state machine & risk model, 4-gate due-diligence checklist, worked Hope-Value scenarios, searchable glossary, and live parameter snapshot builder for `/guide`.
- `src/client/` (Phases N1–N5) — Slim `index.html` (`data-re-simulator="v2"`, zero inline JS, zero `on*=""`), delegated `data-action` workspace controllers (`simulator-ui`, `market-ui`, `deal-ranker-ui`, `complex-explorer-ui`, `guide-ui`, `debug-ui`), `system-updater.js` (commit-driven Hot Restart banner), and `api-client.js`.
- `src/server/` — Single-port `127.0.0.1:8787` Node HTTP server (`node:sqlite` WAL `data/simulator.db` source of truth, `/api/over/*` proxy, `/api/yad2/*` Playwright collector + SSE, `/api/system/restart` graceful respawn, `git-version.js` cached commit detection, server enrichment + SSE streaming, rotating `data/logs/app.jsonl`, and 4-worker `agy` parallel pool).
- `src/server/yad2-collector.js` — `playwright-core` (`channel: 'chrome'`, `headless: true` default with automatic `headless: false` visible fallback on human gate, persistent profile `data/yad2-chrome-profile/`) manual-trigger collector walking saved searches sequentially in one tab (Pass 1, stopping automatically at the threshold price) and opening only new or price-changed ads below threshold (Pass 2), with 8–20s pacing, 30/60 safety caps, and human-in-the-loop pause/revalidation.
- `scripts/` — Process supervisor (`start-supervised.js`), macOS `.app` builder (`build-macos-app.js`), diagnostics CLI (`diagnose.js`), and Chromium CDP E2E (`e2e-chromium.js`).
- `tests/` — Vitest test suite (`npm test`, including `yad2-parser.test.js` & `yad2-collector.test.js`) + golden edge-case fixtures (`tests/fixtures/rg-edge-cases.json`) + static DOM/zero-emoji/zero-silent-catch/collector-hygiene guards.
- `docs/` — Architecture, API reference, testing strategy, Yad2 filter reference, redesign handoff, Phase 0 financial review (`docs/review.md`), and local app master plan (`docs/local-app-automation-plan.md`).

## Non-Negotiable Domain Rules
1. **Israeli Mortgage & Equity Rules:** Max mortgage is 75% (default equity = **25%**, adjustable 25%–100%). Changing property price or equity % auto-syncs the primary equity source; capital sources drawer supports gap detection and reverse-calculating property price from entered equity.
2. **Financial Defaults:** Equity `costRate` = **0%**, Stock capital gains tax = **25%**, Horizon min = **2 years** (year 1 dropped as tax-equivalent to year 2).
3. **Heatmap Semantics:** In Yad 2 mode, each Pinui-Binui column evaluates CAGR/net worth at **that PB year** (exit right after PB completes), not a fixed 10-year horizon. "No PB" uses the global horizon slider.
4. **Dirty Gov Data Rules (Market Engine):**
   - Never average raw rows blindly: **always use medians** and keep only residential apartments (`דירה בבית קומות`, optional `ד. מגורים`). Preserve `קומבינציה` separately as a renewal signal.
   - **Split-deal merging:** Merge rows sharing `(gush, chelka, sub_chelka)` within `<= 7` days whose `portion` sums to `1.00 ± 0.02`. Exclude lone partial sales (`portion < 0.95`) by default.
   - **Safe `year_built = 0` fill:** Only infer from parcel history if the parcel has NOT undergone renewal (no mixed `<=1980` and `>=2015` years).
   - **Transparency:** Always report raw count vs. cleaned count and breakdown of filtered rows.
5. **Human-in-the-Loop Collector Boundary:** Google Chrome via persistent profile (`headless: true` default, launching visible `headless: false` automatically on gate/challenge) launched only via manual UI trigger (never cron or background runs); stops Pass 1 automatically at threshold price; halts, brings visible window to front, notifies user, and waits for manual fix + confirmation on 403/429, CAPTCHA/challenge, login wall, or empty/missing structure (zero automatic retries); zero seller phone numbers or contact-reveal clicks; zero proxies, stealth plugins, or UA/fingerprint spoofing.

## Engineering & Workflow Rules
- **Runtime & Toolchain:** Use Node.js 24 LTS (via `fnm`, `.node-version` = `24`) and built-in `node:sqlite` (WAL mode, zero native addons). Always pin Tailwind v3 (`^3.4`).
- **Pure logic first, UI second:** Never bury complex financial or statistical math inside DOM handlers. Write pure functions in `src/core/*` + Vitest tests before wiring UI.
- **Zero silent catches, zero inline `on*=`, zero emojis:** Every error path logs structured telemetry via `AppLogger` / server JSONL logger. All UI & core files remain strictly zero-emoji Quant Terminal style, with zero `onclick=`/`oninput=`/`onchange=` attributes.
- **Hebrew UX & CLI rules:** All user-facing UI text is RTL Hebrew (`dir="rtl"`). Keep CLI text concise in English; use `explainer` skill for interactive Hebrew plans/reviews and `hebrew-summary` skill for lightweight Hebrew recaps.
- **Verification & Git:** Always run `npm test && npm run typecheck && npm run build` before every commit, making a clean Git commit for every completed feature or task so running server instances detect updates via Git `HEAD` automatically.
