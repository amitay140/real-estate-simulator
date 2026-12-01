# Testing & Verification Strategy

Zero broken releases policy: all engines, client workspaces, server endpoints, static guards, extension bundle, macOS launcher, and browser E2E flows are continuously verified before every commit.

## Command Suite
```bash
npm run build:ext   # Compile src/core/yad2-parser.js -> chrome-extension/parser.js (IIFE)
npm test            # Run all Vitest unit, JSDOM workspace, static guard, and HTTP/SQLite tests
npm run typecheck   # TypeScript checkJs verification (tsc --noEmit) across src/ & tests/
npm run build       # Build extension IIFE + Vite production dist/ bundle
npm run build:app   # Generate & validate ~/Applications/RE-Equity-Simulator.app (plutil & zsh -n)
npm run test:e2e    # Headless Google Chrome CDP E2E suite against ephemeral production server
npm run diagnose    # CLI environment, SQLite DB, build artifact, and Chrome extension health check
```

## Automated Test Coverage (`tests/`)
- **Pure Financial & Statistical Engines (`sim-engine.test.js`, `market-engine.test.js`):** 25-year IRR/CAGR math, Israeli purchase tax brackets, split-deal `portion` merging, IQR outlier bounds, Standard-21 PB uplift percentiles, Point-in-Polygon, `summarizeUrbanRenewalComplexes`, full Ramat Gan (`8600.csv`) dataset benchmark.
- **OverAPI & Resilience (`over-api.test.js`):** Cache HIT/MISS behavior, pagination limits, HTTP 429 (`Retry-After`) & 5xx exponential backoff, offline fallback, `getUrbanRenewalTabularRows` whitespace sanitization, `getCadastralParcelsInBbox`.
- **Yad2 Parser, LLM Normalizer & Deal Ranker (`yad2-parser-and-ext.test.js`, `llm-ad-parser.test.js`, `deal-ranker.test.js`):** Next.js/DOM extraction parity, `computeDescriptionHash`, negation-safe Hebrew red-flag detection, unified GIS contradictions, 4-tier conservative ranking, executive verdict synthesis.
- **Server, SQLite & Agy Pool (`server-n1.test.js`, `server-db.test.js`, `agy-pool.test.js`):** `node:sqlite` WAL migrations & CRUD, `/api/bootstrap`, `/api/state`, `/api/over/*` cache & path traversal validation, SSE verify streaming, `agy-pool.js` 4-worker execution, `--dry-run`, sandbox cwd, cancellation, `EADDRINUSE` smart detection & handle cleanup.
- **Modular Workspaces & Observability (`client-workspaces.test.js`, `complex-and-app.test.js`, `app-logger.test.js`, `app-store.test.js`):** JSDOM end-to-end verification across all 4 workspaces, hydration barrier, extension `RE_SIM_EXTENSION_SYNC`/`RE_SIM_SYNC_ACK`, Debug Drawer server log merge & Debug Bundle export.
- **Static Quality Guards (`static-guards.test.js`):** Enforces zero inline `on*=` attributes, zero empty `catch {}` blocks, zero emojis in `src/` & `chrome-extension/`, matching DOM IDs between `src/client/**/*.js` and `index.html`, complete `data-action` dispatch handling in `src/client/main.js`, and IIFE banner integrity for `chrome-extension/parser.js`.
- **Real Browser CDP E2E (`scripts/e2e-chromium.js`):** Launches real headless Google Chrome via CDP over WebSocket against an ephemeral Node server (mocked deterministic OverAPI upstream & `dryRun` `agy`) verifying zero console/runtime errors, all 4 tabs, Chart.js `<canvas>`, Extension sync + Auto-Verify, `agy` SSE flow, WS4 parcel reveal -> Tab 2 jump, and Debug Drawer server log merge.
