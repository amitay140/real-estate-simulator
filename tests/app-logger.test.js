import { describe, it, expect } from 'vitest';
import { createLogger } from '../src/core/app-logger.js';

describe('AppLogger — Observability, Scorecard, Redaction & Extension Logs', () => {
  it('Ring buffer enforces maxEvents, persists to injected sessionStorage, and hydrates cleanly', () => {
    const memSession = {};
    const mockSession = {
      getItem: (k) => (k in memSession ? memSession[k] : null),
      setItem: (k, v) => { memSession[k] = String(v); },
      removeItem: (k) => { delete memSession[k]; }
    };
    const logger = createLogger({ maxEvents: 25, sessionStorageImpl: mockSession, localStorageImpl: null, consoleImpl: null });
    for (let i = 1; i <= 40; i++) {
      logger.info('test-mod', 'evt_' + i, { idx: i });
    }
    logger.flushPersist();
    const logs = logger.getLogs();
    expect(logs).toHaveLength(25);
    expect(logs[0].event).toBe('evt_16');
    expect(logs[24].event).toBe('evt_40');
    expect(logs[0].ts).toBeTruthy();
    expect(typeof logs[0].seq).toBe('number');
    expect(logs[0].module).toBe('test-mod');

    const logger2 = createLogger({ maxEvents: 25, sessionStorageImpl: mockSession, localStorageImpl: null, consoleImpl: null });
    expect(logger2.getLogs()).toHaveLength(25);
    expect(logger2.getLogs()[24].event).toBe('evt_40');
  });

  it('?debug=1 enables Debug Mode, captures global errors, and redacts secrets in Debug Bundle', () => {
    const consoleCalls = [];
    const mockConsole = {
      info: (...a) => consoleCalls.push(['info', ...a]),
      warn: (...a) => consoleCalls.push(['warn', ...a]),
      error: (...a) => consoleCalls.push(['error', ...a]),
      debug: (...a) => consoleCalls.push(['debug', ...a]),
      log: (...a) => consoleCalls.push(['log', ...a])
    };
    const logger = createLogger({
      sessionStorageImpl: null,
      localStorageImpl: null,
      locationImpl: { protocol: 'http:', pathname: '/', search: '?debug=1' },
      consoleImpl: mockConsole
    });
    expect(logger.isDebugMode()).toBe(true);

    const handlers = {};
    logger.installGlobalHandlers({ addEventListener: (t, fn) => { handlers[t] = fn; } });
    handlers.error({ message: 'Boom', filename: 'app.js', lineno: 42 });
    handlers.unhandledrejection({ reason: new Error('Rejected promise') });
    expect(logger.getStats().errors).toBe(2);
    expect(consoleCalls.length).toBeGreaterThanOrEqual(2);

    logger.info('llm', 'request', { apiKey: 'AIzaSySecretKey123456789012345', url: 'https://api.test/v1?key=SECRET999&x=1' });
    const bundle = logger.buildDebugBundle({ stateSnapshot: { geminiApiKey: 'top-secret' } });
    const serialized = JSON.stringify(bundle);
    expect(serialized).not.toContain('AIzaSySecretKey');
    expect(serialized).not.toContain('SECRET999');
    expect(serialized).not.toContain('top-secret');
    expect(bundle.schemaVersion).toBe(1);
    expect(Array.isArray(bundle.logs)).toBe(true);
  });

  it('Pipeline Scorecard tracks metrics, cacheHitRate, and collectorHealth telemetry', () => {
    const logger = createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
    const runId = logger.startRun('deal-ranker', { city: 'רמת גן' });
    logger.updateRun(runId, { total: 10, verified: 8, unverified: 2, gisInside: 3, gisCallMs: 140, benchmarksLoaded: 2 });
    logger.incRunMetric(runId, 'cacheHits', 6);
    logger.incRunMetric(runId, 'cacheMisses', 4);
    logger.incRunMetric(runId, 'retries', 1);
    const done = logger.endRun(runId);

    expect(done.status).toBe('completed');
    expect(done.cacheHitRate).toBeCloseTo(60.0, 5);
    expect(done.gisInside).toBe(3);
    expect(done.gisCallMs).toBe(140);
    expect(done.retries).toBe(1);

    const ch = logger.updateCollectorHealth({
      status: 'running',
      activeJobId: 'yad2_test_1',
      searchPagesToday: 4,
      adPagesToday: 9,
      totalStored: 42
    });
    expect(ch.status).toBe('running');
    expect(logger.getCollectorHealth().searchPagesToday).toBe(4);
    expect(logger.getCollectorHealth().totalStored).toBe(42);
    expect(logger.buildDebugBundle().collectorHealth.activeJobId).toBe('yad2_test_1');
  });
});
