# Architecture & Roadmap - RE / EQUITY Node.js 24 App

## Overview
`real-estate-simulator` is a local-only single-port (`http://127.0.0.1:8787/`) Node.js 24 LTS investment simulator and Israeli urban-renewal deal analyzer. It preserves 100% of the domain math and statistical cleaning pipeline while running on a modular ESM architecture with SQLite WAL persistence, Vite frontend bundling, and an optional parallel `agy` CLI analysis pool.

## Runtime Stack
- **Runtime:** Node.js 24 LTS (`fnm`, `.node-version = 24`), `"type": "module"`, TypeScript `checkJs` (`npm run typecheck`).
- **Backend (`src/server/`):**
  - `src/server/index.js` — Single-port HTTP server on `127.0.0.1:8787` (plus `--dev` Vite middleware mode). Performs lightweight loopback `Host`/`Origin` validation and detects an already-running simulator instance on `EADDRINUSE` via `/api/health`.
  - `src/server/db.js` — Built-in `node:sqlite` WAL database (`data/simulator.db`, zero native C++ addons) storing simulator state, ranker metadata, listings, OverAPI cache, LLM ad analysis cache (`descriptionHash`), and pipeline telemetry runs.
  - `src/server/enrich-service.js` — Server-side listing verification against `/nadlan/*` and `over.org.il` GIS layers with SSE progress streaming (`/api/listings/verify`, `/api/jobs/:id/stream`).
  - `src/server/agy-pool.js` — Parallel 4-worker `agy` CLI pool (`gemini-3.8-flash-low` default) with macOS VM memory-pressure check, isolated empty `data/agy-sandbox` working directory, per-slot `--log-file`, `descriptionHash` deduplication, SSE streaming (`/api/analyze-agy`), and cancellation.
  - `src/server/logger.js` — Rotating JSONL telemetry (`data/logs/app.jsonl`) with secret redaction and `/api/logs` query/ingest endpoints.
- **Core Pure Modules (`src/core/`):**
  - Shared cleanly across Node server, Vite client, Vitest, CLI (`scripts/`), and Chrome extension build:
  - `sim-engine.js`, `market-engine.js`, `over-api.js`, `yad2-parser.js`, `llm-ad-parser.js`, `deal-ranker.js`, `app-store.js`, `app-logger.js`.
- **Frontend (`index.html` + `src/client/`):**
  - Vite 6 + Tailwind CSS (`^3.4`) + Chart.js (`^4.4`). Zero inline `<script>` or `on*=` attributes (`data-action` delegated router in `src/client/main.js`).
  - **Workspace 1 (`simulator-ui.js`):** 25-year Yad 2 (Pinui-Binui) & Kablan 10/90 vs. Stock Market simulator, sensitivity heatmap, amortization/equity charts, capital sources drawer.
  - **Workspace 2 (`market-ui.js`):** Tax Authority deal cleaner, split-deal merge, Standard-21 Pinui-Binui uplift histograms, GIS parcel inspector.
  - **Workspace 3 (`deal-ranker-ui.js`):** Strictly passive Chrome extension sync (`v1.4.0`), debounced 2s Auto-Verify, negation-safe red-flag demotion, Unified GIS contradictions, Executive Verdict (`Silent GIS Alpha`), manual 4-worker `agy` Deep AI extraction.
  - **Workspace 4 (`complex-explorer-ui.js`):** City-wide 4-stage Urban Renewal Complex Explorer (`CITY_CATALOG`), cadastral parcel/address reveal, cross-matching against Workspace 3 listings, 1-click jump to Workspace 2 Inspector.
  - **Observability Drawer (`debug-ui.js`):** Merged client + `/api/logs` server telemetry, Pipeline Scorecard, extension sync health, and Debug Bundle JSON export (including all 4 workspace snapshots).
- **Packaging (`scripts/build-macos-app.js`):** Generates `~/Applications/RE-Equity-Simulator.app` (`LSUIElement` silent background server launcher + macOS `osascript` fallback Chrome window check).

## Completed Implementation Phases
- **Phase N0:** Node 24 LTS + ESM scaffold, `src/core/*` extraction, Vitest test suite migration, `esbuild` extension IIFE build.
- **Phase N1:** Modular `index.html` + `src/client/workspaces/*`, Tailwind v3, delegated action router, HTTP server & static DOM/no-emoji/no-silent-catch guards.
- **Phase N2:** `node:sqlite` WAL `db.js`, `/api/*` state & proxy endpoints, hydration barrier, server enrichment + SSE.
- **Phase N3:** Chrome Extension `v1.4.0` (`127.0.0.1` / `localhost` portless matching), 2s Auto-Verify, 4-worker `agy-pool.js`, Node CLI `scripts/analyze-ads-cli.js`.
- **Phase N4:** Unified GIS contradictions, severe red-flag demotion, Top-3 Executive Verdict (`#dr-verdict-card`).
- **Phase N5:** Workspace 4 Complex Explorer, `/api/over/append/*` proxy, `EADDRINUSE` smart launcher, `~/Applications/RE-Equity-Simulator.app`.
- **Phase N6:** Post-audit handle-leak fix, scoped tabular city filtering, server log drawer merge + WS4 debug bundle snapshot, real Headless Google Chrome CDP E2E runner (`npm run test:e2e`), and docs sync.
