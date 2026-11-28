import { describe, it, expect } from 'vitest';
import { createClient } from '../src/core/over-api.js';
import { createLogger } from '../src/core/app-logger.js';

describe('OverAPI — Caching, Pagination, Backoff & Resilience', () => {
  it('Caching prevents duplicate network requests for identical queries', async () => {
    let fetchCalls = 0;
    const mockFetch = async () => {
      fetchCalls++;
      return {
        ok: true,
        status: 200,
        json: async () => ({
          settlement: 'רמת גן',
          settlement_code: 8600,
          neighbourhoods: [{ name: 'הלל', parcels: 120 }],
          stat_areas: []
        })
      };
    };

    const client = createClient({ fetchImpl: mockFetch, storageImpl: null });
    const r1 = await client.getAreas('רמת גן');
    const r2 = await client.getAreas('רמת גן');
    expect(r1.ok && r2.ok).toBe(true);
    expect(r1.fromCache).toBe(false);
    expect(r2.fromCache).toBe(true);
    expect(fetchCalls).toBe(1);
  });

  it('Pagination stops cleanly at maxRows or short final page', async () => {
    const urls = [];
    const mockFetch = async (url) => {
      urls.push(url);
      const isSecondPage = url.includes('offset=2');
      const data = isSecondPage
        ? [{ amount: 3000000 }]
        : [{ amount: 2100000 }, { amount: 2500000 }];
      return {
        ok: true,
        status: 200,
        json: async () => ({ data, total: 3 })
      };
    };

    const client = createClient({ fetchImpl: mockFetch, storageImpl: null });
    const res = await client.searchDeals({ settlement: 'רמת גן', neighbourhood: 'הלל' }, { pageSize: 2, maxRows: 6 });
    expect(res.ok).toBe(true);
    expect(res.data).toHaveLength(3);
    expect(urls).toHaveLength(2);

    const cachedRes = await client.searchDeals({ settlement: 'רמת גן', neighbourhood: 'הלל' }, { pageSize: 2, maxRows: 6 });
    expect(cachedRes.fromCache).toBe(true);
    expect(urls).toHaveLength(2);
  });

  it('Graceful degradation when offline, HTTP 500, or malformed JSON (zero rejections)', async () => {
    const offlineClient = createClient({
      fetchImpl: async () => { throw new Error('Network unreachable'); },
      storageImpl: null,
      maxRetries: 0
    });
    const rOff = await offlineClient.getSettlements();
    expect(rOff.ok).toBe(false);
    expect(rOff.offline).toBe(true);

    const http500Client = createClient({
      fetchImpl: async () => ({ ok: false, status: 500, statusText: 'Server Error' }),
      storageImpl: null,
      maxRetries: 0
    });
    const r500 = await http500Client.getSeries({ settlement: 'רמת גן' });
    expect(r500.ok).toBe(false);
    expect(r500.status).toBe(500);

    const badJsonClient = createClient({
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => { throw new SyntaxError('Bad JSON'); } }),
      storageImpl: null
    });
    const rBad = await badJsonClient.getAreas('רמת גן');
    expect(rBad.ok).toBe(false);
    expect(rBad.error).toContain('JSON');
  });

  it('Phase 3 endpoints: lookupAddress uses number=, parcel dossier/deals & GIS bbox work and cache', async () => {
    const requestedUrls = [];
    const mockFetch = async (url) => {
      requestedUrls.push(url);
      if (url.includes('/nadlan/address')) {
        return { ok: true, status: 200, json: async () => ({ data: [{ identity: { gush: 6126, helka: 622 } }] }) };
      }
      if (url.includes('/deals')) {
        return { ok: true, status: 200, json: async () => ({ data: [{ amount: 2500000 }], total: 1 }) };
      }
      if (url.includes('/nadlan/parcel/')) {
        return { ok: true, status: 200, json: async () => ({ data: [{ identity: { gush: 6204, helka: 410 } }] }) };
      }
      if (url.includes('append_gis_urban_renewal')) {
        return { ok: true, status: 200, json: async () => ({ type: 'FeatureCollection', features: [] }) };
      }
      return { ok: false, status: 404 };
    };

    const client = createClient({ fetchImpl: mockFetch, storageImpl: null });
    const aRes = await client.lookupAddress({ city: 'רמת גן', street: 'ביאליק', number: '10' });
    expect(aRes.ok && aRes.first.identity.gush === 6126).toBe(true);
    expect(requestedUrls[0]).toContain('number=10');
    expect(requestedUrls[0]).not.toContain('house=');

    const pRes = await client.getParcelDossier(6204, 410);
    expect(pRes.ok && pRes.data.identity.helka === 410).toBe(true);

    const dRes = await client.getParcelDeals(6204, 410, { limit: 200 });
    expect(dRes.ok && dRes.data.length === 1).toBe(true);

    const gRes1 = await client.getUrbanRenewalPolygons(34.8163, 32.0921, { delta: 0.005 });
    const gRes2 = await client.getUrbanRenewalPolygons(34.8163, 32.0921, { delta: 0.005 });
    expect(gRes1.ok && gRes2.ok && gRes2.fromCache === true).toBe(true);
    expect(requestedUrls[3]).toContain('bbox=');
    expect(requestedUrls).toHaveLength(4);
  });

  it('Retries HTTP 429 (honoring Retry-After) & HTTP 503 with backoff, skips retry on HTTP 404', async () => {
    const sleeps = [];
    let calls429 = 0;
    const mockFetch429 = async () => {
      calls429++;
      if (calls429 === 1) {
        return { ok: false, status: 429, statusText: 'Too Many Requests', headers: { get: (k) => (k.toLowerCase() === 'retry-after' ? '2' : null) } };
      }
      if (calls429 === 2) {
        return { ok: false, status: 503, statusText: 'Service Unavailable', headers: { get: () => null } };
      }
      return { ok: true, status: 200, json: async () => ({ settlement: 'רמת גן', neighbourhoods: [] }) };
    };

    const testLogger = createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
    const client = createClient({
      fetchImpl: mockFetch429,
      storageImpl: null,
      logger: testLogger,
      maxRetries: 2,
      retryBaseDelayMs: 100,
      randomImpl: () => 0,
      sleepImpl: async (ms) => { sleeps.push(ms); }
    });

    const res = await client.getAreas('רמת גן');
    expect(res.ok).toBe(true);
    expect(calls429).toBe(3);
    expect(res.retries).toBe(2);
    expect(sleeps[0]).toBe(2000);
    expect(sleeps[1]).toBe(200);
    expect(testLogger.getLogs({ module: 'over-api' }).some((l) => l.event === 'http_retry')).toBe(true);

    let calls404 = 0;
    const c404 = createClient({
      fetchImpl: async () => { calls404++; return { ok: false, status: 404, statusText: 'Not Found' }; },
      storageImpl: null,
      maxRetries: 2,
      sleepImpl: async () => {}
    });
    const r404 = await c404.getAreas('עיר_דמיונית');
    expect(r404.ok).toBe(false);
    expect(r404.status).toBe(404);
    expect(calls404).toBe(1);
    expect(r404.retries).toBe(0);
  });
});
