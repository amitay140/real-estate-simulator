import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { JSDOM } from 'jsdom';

import { createAppDb } from '../src/server/db.js';
import { selectListingsForVerification } from '../src/server/enrich-service.js';
import { createAppServer } from '../src/server/index.js';
import { createServerLogger } from '../src/server/logger.js';
import { createApiClient } from '../src/client/api-client.js';
import { bootstrapClientApp } from '../src/client/main.js';
import { createLogger } from '../src/core/app-logger.js';
import { createStore } from '../src/core/app-store.js';
import { createClient as createOverClient } from '../src/core/over-api.js';
import * as SimEngine from '../src/core/sim-engine.js';

const tempDirs = [];
const htmlTemplate = fs.readFileSync(path.resolve(process.cwd(), 'index.html'), 'utf8');

function makeTempDir(prefix = 're-sim-n2-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMockOverApi() {
  let addressCalls = 0;
  let gisCalls = 0;
  return {
    getCounts: () => ({ addressCalls, gisCalls }),
    async searchDeals() {
      return { ok: true, data: [] };
    },
    async lookupAddress({ street, number }) {
      addressCalls++;
      return {
        ok: true,
        first: {
          identity: {
            gush: '6204',
            helka: '410',
            point: { lon: 34.815, lat: 32.075 },
            addresses: [`${street} ${number}`]
          },
          sources: {
            gazetteer: {
              fields: { building_year_min: 1968, building_year_max: 1968, n_dwellings: 12, floors_max: 3 }
            }
          },
          stat_area: { socio: { eshkol: 7 } }
        }
      };
    },
    async getParcelDeals() {
      return {
        ok: true,
        data: [
          { nature: 'דירה בבית קומות', deal_date: '2024-06-01', amount: 2200000, area_sqm: 68, rooms: 3, year_built: 1968, portion: 1 }
        ]
      };
    },
    async getUrbanRenewalPolygonsInBbox() {
      gisCalls++;
      return {
        ok: true,
        data: {
          type: 'FeatureCollection',
          features: [
            {
              type: 'Feature',
              properties: {
                MisparProj: 'PB-1',
                ShemMitcha: 'מתחם בדיקה',
                Yeshuv: 'רמת גן',
                taarichTok: '2023-05-10'
              },
              geometry: {
                type: 'Polygon',
                coordinates: [[[34.810, 32.070], [34.820, 32.070], [34.820, 32.080], [34.810, 32.080], [34.810, 32.070]]]
              }
            }
          ]
        }
      };
    }
  };
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Phase N2 SQLite Persistence, Enrich Service & Proxy API', () => {
  it('SQLite WAL state & listings survive full server restart', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'data/simulator.db');
    const distDir = path.join(dir, 'dist');
    const logFile = path.join(dir, 'data/logs/app.jsonl');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<html></html>', 'utf8');

    const srv1 = createAppServer({ rootDir: dir, distDir, dbPath, logFile, port: 0, skipBuildCheck: true });
    const info1 = await srv1.start();
    try {
      const base1 = `http://127.0.0.1:${info1.port}`;
      const putRes = await fetch(`${base1}/api/state`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          state: { ...SimEngine.createDefaultState(), propertyPrice: 3350000, mode: 'kablan' },
          rankerMeta: { searchMeta: { rg_1: { searchKey: 'rg_1', totalPages: 4, capturedPages: [1, 2] } } }
        })
      });
      expect(putRes.status).toBe(200);

      const upsertRes = await fetch(`${base1}/api/listings/upsert`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          listings: [{ sourceId: 'y777', street: 'הרואה', houseNumber: '12', city: 'רמת גן', price: 2400000, rooms: 3, sqm: 72 }]
        })
      });
      expect(upsertRes.status).toBe(200);
      expect((await upsertRes.json()).addedCount).toBe(1);
    } finally {
      await srv1.close();
    }

    // Boot fresh server instance reading same SQLite file
    const srv2 = createAppServer({ rootDir: dir, distDir, dbPath, logFile, port: 0, skipBuildCheck: true });
    const info2 = await srv2.start();
    try {
      const base2 = `http://127.0.0.1:${info2.port}`;
      const bootRes = await fetch(`${base2}/api/bootstrap`);
      expect(bootRes.status).toBe(200);
      const boot = await bootRes.json();
      expect(boot.state.propertyPrice).toBe(3350000);
      expect(boot.state.mode).toBe('kablan');
      expect(boot.rankerMeta.searchMeta.rg_1.totalPages).toBe(4);
      expect(boot.listings).toHaveLength(1);
      expect(boot.listings[0].sourceId).toBe('y777');
    } finally {
      await srv2.close();
    }
  });

  it('Concurrent Pass-2 description/llm upsert and mergeListingGov never clobber one another', () => {
    const dir = makeTempDir();
    const db = createAppDb({ dbPath: path.join(dir, 'test.db') });
    try {
      // 1. Pass-1 insert (no house number, no description)
      const pass1 = db.upsertListings([
        { sourceId: 'abc1', street: 'ביאליק', city: 'רמת גן', price: 2500000, rooms: 3, sqm: 70 }
      ]);
      const cid = pass1.listings[0].canonicalId;

      // 2. Concurrent LLM classification saved + Pass-2 detail page adds description & houseNumber
      db.mergeListingLlm(cid, { pb_stage_claimed: 'signatures', claimed_extra_sqm: 25, red_flags: [] });
      db.upsertListings([
        {
          sourceId: 'abc1',
          street: 'ביאליק',
          houseNumber: '10',
          city: 'רמת גן',
          price: 2450000,
          rooms: 3,
          sqm: 70,
          description: 'דירה שמורה בבניין ישן עם +25 מ"ר תמורה מאושרת'
        }
      ]);

      // 3. Background verification commits ONLY gov_json
      const mergedOk = db.mergeListingGov(cid, {
        status: 'verified',
        gush: '6204',
        helka: '410',
        gisStatus: 'approved',
        buildingYearMin: 1965
      });
      expect(mergedOk).toBe(true);

      // 4. Subsequent Pass-2 snapshot refresh WITHOUT gov does NOT wipe gov_json or llm_json
      db.upsertListings([
        { sourceId: 'abc1', street: 'ביאליק', houseNumber: '10', city: 'רמת גן', price: 2390000, rooms: 3, sqm: 70 }
      ]);

      const stored = db.getListingById(cid);
      expect(stored.price).toBe(2390000);
      expect(stored.houseNumber).toBe('10');
      expect(stored.hasExactAddress).toBe(true);
      expect(stored.description).toContain('+25 מ"ר');
      expect(stored.llm.claimed_extra_sqm).toBe(25);
      expect(stored.gov.status).toBe('verified');
      expect(stored.gov.gisStatus).toBe('approved');
      expect(stored.snapshots).toHaveLength(3);
    } finally {
      db.close();
    }
  });

  it('Delta verification predicate skips already-verified/partial listings until Pass 2 supplies hasExactAddress', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'delta.db');
    const distDir = path.join(dir, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<html></html>', 'utf8');

    const db = createAppDb({ dbPath });
    const mockOver = makeMockOverApi();
    const srv = createAppServer({
      rootDir: dir,
      distDir,
      db,
      logFile: path.join(dir, 'app.jsonl'),
      overApi: mockOver,
      port: 0,
      skipBuildCheck: true
    });
    const info = await srv.start();
    try {
      const base = `http://127.0.0.1:${info.port}`;
      // Listing 1 already has exact address, Listing 2 lacks house number
      db.upsertListings([
        { sourceId: 'L1', street: 'ביאליק', houseNumber: '10', city: 'רמת גן', price: 2400000, rooms: 3, sqm: 70 },
        { sourceId: 'L2', street: 'עוזיאל', city: 'רמת גן', price: 2300000, rooms: 3, sqm: 68 }
      ]);

      const verifyRes1 = await fetch(`${base}/api/listings/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      expect(verifyRes1.status).toBe(200);
      const body1 = await verifyRes1.json();
      expect(body1.processedCount).toBe(2);
      expect(mockOver.getCounts().addressCalls).toBe(1); // Only L1 had exact address

      // Running delta verify again without Pass 2 changes should process 0 items
      const deltaBeforePass2 = selectListingsForVerification(db.getListings());
      expect(deltaBeforePass2).toHaveLength(0);

      // Now Pass 2 adds houseNumber to L2
      db.upsertListings([
        { sourceId: 'L2', street: 'עוזיאל', houseNumber: '36', city: 'רמת גן', price: 2300000, rooms: 3, sqm: 68, description: 'תיאור מלא' }
      ]);
      const deltaAfterPass2 = selectListingsForVerification(db.getListings());
      expect(deltaAfterPass2).toHaveLength(1);
      expect(deltaAfterPass2[0].sourceId).toBe('L2');

      const verifyRes2 = await fetch(`${base}/api/listings/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      const body2 = await verifyRes2.json();
      expect(body2.processedCount).toBe(1);
      expect(mockOver.getCounts().addressCalls).toBe(2); // L2 resolved; L1 skipped!
      // Canonical city GIS cache hit from run 1 -> still only 1 GIS fetch!
      expect(mockOver.getCounts().gisCalls).toBe(1);
      expect(db.getPipelineRuns(5)).toHaveLength(2);
    } finally {
      await srv.close();
      db.close();
    }
  });

  it('Unlimited parcel_cache stores >800 entries without eviction and canonical gis_cache matches city aliases', () => {
    const dir = makeTempDir();
    const db = createAppDb({ dbPath: path.join(dir, 'cache.db') });
    try {
      const now = Date.now();
      for (let i = 0; i < 850; i++) {
        db.parcelCacheAdapter.set(`רמת גן|רחוב ${i}|1`, {
          cachedAt: now,
          dossier: { identity: { gush: '6200', helka: String(i) } },
          rawDeals: []
        });
      }
      expect(db.getStats().parcelCache).toBe(850);
      const firstEntry = db.parcelCacheAdapter.get('רמת גן|רחוב 0|1', now);
      expect(firstEntry.dossier.identity.helka).toBe('0');

      db.gisCacheAdapter.set('רמת-גן', { type: 'FeatureCollection', features: [{ id: 1 }] }, now);
      const gisHit = db.gisCacheAdapter.get('רמת גן', now);
      expect(gisHit.features).toHaveLength(1);
    } finally {
      db.close();
    }
  });

  it('/api/over/* proxy caches upstream responses in SQLite over_http_cache & supports SSE verify jobs', async () => {
    const dir = makeTempDir();
    const distDir = path.join(dir, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<html></html>', 'utf8');

    let upstreamCalls = 0;
    const mockOver = makeMockOverApi();
    const db = createAppDb({ dbPath: path.join(dir, 'proxy.db') });
    const srv = createAppServer({
      rootDir: dir,
      distDir,
      db,
      logFile: path.join(dir, 'app.jsonl'),
      overApi: mockOver,
      upstreamFetch: async (url) => {
        upstreamCalls++;
        return new Response(JSON.stringify({ data: [{ settlement: 'רמת גן', url }] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      },
      port: 0,
      skipBuildCheck: true
    });
    const info = await srv.start();
    try {
      const base = `http://127.0.0.1:${info.port}`;

      const miss = await fetch(`${base}/api/over/deals/settlements`);
      expect(miss.status).toBe(200);
      expect(miss.headers.get('x-over-cache')).toBe('MISS');
      expect(upstreamCalls).toBe(1);

      const hit = await fetch(`${base}/api/over/deals/settlements`);
      expect(hit.status).toBe(200);
      expect(hit.headers.get('x-over-cache')).toBe('HIT');
      expect(upstreamCalls).toBe(1);

      const badPath = await fetch(`${base}/api/over/%2e%2e/etc/passwd`);
      expect([400, 404]).toContain(badPath.status);
      const encodedBackslash = await fetch(`${base}/api/over/deals/x%5c..%5cy`);
      expect(encodedBackslash.status).toBe(400);
      const unknownRoute = await fetch(`${base}/api/over/admin/secret`);
      expect(unknownRoute.status).toBe(400);
      expect(upstreamCalls).toBe(1);

      // Async SSE verify job
      db.upsertListings([{ sourceId: 'sse1', street: 'ביאליק', houseNumber: '10', city: 'רמת גן', price: 2400000, rooms: 3, sqm: 70 }]);
      const jobRes = await fetch(`${base}/api/listings/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ async: true })
      });
      expect(jobRes.status).toBe(202);
      const jobBody = await jobRes.json();
      expect(jobBody.streamUrl).toContain('/api/jobs/');

      const sseRes = await fetch(`${base}${jobBody.streamUrl}`);
      expect(sseRes.status).toBe(200);
      const sseText = await sseRes.text();
      expect(sseText).toContain('event: completed');
      expect(sseText).toContain('sse1');
    } finally {
      await srv.close();
      db.close();
    }
  });

  it('Client hydration barrier prevents premature PUT overwrite, preserves collector state, and flushes keepalive', async () => {
    const dir = makeTempDir();
    const distDir = path.join(dir, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), htmlTemplate, 'utf8');

    const db = createAppDb({ dbPath: path.join(dir, 'e2e.db') });
    db.saveSimulatorState({ ...SimEngine.createDefaultState(), propertyPrice: 3150000 });
    db.upsertListings([{ sourceId: 'existing1', street: 'ביאליק', houseNumber: '1', city: 'רמת גן', price: 2100000, rooms: 3, sqm: 65 }]);

    const srv = createAppServer({
      rootDir: dir,
      distDir,
      db,
      logger: createServerLogger({ logFile: path.join(dir, 'app.jsonl') }),
      port: 0,
      skipBuildCheck: true
    });
    const info = await srv.start();

    try {
      const base = `http://127.0.0.1:${info.port}`;
      const dom = new JSDOM(htmlTemplate, { url: `${base}/` });
      if (dom.window.HTMLCanvasElement) {
        dom.window.HTMLCanvasElement.prototype.getContext = () => null;
      }

      const logger = createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
      const store = createStore({ simEngine: SimEngine, storageImpl: null, logger });
      const apiClient = createApiClient({ baseUrl: base, fetchImpl: globalThis.fetch, window: dom.window, logger });

      const app = bootstrapClientApp({
        document: dom.window.document,
        window: dom.window,
        appLogger: logger,
        appStore: store,
        apiClient,
        enableServerLogs: false
      });

      await app.readyPromise;
      await new Promise((r) => setTimeout(r, 40));

      // Server state 3,150,000 must NOT have been overwritten during boot!
      expect(store.getState().propertyPrice).toBe(3150000);
      expect(dom.window.document.getElementById('num-property-price').value).toBe('3150000');

      // Importing a new listing via client persists alongside existing1 in SQLite
      app.dealRankerUI.importRawListings(
        [{ sourceId: 'colNew1', street: 'הרואה', houseNumber: '22', city: 'רמת גן', price: 2480000, rooms: 3, sqm: 74 }],
        'collector'
      );
      await new Promise((r) => setTimeout(r, 40));
      expect(db.getListings()).toHaveLength(2);

      // Modify slider via UI & loadPreset, then flush immediately and confirm SQLite persists
      app.simulatorUI.loadPreset('test3');
      expect(store.getState().mode).toBe('kablan');
      await app.flushStateSave(true);
      expect(db.getSimulatorState().mode).toBe('kablan');

      app.simulatorUI.syncFromNumber('propertyPrice', 3450000);
      await app.flushStateSave(true);
      expect(db.getSimulatorState().propertyPrice).toBe(3450000);

      app.destroy();
    } finally {
      await srv.close();
      db.close();
    }
  });

  it('/api/over/* returns 502 on malformed JSON, DELETE /api/listings clears searchMeta, multi-city GIS isolates caches, SSE client & log forwarder work end-to-end', async () => {
    const dir = makeTempDir();
    const distDir = path.join(dir, 'dist');
    const logFile = path.join(dir, 'data/logs/app.jsonl');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), htmlTemplate, 'utf8');

    const gisCitiesBboxRequested = [];
    const multiMockOver = {
      async searchDeals() { return { ok: true, data: [] }; },
      async lookupAddress({ city, street, number }) {
        const isTlv = city && city.includes('תל');
        return {
          ok: true,
          first: {
            identity: {
              gush: isTlv ? '7001' : '6204',
              helka: isTlv ? '10' : '410',
              point: isTlv ? { lon: 34.775, lat: 32.075 } : { lon: 34.815, lat: 32.075 }
            },
            streets: [street],
            addresses: [`${street} ${number}`],
            gazetteer: { building_year_min: 1968, dwellings: 12 }
          }
        };
      },
      async getParcelDeals() { return { ok: true, data: [] }; },
      async getUrbanRenewalPolygonsInBbox(minLon, minLat, maxLon, maxLat) {
        gisCitiesBboxRequested.push({ minLon, minLat, maxLon, maxLat });
        return {
          ok: true,
          data: {
            type: 'FeatureCollection',
            features: [{
              type: 'Feature',
              properties: { ShemMitcha: 'מתחם בדיקה', taarichTok: '2022-01-01' },
              geometry: {
                type: 'Polygon',
                coordinates: [[[minLon, minLat], [maxLon, minLat], [maxLon, maxLat], [minLon, maxLat], [minLon, minLat]]]
              }
            }]
          }
        };
      }
    };

    const serverLogger = createServerLogger({ logFile });
    const db = createAppDb({ dbPath: path.join(dir, 'multi.db'), logger: serverLogger });
    const srv = createAppServer({
      rootDir: dir,
      distDir,
      db,
      logger: serverLogger,
      overApi: multiMockOver,
      upstreamFetch: async () => new Response('<html>Maintenance</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
      port: 0,
      skipBuildCheck: true
    });
    const info = await srv.start();

    try {
      const base = `http://127.0.0.1:${info.port}`;

      // 1. Upstream non-JSON 200 returns clean 502 instead of 500
      const badJsonRes = await fetch(`${base}/api/over/deals/settlements`);
      expect(badJsonRes.status).toBe(502);
      expect((await badJsonRes.json()).error).toContain('malformed JSON');

      // 2. DELETE /api/listings clears searchMeta in SQLite too
      db.upsertListings(
        [{ sourceId: 's1', street: 'ביאליק', houseNumber: '10', city: 'רמת גן', price: 2400000, rooms: 3, sqm: 70 }],
        { rg_key: { searchKey: 'rg_key', totalPages: 5, capturedPages: [1, 2] } }
      );
      expect(db.getRankerMeta().searchMeta.rg_key.totalPages).toBe(5);
      const delRes = await fetch(`${base}/api/listings`, { method: 'DELETE' });
      expect(delRes.status).toBe(200);
      expect(db.getListings()).toHaveLength(0);
      expect(Object.keys(db.getRankerMeta().searchMeta || {})).toHaveLength(0);

      // 3. Multi-city verify splits Tel Aviv and Ramat Gan into separate canonical GIS bbox lookups
      db.upsertListings([
        { sourceId: 'rg1', street: 'ביאליק', houseNumber: '10', city: 'רמת גן', price: 2400000, rooms: 3, sqm: 70 },
        { sourceId: 'tlv1', street: 'דיזנגוף', houseNumber: '100', city: 'תל אביב -יפו', price: 3200000, rooms: 3, sqm: 72 }
      ]);

      // Exercise client apiClient.verifyListings({ onProgress }) SSE path via a fetch-backed EventSource shim
      class FetchEventSource {
        constructor(url) {
          this.handlers = new Map();
          this.closed = false;
          this._run(url);
        }
        addEventListener(evt, fn) {
          if (!this.handlers.has(evt)) this.handlers.set(evt, []);
          this.handlers.get(evt).push(fn);
        }
        _emit(evt, data) {
          for (const fn of (this.handlers.get(evt) || [])) fn({ data });
        }
        close() { this.closed = true; }
        async _run(url) {
          try {
            const resp = await fetch(url);
            const txt = await resp.text();
            for (const block of txt.split('\n\n')) {
              if (!block.trim()) continue;
              const evMatch = block.match(/^event:\s*(.+)$/m);
              const dataMatch = block.match(/^data:\s*(.+)$/m);
              if (evMatch && dataMatch) this._emit(evMatch[1].trim(), dataMatch[1].trim());
            }
          } catch (err) {
            this._emit('error', JSON.stringify({ error: err.message }));
          }
        }
      }

      const clientLogger = createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
      const clientStore = createStore({ simEngine: SimEngine, storageImpl: null, logger: clientLogger });
      const apiClient = createApiClient({
        baseUrl: base,
        fetchImpl: globalThis.fetch,
        EventSourceImpl: FetchEventSource,
        logger: clientLogger
      });

      const progressEvents = [];
      const itemEvents = [];
      const verifySseRes = await apiClient.verifyListings({
        onProgress: (p) => progressEvents.push(p),
        onItem: (it) => itemEvents.push(it)
      });
      expect(verifySseRes.ok).toBe(true);
      expect(verifySseRes.listings).toHaveLength(2);
      expect(progressEvents.length).toBeGreaterThanOrEqual(2);
      expect(progressEvents.some((p) => p.completed === 2 && p.total === 2)).toBe(true);
      expect(itemEvents).toHaveLength(2);
      expect(gisCitiesBboxRequested).toHaveLength(2);
      expect(db.getStats().gisCache).toBe(2);

      // 4. Client createServerLogForwarder posts structured entries (NOT 'log' strings!)
      const dom = new JSDOM(htmlTemplate, { url: `${base}/` });
      if (dom.window.HTMLCanvasElement) dom.window.HTMLCanvasElement.prototype.getContext = () => null;
      const app = bootstrapClientApp({
        document: dom.window.document,
        window: dom.window,
        appLogger: clientLogger,
        appStore: clientStore,
        apiClient,
        enableServerLogs: true
      });
      await app.readyPromise;
      // Trigger an error entry to force immediate log flush to base/api/logs -> actually fetchImpl in log forwarder uses relative '/api/logs' in JSDOM
      // So verify via apiClient.sendLogs + serverLogger directly, and verify listener forwards object entry when win.fetch handles relative path:
      const forwardedBodies = [];
      const dom2 = new JSDOM(htmlTemplate, { url: `${base}/` });
      if (dom2.window.HTMLCanvasElement) dom2.window.HTMLCanvasElement.prototype.getContext = () => null;
      dom2.window.fetch = async (u, init) => {
        if (String(u) === '/api/logs' && init?.body) forwardedBodies.push(JSON.parse(init.body));
        return fetch(`${base}${u}`, init);
      };
      const fwdLogger = createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
      const fwdApp = bootstrapClientApp({
        document: dom2.window.document,
        window: dom2.window,
        appLogger: fwdLogger,
        appStore: createStore({ simEngine: SimEngine, storageImpl: null, logger: fwdLogger }),
        apiClient: createApiClient({ baseUrl: base, fetchImpl: globalThis.fetch, window: dom2.window, logger: fwdLogger }),
        enableServerLogs: true
      });
      await fwdApp.readyPromise;
      fwdLogger.error('test-forwarder', 'real_structured_event', { detail: 'preserved' });
      await new Promise((r) => setTimeout(r, 40));

      expect(forwardedBodies.length).toBeGreaterThan(0);
      const errEntry = forwardedBodies.flatMap((b) => b.entries).find((e) => e.event === 'real_structured_event');
      expect(errEntry).toBeDefined();
      expect(errEntry.module).toBe('test-forwarder');
      expect(errEntry.meta.detail).toBe('preserved');

      const serverLogMatches = serverLogger.queryLogs({ module: 'test-forwarder' });
      expect(serverLogMatches).toHaveLength(1);
      expect(serverLogMatches[0].event).toBe('real_structured_event');

      app.destroy();
      fwdApp.destroy();
    } finally {
      await srv.close();
      db.close();
    }
  });

  it('retryFailed: true defaults bypassParcelCache to true so stale parcel_cache entries are bypassed, while explicit bypassParcelCache: false still overrides', async () => {
    const dir = makeTempDir();
    const distDir = path.join(dir, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<html></html>', 'utf8');

    const db = createAppDb({ dbPath: path.join(dir, 'retry-bypass.db') });
    const mockOver = makeMockOverApi();
    const srv = createAppServer({
      rootDir: dir,
      distDir,
      db,
      logFile: path.join(dir, 'app.jsonl'),
      overApi: mockOver,
      port: 0,
      skipBuildCheck: true
    });
    const info = await srv.start();

    try {
      const base = `http://127.0.0.1:${info.port}`;
      const now = Date.now();

      // Seed stale parcel_cache entries (building_year_min: 1998 / 1999) for two addresses
      db.parcelCacheAdapter.set('רמת גן|ביאליק|10', {
        cachedAt: now,
        dossier: {
          identity: { gush: '6204', helka: '410', point: { lon: 34.815, lat: 32.075 } },
          sources: { gazetteer: { fields: { building_year_min: 1998, building_year_max: 1998, n_dwellings: 8, floors_max: 4 } } },
          stat_area: { socio: { eshkol: 7 } }
        },
        rawDeals: []
      });
      db.parcelCacheAdapter.set('רמת גן|הרואה|20', {
        cachedAt: now,
        dossier: {
          identity: { gush: '6204', helka: '411', point: { lon: 34.815, lat: 32.075 } },
          sources: { gazetteer: { fields: { building_year_min: 1999, building_year_max: 1999, n_dwellings: 8, floors_max: 4 } } },
          stat_area: { socio: { eshkol: 7 } }
        },
        rawDeals: []
      });

      const up = db.upsertListings([
        { sourceId: 'ok1', street: 'רוטשילד', houseNumber: '1', city: 'רמת גן', price: 2200000, rooms: 3, sqm: 65 },
        { sourceId: 'retry1', street: 'ביאליק', houseNumber: '10', city: 'רמת גן', price: 2400000, rooms: 3, sqm: 70 },
        { sourceId: 'retry2', street: 'הרואה', houseNumber: '20', city: 'רמת גן', price: 2500000, rooms: 3, sqm: 72 }
      ]);
      const cidOk = up.listings.find((l) => l.sourceId === 'ok1').canonicalId;
      const cid1 = up.listings.find((l) => l.sourceId === 'retry1').canonicalId;
      const cid2 = up.listings.find((l) => l.sourceId === 'retry2').canonicalId;

      db.mergeListingGov(cidOk, { status: 'verified', gisStatus: 'approved', buildingYearMin: 1970 });
      db.mergeListingGov(cid1, { status: 'api_error', gisStatus: 'unknown', error: 'timeout' });
      db.mergeListingGov(cid2, { status: 'verified', gisStatus: 'approved', buildingYearMin: 1999 });

      // 1. UI "Retry Failed" sends { retryFailed: true } without canonicalIds -> skips ok1/retry2, retries retry1, and bypasses stale parcel_cache
      const res1 = await fetch(`${base}/api/listings/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ retryFailed: true })
      });
      expect(res1.status).toBe(200);
      const body1 = await res1.json();
      expect(body1.processedCount).toBe(1);
      expect(body1.scorecard.cacheHits).toBe(0);
      expect(body1.scorecard.cacheMisses).toBe(1);
      expect(mockOver.getCounts().addressCalls).toBe(1);
      const updated1 = body1.listings.find((l) => l.canonicalId === cid1);
      expect(updated1.gov.status).toBe('verified');
      expect(updated1.gov.buildingYearMin).toBe(1968);
      expect(updated1.gov.fromParcelCache).toBeUndefined();

      // 2. Explicit bypassParcelCache: false must override retryFailed: true and still read parcel_cache
      db.mergeListingGov(cid2, { status: 'verified', gisStatus: 'gis_error', buildingYearMin: 1999 });
      const res2 = await fetch(`${base}/api/listings/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ retryFailed: true, bypassParcelCache: false })
      });
      expect(res2.status).toBe(200);
      const body2 = await res2.json();
      expect(body2.processedCount).toBe(1);
      expect(body2.scorecard.cacheHits).toBe(1);
      expect(body2.scorecard.cacheMisses).toBe(0);
      expect(mockOver.getCounts().addressCalls).toBe(1); // No new address API call
      const updated2 = body2.listings.find((l) => l.canonicalId === cid2);
      expect(updated2.gov.fromParcelCache).toBe(true);
      expect(updated2.gov.buildingYearMin).toBe(1999);
    } finally {
      await srv.close();
      db.close();
    }
  });

  it('subscribeJobStream flushes SSE headers and emits : connected immediately for running jobs before first listing completes', async () => {
    const dir = makeTempDir();
    const distDir = path.join(dir, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<html></html>', 'utf8');

    /** @type {() => void} */
    let releaseLookup = () => {};
    const lookupGate = new Promise((resolve) => {
      releaseLookup = () => resolve(undefined);
    });
    /** @type {() => void} */
    let lookupStartedResolve = () => {};
    const lookupStarted = new Promise((resolve) => {
      lookupStartedResolve = () => resolve(undefined);
    });

    const baseMock = makeMockOverApi();
    const slowOverApi = {
      ...baseMock,
      async lookupAddress(args) {
        lookupStartedResolve();
        await lookupGate;
        return baseMock.lookupAddress(args);
      }
    };

    const db = createAppDb({ dbPath: path.join(dir, 'sse-flush.db') });
    const srv = createAppServer({
      rootDir: dir,
      distDir,
      db,
      logFile: path.join(dir, 'app.jsonl'),
      overApi: slowOverApi,
      port: 0,
      skipBuildCheck: true
    });
    const info = await srv.start();

    try {
      const base = `http://127.0.0.1:${info.port}`;
      db.upsertListings([
        { sourceId: 'sse_slow_1', street: 'ביאליק', houseNumber: '10', city: 'רמת גן', price: 2400000, rooms: 3, sqm: 70 }
      ]);

      const startRes = await fetch(`${base}/api/listings/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ async: true })
      });
      expect(startRes.status).toBe(202);
      const { streamUrl } = await startRes.json();

      // Wait until verification is actively blocked in lookupAddress
      await lookupStarted;

      // Connect to SSE stream while job is still running and 0 listings have completed
      const sseResp = await Promise.race([
        fetch(`${base}${streamUrl}`),
        new Promise((_, reject) => setTimeout(() => reject(new Error('SSE headers timed out before first listing completed')), 1500))
      ]);
      expect(sseResp.status).toBe(200);
      expect(sseResp.headers.get('content-type')).toContain('text/event-stream');

      const reader = sseResp.body.getReader();
      const decoder = new TextDecoder();
      const firstRead = await Promise.race([
        reader.read(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('SSE initial : connected chunk timed out')), 1500))
      ]);
      expect(firstRead.done).toBe(false);
      let fullStreamText = decoder.decode(firstRead.value, { stream: true });
      expect(fullStreamText).toContain(': connected\n\n');

      // Now unblock lookupAddress and verify progress + completed events arrive cleanly
      releaseLookup();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        fullStreamText += decoder.decode(value, { stream: true });
      }
      fullStreamText += decoder.decode();
      expect(fullStreamText).toContain('event: progress');
      expect(fullStreamText).toContain('event: completed');
      expect(fullStreamText).toContain('sse_slow_1');
    } finally {
      releaseLookup?.();
      await srv.close();
      db.close();
    }
  });

  it('retryFailed: true bypasses over_http_cache & memCache for address_not_found, and POST /api/caches/clear clears enrichService memCache', async () => {
    const dir = makeTempDir();
    const distDir = path.join(dir, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<html></html>', 'utf8');

    const db = createAppDb({ dbPath: path.join(dir, 'http-cache-retry.db') });
    let addrFetchCalls = 0;
    const cachedOverApi = createOverClient({
      cacheAdapter: {
        get: (key) => db.getOverHttpCache(key)?.data ?? null,
        set: (key, value, ttlMs) => db.setOverHttpCache(key, value, ttlMs),
        clear: () => db.clearCaches()
      },
      fetchImpl: async (url) => {
        const u = String(url);
        if (u.includes('/nadlan/address')) {
          addrFetchCalls++;
          if (addrFetchCalls === 1 || addrFetchCalls === 3) {
            return new Response(JSON.stringify({ data: [] }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' }
            });
          }
          return new Response(JSON.stringify({
            data: [{
              identity: { gush: '6204', helka: '410', point: { lon: 34.815, lat: 32.075 } },
              sources: { gazetteer: { fields: { building_year_min: 1968, n_dwellings: 12, floors_max: 3 } } },
              stat_area: { socio: { eshkol: 7 } }
            }]
          }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        if (u.includes('/deals')) {
          return new Response(JSON.stringify({ data: [] }), { status: 200, headers: { 'Content-Type': 'application/json' } });
        }
        return new Response(JSON.stringify({ type: 'FeatureCollection', features: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
    });

    const srv = createAppServer({
      rootDir: dir,
      distDir,
      db,
      logFile: path.join(dir, 'app.jsonl'),
      overApi: cachedOverApi,
      port: 0,
      skipBuildCheck: true
    });
    const info = await srv.start();

    try {
      const base = `http://127.0.0.1:${info.port}`;
      db.upsertListings([
        { sourceId: 'nf_1', street: 'ביאליק', houseNumber: '10', city: 'רמת גן', price: 2400000, rooms: 3, sqm: 70 }
      ]);

      // 1. Initial verify caches 200 OK { data: [] } in both memCache & over_http_cache -> address_not_found
      const res1 = await (await fetch(`${base}/api/listings/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      })).json();
      expect(res1.listings[0].gov.status).toBe('address_not_found');
      expect(addrFetchCalls).toBe(1);

      // 2. Retry Failed bypasses memCache & over_http_cache and upgrades to verified
      const res2 = await (await fetch(`${base}/api/listings/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ retryFailed: true })
      })).json();
      expect(addrFetchCalls).toBe(2);
      expect(res2.listings[0].gov.status).toBe('verified');
      expect(res2.listings[0].gov.buildingYearMin).toBe(1968);
      expect(res2.listings[0].gov.eshkol).toBe(7);

      // 3. Re-seed address_not_found via forceAll, then POST /api/caches/clear must wipe memCache + SQLite
      const res3 = await (await fetch(`${base}/api/listings/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ forceAll: true, bypassParcelCache: true, bypassHttpCache: true })
      })).json();
      expect(addrFetchCalls).toBe(3);
      expect(res3.listings[0].gov.status).toBe('address_not_found');

      const clr = await fetch(`${base}/api/caches/clear`, { method: 'POST' });
      expect(clr.status).toBe(200);

      // Even with bypassHttpCache: false and bypassParcelCache: false, cleared memCache forces upstream fetch #4
      const res4 = await (await fetch(`${base}/api/listings/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ retryFailed: true, bypassParcelCache: false, bypassHttpCache: false })
      })).json();
      expect(addrFetchCalls).toBe(4);
      expect(res4.listings[0].gov.status).toBe('verified');
    } finally {
      await srv.close();
      db.close();
    }
  });

  it('srv.close() resolves promptly with an active open SSE stream and malformed jobId returns 400', async () => {
    const dir = makeTempDir();
    const distDir = path.join(dir, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<html></html>', 'utf8');

    let releaseLookup = () => {};
    const lookupGate = new Promise((resolve) => {
      releaseLookup = () => resolve(undefined);
    });
    let lookupStartedResolve = () => {};
    const lookupStarted = new Promise((resolve) => {
      lookupStartedResolve = () => resolve(undefined);
    });

    const slowOverApi = {
      ...makeMockOverApi(),
      async lookupAddress(args) {
        lookupStartedResolve();
        await lookupGate;
        return makeMockOverApi().lookupAddress(args);
      }
    };

    const db = createAppDb({ dbPath: path.join(dir, 'sse-close.db') });
    const srv = createAppServer({
      rootDir: dir,
      distDir,
      db,
      logFile: path.join(dir, 'app.jsonl'),
      overApi: slowOverApi,
      port: 0,
      skipBuildCheck: true
    });
    const info = await srv.start();

    try {
      const base = `http://127.0.0.1:${info.port}`;

      const badJobRes = await fetch(`${base}/api/jobs/%E0%A4%A/stream`);
      expect(badJobRes.status).toBe(400);

      db.upsertListings([
        { sourceId: 'close_sse_1', street: 'ביאליק', houseNumber: '10', city: 'רמת גן', price: 2400000, rooms: 3, sqm: 70 }
      ]);
      const startRes = await fetch(`${base}/api/listings/verify`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ async: true })
      });
      const { streamUrl } = await startRes.json();
      await lookupStarted;

      const sseResp = await fetch(`${base}${streamUrl}`);
      const reader = sseResp.body.getReader();
      await reader.read();

      const closeResult = await Promise.race([
        srv.close().then(() => 'closed'),
        new Promise((resolve) => setTimeout(() => resolve('timed_out'), 1000))
      ]);
      expect(closeResult).toBe('closed');
      await reader.cancel().catch((err) => {
        void err;
      });
    } finally {
      releaseLookup();
      await srv.close();
      db.close();
    }
  });

  it('DELETE /api/listings supports scoped canonicalIds & searchKeys removal and auto-wipes searchMeta when 0 listings remain', async () => {
    const dir = makeTempDir();
    const distDir = path.join(dir, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<html></html>', 'utf8');
    const db = createAppDb({ dbPath: path.join(dir, 'scoped-del.db') });
    db.upsertListings([
      { canonicalId: 'yad2:rg_1', sourceId: 'rg_1', city: 'רמת גן', street: 'ביאליק', price: 2100000, sqm: 68, rooms: 3 },
      { canonicalId: 'yad2:rh_1', sourceId: 'rh_1', city: 'רחובות', street: 'הרצל', price: 1850000, sqm: 72, rooms: 3 }
    ], {
      'search_rg': { searchKey: 'search_rg', totalResults: 1, capturedPages: [1] },
      'search_rh': { searchKey: 'search_rh', totalResults: 6, capturedPages: [1, 2] }
    });

    const srv = createAppServer({ db, distDir, skipBuildCheck: true, logFile: path.join(dir, 'app.jsonl'), port: 0, host: '127.0.0.1', rootDir: dir });
    const started = await srv.start();
    const base = started.url;

    try {
      // 1. Scoped delete of Rehovot with its searchKey removes ONLY rh_1 and search_rh while keeping Ramat Gan
      const delScoped = await fetch(`${base}/api/listings`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', Origin: base },
        body: JSON.stringify({ canonicalIds: ['yad2:rh_1'], searchKeys: ['search_rh'] })
      });
      expect(delScoped.status).toBe(200);
      const bodyScoped = await delScoped.json();
      expect(bodyScoped.removedCount).toBe(1);
      expect(db.getListings().map((l) => l.canonicalId)).toEqual(['yad2:rg_1']);
      expect(db.getRankerMeta().searchMeta?.search_rg).toBeTruthy();
      expect(db.getRankerMeta().searchMeta?.search_rh).toBeUndefined();

      // 2. Scoped delete of the LAST remaining listing auto-wipes all residual searchMeta
      const delLastScoped = await fetch(`${base}/api/listings`, {
        method: 'DELETE',
        headers: { 'Content-Type': 'application/json', Origin: base },
        body: JSON.stringify({ canonicalIds: ['yad2:rg_1'] })
      });
      expect(delLastScoped.status).toBe(200);
      expect(db.getListings()).toEqual([]);
      expect(db.getRankerMeta().searchMeta).toEqual({});
    } finally {
      await srv.close();
      db.close();
    }
  });

  it('SQLite lifecycle helpers: setListingStarred, markListingDelisted & 2-miss applyFullSweepAbsence preserve gov/llm and expose HTTP endpoints', async () => {
    const dir = makeTempDir();
    const distDir = path.join(dir, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<html></html>', 'utf8');

    const db = createAppDb({ dbPath: path.join(dir, 'lifecycle.db') });
    db.upsertListings([
      {
        canonicalId: 'yad2:lc_1',
        sourceId: 'lc_1',
        url: 'https://www.yad2.co.il/realestate/item/lc_1',
        city: 'רמת גן',
        street: 'ביאליק',
        houseNumber: '10',
        price: 2100000,
        rooms: 3,
        sqm: 70,
        sourceSearchKeys: ['search_k1']
      },
      {
        canonicalId: 'yad2:lc_2',
        sourceId: 'lc_2',
        url: 'https://www.yad2.co.il/realestate/item/lc_2',
        city: 'רמת גן',
        street: 'הרואה',
        houseNumber: '15',
        price: 2200000,
        rooms: 3,
        sqm: 72,
        sourceSearchKeys: ['search_k1']
      }
    ]);
    db.mergeListingGov('yad2:lc_1', { status: 'verified', gisStatus: 'approved', gush: '6204', helka: '10' });
    db.mergeListingLlm('yad2:lc_1', { pb_stage_claimed: 'approved', red_flags: [] });

    // 1. Star toggle preserves gov & llm
    const starredRes = db.setListingStarred('yad2:lc_1', true);
    expect(starredRes?.starred).toBe(true);
    expect(starredRes?.gov?.gisStatus).toBe('approved');
    expect(starredRes?.llm?.pb_stage_claimed).toBe('approved');

    // 2. applyFullSweepAbsence: 1st miss leaves lc_2 active (missedFullSweeps=1); 2nd miss delists lc_2
    const abs1 = db.applyFullSweepAbsence('search_k1', new Set(['yad2:lc_1']), '2026-12-08T10:00:00Z');
    expect(abs1).toEqual({ missedCount: 1, delistedIds: [] });
    expect(db.getListingById('yad2:lc_2')).toMatchObject({ listingStatus: 'active', missedFullSweeps: 1 });

    const abs2 = db.applyFullSweepAbsence('search_k1', new Set(['yad2:lc_1']), '2026-12-09T10:00:00Z');
    expect(abs2).toEqual({ missedCount: 1, delistedIds: ['yad2:lc_2'] });
    expect(db.getListingById('yad2:lc_2')).toMatchObject({
      listingStatus: 'delisted',
      delistedReason: 'missing_from_full_sweep',
      missedFullSweeps: 2
    });

    // 3. markListingDelisted marks manually without clobbering gov
    const delisted1 = db.markListingDelisted('yad2:lc_1', { delistedAt: '2026-12-10T10:00:00Z', reason: 'yad2_removed' });
    expect(delisted1?.listingStatus).toBe('delisted');
    expect(delisted1?.gov?.gisStatus).toBe('approved');

    // 4. HTTP routes: POST /api/listings/:id/star & POST /api/yad2/watchlist/refresh
    const srv = createAppServer({ db, distDir, skipBuildCheck: true, logFile: path.join(dir, 'app.jsonl'), port: 0, rootDir: dir });
    const info = await srv.start();
    try {
      const base = `http://127.0.0.1:${info.port}`;
      const starHttp = await fetch(`${base}/api/listings/yad2%3Alc_1/star`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base },
        body: JSON.stringify({ starred: false })
      });
      expect(starHttp.status).toBe(200);
      expect((await starHttp.json()).listing.starred).toBe(false);

      const missingStar = await fetch(`${base}/api/listings/yad2%3Anope/star`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base },
        body: JSON.stringify({ starred: true })
      });
      expect(missingStar.status).toBe(404);

      const wlResp = await fetch(`${base}/api/yad2/watchlist/refresh`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: base },
        body: JSON.stringify({ scopeSpec: { mode: 'all' } })
      });
      expect(wlResp.status).toBe(202);
      const wlBody = await wlResp.json();
      expect(wlBody.jobType).toBe('watchlist_refresh');
      expect(wlBody.streamUrl).toContain('/api/yad2/jobs/');

      const sseRes = await fetch(`${base}${wlBody.streamUrl}`);
      expect(sseRes.status).toBe(200);
      const sseText = await sseRes.text();
      expect(sseText).toContain('event: completed');
    } finally {
      await srv.close();
      db.close();
    }
  });
});
