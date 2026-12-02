/**
 * scripts/e2e-chromium.js
 * Real Headless Google Chrome CDP E2E Suite against ephemeral production Node server.
 * Zero external test framework deps (uses Node 24 global WebSocket + Chrome DevTools Protocol).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { createAppDb } from '../src/server/db.js';
import { createServerLogger } from '../src/server/logger.js';
import { createAgyPool } from '../src/server/agy-pool.js';
import { createAppServer, ensureFreshBuild } from '../src/server/index.js';
import { createClient as createOverClient } from '../src/core/over-api.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const requestedUpstreamUrls = [];

/**
 * Deterministic mock upstream OverAPI handler for isolated offline E2E verification.
 * @param {string | URL | Request} rawInput
 * @returns {Promise<Response>}
 */
async function mockUpstreamFetch(rawInput) {
  const url = typeof rawInput === 'string'
    ? rawInput
    : (rawInput instanceof URL ? rawInput.toString() : String(rawInput?.url || ''));
  requestedUpstreamUrls.push(url);

  const jsonResp = (data, status = 200) => new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8' }
  });

  if (url.includes('/nadlan/address')) {
    return jsonResp({
      data: [{
        identity: {
          gush: 6204,
          helka: 410,
          settlement: 'רמת גן',
          point: { lon: 34.816, lat: 32.086 }
        },
        sources: {
          gazetteer: {
            fields: {
              building_year_min: 1965,
              n_dwellings: 12
            }
          }
        },
        stat_area: { socio: { eshkol: 8 } }
      }]
    });
  }

  if (url.includes('/nadlan/parcel/') && url.includes('/deals')) {
    return jsonResp({
      total: 1,
      data: [{
        deal_date: '2024-05-01',
        deal_nature: 'דירה בבית קומות',
        rooms: 3,
        area: 68,
        year_built: 1965,
        amount: 2200000,
        portion: 1
      }]
    });
  }

  if (url.includes('/nadlan/parcel/')) {
    return jsonResp({
      data: [{
        identity: {
          gush: '6204',
          helka: '410',
          settlement: 'רמת גן',
          point: { lon: 34.816, lat: 32.086 },
          addresses: [{ street: 'המבדיל', house: 22 }]
        },
        sources: {
          gazetteer: {
            fields: {
              building_year_min: 1965,
              n_dwellings: 12
            }
          }
        },
        stat_area: { socio: { eshkol: 8 } }
      }]
    });
  }

  if (url.includes('append_gis_urban_renewal')) {
    return jsonResp({
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        properties: {
          MisparProj: '4105',
          ShemMitcha: 'ביאליק בנימין',
          Yeshuv: 'רמת גן',
          TeurMaslul: 'פינוי בינוי',
          taarichTok: '2023-01-01',
          yachadKaya: '72',
          yachadMutz: '170'
        },
        geometry: {
          type: 'Polygon',
          coordinates: [[[34.814, 32.084], [34.818, 32.084], [34.818, 32.088], [34.814, 32.088], [34.814, 32.084]]]
        }
      }]
    });
  }

  if (url.includes('7224f67f-c7ea-467d-af2e-871c3334141a/rows')) {
    return jsonResp({
      total: 1,
      rows: [{
        MisparMitham: '4105',
        Yeshuv: 'רמת גן  ',
        SemelYeshuv: '8600',
        ShemMitcham: 'ביאליק בנימין',
        SachHeterim: '',
        YachadMutza: '170',
        Bebitzua: 'לא',
        Status: 'תכנית מאושרת לפני מימוש  '
      }]
    });
  }

  if (url.includes('append_shape_ff3176b1')) {
    return jsonResp({
      type: 'FeatureCollection',
      features: [{
        type: 'Feature',
        properties: {
          GUSH_NUM: '6204',
          PARCEL: '410',
          LEGAL_AREA: '650',
          LOCALITY_N: 'רמת גן'
        },
        geometry: {
          type: 'Polygon',
          coordinates: [[[34.815, 32.085], [34.817, 32.085], [34.817, 32.087], [34.815, 32.087], [34.815, 32.085]]]
        }
      }]
    });
  }

  if (url.includes('/deals/settlements')) {
    return jsonResp({ settlements: [{ settlement: 'רמת גן', settlement_code: 8600 }] });
  }

  if (url.includes('/deals/areas')) {
    return jsonResp({ settlement: 'רמת גן', settlement_code: 8600, neighbourhoods: [], stat_areas: [] });
  }

  if (url.includes('/deals')) {
    return jsonResp({ data: [], total: 0 });
  }

  return jsonResp({ ok: false, error: `Unmocked upstream URL: ${url}` }, 404);
}

