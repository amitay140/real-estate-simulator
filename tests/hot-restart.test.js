import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { JSDOM } from 'jsdom';

import { createAppServer } from '../src/server/index.js';
import { createGitInspector } from '../src/server/git-version.js';
import { createServerLogger } from '../src/server/logger.js';
import { createLogger } from '../src/core/app-logger.js';
import SimEngine from '../src/core/sim-engine.js';
import { createStore } from '../src/core/app-store.js';
import MarketEngine from '../src/core/market-engine.js';
import { createClient as createOverClient } from '../src/core/over-api.js';
import Yad2PassiveParser from '../src/core/yad2-parser.js';
import LlmAdParser from '../src/core/llm-ad-parser.js';
import DealRanker from '../src/core/deal-ranker.js';
import { bootstrapClientApp } from '../src/client/main.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');
const htmlTemplate = fs.readFileSync(path.join(repoRoot, 'index.html'), 'utf8');

/** @type {string[]} */
const tempDirs = [];
/** @type {import('node:child_process').ChildProcess[]} */
const spawnedChildren = [];

function makeTempDir(prefix = 're-sim-hot-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * @param {string} cwd
 * @param {string[]} args
 */
function runGit(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

/**
 * @param {string} dir
 * @param {string} filename
 * @param {string} content
 * @param {string} message
 */
function initOrCommit(dir, filename, content, message, isInit = false) {
  if (isInit) {
    runGit(dir, ['init']);
    runGit(dir, ['config', 'user.email', 'test@example.local']);
    runGit(dir, ['config', 'user.name', 'Test Runner']);
  }
  fs.writeFileSync(path.join(dir, filename), content, 'utf8');
  runGit(dir, ['add', filename]);
  runGit(dir, ['commit', '-m', message]);
  return runGit(dir, ['rev-parse', 'HEAD']);
}

async function reserveEphemeralPort() {
  const probe = net.createServer();
  await new Promise((resolve) => probe.listen(0, '127.0.0.1', () => resolve(undefined)));
  const addr = /** @type {net.AddressInfo} */ (probe.address());
  const port = addr.port;
  await new Promise((resolve) => probe.close(() => resolve(undefined)));
  return port;
}

/**
 * @param {() => any} fn
 * @param {number} [timeoutMs]
 */
async function waitUntil(fn, timeoutMs = 10000) {
  const start = Date.now();
  /** @type {any} */
  let lastErr = null;
  while (Date.now() - start < timeoutMs) {
    try {
      const val = await fn();
      if (val) return val;
    } catch (err) {
      lastErr = err;
    }
    await new Promise((r) => setTimeout(r, 80));
  }
  throw lastErr || new Error(`Timed out after ${timeoutMs}ms`);
}

afterEach(async () => {
  while (spawnedChildren.length > 0) {
    const child = spawnedChildren.pop();
    if (child && child.exitCode === null) {
      child.kill('SIGKILL');
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe('Hot Restart System — Git HEAD detection, Supervisor respawn & UI banner', () => {
  it('createGitInspector & createAppServer detect new commits, reject non-loopback or busy restart, and fire restart callback', async () => {
    const dir = makeTempDir();
    const distDir = path.join(dir, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body>OK</body></html>', 'utf8');

    const commit1 = initOrCommit(dir, 'app.txt', 'v1\n', 'Initial commit', true);
    const logger = createServerLogger({ logFile: path.join(dir, 'data/logs/app.jsonl') });
    const inspector = createGitInspector({ rootDir: dir, logger });
    expect(inspector.getBootInfo().commit).toBe(commit1);

    let activeCount = 1;
    /** @type {any} */
    let restartCall = null;
    const mockEnrichService = {
      verifyListings: async () => [],
      startVerifyJob: () => ({ jobId: 'e1', status: 'running' }),
      getJob: () => null,
      getActiveJobCount: () => activeCount,
      subscribeJobStream: () => false,
      close: () => {}
    };

    const srv = createAppServer({
      rootDir: dir,
      distDir,
      logger,
      gitInspector: inspector,
      enrichService: mockEnrichService,
      port: 0,
      skipBuildCheck: true,
      onRestartRequested: (meta) => {
        restartCall = meta;
      }
    });
    const info = await srv.start();

    try {
      const base = `http://127.0.0.1:${info.port}`;

      // 1. Initial health: bootCommit === headCommit, updateAvailable === false
      const h1 = await (await fetch(`${base}/api/health`)).json();
      expect(h1.ok).toBe(true);
      expect(h1.bootId).toBe(srv.bootId);
      expect(h1.updateAvailable).toBe(false);
      expect(h1.git.bootCommit).toBe(commit1);
      expect(h1.git.headCommit).toBe(commit1);
      expect(h1.activeJobs.enrich).toBe(true);
      expect(h1.activeJobs.any).toBe(true);

      // 2. Make second commit -> /api/health picks it up automatically
      const commit2 = initOrCommit(dir, 'app.txt', 'v2\n', 'Second feature commit');
      const h2 = await (await fetch(`${base}/api/health`)).json();
      expect(h2.updateAvailable).toBe(true);
      expect(h2.git.bootCommit).toBe(commit1);
      expect(h2.git.headCommit).toBe(commit2);
      expect(h2.git.headSubject).toBe('Second feature commit');

      // 3. Reject non-loopback Origin on POST /api/system/restart
      const forbiddenRes = await fetch(`${base}/api/system/restart`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
        body: JSON.stringify({})
      });
      expect(forbiddenRes.status).toBe(403);

      // 4. Reject with 409 ACTIVE_JOBS_RUNNING when active jobs exist and force !== true
      const busyRes = await fetch(`${base}/api/system/restart`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: false })
      });
      expect(busyRes.status).toBe(409);
      const busyJson = await busyRes.json();
      expect(busyJson.code).toBe('ACTIVE_JOBS_RUNNING');
      expect(restartCall).toBeNull();

      // 5. Succeed with 202 when force: true and invoke onRestartRequested callback
      activeCount = 0;
      const okRes = await fetch(`${base}/api/system/restart`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ force: true })
      });
      expect(okRes.status).toBe(202);
      const okJson = await okRes.json();
      expect(okJson.ok).toBe(true);
      expect(okJson.previousBootId).toBe(srv.bootId);

      await waitUntil(() => Boolean(restartCall), 2000);
      expect(restartCall.force).toBe(true);
      expect(restartCall.bootId).toBe(srv.bootId);
    } finally {
      await srv.close();
    }
  });

  it('scripts/start-supervised.js respawns server onto new Git commit on POST /api/system/restart and exits cleanly on SIGTERM', async () => {
    const dir = makeTempDir('re-sim-sup-');
    const distDir = path.join(dir, 'dist');
    fs.mkdirSync(distDir, { recursive: true });
    fs.writeFileSync(path.join(distDir, 'index.html'), '<!doctype html><html><body>OK</body></html>', 'utf8');

    const commit1 = initOrCommit(dir, 'feature.txt', 'one\n', 'Commit one', true);
    const port = await reserveEphemeralPort();
    const supervisedScript = path.join(repoRoot, 'scripts/start-supervised.js');

    const proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', supervisedScript], {
      cwd: dir,
      env: {
        ...process.env,
        PORT: String(port),
        RE_SIM_SKIP_RESTART_BUILD: '1'
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    spawnedChildren.push(proc);

    const exitPromise = new Promise((resolve) => {
      proc.once('exit', (code, signal) => resolve({ code, signal }));
    });

    const base = `http://127.0.0.1:${port}`;
    const h1 = await waitUntil(async () => {
      const r = await fetch(`${base}/api/health`);
      if (!r.ok) return null;
      return r.json();
    }, 10000);

    expect(h1.supervised).toBe(true);
    expect(h1.git.bootCommit).toBe(commit1);
    expect(h1.updateAvailable).toBe(false);

    const commit2 = initOrCommit(dir, 'feature.txt', 'two\n', 'Commit two');
    const hPending = await (await fetch(`${base}/api/health`)).json();
    expect(hPending.updateAvailable).toBe(true);
    expect(hPending.git.headCommit).toBe(commit2);

    const restartRes = await fetch(`${base}/api/system/restart`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    expect(restartRes.status).toBe(202);

    const h2 = await waitUntil(async () => {
      const r = await fetch(`${base}/api/health`);
      if (!r.ok) return null;
      const json = await r.json();
      return json.bootId && json.bootId !== h1.bootId ? json : null;
    }, 10000);

    expect(h2.supervised).toBe(true);
    expect(h2.git.bootCommit).toBe(commit2);
    expect(h2.git.headCommit).toBe(commit2);
    expect(h2.updateAvailable).toBe(false);
    expect(h2.pid).not.toBe(h1.pid);

    proc.kill('SIGTERM');
    const exitInfo = await Promise.race([
      exitPromise,
      new Promise((_, reject) => setTimeout(() => reject(new Error('Supervisor SIGTERM timeout')), 5000))
    ]);
    expect(exitInfo.code).toBe(0);
  }, 15000);

  it('Client UI shows #hot-restart-pill on commit change, supports dismiss, handles 409 confirmation & reloads on new bootId', async () => {
    const dom = new JSDOM(htmlTemplate, { url: 'http://127.0.0.1:8787/' });
    const { window } = dom;
    const { document } = window;
    if (window.HTMLCanvasElement) window.HTMLCanvasElement.prototype.getContext = () => null;

    let currentHealth = {
      ok: true,
      bootId: 'boot-1',
      updateAvailable: false,
      activeJobs: { yad2: false, enrich: false, agy: false, any: false },
      git: { bootCommit: '1111111', bootShortCommit: '1111111', headCommit: '1111111', headShortCommit: '1111111', headSubject: 'Init', updateAvailable: false }
    };
    let getHealthCalls = 0;
    let forceCalls = [];
    let reloadCount = 0;
    let confirmAnswer = false;
    let transientErrorPending = true;

    window.confirm = () => confirmAnswer;

    const mockApiClient = {
      bootstrap: async () => ({ ok: true, state: null, rankerMeta: {}, listings: [], yad2Collector: null }),
      saveState: async () => ({ ok: true }),
      getHealth: async () => {
        getHealthCalls++;
        if (currentHealth.restarting && transientErrorPending) {
          transientErrorPending = false;
          throw new Error('ECONNREFUSED');
        }
        if (currentHealth.restarting) {
          currentHealth = {
            ...currentHealth,
            bootId: 'boot-2',
            restarting: false,
            updateAvailable: false,
            git: { bootCommit: 'def5678', bootShortCommit: 'def5678', headCommit: 'def5678', headShortCommit: 'def5678', headSubject: 'Second commit', updateAvailable: false }
          };
        }
        return currentHealth;
      },
      restartServer: async ({ force }) => {
        forceCalls.push(force);
        if (!force) {
          throw Object.assign(new Error('Active jobs running'), { status: 409, code: 'ACTIVE_JOBS_RUNNING' });
        }
        currentHealth = { ...currentHealth, restarting: true };
        return { ok: true, restarting: true, previousBootId: 'boot-1' };
      }
    };

    const logger = createLogger({ sessionStorageImpl: null, localStorageImpl: null, consoleImpl: null });
    const store = createStore({ simEngine: SimEngine, storageImpl: null, logger });

    const app = bootstrapClientApp({
      document,
      window,
      appLogger: logger,
      appStore: store,
      simEngine: SimEngine,
      marketEngine: MarketEngine,
      overApi: createOverClient({ fetchImpl: async () => new Response('[]', { status: 200 }), logger }),
      yad2Parser: Yad2PassiveParser,
      llmAdParser: LlmAdParser,
      dealRanker: DealRanker,
      apiClient: mockApiClient,
      enableServerLogs: false,
      healthPollIntervalMs: 0,
      restartPollMs: 10,
      restartTimeoutMs: 2000,
      reloadPage: () => {
        reloadCount++;
      }
    });

    await app.readyPromise;
    await new Promise((r) => setTimeout(r, 15));

    const pill = /** @type {HTMLElement} */ (document.getElementById('hot-restart-pill'));
    const label = /** @type {HTMLElement} */ (document.getElementById('hot-restart-label'));
    const btn = /** @type {HTMLButtonElement} */ (document.getElementById('btn-hot-restart'));
    const dismissBtn = /** @type {HTMLElement} */ (document.getElementById('btn-hot-restart-dismiss'));

    expect(pill.classList.contains('hidden')).toBe(true);
    expect(getHealthCalls).toBeGreaterThanOrEqual(1);

    // Commit 1 arrives -> pill shows with short SHA
    currentHealth = {
      ok: true,
      bootId: 'boot-1',
      updateAvailable: true,
      activeJobs: { yad2: false, enrich: false, agy: false, any: false },
      git: { bootCommit: '1111111', bootShortCommit: '1111111', headCommit: 'abc1234', headShortCommit: 'abc1234', headSubject: 'First new commit', updateAvailable: true }
    };
    await app.systemUpdater.checkNow();
    expect(pill.classList.contains('hidden')).toBe(false);
    expect(label.textContent).toContain('abc1234');

    // Dismiss hides pill for abc1234
    dismissBtn.click();
    expect(pill.classList.contains('hidden')).toBe(true);
    await app.systemUpdater.checkNow();
    expect(pill.classList.contains('hidden')).toBe(true);

    // Newer commit def5678 re-shows pill
    currentHealth = {
      ...currentHealth,
      activeJobs: { yad2: true, enrich: false, agy: false, any: true },
      git: { bootCommit: '1111111', bootShortCommit: '1111111', headCommit: 'def5678', headShortCommit: 'def5678', headSubject: 'Second commit', updateAvailable: true }
    };
    await app.systemUpdater.checkNow();
    expect(pill.classList.contains('hidden')).toBe(false);
    expect(label.textContent).toContain('def5678');

    // Declining 409 confirm restores button without reloading
    confirmAnswer = false;
    btn.click();
    await new Promise((r) => setTimeout(r, 25));
    expect(forceCalls).toEqual([false]);
    expect(reloadCount).toBe(0);
    expect(btn.disabled).toBe(false);

    // Accepting 409 confirm triggers force: true, polls across transient ECONNREFUSED, and reloads on boot-2
    confirmAnswer = true;
    btn.click();
    await waitUntil(() => reloadCount === 1, 2000);
    expect(forceCalls).toEqual([false, false, true]);
    expect(reloadCount).toBe(1);

    app.destroy();
  });
});
