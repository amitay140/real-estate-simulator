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
            point: { lon: 34.815, lat: 32.075 }
          },
          streets: [street],
          addresses: [`${street} ${number}`],
          gazetteer: { building_year_min: 1968, building_year_max: 1968, dwellings: 12, floors_max: 3 },
          socioEconomic: { eshkol: 7 }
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

  it('Client hydration barrier prevents premature PUT overwrite, replays queued extension sync, and flushes keepalive', async () => {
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

      const sentAck = [];
      const origPostMessage = dom.window.postMessage.bind(dom.window);
      dom.window.postMessage = (msg, targetOrigin) => {
        if (msg && msg.type === 'RE_SIM_SYNC_ACK') sentAck.push(msg);
        return origPostMessage(msg, targetOrigin || '*');
      };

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

      // Dispatch early extension sync BEFORE await app.readyPromise resolves!
      app.dealRankerUI.handleExtensionSyncMessage(/** @type {any} */ ({
        data: {
          type: 'RE_SIM_EXTENSION_SYNC',
          protocolVersion: 2,
          msgId: 'early_boot_1',
          listings: [{ sourceId: 'extNew1', street: 'הרואה', houseNumber: '22', city: 'רמת גן', price: 2480000, rooms: 3, sqm: 74 }]
        }
      }));
      expect(sentAck).toHaveLength(0);

      await app.readyPromise;
      await new Promise((r) => setTimeout(r, 40));

      // Server state 3,150,000 must NOT have been overwritten during boot!
      expect(store.getState().propertyPrice).toBe(3150000);
      expect(dom.window.document.getElementById('num-property-price').value).toBe('3150000');

      // Queued extension sync was replayed, ACKed, and persisted alongside existing1!
      expect(sentAck).toHaveLength(1);
      expect(sentAck[0].ackMsgId).toBe('early_boot_1');
      expect(db.getListings()).toHaveLength(2);

      // Modify slider via UI & flush immediately on pagehide/flushStateSave(true)
      app.simulatorUI.syncFromNumber('propertyPrice', 3450000);
      await app.flushStateSave(true);
      expect(db.getSimulatorState().propertyPrice).toBe(3450000);

      app.destroy();
    } finally {
      await srv.close();
      db.close();
    }
  });
});
