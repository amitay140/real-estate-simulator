# Local App & Full-Automation Master Plan (Approved Node.js 24 LTS Architecture)

**Date:** 2026-11-28  
**Repo:** `/Users/amitayshaer/develop/real-estate-simulator`  
**Runtime:** **Node.js 24 LTS** (installed cleanly via Homebrew `fnm`, `.node-version` = `24`, built-in `node:sqlite` WAL) + **Vite 6** + **Vitest 3** + **TypeScript `checkJs`** + **Tailwind CSS `^3.4`** + **esbuild** + `/opt/homebrew/bin/agy` (`v1.5.14`).

---

## 1. Approved Architecture & User Decisions (Round 2)

After removing legacy backward-compatibility constraints (`file://`, `localStorage`, `jsc`, UMD wrappers) and preserving **100% of the domain business logic** (25-year financial math, Yad2 passive capture, Tax Authority/GIS correlation), the system unifies onto a single-language **Node.js 24 LTS ESM** stack:

1. **Pure ESM Core (`src/core/*`):** Single source of truth shared across the Node server, Vite browser app, Vitest test suite, and CLI scripts.
2. **SQLite WAL Source of Truth (`data/simulator.db` via `node:sqlite`):** Replaces fragmented `localStorage` quotas with durable atomic transactions (`app_state`, `listings`, `parcel_cache` unlimited 30d, `gis_cache` 24h per canonical city, `over_http_cache`, `pipeline_runs`), plus shared `GET /api/over/*` server proxy across tabs 2–4.
3. **Single-Port Server (`http://127.0.0.1:8787/`):** `node:http` serving Vite middleware in `--dev`, `dist/` (with automatic `mtime` freshness rebuild) in `start`, SSE progress streaming, and unified rotating JSONL telemetry (`data/logs/app.jsonl` + `npm run diagnose`).
4. **Controlled 4-Worker Parallel `agy` Pool (`src/server/agy-pool.js`):** Per-listing isolated `agy` calls (`gemini-4-hydrogen-low` default) with macOS kernel VM pressure / load monitoring, empty sandbox `cwd`, per-slot `--log-file`, `descriptionHash` skipping, live SSE row streaming, and `kill(-pid)` cancellation.
5. **In-App Playwright Yad2 Collector (`src/server/yad2-collector.js`):** Manual-trigger persistent-profile Chrome collector (`headless: true` default with automatic visible fallback on CAPTCHA/403 human gate, automatic stop at threshold price, 8–20s pacing, zero stealth/evasion).

---

## 2. Target Directory Structure

```text
real-estate-simulator/
├── index.html                           # Slim Quant Terminal RTL shell (zero inline JS/on*)
├── package.json                         # Node 24 LTS ESM, Vite, Vitest, checkJs, Tailwind ^3.4
├── tsconfig.json                        # allowJs: true, checkJs: true, noEmit: true
├── src/
│   ├── core/                            # 100% pure ESM business logic (Node + Browser + Vitest)
│   │   ├── app-logger.js
│   │   ├── sim-engine.js
│   │   ├── app-store.js
│   │   ├── market-engine.js
│   │   ├── over-api.js
│   │   ├── yad2-parser.js
│   │   ├── llm-ad-parser.js
│   │   └── deal-ranker.js
│   ├── client/                          # Vite ESM frontend + delegated data-action handlers
│   │   ├── main.js
│   │   ├── api-client.js
│   │   ├── styles/main.css
│   │   └── workspaces/
│   │       ├── simulator-ui.js
│   │       ├── market-ui.js
│   │       ├── deal-ranker-ui.js
│   │       ├── complex-explorer-ui.js   # Phase N5 (Tab 4)
│   │       └── debug-ui.js
│   └── server/                          # Local 127.0.0.1:8787 Node 24 HTTP + SQLite + Pool
│       ├── index.js
│       ├── db.js
│       ├── enrich-service.js
│       ├── agy-pool.js                  # Phase N3
│       ├── yad2-collector.js            # Playwright Chrome Pass 1/2 collector
│       └── logger.js
├── scripts/
│   ├── build-macos-app.js
│   ├── e2e-chromium.js
│   └── diagnose.js                      # Unified log/DB diagnostic summary
└── tests/                               # Vitest + JSDOM + HTTP/SQLite + static guards
```

---

## 3. Approved 6-Phase Roadmap (`N0`–`N5`)

| Phase | Scope | Verification |
| :--- | :--- | :--- |
| **N0** | Install `fnm` + Node 24 LTS; init `package.json` & `tsconfig.json` (`checkJs`); port 100% pure domain logic to `src/core/*`; add `scripts/build-ext.js` (`esbuild` IIFE); port all 61 golden tests to Vitest `tests/*.test.js`; update docs. | `npm run build:ext && npm test && npm run typecheck` |
| **N1** | Split `real_estate_vs_stock_simulator-v2.html` into slim `index.html` + `src/client/*` (delegated `data-action`, zero inline `on*`); Tailwind `^3.4` + Chart.js; remove legacy HTML/UMD/jsc runner; add `src/server/index.js` + `logger.js` + `scripts/diagnose.js`. | `npm test && npm run typecheck && npm run build` + static guards |
| **N2** | Implement `src/server/db.js` (`node:sqlite` WAL, 6 tables, `BEGIN IMMEDIATE` non-clobbering upserts/gov merges); `/api/bootstrap`, `/api/state`, `/api/listings/*`, `/api/over/*` proxy, `/api/listings/verify` + SSE; `src/client/api-client.js` + hydration barrier + 250ms debounce + `pagehide` keepalive. | `npm test && npm run typecheck && npm run build` + SQLite restart/concurrency tests |
| **N3** | Auto-Verify (2s debounce + delta); 4-worker `src/server/agy-pool.js` (`gemini-4-hydrogen-low` default, empty `cwd`, per-slot `--log-file`, SSE, `kill(-pid)`). | Pool unit tests + live `agy` smoke test |
| **N4** | Unify GIS contradictions (`approved \| permit_soon \| deposited`) in `deal-ranker.js`; auto-demote `דייר מוגן / דמי מפתח / בעלות חלקית` red flags to `rankTier = 2` (`Grade C`); add live `Top-3 Executive Verdict` card in Workspace 3. | Vitest underwriting & verdict tests |
| **N5** | Extend `over-api.js` to `7224f67f` & `append_shape_ff3176b1`; Workspace 4 GIS-First PB Complex Explorer (4 execution stages, polygon-to-parcel/ad correlation, national `?multiCity=` Yad2 links); optional `RE-Equity-Simulator.app` launcher. | Vitest GIS/complex tests + live Ramat Gan sweep |