/**
 * Minimal Chrome DevTools Protocol WebSocket client using Node 24 global WebSocket.
 * @param {string} wsUrl
 */
async function connectCdp(wsUrl) {
  const ws = new WebSocket(wsUrl);
  /** @type {Array<{ message: string }>} */
  const runtimeExceptions = [];
  /** @type {Array<string>} */
  const consoleErrors = [];
  /** @type {Map<number, { resolve: Function, reject: Function, timer: ReturnType<typeof setTimeout> }>} */
  const pending = new Map();
  let nextId = 1;

  await new Promise((resolve, reject) => {
    const openTimer = setTimeout(() => reject(new Error(`CDP WebSocket open timeout: ${wsUrl}`)), 10000);
    ws.addEventListener('open', () => {
      clearTimeout(openTimer);
      resolve(undefined);
    });
    ws.addEventListener('error', (err) => {
      clearTimeout(openTimer);
      reject(new Error(`CDP WebSocket connection failed: ${/** @type {any} */ (err)?.message || String(err)}`));
    });
  });

  ws.addEventListener('message', (evt) => {
    let msg;
    try {
      msg = JSON.parse(String(evt.data || '{}'));
    } catch (err) {
      console.warn('[e2e-cdp] Failed to parse CDP message:', err?.message || String(err));
      return;
    }

    if (typeof msg.id === 'number' && pending.has(msg.id)) {
      const waiter = pending.get(msg.id);
      pending.delete(msg.id);
      clearTimeout(waiter.timer);
      if (msg.error) {
        waiter.reject(new Error(`CDP ${msg.error.code}: ${msg.error.message}`));
      } else {
        waiter.resolve(msg.result || {});
      }
      return;
    }

    if (msg.method === 'Runtime.exceptionThrown') {
      const d = msg.params?.exceptionDetails;
      const text = d?.exception?.description || d?.text || 'Uncaught exception';
      runtimeExceptions.push({ message: String(text) });
    } else if (msg.method === 'Runtime.consoleAPICalled' && msg.params?.type === 'error') {
      const text = (msg.params?.args || [])
        .map((a) => (a.value !== undefined ? String(a.value) : (a.description || a.type || '')))
        .join(' ');
      consoleErrors.push(text);
    }
  });

  /**
   * @param {string} method
   * @param {Record<string, any>} [params]
   * @param {number} [timeoutMs]
   */
  function send(method, params = {}, timeoutMs = 15000) {
    const id = nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`CDP command timed out (${method})`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /**
   * @param {string} expression
   */
  async function evalValue(expression) {
    const res = await send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (res.exceptionDetails) {
      const msg = res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'Evaluation failed';
      throw new Error(`Browser evaluate failed: ${msg}`);
    }
    return res.result ? res.result.value : undefined;
  }

  /**
   * @param {string} description
   * @param {string} expression
   * @param {number} [timeoutMs]
   */
  async function waitFor(description, expression, timeoutMs = 10000) {
    const started = Date.now();
    let lastValue;
    while (Date.now() - started < timeoutMs) {
      lastValue = await evalValue(expression);
      if (lastValue) return lastValue;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error(`Timed out after ${timeoutMs}ms waiting for: ${description} (last=${JSON.stringify(lastValue)})`);
  }

  function close() {
    for (const waiter of pending.values()) {
      clearTimeout(waiter.timer);
      waiter.reject(new Error('CDP connection closed'));
    }
    pending.clear();
    if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
      ws.close();
    }
  }

  return {
    send,
    evalValue,
    waitFor,
    close,
    runtimeExceptions,
    consoleErrors
  };
}

/**
 * Spawns headless Google Chrome and returns process handle + DevTools port.
 * @param {string} chromeBin
 * @param {string} profileDir
 */
async function launchHeadlessChrome(chromeBin, profileDir) {
  fs.mkdirSync(profileDir, { recursive: true });
  const proc = spawn(chromeBin, [
    '--headless=new',
    '--remote-debugging-port=0',
    `--user-data-dir=${profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-gpu',
    '--disable-background-networking',
    '--window-size=1440,900',
    'about:blank'
  ], {
    stdio: ['ignore', 'ignore', 'pipe']
  });

  const cdpPort = await new Promise((resolve, reject) => {
    let stderrBuf = '';
    const timer = setTimeout(() => {
      reject(new Error(`Timed out waiting for Chrome DevTools WS URL. stderr=${stderrBuf.slice(-500)}`));
    }, 15000);

    proc.once('exit', (code, signal) => {
      clearTimeout(timer);
      reject(new Error(`Chrome exited prematurely (code=${code}, signal=${signal}). stderr=${stderrBuf.slice(-500)}`));
    });

    proc.stderr?.on('data', (chunk) => {
      stderrBuf += chunk.toString('utf8');
      const m = stderrBuf.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/[^\s]+)/);
      if (m) {
        clearTimeout(timer);
        resolve(Number(m[2]));
      }
    });
  });

  let pageWsUrl = '';
  for (let attempt = 0; attempt < 25; attempt++) {
    const listResp = await fetch(`http://127.0.0.1:${cdpPort}/json/list`);
    if (listResp.ok) {
      const targets = await listResp.json();
      const page = Array.isArray(targets)
        ? targets.find((t) => t.type === 'page' && t.webSocketDebuggerUrl)
        : null;
      if (page?.webSocketDebuggerUrl) {
        pageWsUrl = page.webSocketDebuggerUrl;
        break;
      }
    }
    await new Promise((r) => setTimeout(r, 100));
  }

  if (!pageWsUrl) {
    const createResp = await fetch(`http://127.0.0.1:${cdpPort}/json/new?about:blank`, { method: 'PUT' });
    if (createResp.ok) {
      const created = await createResp.json();
      pageWsUrl = created?.webSocketDebuggerUrl || '';
    }
  }

  if (!pageWsUrl) {
    throw new Error(`Could not obtain Chrome page WebSocket URL on port ${cdpPort}`);
  }

  return { proc, cdpPort, pageWsUrl };
}

/**
 * @param {import('node:child_process').ChildProcess | null} proc
 */
async function terminateChrome(proc) {
  if (!proc || proc.exitCode !== null || proc.killed) return;
  await new Promise((resolve) => {
    const killTimer = setTimeout(() => {
      try {
        proc.kill('SIGKILL');
      } catch (err) {
        console.warn('[e2e-chromium] SIGKILL failed:', err?.message || String(err));
      }
      resolve(undefined);
    }, 2000);

    proc.once('exit', () => {
      clearTimeout(killTimer);
      resolve(undefined);
    });

    try {
      proc.kill('SIGTERM');
    } catch (err) {
      clearTimeout(killTimer);
      console.warn('[e2e-chromium] SIGTERM failed:', err?.message || String(err));
      resolve(undefined);
    }
  });
}

export async function runChromiumE2E() {
  requestedUpstreamUrls.length = 0;
  const chromeBin = process.env.CHROME_BIN || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
  if (!fs.existsSync(chromeBin)) {
    throw new Error(`Google Chrome binary not found at ${chromeBin} (override via CHROME_BIN)`);
  }

  await ensureFreshBuild(rootDir);

  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 're-sim-e2e-'));
  const profileDir = path.join(tempDir, 'chrome-profile');
  const dbPath = path.join(tempDir, 'e2e.db');
  const logFile = path.join(tempDir, 'e2e.jsonl');

  const logger = createServerLogger({ logFile });
  const db = createAppDb({ dbPath, logger });
  const baseAgyPool = createAgyPool({ db, logger, rootDir });
  const agyPool = {
    getStatus: () => ({ ...baseAgyPool.getStatus(), available: true }),
    startJob: (opts = {}) => baseAgyPool.startJob({ ...opts, dryRun: true }),
    getJob: (jobId) => baseAgyPool.getJob(jobId),
    cancelJob: (jobId) => baseAgyPool.cancelJob(jobId),
    subscribeJobStream: (jobId, res) => baseAgyPool.subscribeJobStream(jobId, res),
    close: () => baseAgyPool.close()
  };
  const serverOverApi = createOverClient({
    fetchImpl: mockUpstreamFetch,
    storageImpl: null,
    maxRetries: 0
  });

  // Deterministic mocked Yad2 collector so Chromium E2E never touches live yad2.co.il
  const e2eCollectorJobs = new Map();
  let e2eSavedSearches = [];
  let e2eColConfig = {
    minDelayMs: 8000,
    maxDelayMs: 20000,
    maxSearchPagesPerRun: 30,
    maxAdPagesPerRun: 60,
    maxSearchPagesPerDay: 30,
    maxAdPagesPerDay: 60,
    includePass2: true
  };
  const mockYad2Collector = {
    getStatus: () => ({
      ok: true,
      mode: 'playwright-headed-chrome',
      profileDir: path.join(tempDir, 'yad2-profile'),
      config: e2eColConfig,
      dailyQuota: { dayKey: '2026-12-01', searchPagesVisited: 0, adPagesVisited: 0, runsCount: 0 },
      savedSearches: e2eSavedSearches,
      activeJob: null
    }),
    saveConfig: (patch = {}) => {
      if (patch.config) e2eColConfig = { ...e2eColConfig, ...patch.config };
      if (Array.isArray(patch.savedSearches)) e2eSavedSearches = patch.savedSearches;
      return { config: e2eColConfig, savedSearches: e2eSavedSearches };
    },
    startCollect: () => {
      const jobId = 'e2e_col_1';
      const listeners = new Set();
      const job = {
        id: jobId,
        status: 'running',
        history: [],
        listeners
      };
      e2eCollectorJobs.set(jobId, job);
      setTimeout(() => {
        const upserted = db.upsertListings([{
          sourceId: 'cdp1',
          url: 'https://www.yad2.co.il/realestate/item/cdp1',
          street: 'המבדיל',
          houseNumber: '22',
          city: 'רמת גן',
          price: 1850000,
          rooms: 3,
          sqm: 68,
          description: 'דירה שמורה ושקטה ללא דייר מוגן.'
        }]);
        const payload = {
          jobId,
          status: 'completed',
          scorecard: {
            runId: jobId,
            type: 'yad2-collector',
            status: 'completed',
            searchPagesVisited: 1,
            adPagesVisited: 1,
            descriptionsCaptured: 1,
            cacheHits: 0
          },
          dailyQuota: { dayKey: '2026-12-01', searchPagesVisited: 1, adPagesVisited: 1, runsCount: 1 },
          listings: upserted.listings,
          searchMeta: {}
        };
        job.status = 'completed';
        job.history.push({ eventName: 'completed', payload });
        const msg = `event: completed\ndata: ${JSON.stringify(payload)}\n\n`;
        for (const fn of listeners) fn(msg);
      }, 25);
      return {
        ok: true,
        jobId,
        status: 'running',
        searchUrlsCount: 1,
        streamUrl: `/api/yad2/jobs/${jobId}/stream`
      };
    },
    getJob: (jobId) => e2eCollectorJobs.get(jobId) || null,
    confirmHuman: () => ({ ok: true }),
    cancelJob: () => ({ ok: true }),
    subscribeJobStream: (jobId, res) => {
      const job = e2eCollectorJobs.get(jobId);
      if (!job) return false;
      res.writeHead(200, {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive'
      });
      for (const h of job.history) {
        res.write(`event: ${h.eventName}\ndata: ${JSON.stringify(h.payload)}\n\n`);
      }
      if (job.status === 'completed') {
        res.end();
        return true;
      }
      const fn = (chunk) => {
        if (!res.writableEnded) res.write(chunk);
        if (job.status === 'completed' && !res.writableEnded) res.end();
      };
      job.listeners.add(fn);
      return true;
    },
    close: async () => {}
  };

  const srv = createAppServer({
    rootDir,
    db,
    logger,
    agyPool,
    yad2Collector: mockYad2Collector,
    overApi: serverOverApi,
    upstreamFetch: mockUpstreamFetch,
    port: 0,
    skipBuildCheck: true
  });

  /** @type {import('node:child_process').ChildProcess | null} */
  let chromeProc = null;
  /** @type {Awaited<ReturnType<typeof connectCdp>> | null} */
  let cdp = null;

  try {
    const info = await srv.start();
    const launched = await launchHeadlessChrome(chromeBin, profileDir);
    chromeProc = launched.proc;
    cdp = await connectCdp(launched.pageWsUrl);

    await cdp.send('Runtime.enable');
    await cdp.send('Page.enable');
    await cdp.send('Page.navigate', { url: `${info.url}/` });

    // 1. Workspace 1: KPI renders & Chart.js canvas draws with non-zero size
    await cdp.waitFor('Workspace 1 KPI & Chart.js canvas', `(() => {
      const kpi = document.getElementById('kpi-re-cagr')?.textContent?.trim() || '';
      const canvas = document.getElementById('mainChart');
      return /%$/.test(kpi) && canvas && canvas.width > 0 && canvas.height > 0 ? { kpi, width: canvas.width, height: canvas.height } : false;
    })()`, 12000);

    // 2. Workspace 3 + In-App Yad2 Collector SSE + 2s Auto-Verify GIS result
    await cdp.evalValue(`(() => {
      document.getElementById('ws-tab-ranker').click();
      document.getElementById('dr-btn-collect-yad2').click();
      return true;
    })()`);

    await cdp.waitFor('Yad2 Collector SSE & 2s Auto-Verify GIS result', `(async () => {
      const gisKpi = document.getElementById('dr-kpi-gis')?.textContent?.trim();
      const bodyText = document.getElementById('dr-table-body')?.textContent || '';
      if (gisKpi === '1' && bodyText.includes('6204/410')) return true;
      window.__e2eLastStage2 = {
        totalKpi: document.getElementById('dr-kpi-total')?.textContent?.trim(),
        gisKpi,
        statusText: document.getElementById('dr-status-banner')?.textContent?.trim(),
        bodyText: bodyText.slice(0, 300)
      };
      return false;
    })()`, 10000).catch(async (err) => {
      const snap = await cdp?.evalValue(`(() => ({
        stage2: window.__e2eLastStage2,
        htmlAttr: document.documentElement.getAttribute('data-re-simulator'),
        wsRankerHidden: document.getElementById('workspace-ranker')?.classList.contains('hidden')
      }))()`).catch((evalErr) => ({ evalError: evalErr?.message || String(evalErr) }));
      const logs = logger.queryLogs({ limit: 30 }).map((l) => `${l.module}:${l.event}`);
      const storedGov = db.getListings().map((l) => l.gov);
      throw new Error(`${err.message} | diag=${JSON.stringify(snap)} | urls=${JSON.stringify(requestedUpstreamUrls)} | gov=${JSON.stringify(storedGov)} | srvLogs=${JSON.stringify(logs)}`);
    });

    // 3. Agy SSE (dryRun) + Executive Verdict
    await cdp.evalValue(`(() => {
      document.getElementById('dr-btn-run-agy').click();
      return true;
    })()`);

    await cdp.waitFor('Agy SSE dryRun & Top-3 Executive Verdict', `(async () => {
      const card = document.getElementById('dr-verdict-card');
      const cancelHidden = document.getElementById('dr-btn-cancel-agy')?.classList.contains('hidden');
      const cardOk = card && !card.classList.contains('hidden')
        && card.textContent.includes('Top-3 Executive Verdict')
        && card.textContent.includes('המבדיל 22');
      if (!cardOk || !cancelHidden) return false;
      const bootResp = await fetch('/api/bootstrap');
      const boot = await bootResp.json();
      const target = (boot.listings || []).find((l) => l.sourceId === 'cdp1');
      return Boolean(target && target.llm && target.llm.analyzedAt);
    })()`, 10000);

    // 4. Workspace 4 Complex Explorer -> Reveal Parcels -> Jump to Workspace 2 Inspector
    await cdp.evalValue(`(() => {
      document.getElementById('ws-tab-complexes').click();
      document.getElementById('cx-btn-load').click();
      return true;
    })()`);

    await cdp.waitFor('Workspace 4 complex loaded', `(() => {
      const html = document.getElementById('cx-complexes-grid')?.innerHTML || '';
      return html.includes('ביאליק בנימין');
    })()`, 10000);

    const revealClicked = await cdp.evalValue(`(() => {
      const btn = document.querySelector('[data-action="complexes-reveal-parcels"]');
      if (!btn) return false;
      btn.click();
      return true;
    })()`);
    if (!revealClicked) {
      throw new Error('Workspace 4 reveal parcels button not found');
    }

    await cdp.waitFor('Workspace 4 cadastral parcel 6204 revealed', `(() => {
      const btn = document.querySelector('[data-action="complexes-inspect-parcel"][data-gush="6204"][data-helka="410"]');
      if (!btn) return false;
      btn.click();
      return true;
    })()`, 10000).catch(async (err) => {
      const gridHtml = await cdp?.evalValue(`document.getElementById('cx-complexes-grid')?.innerHTML?.slice(0, 800)`).catch((e) => String(e));
      throw new Error(`${err.message} | revealClicked=${revealClicked} | urls=${JSON.stringify(requestedUpstreamUrls)} | gridHtml=${gridHtml}`);
    });

    await cdp.waitFor('Jump to Workspace 2 Inspector with Gush 6204', `(() => {
      const wsMarket = document.getElementById('workspace-market');
      const gushVal = document.getElementById('me-insp-gush')?.value;
      return Boolean(wsMarket && !wsMarket.classList.contains('hidden') && gushVal === '6204');
    })()`, 10000);

    await cdp.waitFor('Inspector URL route updated atomically', `(() => {
      return window.location.pathname === '/market/inspector'
        && window.location.search.includes('gush=6204')
        && window.location.search.includes('helka=410');
    })()`, 5000);

    await cdp.evalValue(`(() => { window.history.back(); return true; })()`);
    await cdp.waitFor('Browser Back returns to Workspace 4 Complexes', `(() => {
      const wsCx = document.getElementById('workspace-complexes');
      return window.location.pathname === '/complexes'
        && Boolean(wsCx && !wsCx.classList.contains('hidden'));
    })()`, 5000);

    await cdp.evalValue(`(() => { window.history.forward(); return true; })()`);
    await cdp.waitFor('Browser Forward returns to Workspace 2 Inspector with Gush 6204', `(() => {
      const wsMarket = document.getElementById('workspace-market');
      const gushVal = document.getElementById('me-insp-gush')?.value;
      return window.location.pathname === '/market/inspector'
        && window.location.search.includes('gush=6204')
        && Boolean(wsMarket && !wsMarket.classList.contains('hidden') && gushVal === '6204');
    })()`, 5000);

    // 5. Debug Drawer + /api/logs Server Telemetry
    await cdp.evalValue(`(() => {
      document.getElementById('btn-debug-drawer').click();
      return true;
    })()`);

    await cdp.waitFor('Debug Drawer merges /api/logs server_started event', `(() => {
      const drawer = document.getElementById('debug-drawer-panel');
      const logBody = document.getElementById('dbg-log-body')?.textContent || '';
      return Boolean(drawer && !drawer.classList.contains('hidden') && logBody.includes('server_started'));
    })()`, 10000);

    if (cdp.runtimeExceptions.length > 0) {
      throw new Error(`Browser Runtime exceptions detected: ${JSON.stringify(cdp.runtimeExceptions)}`);
    }
    if (cdp.consoleErrors.length > 0) {
      throw new Error(`Browser console.error messages detected: ${JSON.stringify(cdp.consoleErrors)}`);
    }

    const summary = {
      ok: true,
      url: info.url,
      stagesPassed: 5,
      runtimeExceptions: 0,
      consoleErrors: 0
    };
    console.log(JSON.stringify(summary));
    return summary;
  } finally {
    if (cdp) cdp.close();
    await terminateChrome(chromeProc);
    await srv.close();
    db.close();
    if (fs.existsSync(tempDir)) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  runChromiumE2E().catch((err) => {
    console.error('[e2e-chromium] FAILED:', err?.stack || err?.message || String(err));
    process.exitCode = 1;
  });
}
