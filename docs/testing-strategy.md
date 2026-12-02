# Testing & Verification Strategy

Zero broken releases policy: all engines, client workspaces, server endpoints, static guards, Playwright collector, macOS launcher, and browser E2E flows are continuously verified before every commit.

## Command Suite
```bash
npm test            # Run all Vitest unit, JSDOM workspace, static guard, collector, and HTTP/SQLite tests
npm run typecheck   # TypeScript checkJs verification (tsc --noEmit) across src/, scripts/, & tests/
npm run build       # Build Vite production dist/ bundle
npm run build:app   # Generate & validate ~/Applications/RE-Equity-Simulator.app (plutil & zsh -n)
npm run test:e2e    # Headless Google Chrome CDP E2E suite against ephemeral production server
npm run diagnose    # CLI environment, SQLite DB, build artifact, and server health check
```

## Automated Test Coverage (`tests/`)
- **Pure Financial & Statistical Engines (`sim-engine.test.js`, `market-engine.test.js`, `spatial-valuation.test.js`):** 25-year IRR/CAGR math, Israeli purchase tax brackets, split-deal `portion` merging, IQR outlier bounds, Standard-21 PB uplift percentiles, Point-in-Polygon, `summarizeUrbanRenewalComplexes`, full Ramat Gan (`8600.csv`) dataset benchmark, adaptive spatial ring + PB hope-value de-contamination + historical `lambda_loc` Empirical Bayes + per-listing explainability.
- **OverAPI & Resilience (`over-api.test.js`):** Cache HIT/MISS behavior, pagination limits, HTTP 429 (`Retry-After`) & 5xx exponential backoff, offline fallback, `getUrbanRenewalTabularRows` whitespace sanitization, `getCadastralParcelsInBbox`, `getParcelsAroundPoint`.
- **Yad2 Parser, Playwright Collector, LLM Normalizer & Deal Ranker (`yad2-parser.test.js`, `yad2-collector.test.js`, `llm-ad-parser.test.js`, `deal-ranker.test.js`):** Next.js/network JSON/DOM extraction parity, `classifyYad2PageAnomaly`, `hasReachedPriceThreshold`, Pass 1 sequential walk + threshold auto-stop + selective Pass 2 (new or price-changed ads below threshold only), 8–20s pacing, safety caps, headless-to-visible human-in-the-loop pause/confirm without auto-retries, `computeDescriptionHash`, negation-safe Hebrew red-flag detection, unified GIS contradictions, 4-tier conservative ranking, executive verdict synthesis.
- **Server, SQLite & Agy Pool (`server-n1.test.js`, `server-db.test.js`, `agy-pool.test.js`):** `node:sqlite` WAL migrations & CRUD, `/api/bootstrap`, `/api/state`, `/api/yad2/*` collector API & SSE, `/api/over/*` cache & path traversal validation, SSE verify streaming, `agy-pool.js` 4-worker execution, `gemini-4-hydrogen-low` default & `--effort low` model fallback, `--dry-run`, sandbox cwd, cancellation, `EADDRINUSE` smart detection & handle cleanup.
- **Modular Workspaces, Routing & Observability (`router.test.js`, `client-workspaces.test.js`, `complex-and-app.test.js`, `app-logger.test.js`, `app-store.test.js`):** JSDOM end-to-end verification across all 4 workspaces, HTML5 Back/Forward history & deep-link routing, hydration barrier, collector saved searches / settings / human-gate flow, Debug Drawer server log merge & Debug Bundle export.
- **Static Quality Guards (`static-guards.test.js`):** Enforces zero inline `on*=` attributes, zero empty `catch {}` blocks, zero emojis across `index.html` & `src/`, matching DOM IDs between `src/client/**/*.js` and `index.html`, complete `data-action` dispatch handling in `src/client/main.js`, complete removal of `chrome-extension/`, `RE_SIM_PROTOCOL_V2`, and removed LLM Option B/C paths, and evasion-free persistent Chrome profile guards on `src/server/yad2-collector.js`.
- **Real Browser CDP E2E (`scripts/e2e-chromium.js`):** Launches real headless Google Chrome via CDP over WebSocket against an ephemeral Node server (mocked deterministic collector, OverAPI upstream & `dryRun` `agy`) verifying zero console/runtime errors, all 4 tabs, Chart.js `<canvas>`, Stage 2 `#dr-btn-collect-yad2` Collector SSE + Auto-Verify, `agy` SSE flow, WS4 parcel reveal -> Tab 2 jump + HTML5 Back/Forward history, and Debug Drawer server log merge.
