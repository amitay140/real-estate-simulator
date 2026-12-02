import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { JSDOM } from 'jsdom';

import { createLogger } from '../src/core/app-logger.js';
import { createStore } from '../src/core/app-store.js';
import * as SimEngine from '../src/core/sim-engine.js';
import * as MarketEngine from '../src/core/market-engine.js';
import { createClient as createOverClient } from '../src/core/over-api.js';
import * as Yad2PassiveParser from '../src/core/yad2-parser.js';
import * as LlmAdParser from '../src/core/llm-ad-parser.js';
import * as DealRanker from '../src/core/deal-ranker.js';
import { bootstrapClientApp } from '../src/client/main.js';
import { createAppDb } from '../src/server/db.js';
import { createAppServer } from '../src/server/index.js';
import { buildMacosApp } from '../scripts/build-macos-app.js';

const tempDirs = [];
const htmlTemplate = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');

function makeTempDir(prefix = 're-sim-n5-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Phase N5: Workspace 4 Complex Explorer, /api/over/append/* Proxy, EADDRINUSE & macOS .app Bundle', () => {
  it('/api/over/append/* proxy caches 24h and createAppServer handles EADDRINUSE gracefully when RE/EQUITY already listens', async () => {
    const dir = makeTempDir();
    const distDir = path.join(dir, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<html></html>', 'utf8');

    let upstreamCalls = 0;
    const db1 = createAppDb({ dbPath: path.join(dir, 'db1.db') });
    const srv1 = createAppServer({
      rootDir: dir,
      distDir,
      db: db1,
      logFile: path.join(dir, 'app1.jsonl'),
      upstreamFetch: async () => {
        upstreamCalls++;
        return new Response(JSON.stringify({ total: 1, rows: [{ MisparMitham: '4105', Yeshuv: 'רמת גן' }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      },
      port: 0,
      skipBuildCheck: true
    });

    const info1 = await srv1.start();
    try {
      const base = `http://127.0.0.1:${info1.port}`;
      const miss = await fetch(`${base}/api/over/append/7224f67f-c7ea-467d-af2e-871c3334141a/rows?limit=200`);
      expect(miss.status).toBe(200);
      expect(miss.headers.get('x-over-cache')).toBe('MISS');
      expect(upstreamCalls).toBe(1);

      const hit = await fetch(`${base}/api/over/append/7224f67f-c7ea-467d-af2e-871c3334141a/rows?limit=200`);
      expect(hit.status).toBe(200);
      expect(hit.headers.get('x-over-cache')).toBe('HIT');
      expect(upstreamCalls).toBe(1);

      // Starting second RE / EQUITY server on same port resolves cleanly with alreadyRunning: true
      const db2 = createAppDb({ dbPath: path.join(dir, 'db2.db') });
      const srv2 = createAppServer({
        rootDir: dir,
        distDir,
        db: db2,
        logFile: path.join(dir, 'app2.jsonl'),
        port: info1.port,
        skipBuildCheck: true
      });
      const info2 = await srv2.start();
      expect(info2.alreadyRunning).toBe(true);
      expect(info2.port).toBe(info1.port);
      await srv2.close();
      db2.close();

      // Owned db (no injected db option) must be closed immediately on alreadyRunning without handle leak
      const ownedDbPath = path.join(dir, 'db-owned.db');
      const srvOwned = createAppServer({
        rootDir: dir,
        distDir,
        dbPath: ownedDbPath,
        logFile: path.join(dir, 'app-owned.jsonl'),
        port: info1.port,
        skipBuildCheck: true
      });
      const infoOwned = await srvOwned.start();
      expect(infoOwned.alreadyRunning).toBe(true);
      expect(fs.existsSync(`${ownedDbPath}-wal`)).toBe(false);
      expect(fs.existsSync(`${ownedDbPath}-shm`)).toBe(false);
      await expect(srvOwned.close()).resolves.toBeUndefined();
    } finally {
      await srv1.close();
      db1.close();
    }

    // Foreign process occupying port rejects with EADDRINUSE
    /** @type {Set<import('node:net').Socket>} */
    const alienSockets = new Set();
    const alienServer = net.createServer((sock) => {
      alienSockets.add(sock);
      sock.on('close', () => alienSockets.delete(sock));
      sock.destroy();
    });
    await new Promise((resolve) => alienServer.listen(0, '127.0.0.1', () => resolve(undefined)));
    const alienPort = /** @type {net.AddressInfo} */ (alienServer.address()).port;
    const db3 = createAppDb({ dbPath: path.join(dir, 'db3.db') });
    const srv3 = createAppServer({
      rootDir: dir,
      distDir,
      db: db3,
      logFile: path.join(dir, 'app3.jsonl'),
      port: alienPort,
      skipBuildCheck: true
    });
    try {
      await expect(srv3.start()).rejects.toMatchObject({ code: 'EADDRINUSE' });
    } finally {
      await srv3.close();
      db3.close();
      for (const s of alienSockets) s.destroy();
      await new Promise((resolve) => alienServer.close(() => resolve(undefined)));
    }
  });

  it('Workspace 4 (JSDOM): Loads complexes, filters 4 stages, hides stage 4 by default, cross-matches WS3, reveals parcels & jumps to Tab 2', async () => {
    const dom = new JSDOM(htmlTemplate, { url: 'http://127.0.0.1:8787/' });
    const { window } = dom;
    const { document } = window;
    if (window.HTMLCanvasElement) window.HTMLCanvasElement.prototype.getContext = () => null;

    const mockFetch = async (url) => {
      if (url.includes('append_gis_urban_renewal')) {
        return new Response(JSON.stringify({
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              properties: { MisparProj: '4105', ShemMitcha: 'ביאליק בנימין', Yeshuv: 'רמת גן', taarichTok: '2023-01-01', yachadKaya: '72', yachadMutz: '170', Kishur: 'https://mavat.example/4105' },
              geometry: { type: 'Polygon', coordinates: [[[34.814, 32.084], [34.818, 32.084], [34.818, 32.088], [34.814, 32.088], [34.814, 32.084]]] }
            },
            {
              type: 'Feature',
              properties: { MisparProj: '4054', ShemMitcha: 'מגדלי הגפן 2', Yeshuv: 'רמת גן', taarichTok: '2010-09-08', yachadKaya: '43', yachadMutz: '268' },
              geometry: { type: 'Polygon', coordinates: [[[34.810, 32.080], [34.812, 32.080], [34.812, 32.082], [34.810, 32.082], [34.810, 32.080]]] }
            }
          ]
        }), { status: 200 });
      }
      if (url.includes('7224f67f-c7ea-467d-af2e-871c3334141a/rows')) {
        return new Response(JSON.stringify({
          total: 2,
          rows: [
            { MisparMitham: '4105', Yeshuv: 'רמת גן   ', SemelYeshuv: '8600', ShemMitcham: 'ביאליק בנימין', SachHeterim: '', YachadMutza: '170', Bebitzua: 'לא', Status: 'תכנית מאושרת לפני מימוש   ' },
            { MisparMitham: '4054', Yeshuv: 'רמת גן   ', SemelYeshuv: '8600', ShemMitcham: 'מגדלי הגפן 2', SachHeterim: '268', YachadMutza: '268', Bebitzua: 'לא', Status: 'תכנית מאושרת - אחרי רישוי   ' }
          ]
        }), { status: 200 });
      }
      if (url.includes('append_shape_ff3176b1')) {
        return new Response(JSON.stringify({
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              properties: { GUSH_NUM: '6126', PARCEL: '622', LEGAL_AREA: '710', LOCALITY_N: 'רמת גן' },
              geometry: { type: 'Polygon', coordinates: [[[34.815, 32.085], [34.816, 32.085], [34.816, 32.086], [34.815, 32.086], [34.815, 32.085]]] }
            }
          ]
        }), { status: 200 });
      }
      if (url.includes('/nadlan/parcel/6126/622/deals')) {
        return new Response(JSON.stringify({ total: 0, data: [] }), { status: 200 });
      }
      if (url.includes('/nadlan/parcel/6126/622')) {
        return new Response(JSON.stringify({
          data: [{
            identity: { gush: '6126', helka: '622', settlement: 'רמת גן', point: { lon: 34.8155, lat: 32.0855 }, addresses: [{ street: 'ביאליק', house: 20 }] },
            sources: { gazetteer: { fields: { building_year_min: 1966, n_dwellings: 14 } } },
            stat_area: { socio: { eshkol: 8 } }
          }]
        }), { status: 200 });
      }
      return new Response('[]', { status: 200 });
    };

    const logger = createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
    const store = createStore({ simEngine: SimEngine, storageImpl: null, logger });
    const overApi = createOverClient({ fetchImpl: mockFetch, storageImpl: null, logger, maxRetries: 0 });
    const tabularCalls = [];
    const origGetTabularRows = overApi.getUrbanRenewalTabularRows.bind(overApi);
    overApi.getUrbanRenewalTabularRows = (reqOpts) => {
      tabularCalls.push(reqOpts);
      return origGetTabularRows(reqOpts);
    };

    const app = bootstrapClientApp({
      document,
      window,
      appLogger: logger,
      appStore: store,
      simEngine: SimEngine,
      marketEngine: MarketEngine,
      overApi,
      yad2Parser: Yad2PassiveParser,
      llmAdParser: LlmAdParser,
      dealRanker: DealRanker,
      enableServerLogs: false
    });

    expect(store.getWorkspaces()).toContain('complexes');

    // Seed WS3 listing inside 4105 polygon
    app.dealRankerUI.hydrate({
      listings: [{
        canonicalId: 'yad2:c_match',
        sourceId: 'c_match',
        displayAddress: 'ביאליק 20, רמת גן',
        price: 2150000,
        rooms: 3,
        sqm: 68,
        gov: { status: 'verified', lon: 34.816, lat: 32.086 }
      }]
    });

    // Switch to Workspace 4 via delegated tab click
    document.getElementById('ws-tab-complexes').click();
    expect(store.getState().activeWorkspace).toBe('complexes');
    expect(document.getElementById('workspace-complexes').classList.contains('hidden')).toBe(false);

    // Load Ramat Gan complexes
    await app.complexExplorerUI.loadComplexes('רמת גן');
    expect(tabularCalls).toContainEqual({ semelYeshuv: '8600' });
    const gridHtml = document.getElementById('cx-complexes-grid').innerHTML;
    expect(gridHtml).toContain('ביאליק בנימין');
    expect(gridHtml).toContain('ביאליק 20, רמת גן');
    expect(gridHtml).not.toContain('מגדלי הגפן 2'); // Stage 4 hidden by default!

    // Show completed checkbox reveals Stage 4
    const showCompChk = /** @type {HTMLInputElement} */ (document.getElementById('cx-show-completed'));
    showCompChk.checked = true;
    showCompChk.dispatchEvent(new window.Event('change'));
    expect(document.getElementById('cx-complexes-grid').innerHTML).toContain('מגדלי הגפן 2');

    // Reveal cadastral parcels & addresses inside 4105
    await app.complexExplorerUI.revealComplexParcels('4105');
    const revealedHtml = document.getElementById('cx-complexes-grid').innerHTML;
    expect(revealedHtml).toContain('גוש 6126 / חלקה 622');
    expect(revealedHtml).toContain('ביאליק 20');

    // Click inspect parcel button -> jumps to Workspace 2 Inspector and loads 6126/622
    const inspectBtn = /** @type {HTMLElement|null} */ (document.querySelector('[data-action="complexes-inspect-parcel"][data-gush="6126"][data-helka="622"]'));
    expect(inspectBtn).not.toBeNull();
    inspectBtn?.click();
    await new Promise((r) => setTimeout(r, 40));
    expect(store.getState().activeWorkspace).toBe('market');
    expect(/** @type {HTMLInputElement} */ (document.getElementById('me-insp-gush')).value).toBe('6126');
    expect(/** @type {HTMLInputElement} */ (document.getElementById('me-insp-helka')).value).toBe('622');

    // WS3 verification/clear syncs dynamically to WS4 (excluding disqualified & showing dealGrade)
    app.dealRankerUI.hydrate({
      listings: [
        {
          canonicalId: 'yad2:c_match',
          sourceId: 'c_match',
          displayAddress: 'ביאליק 20, רמת גן',
          price: 1850000,
          rooms: 3,
          sqm: 68,
          gov: { status: 'verified', ageClass: 'verified_old', gisStatus: 'approved', lon: 34.816, lat: 32.086 }
        },
        {
          canonicalId: 'yad2:c_disq',
          sourceId: 'c_disq',
          displayAddress: 'ביאליק 22, רמת גן',
          price: 2900000,
          rooms: 4,
          sqm: 95,
          gov: { status: 'verified', ageClass: 'already_new_or_renewed', gisStatus: 'approved', lon: 34.816, lat: 32.086 }
        }
      ]
    });
    const updatedHtml = document.getElementById('cx-complexes-grid').innerHTML;
    expect(updatedHtml).toContain('ביאליק 20, רמת גן');
    expect(updatedHtml).not.toContain('ביאליק 22, רמת גן');

    app.dealRankerUI.clearAllListings();
    expect(document.getElementById('cx-kpi-matched').textContent).toBe('0');

    app.destroy();
  });

  it('revealComplexParcels handles unexpected errors gracefully without unhandled rejection', async () => {
    const dom = new JSDOM(htmlTemplate, { url: 'http://127.0.0.1:8787/' });
    const { window } = dom;
    const { document } = window;
    if (window.HTMLCanvasElement) window.HTMLCanvasElement.prototype.getContext = () => null;

    const logger = createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
    const store = createStore({ simEngine: SimEngine, storageImpl: null, logger });
    const overApi = {
      ...createOverClient({ fetchImpl: async () => new Response('[]', { status: 200 }), logger }),
      getUrbanRenewalPolygonsInBbox: async () => ({
        ok: true,
        data: {
          type: 'FeatureCollection',
          features: [{
            type: 'Feature',
            properties: { MisparProj: '4105', ShemMitcha: 'ביאליק בנימין', Yeshuv: 'רמת גן', taarichTok: '2023-01-01' },
            geometry: { type: 'Polygon', coordinates: [[[34.814, 32.084], [34.818, 32.084], [34.818, 32.088], [34.814, 32.088], [34.814, 32.084]]] }
          }]
        }
      }),
      getUrbanRenewalTabularRows: async () => ({ ok: true, data: [] }),
      getCadastralParcelsInBbox: async () => { throw new Error('parcel layer boom'); }
    };

    const app = bootstrapClientApp({
      document,
      window,
      appLogger: logger,
      appStore: store,
      simEngine: SimEngine,
      marketEngine: MarketEngine,
      overApi,
      yad2Parser: Yad2PassiveParser,
      llmAdParser: LlmAdParser,
      dealRanker: DealRanker,
      enableServerLogs: false
    });

    await app.complexExplorerUI.loadComplexes('רמת גן');
    const res = await app.complexExplorerUI.revealComplexParcels('4105');
    expect(res).toBeNull();
    expect(document.getElementById('cx-complexes-grid').innerHTML).toContain('parcel layer boom');
    app.destroy();
  });

  it('buildMacosApp generates valid .app bundle (Info.plist LSUIElement, plutil -lint, 0755 launcher, 1.5s Chrome fallback)', () => {
    const dir = makeTempDir('re-sim-app-');
    const appPath = path.join(dir, 'RE-Equity-Simulator.app');
    const res = buildMacosApp({ appPath });

    expect(fs.existsSync(res.plistPath)).toBe(true);
    expect(fs.existsSync(res.launcherPath)).toBe(true);

    const plist = fs.readFileSync(res.plistPath, 'utf8');
    expect(plist).toContain('<key>LSUIElement</key>');
    expect(plist).toContain('<true/>');
    expect(plist).toContain('<key>NSAppleEventsUsageDescription</key>');

    const mode = fs.statSync(res.launcherPath).mode & 0o777;
    expect(mode).toBe(0o755);

    const launcher = fs.readFileSync(res.launcherPath, 'utf8');
    expect(launcher).toContain('LANG="en_US.UTF-8"');
    expect(launcher).toContain('/opt/homebrew/bin');
    expect(launcher).toContain(process.execPath);
    expect(launcher).toContain('/api/health');
    expect(launcher).toContain('osascript');
    expect(launcher).toContain('exec /usr/bin/osascript');
    expect(launcher).toContain('scripts/start-supervised.js');
    expect(launcher).toContain('&!');
    expect(launcher).toContain('open -a "Google Chrome"');

    if (process.platform === 'darwin') {
      expect(res.plistValid).toBe(true);
      execFileSync('/usr/bin/plutil', ['-lint', res.plistPath]);
      execFileSync('/bin/zsh', ['-n', res.launcherPath]);
    }
  });
});
