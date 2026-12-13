/**
 * src/server/index.js
 * Unified Localhost HTTP Server (127.0.0.1:8787).
 * - Serves Vite HMR middleware in `--dev` mode or static `dist/` with automatic `mtime` rebuild in `start` mode
 * - Redirects `GET /` on `localhost` -> `127.0.0.1` (`302`) for canonical origin
 * - Enforces loopback `Host` & `Origin` checks on write endpoints
 * - Exposes `/api/health`, `/api/logs` (POST & GET)
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { URL, fileURLToPath, pathToFileURL } from 'node:url';
import { loadDotEnv } from './env-loader.js';
import { createServerLogger } from './logger.js';
import { createAppDb } from './db.js';
import { createEnrichService } from './enrich-service.js';
import { createAgyPool } from './agy-pool.js';
import { createManualIntakeService } from './manual-intake-service.js';
import { createYad2Collector } from './yad2-collector.js';
import { rejectWebSocketUpgrade } from './ws-lite.js';
import { createYad2LocationStore } from './yad2-location-store.js';
import { createAgyLocationReconciler } from './agy-location-reconciler.js';
import { createGitInspector, RESTART_EXIT_CODE, RESTART_INSTALL_EXIT_CODE } from './git-version.js';
import { DEFAULT_BASE_URL as OVER_UPSTREAM_BASE, parseRetryAfterMs } from '../core/over-api.js';
import { calcIsraeliPurchaseTax, runSimulation } from '../core/sim-engine.js';
import { buildListingExplanation, renderStandaloneExplainHtml, scoreAndRankListings } from '../core/deal-ranker.js';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8'
};

/**
 * Recursively collects latest mtimeMs under a file or directory.
 * @param {string} targetPath
 * @returns {number}
 */
function getLatestMtimeMs(targetPath) {
  if (!fs.existsSync(targetPath)) return 0;
  const stat = fs.statSync(targetPath);
  if (!stat.isDirectory()) return stat.mtimeMs;
  let maxMtime = stat.mtimeMs;
  const entries = fs.readdirSync(targetPath, { withFileTypes: true });
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === 'data') continue;
    const childMtime = getLatestMtimeMs(path.join(targetPath, entry.name));
    if (childMtime > maxMtime) maxMtime = childMtime;
  }
  return maxMtime;
}

/**
 * Checks if `dist/index.html` is missing or older than client/core sources.
 * @param {string} rootDir
 */
export function isDistStale(rootDir) {
  const distIndex = path.join(rootDir, 'dist/index.html');
  if (!fs.existsSync(distIndex)) return true;
  const distMtime = fs.statSync(distIndex).mtimeMs;
  const watchTargets = [
    path.join(rootDir, 'index.html'),
    path.join(rootDir, 'tailwind.config.js'),
    path.join(rootDir, 'postcss.config.js'),
    path.join(rootDir, 'vite.config.js'),
    path.join(rootDir, 'src/client'),
    path.join(rootDir, 'src/core')
  ];
  return watchTargets.some((t) => getLatestMtimeMs(t) > distMtime);
}

/**
 * Rebuilds Vite `dist/` (if missing, stale, or forced during Hot Restart).
 * @param {string} rootDir
 * @param {any} [logger]
 * @param {{ forceRebuild?: boolean }} [buildOpts]
 */
export async function ensureFreshBuild(rootDir, logger, buildOpts = {}) {
  const resolvedRoot = fs.existsSync(rootDir) ? fs.realpathSync(rootDir) : path.resolve(rootDir);
  const forceRebuild = Boolean(buildOpts.forceRebuild || process.env.RE_SIM_FORCE_REBUILD === '1');

  if (forceRebuild || isDistStale(resolvedRoot)) {
    logger?.info('server', 'dist_rebuild_started', {
      reason: forceRebuild ? 'hot_restart_force_rebuild' : 'missing_or_stale'
    });
    const { build } = await import('vite');
    await build({ root: resolvedRoot, logLevel: 'warn' });
    logger?.info('server', 'dist_rebuild_finished', { outDir: path.join(resolvedRoot, 'dist') });
  }
}

/**
 * @param {string|undefined} hostHeader
 */
export function isLoopbackHostHeader(hostHeader) {
  if (!hostHeader) return false;
  const clean = String(hostHeader).trim().toLowerCase();
  return /^(?:127\.0\.0\.1|localhost|\[::1\])(?::\d{1,5})?$/.test(clean);
}

/**
 * @param {string|undefined} originHeader
 */
export function isLoopbackOriginHeader(originHeader) {
  if (!originHeader) return true;
  const raw = String(originHeader).trim();
  if (raw === 'null') return false;
  try {
    const u = new URL(raw);
    const h = u.hostname.toLowerCase();
    return h === '127.0.0.1' || h === 'localhost' || h === '::1' || h === '[::1]';
  } catch (err) {
    void err;
    return false;
  }
}

/**
 * Parses optional remote allowed origins (`RE_SIM_ALLOWED_ORIGINS` comma-separated or array).
 * @param {string|string[]|undefined|null} raw
 * @returns {Array<{ origin: string, host: string }>}
 */
export function parseAllowedOrigins(raw) {
  const parts = Array.isArray(raw)
    ? raw.map((x) => String(x || '').trim()).filter(Boolean)
    : String(raw || '').split(',').map((x) => x.trim()).filter(Boolean);
  /** @type {Array<{ origin: string, host: string }>} */
  const out = [];
  const seen = new Set();
  for (let i = 0; i < parts.length; i++) {
    try {
      const u = new URL(parts[i]);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') continue;
      const origin = u.origin.toLowerCase();
      const host = u.host.toLowerCase();
      if (seen.has(origin)) continue;
      seen.add(origin);
      out.push({ origin, host });
    } catch (err) {
      void err;
    }
  }
  return out;
}

/**
 * @param {string|undefined} hostHeader
 * @param {Array<{ origin: string, host: string }>} [allowedEntries]
 */
export function isAllowedHostHeader(hostHeader, allowedEntries = []) {
  if (isLoopbackHostHeader(hostHeader)) return true;
  if (!hostHeader || !Array.isArray(allowedEntries) || allowedEntries.length === 0) return false;
  const clean = String(hostHeader).trim().toLowerCase();
  return allowedEntries.some((entry) => entry.host === clean);
}

/**
 * @param {string|undefined} originHeader
 * @param {Array<{ origin: string, host: string }>} [allowedEntries]
 */
export function isAllowedOriginHeader(originHeader, allowedEntries = []) {
  if (isLoopbackOriginHeader(originHeader)) return true;
  if (!originHeader || !Array.isArray(allowedEntries) || allowedEntries.length === 0) return false;
  const raw = String(originHeader).trim();
  if (raw === 'null') return false;
  try {
    const u = new URL(raw);
    const origin = u.origin.toLowerCase();
    return allowedEntries.some((entry) => entry.origin === origin);
  } catch (err) {
    void err;
    return false;
  }
}

/**
 * @param {http.ServerResponse} res
 * @param {number} statusCode
 * @param {any} payload
 */
export function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store'
  });
  res.end(body);
}

/**
 * @param {http.IncomingMessage} req
 * @param {number} [maxBytes]
 * @returns {Promise<any>}
 */
export function readJsonBody(req, maxBytes = 4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(Object.assign(new Error('Invalid JSON payload'), { statusCode: 400, cause: err }));
      }
    });

    req.on('error', (err) => {
      if (!settled) {
        settled = true;
        reject(err);
      }
    });
  });
}

/**
 * @param {string} distDir
 * @param {string} pathname
 * @param {http.ServerResponse} res
 */
function serveStaticDist(distDir, pathname, res) {
  const relPath = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  const resolved = path.resolve(distDir, relPath);
  const safePrefix = path.resolve(distDir) + path.sep;

  if (resolved !== path.resolve(distDir) && !resolved.startsWith(safePrefix)) {
    sendJson(res, 403, { ok: false, error: 'Forbidden path' });
    return;
  }

  let fileToServe = resolved;
  if (!fs.existsSync(fileToServe) || fs.statSync(fileToServe).isDirectory()) {
    if (path.extname(pathname)) {
      sendJson(res, 404, { ok: false, error: 'Static asset not found' });
      return;
    }
    const fallback = path.join(distDir, 'index.html');
    if (!fs.existsSync(fallback)) {
      sendJson(res, 404, { ok: false, error: 'Static bundle not built' });
      return;
    }
    fileToServe = fallback;
  }

  const ext = path.extname(fileToServe).toLowerCase();
  const mime = MIME_TYPES[ext] || 'application/octet-stream';
  const content = fs.readFileSync(fileToServe);
  res.writeHead(200, {
    'Content-Type': mime,
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=3600'
  });
  res.end(content);
}

function getOverProxyTtlMs(subPath) {
  if (subPath.startsWith('/tables/') || subPath.startsWith('/append/')) return 24 * 60 * 60 * 1000;
  if (
    subPath.startsWith('/deals/settlements') ||
    subPath.startsWith('/deals/areas') ||
    subPath.startsWith('/nadlan/parcel') ||
    subPath.startsWith('/nadlan/point') ||
    subPath.startsWith('/nadlan/address')
  ) {
    return 6 * 60 * 60 * 1000;
  }
  return 15 * 60 * 1000;
}

/**
 * @param {string} rawSubPath
 * @param {URLSearchParams} searchParams
 */
function sanitizeOverPathAndQuery(rawSubPath, searchParams) {
  const cleanSub = rawSubPath.startsWith('/') ? rawSubPath : ('/' + rawSubPath);
  let decodedSub = cleanSub;
  try {
    decodedSub = decodeURIComponent(cleanSub);
  } catch (err) {
    void err;
    return null;
  }
  if (
    cleanSub.includes('..') || decodedSub.includes('..') ||
    cleanSub.includes('//') || decodedSub.includes('//') ||
    cleanSub.includes('\\') || decodedSub.includes('\\') ||
    cleanSub.includes('@') || decodedSub.includes('@')
  ) {
    return null;
  }
  if (!/^\/(?:deals|nadlan|tables|append)\//.test(decodedSub)) {
    return null;
  }
  const forwardedParams = new URLSearchParams();
  for (const [k, v] of searchParams.entries()) {
    if (k === 'bypassCache') continue;
    forwardedParams.append(k, v);
  }
  const entries = [...forwardedParams.entries()].sort(([a], [b]) => a.localeCompare(b));
  const sortedParams = new URLSearchParams(entries);
  const qs = sortedParams.toString();
  return cleanSub + (qs ? '?' + qs : '');
}

/**
 * @param {object} [options]
 */
export function createAppServer(options = {}) {
  const opts = options || {};
  const rawRootDir = opts.rootDir || process.cwd();
  const rootDir = fs.existsSync(rawRootDir) ? fs.realpathSync(rawRootDir) : path.resolve(rawRootDir);
  const distDir = opts.distDir || path.join(rootDir, 'dist');
  const dev = Boolean(opts.dev);
  const host = opts.host || process.env.RE_SIM_HOST || '127.0.0.1';
  const allowedOrigins = parseAllowedOrigins(
    opts.allowedOrigins !== undefined ? opts.allowedOrigins : process.env.RE_SIM_ALLOWED_ORIGINS
  );
  const requestedPort = opts.port !== undefined ? Number(opts.port) : (Number(process.env.PORT) || 8787);
  const logger = opts.logger || createServerLogger({
    logFile: opts.logFile || path.join(rootDir, 'data/logs/app.jsonl')
  });
  const ownsDb = !opts.db;
  const db = opts.db || createAppDb({
    dbPath: opts.dbPath || path.join(rootDir, 'data/simulator.db'),
    logger
  });
  const upstreamFetch = opts.upstreamFetch || globalThis.fetch;
  const upstreamBase = opts.overBaseUrl || OVER_UPSTREAM_BASE;
  const enrichService = opts.enrichService || createEnrichService({
    db,
    logger,
    overApi: opts.overApi
  });
  const autoGitCommit = opts.autoGitCommit !== undefined
    ? Boolean(opts.autoGitCommit)
    : process.env.RE_SIM_AUTO_GIT_COMMIT !== '0';
  const llmSharedOpts = {
    ...(opts.agyBin !== undefined ? { agyBin: opts.agyBin } : {}),
    ...(opts.llmProvider !== undefined ? { llmProvider: opts.llmProvider } : {}),
    ...(opts.geminiApiKey !== undefined ? { geminiApiKey: opts.geminiApiKey } : {}),
    ...(opts.geminiClient !== undefined ? { geminiClient: opts.geminiClient } : {}),
    ...(opts.geminiBackend !== undefined ? { geminiBackend: opts.geminiBackend } : {}),
    ...(opts.geminiModel !== undefined ? { geminiModel: opts.geminiModel } : {}),
    ...(opts.geminiRpm !== undefined ? { geminiRpm: opts.geminiRpm } : {})
  };
  const agyPool = opts.agyPool || createAgyPool({
    db,
    logger,
    rootDir,
    ...llmSharedOpts
  });
  const manualIntakeService = opts.manualIntakeService || createManualIntakeService({
    db,
    enrichService,
    logger,
    rootDir,
    ...(opts.intakeFetchImpl ? { fetchImpl: opts.intakeFetchImpl } : {}),
    ...(opts.intakeLookupImpl ? { lookupImpl: opts.intakeLookupImpl } : {}),
    ...(opts.allowPrivateIntakeUrls ? { allowPrivateUrls: true } : {}),
    ...llmSharedOpts
  });
  const gitInspector = opts.gitInspector || createGitInspector({ rootDir, logger });
  const locationStore = opts.locationStore || createYad2LocationStore({
    rootDir,
    db,
    logger,
    gitInspector,
    autoGitCommit
  });
  const locationReconciler = opts.locationReconciler || createAgyLocationReconciler({
    rootDir,
    logger,
    ...llmSharedOpts
  });
  const yad2Collector = opts.yad2Collector || createYad2Collector({
    db,
    logger,
    rootDir,
    locationStore,
    gitInspector,
    autoGitCommit,
    getOverAreasImpl: opts.getOverAreasImpl || ((city) => enrichService.overApi.getAreas(city)),
    reconcileAliasesImpl: opts.reconcileAliasesImpl || ((params) => locationReconciler.reconcileCityAliases(params))
  });

  /** @type {any} */
  let viteServer = null;
  let actualPort = requestedPort;
  const startedAt = Date.now();
  const bootId = opts.bootId || crypto.randomUUID();
  let restartScheduled = false;

  function getActiveJobsSummary() {
    const yad2Active = Boolean(yad2Collector?.getStatus?.()?.activeJob);
    const enrichActive = (typeof enrichService?.getActiveJobCount === 'function' ? enrichService.getActiveJobCount() : 0) > 0;
    const agyActive = (typeof agyPool?.getActiveJobCount === 'function' ? agyPool.getActiveJobCount() : 0) > 0;
    return {
      yad2: yad2Active,
      enrich: enrichActive,
      agy: agyActive,
      any: Boolean(yad2Active || enrichActive || agyActive)
    };
  }

  const writeMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

  const server = http.createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    const rawHost = req.headers.host || `${host}:${actualPort}`;
    let pathname = '/';
    /** @type {URL} */
    let urlObj;

    try {
      urlObj = new URL(req.url || '/', `http://${rawHost}`);
      pathname = urlObj.pathname;
      if ((method === 'GET' || method === 'HEAD') && !pathname.startsWith('/api/') && !path.extname(pathname) && String(req.headers.host || '').toLowerCase().startsWith('localhost')) {
        const target = `http://127.0.0.1:${actualPort}${urlObj.pathname}${urlObj.search}`;
        res.writeHead(302, { Location: target });
        res.end();
        return;
      }

      if (writeMethods.has(method)) {
        if (
          !isAllowedHostHeader(req.headers.host, allowedOrigins) ||
          !isAllowedOriginHeader(/** @type {string|undefined} */ (req.headers.origin), allowedOrigins)
        ) {
          logger.warn('server', 'loopback_guard_rejected', {
            method,
            pathname,
            host: req.headers.host || null,
            origin: req.headers.origin || null
          });
          sendJson(res, 403, { ok: false, error: 'Non-loopback Host or Origin rejected' });
          return;
        }
      }

      if (method === 'GET' && pathname === '/api/health') {
        gitInspector.maybeBackgroundFetch?.();
        const gitStatus = gitInspector.getStatus();
        const activeJobs = getActiveJobsSummary();
        sendJson(res, 200, {
          ok: true,
          mode: dev ? 'dev' : 'production',
          pid: process.pid,
          bootId,
          supervised: process.env.RE_SIM_SUPERVISED === '1',
          restarting: restartScheduled,
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
          nodeVersion: process.version,
          port: actualPort,
          dbReady: true,
          dbStats: db.getStats(),
          git: gitStatus,
          updateAvailable: Boolean(gitStatus.updateAvailable),
          activeJobs
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/system/check-update') {
        const fetchRes = typeof gitInspector.fetchRemote === 'function'
          ? await gitInspector.fetchRemote({ force: true })
          : { ok: true, fetched: false, skipped: true, reason: 'unsupported', status: gitInspector.getStatus() };
        const gitStatus = fetchRes?.status || gitInspector.getStatus();
        if (fetchRes && !fetchRes.ok && !fetchRes.skipped) {
          sendJson(res, 502, {
            ok: false,
            code: 'GIT_FETCH_FAILED',
            error: `בדיקת עדכונים מ-Git נכשלה: ${fetchRes.error || 'שגיאת רשת'}`,
            details: fetchRes.error || null,
            bootId,
            git: gitStatus,
            updateAvailable: Boolean(gitStatus.updateAvailable)
          });
          return;
        }
        sendJson(res, 200, {
          ok: true,
          fetched: Boolean(fetchRes?.fetched),
          skipped: Boolean(fetchRes?.skipped),
          reason: fetchRes?.reason || null,
          bootId,
          git: gitStatus,
          updateAvailable: Boolean(gitStatus.updateAvailable)
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/system/restart') {
        const body = await readJsonBody(req);
        const force = Boolean(body && body.force);
        const pull = Boolean(body && body.pull);
        const activeJobs = getActiveJobsSummary();
        if (activeJobs.any && !force) {
          sendJson(res, 409, {
            ok: false,
            code: 'ACTIVE_JOBS_RUNNING',
            activeJobs,
            error: 'קיימת משימה פעילה ברקע. אשר הפעלה מחדש כדי להפסיק אותה.'
          });
          return;
        }
        if (pull && gitInspector.isPulling?.()) {
          sendJson(res, 409, {
            ok: false,
            code: 'PULL_IN_PROGRESS',
            error: 'משיכת עדכונים מ-Git כבר מתבצעת כעת.'
          });
          return;
        }

        /** @type {any} */
        let pullResult = null;
        if (pull && !restartScheduled) {
          if (typeof gitInspector.pullFastForward !== 'function') {
            sendJson(res, 501, {
              ok: false,
              code: 'PULL_UNSUPPORTED',
              error: 'משיכת עדכונים מ-Git אינה נתמכת בתצורה זו.'
            });
            return;
          }
          pullResult = await gitInspector.pullFastForward();
          if (!pullResult || !pullResult.ok) {
            const code = pullResult?.code || 'pull_failed';
            const statusCode = (code === 'network_error' || code === 'fetch_failed') ? 502 : 409;
            sendJson(res, statusCode, {
              ok: false,
              code,
              error: pullResult?.error || 'משיכת עדכונים מ-Git נכשלה.',
              details: pullResult?.stderr || null,
              git: pullResult?.status || gitInspector.getStatus()
            });
            return;
          }
        }

        const supervised = process.env.RE_SIM_SUPERVISED === '1';
        const pulled = Boolean(pullResult?.pulled);
        const depsChanged = Boolean(pullResult?.depsChanged);
        if (!restartScheduled) {
          restartScheduled = true;
          logger.info('server', 'hot_restart_requested', {
            bootId,
            force,
            pull,
            pulled,
            depsChanged,
            supervised,
            git: gitInspector.getStatus()
          });
          let triggered = false;
          const triggerRestart = () => {
            if (triggered) return;
            triggered = true;
            if (typeof opts.onRestartRequested === 'function') {
              Promise.resolve(opts.onRestartRequested({
                bootId,
                force,
                pull,
                pulled,
                depsChanged,
                supervised,
                activeJobs
              })).catch((err) => {
                logger.error('server', 'restart_callback_failed', { error: err?.message || String(err) });
              });
            }
          };
          const fallbackTimer = setTimeout(triggerRestart, 60);
          fallbackTimer.unref?.();
          res.once('finish', () => {
            clearTimeout(fallbackTimer);
            const t = setTimeout(triggerRestart, 30);
            t.unref?.();
          });
        }
        sendJson(res, 202, {
          ok: true,
          restarting: true,
          previousBootId: bootId,
          supervised,
          pulled,
          depsChanged,
          git: gitInspector.getStatus()
        });
        return;
      }

      if (method === 'GET' && pathname === '/api/bootstrap') {
        sendJson(res, 200, {
          ok: true,
          state: db.getSimulatorState(),
          rankerMeta: db.getRankerMeta(),
          listings: db.getListings(),
          pipelineRuns: db.getPipelineRuns(20),
          cacheStats: db.getStats(),
          yad2Collector: yad2Collector.getStatus()
        });
        return;
      }

      if ((method === 'PUT' || method === 'POST') && pathname === '/api/state') {
        const body = await readJsonBody(req);
        if (body && body.state && typeof body.state === 'object') {
          db.saveSimulatorState(body.state);
        } else if (body && !body.rankerMeta && typeof body === 'object' && body.propertyPrice !== undefined) {
          db.saveSimulatorState(body);
        }
        if (body && body.rankerMeta && typeof body.rankerMeta === 'object') {
          db.saveRankerMeta(body.rankerMeta);
        }
        sendJson(res, 200, { ok: true, updatedAt: new Date().toISOString() });
        return;
      }

      if (method === 'POST' && pathname === '/api/listings/upsert') {
        const body = await readJsonBody(req, 16 * 1024 * 1024);
        const incoming = Array.isArray(body?.listings) ? body.listings : (Array.isArray(body) ? body : []);
        const upsertRes = db.upsertListings(incoming, body?.searchMeta || null);
        logger.info('server', 'listings_upserted', {
          incoming: incoming.length,
          added: upsertRes.addedCount,
          updated: upsertRes.updatedCount,
          totalStored: upsertRes.listings.length
        });
        sendJson(res, 200, {
          ok: true,
          addedCount: upsertRes.addedCount,
          updatedCount: upsertRes.updatedCount,
          priceDropsCount: upsertRes.priceDropsCount,
          listings: upsertRes.listings,
          searchMeta: db.getRankerMeta().searchMeta || {}
        });
        return;
      }

      if (method === 'DELETE' && pathname === '/api/listings') {
        const body = await readJsonBody(req);
        const isScoped = Boolean(body && (Array.isArray(body.canonicalIds) || Array.isArray(body.searchKeys)));
        const delRes = isScoped
          ? db.clearListings({
              canonicalIds: Array.isArray(body.canonicalIds) ? body.canonicalIds : [],
              searchKeys: Array.isArray(body.searchKeys) ? body.searchKeys : []
            })
          : db.clearListings();
        logger.info('server', 'listings_cleared', {
          removedCount: delRes.removedCount,
          scoped: isScoped
        });
        sendJson(res, 200, { ok: true, removedCount: delRes.removedCount, searchMeta: delRes.searchMeta || {} });
        return;
      }

      if (method === 'DELETE' && pathname.startsWith('/api/listings/') && pathname.indexOf('/', '/api/listings/'.length) === -1) {
        const rawIdPart = pathname.slice('/api/listings/'.length);
        let canonicalId = '';
        try {
          canonicalId = decodeURIComponent(rawIdPart);
        } catch (decErr) {
          logger.debug('server', 'invalid_delete_id_encoding', { pathname, error: decErr?.message || String(decErr) });
          sendJson(res, 400, { ok: false, error: 'Invalid listing ID encoding' });
          return;
        }
        if (!canonicalId) {
          sendJson(res, 400, { ok: false, error: 'Missing listing ID' });
          return;
        }
        const delRes = typeof db.deleteListing === 'function'
          ? db.deleteListing(canonicalId)
          : db.clearListings({ canonicalIds: [canonicalId] });
        if (!delRes || Number(delRes.removedCount || 0) === 0) {
          sendJson(res, 404, { ok: false, error: 'Listing not found' });
          return;
        }
        logger.info('server', 'listing_deleted', { canonicalId });
        sendJson(res, 200, { ok: true, canonicalId, removedCount: delRes.removedCount, listings: db.getListings() });
        return;
      }

      if (method === 'POST' && pathname === '/api/listings/intake/fetch-url') {
        const body = await readJsonBody(req);
        const resFetch = await manualIntakeService.fetchUrlReadableText(body?.url || '');
        sendJson(res, resFetch.ok ? 200 : 422, resFetch);
        return;
      }

      if (method === 'POST' && pathname === '/api/listings/intake/extract') {
        const body = await readJsonBody(req);
        const resExt = await manualIntakeService.extractDraft(body || {});
        sendJson(res, resExt.ok ? 200 : 422, resExt);
        return;
      }

      if (method === 'POST' && pathname === '/api/listings/intake/commit') {
        const body = await readJsonBody(req);
        const resCommit = await manualIntakeService.commitDraft(body || {});
        sendJson(res, resCommit.ok ? 200 : 400, resCommit);
        return;
      }

      if (method === 'POST' && pathname.startsWith('/api/listings/') && pathname.endsWith('/star')) {
        const rawIdPart = pathname.slice('/api/listings/'.length, pathname.length - '/star'.length);
        let canonicalId = '';
        try {
          canonicalId = decodeURIComponent(rawIdPart);
        } catch (decErr) {
          logger.debug('server', 'invalid_star_id_encoding', { pathname, error: decErr?.message || String(decErr) });
          sendJson(res, 400, { ok: false, error: 'Invalid listing ID encoding' });
          return;
        }
        if (!canonicalId || typeof db.setListingStarred !== 'function') {
          sendJson(res, 400, { ok: false, error: 'Missing listing ID' });
          return;
        }
        const body = await readJsonBody(req);
        const updated = db.setListingStarred(canonicalId, Boolean(body?.starred));
        if (!updated) {
          sendJson(res, 404, { ok: false, error: 'Listing not found' });
          return;
        }
        sendJson(res, 200, { ok: true, listing: updated });
        return;
      }

      if (method === 'GET' && pathname.startsWith('/api/listings/') && pathname.endsWith('/explain')) {
        const rawIdPart = pathname.slice('/api/listings/'.length, pathname.length - '/explain'.length);
        let canonicalId = '';
        try {
          canonicalId = decodeURIComponent(rawIdPart);
        } catch (decErr) {
          logger.debug('server', 'invalid_explain_id_encoding', { pathname, error: decErr?.message || String(decErr) });
          sendJson(res, 400, { ok: false, error: 'Invalid listing ID encoding' });
          return;
        }
        const listing = db.getListings().find((l) => l && l.canonicalId === canonicalId);
        if (!listing) {
          sendJson(res, 404, { ok: false, error: 'Listing not found' });
          return;
        }
        const simState = db.getSimulatorState() || {};
        const adv = simState.advanced || {};
        const meta = db.getRankerMeta() || {};
        const qMode = urlObj.searchParams.get('mode');
        const qRadius = Number(urlObj.searchParams.get('radius'));
        const explainCfg = {
          runSimulation,
          calcIsraeliPurchaseTax,
          neighborhoodNewPpsqm: Number(meta.neighborhoodNewPpsqm) || 42000,
          cityBenchmarks: (meta.cityBenchmarks && typeof meta.cityBenchmarks === 'object') ? meta.cityBenchmarks : undefined,
          extraInteriorSqm: Number(meta.extraSqm) || 12,
          conservativeAppreciation: meta.conservativeZero === false ? (Number(adv.appreciation) || 2.0) : 0,
          valuationMode: (qMode === 'naive' || qMode === 'spatial') ? qMode : (meta.valuationMode === 'naive' ? 'naive' : 'spatial'),
          compRadiusMeters: (Number.isFinite(qRadius) && qRadius > 0) ? qRadius : (Number(meta.compRadiusMeters) || 300),
          equityPct: Number(simState.equityPct) || 25,
          mortgageRate: Number(simState.mortgageRate) || 3.75,
          stockReturn: Number(simState.stockReturn) || 10.0,
          taxProfile: adv.taxProfile || 'single',
          sellingCostPct: adv.sellingCostPct ?? 2.0,
          exitFee: adv.exitFee ?? 18000,
          stockTax: adv.stockTax ?? 25,
          cashflowDca: adv.cashflowDca !== false
        };
        const [scoredItem] = scoreAndRankListings([listing], explainCfg);
        const explanation = buildListingExplanation(scoredItem || listing, explainCfg);
        const htmlDoc = renderStandaloneExplainHtml(explanation);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store'
        });
        res.end(htmlDoc);
        return;
      }

      if (method === 'POST' && pathname === '/api/caches/clear') {
        if (enrichService?.overApi && typeof enrichService.overApi.clearCache === 'function') {
          enrichService.overApi.clearCache();
        }
        db.clearCaches();
        logger.info('server', 'sqlite_caches_cleared', {});
        sendJson(res, 200, { ok: true });
        return;
      }

      if (method === 'POST' && pathname === '/api/listings/verify') {
        const body = await readJsonBody(req);
        if (body && body.async === true) {
          const started = enrichService.startVerifyJob(body);
          sendJson(res, 202, {
            ok: true,
            jobId: started.jobId,
            status: started.status,
            streamUrl: `/api/jobs/${encodeURIComponent(started.jobId)}/stream`
          });
          return;
        }
        const verifyRes = await enrichService.verifyListings(body || {});
        sendJson(res, 200, verifyRes);
        return;
      }

      if (method === 'GET' && pathname.startsWith('/api/jobs/') && pathname.endsWith('/stream')) {
        const parts = pathname.split('/').filter(Boolean);
        let jobId = '';
        if (parts.length === 4 && parts[2]) {
          try {
            jobId = decodeURIComponent(parts[2]);
          } catch (err) {
            logger.debug('server', 'invalid_job_id_encoding', { path: pathname, error: err?.message || String(err) });
            sendJson(res, 400, { ok: false, error: 'Invalid job ID encoding' });
            return;
          }
        }
        if (!jobId || !enrichService.subscribeJobStream(jobId, res)) {
          sendJson(res, 404, { ok: false, error: 'Unknown job ID' });
        }
        return;
      }

      if (method === 'GET' && pathname === '/api/yad2/neighbourhoods') {
        const snap = yad2Collector.getLocationsSnapshot
          ? yad2Collector.getLocationsSnapshot()
          : { catalog: yad2Collector.getNeighbourhoodCatalog?.() || {} };
        sendJson(res, 200, { ok: true, ...snap });
        return;
      }

      if (method === 'POST' && pathname === '/api/yad2/locations/sync') {
        const body = await readJsonBody(req);
        if (typeof yad2Collector.startLocationSync !== 'function') {
          sendJson(res, 501, { ok: false, error: 'Location sync not supported by collector' });
          return;
        }
        const started = yad2Collector.startLocationSync(body || {});
        sendJson(res, 202, started);
        return;
      }

      if (method === 'GET' && pathname === '/api/yad2/status') {
        sendJson(res, 200, yad2Collector.getStatus());
        return;
      }

      if ((method === 'PUT' || method === 'POST') && pathname === '/api/yad2/config') {
        const body = await readJsonBody(req);
        const saved = yad2Collector.saveConfig(body || {});
        sendJson(res, 200, { ok: true, ...saved });
        return;
      }

      if (method === 'POST' && pathname === '/api/yad2/collect') {
        const body = await readJsonBody(req);
        const started = yad2Collector.startCollect(body || {});
        sendJson(res, 202, started);
        return;
      }

      if (method === 'POST' && pathname === '/api/yad2/watchlist/refresh') {
        const body = await readJsonBody(req);
        if (typeof yad2Collector.startWatchlistRefresh !== 'function') {
          sendJson(res, 501, { ok: false, error: 'Watchlist refresh not supported by collector' });
          return;
        }
        const started = yad2Collector.startWatchlistRefresh(body || {});
        sendJson(res, 202, started);
        return;
      }

      if (pathname.startsWith('/api/yad2/jobs/')) {
        const parts = pathname.split('/').filter(Boolean);
        let jobId = '';
        if (parts.length >= 4 && parts[3]) {
          try {
            jobId = decodeURIComponent(parts[3]);
          } catch (err) {
            logger.debug('server', 'invalid_yad2_job_id_encoding', { path: pathname, error: err?.message || String(err) });
            sendJson(res, 400, { ok: false, error: 'Invalid yad2 job ID encoding' });
            return;
          }
        }
        if (!jobId) {
          sendJson(res, 400, { ok: false, error: 'Missing yad2 job ID' });
          return;
        }
        if (method === 'GET' && parts.length === 4) {
          const job = yad2Collector.getJob(jobId);
          if (!job) {
            sendJson(res, 404, { ok: false, error: 'Unknown yad2 job ID' });
            return;
          }
          sendJson(res, 200, { ok: true, job });
          return;
        }
        if (method === 'GET' && parts.length === 5 && parts[4] === 'stream') {
          if (!yad2Collector.subscribeJobStream(jobId, res)) {
            sendJson(res, 404, { ok: false, error: 'Unknown yad2 job ID' });
          }
          return;
        }
        if (method === 'GET' && parts.length === 6 && parts[4] === 'viewport' && parts[5] === 'stream') {
          if (typeof yad2Collector.subscribeHumanViewport !== 'function') {
            sendJson(res, 501, { ok: false, error: 'Human gate viewport not supported by collector' });
            return;
          }
          const subRes = yad2Collector.subscribeHumanViewport(jobId, res);
          if (!subRes || !subRes.ok) {
            sendJson(res, subRes?.statusCode || 404, { ok: false, error: subRes?.error || 'Unknown yad2 job ID' });
          }
          return;
        }
        if (method === 'POST' && parts.length === 6 && parts[4] === 'viewport' && parts[5] === 'input') {
          if (typeof yad2Collector.sendHumanViewportInput !== 'function') {
            sendJson(res, 501, { ok: false, error: 'Human gate viewport input not supported by collector' });
            return;
          }
          const body = await readJsonBody(req, 64 * 1024);
          const inputRes = await yad2Collector.sendHumanViewportInput(jobId, body || {});
          if (!inputRes) {
            sendJson(res, 404, { ok: false, error: 'Unknown yad2 job ID' });
            return;
          }
          sendJson(res, 200, inputRes);
          return;
        }
        if (method === 'POST' && parts.length === 6 && parts[4] === 'viewport' && parts[5] === 'reload') {
          if (typeof yad2Collector.reloadHumanViewport !== 'function') {
            sendJson(res, 501, { ok: false, error: 'Human gate viewport reload not supported by collector' });
            return;
          }
          const reloadRes = await yad2Collector.reloadHumanViewport(jobId);
          if (!reloadRes) {
            sendJson(res, 404, { ok: false, error: 'Unknown yad2 job ID' });
            return;
          }
          sendJson(res, 200, reloadRes);
          return;
        }
        if (method === 'POST' && parts.length === 5 && parts[4] === 'confirm') {
          const body = await readJsonBody(req);
          const confirmRes = yad2Collector.confirmHuman(jobId, body || {});
          if (!confirmRes) {
            sendJson(res, 404, { ok: false, error: 'Unknown yad2 job ID' });
            return;
          }
          sendJson(res, 200, confirmRes);
          return;
        }
        if (method === 'POST' && parts.length === 5 && parts[4] === 'cancel') {
          const cancelRes = yad2Collector.cancelJob(jobId);
          if (!cancelRes) {
            sendJson(res, 404, { ok: false, error: 'Unknown yad2 job ID' });
            return;
          }
          sendJson(res, 200, cancelRes);
          return;
        }
      }

      if (method === 'GET' && pathname === '/api/agy/status') {
        sendJson(res, 200, agyPool.getStatus());
        return;
      }

      if (method === 'POST' && pathname === '/api/analyze-agy') {
        const body = await readJsonBody(req);
        const started = agyPool.startJob(body || {});
        sendJson(res, 202, started);
        return;
      }

      if (pathname.startsWith('/api/agy/jobs/')) {
        const parts = pathname.split('/').filter(Boolean);
        let jobId = '';
        if (parts.length >= 4 && parts[3]) {
          try {
            jobId = decodeURIComponent(parts[3]);
          } catch (err) {
            logger.debug('server', 'invalid_agy_job_id_encoding', { path: pathname, error: err?.message || String(err) });
            sendJson(res, 400, { ok: false, error: 'Invalid agy job ID encoding' });
            return;
          }
        }
        if (!jobId) {
          sendJson(res, 400, { ok: false, error: 'Missing agy job ID' });
          return;
        }
        if (method === 'GET' && parts.length === 4) {
          const job = agyPool.getJob(jobId);
          if (!job) {
            sendJson(res, 404, { ok: false, error: 'Unknown agy job ID' });
            return;
          }
          sendJson(res, 200, { ok: true, job });
          return;
        }
        if (method === 'GET' && parts.length === 5 && parts[4] === 'stream') {
          if (!agyPool.subscribeJobStream(jobId, res)) {
            sendJson(res, 404, { ok: false, error: 'Unknown agy job ID' });
          }
          return;
        }
        if (method === 'POST' && parts.length === 5 && parts[4] === 'cancel') {
          const cancelRes = agyPool.cancelJob(jobId);
          if (!cancelRes) {
            sendJson(res, 404, { ok: false, error: 'Unknown agy job ID' });
            return;
          }
          sendJson(res, 200, cancelRes);
          return;
        }
      }

      if (method === 'GET' && pathname.startsWith('/api/over/')) {
        const subPath = pathname.slice('/api/over'.length);
        const bypassCache = urlObj.searchParams.get('bypassCache') === '1';
        const cacheKey = sanitizeOverPathAndQuery(subPath, urlObj.searchParams);
        if (!cacheKey) {
          sendJson(res, 400, { ok: false, error: 'Invalid over.org.il proxy path' });
          return;
        }

        if (!bypassCache) {
          const hit = db.getOverHttpCache(cacheKey);
          if (hit) {
            res.writeHead(hit.status || 200, {
              'Content-Type': 'application/json; charset=utf-8',
              'X-Over-Cache': 'HIT',
              'Cache-Control': 'no-store'
            });
            res.end(JSON.stringify(hit.data));
            return;
          }
        }

        let lastErr = null;
        let lastStatus = 502;
        for (let attempt = 0; attempt <= 2; attempt++) {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 12000);
          try {
            const resp = await upstreamFetch(`${upstreamBase}${cacheKey}`, {
              method: 'GET',
              headers: { Accept: 'application/json' },
              signal: controller.signal
            });
            clearTimeout(timer);
            lastStatus = resp.status;

            if (resp.status === 429 || (resp.status >= 500 && resp.status <= 599)) {
              if (attempt < 2) {
                const retryMs = parseRetryAfterMs(resp, 1500) ?? (250 * Math.pow(2, attempt));
                await new Promise((r) => setTimeout(r, retryMs));
                continue;
              }
              sendJson(res, resp.status, { ok: false, error: `Upstream HTTP ${resp.status}`, upstreamStatus: resp.status });
              return;
            }

            if (!resp.ok) {
              const errText = await resp.text().catch((readErr) => {
                logger.debug('over-proxy', 'upstream_error_text_failed', { error: readErr?.message || String(readErr) });
                return '';
              });
              sendJson(res, resp.status, { ok: false, error: errText || `Upstream HTTP ${resp.status}` });
              return;
            }

            const rawText = await resp.text();
            let data;
            try {
              data = JSON.parse(rawText);
            } catch (parseErr) {
              logger.warn('over-proxy', 'upstream_malformed_json', {
                cacheKey,
                status: resp.status,
                error: parseErr?.message || String(parseErr)
              });
              sendJson(res, 502, { ok: false, error: 'Upstream returned malformed JSON' });
              return;
            }
            db.setOverHttpCache(cacheKey, data, getOverProxyTtlMs(subPath), 200);
            res.writeHead(200, {
              'Content-Type': 'application/json; charset=utf-8',
              'X-Over-Cache': 'MISS',
              'Cache-Control': 'no-store'
            });
            res.end(JSON.stringify(data));
            return;
          } catch (fetchErr) {
            clearTimeout(timer);
            lastErr = fetchErr;
            if (attempt < 2) {
              await new Promise((r) => setTimeout(r, 250 * Math.pow(2, attempt)));
            }
          }
        }

        logger.warn('over-proxy', 'upstream_failed', {
          cacheKey,
          lastStatus,
          error: lastErr?.message || String(lastErr || 'fetch failed')
        });
        sendJson(res, 502, {
          ok: false,
          error: lastErr?.message || `Upstream unreachable (${lastStatus})`
        });
        return;
      }

      if (method === 'POST' && pathname === '/api/logs') {
        const body = await readJsonBody(req);
        const entries = Array.isArray(body?.entries) ? body.entries : [body];
        const accepted = logger.appendEntries(entries);
        sendJson(res, 200, { ok: true, accepted });
        return;
      }

      if (method === 'GET' && pathname === '/api/logs') {
        const entries = logger.queryLogs({
          level: urlObj.searchParams.get('level') || 'all',
          module: urlObj.searchParams.get('module') || 'all',
          runId: urlObj.searchParams.get('runId') || '',
          query: urlObj.searchParams.get('q') || urlObj.searchParams.get('query') || '',
          limit: Number(urlObj.searchParams.get('limit')) || 200
        });
        sendJson(res, 200, { ok: true, count: entries.length, entries });
        return;
      }

      if (pathname.startsWith('/api/')) {
        sendJson(res, 404, { ok: false, error: `Unknown API route: ${method} ${pathname}` });
        return;
      }

      if (dev && viteServer) {
        viteServer.middlewares(req, res);
        return;
      }

      serveStaticDist(distDir, pathname, res);
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      logger.error('server', 'request_error', {
        method,
        pathname,
        status,
        error: err?.message || String(err)
      });
      if (!res.headersSent) {
        sendJson(res, status, { ok: false, error: err?.message || 'Internal server error' });
      } else {
        res.end();
      }
    }
  });

  server.on('upgrade', (req, socket, head) => {
    let pathname = '';
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch (err) {
      logger.debug('server', 'ws_upgrade_url_parse_failed', { error: err?.message || String(err) });
      return;
    }
    const parts = pathname.split('/').filter(Boolean);
    if (
      parts.length === 6 &&
      parts[0] === 'api' &&
      parts[1] === 'yad2' &&
      parts[2] === 'jobs' &&
      parts[4] === 'viewport' &&
      parts[5] === 'ws'
    ) {
      const jobId = decodeURIComponent(parts[3]);
      if (typeof yad2Collector.subscribeHumanViewportWebSocket !== 'function') {
        rejectWebSocketUpgrade(socket, 501, 'Human gate viewport WebSocket not supported by collector', logger);
        return;
      }
      yad2Collector.subscribeHumanViewportWebSocket(jobId, req, /** @type {any} */ (socket), head);
    }
  });

  async function start() {
    if (dev) {
      const { createServer } = await import('vite');
      viteServer = await createServer({
        root: rootDir,
        server: { middlewareMode: true, hmr: { server } },
        appType: 'spa'
      });
    } else if (!opts.skipBuildCheck) {
      await ensureFreshBuild(rootDir, logger);
    }

    let alreadyRunning = false;
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(requestedPort, host, () => {
          server.off('error', reject);
          const addr = server.address();
          if (addr && typeof addr === 'object') {
            actualPort = addr.port;
          }
          resolve(actualPort);
        });
      });
    } catch (listenErr) {
      if (listenErr && listenErr.code === 'EADDRINUSE' && requestedPort > 0) {
        try {
          const controller = new AbortController();
          const timer = setTimeout(() => controller.abort(), 1500);
          const probeHost = (host === '0.0.0.0' || host === '::') ? '127.0.0.1' : host;
          const healthResp = await fetch(`http://${probeHost}:${requestedPort}/api/health`, { signal: controller.signal });
          clearTimeout(timer);
          const healthJson = healthResp.ok ? await healthResp.json().catch(() => null) : null;
          if (healthJson && healthJson.ok === true && healthJson.dbReady !== undefined) {
            alreadyRunning = true;
            actualPort = requestedPort;
            if (typeof yad2Collector?.close === 'function') {
              await yad2Collector.close();
            }
            if (typeof agyPool?.close === 'function') {
              agyPool.close();
            }
            if (typeof enrichService?.close === 'function') {
              enrichService.close();
            }
            if (viteServer && typeof viteServer.close === 'function') {
              try {
                await viteServer.close();
                viteServer = null;
              } catch (viteCloseErr) {
                logger.warn('server', 'already_running_vite_close_failed', {
                  error: viteCloseErr?.message || String(viteCloseErr)
                });
              }
            }
            if (ownsDb && db && typeof db.close === 'function') {
              try {
                db.close();
              } catch (dbCloseErr) {
                logger.warn('server', 'already_running_db_close_failed', {
                  error: dbCloseErr?.message || String(dbCloseErr)
                });
              }
            }
            logger.info('server', 'server_already_running', {
              url: `http://${host}:${actualPort}`,
              existingPid: healthJson.pid || null
            });
            return { port: actualPort, url: `http://${host}:${actualPort}`, alreadyRunning: true };
          }
        } catch (probeErr) {
          logger.warn('server', 'port_in_use_probe_failed', {
            port: requestedPort,
            error: probeErr?.message || String(probeErr)
          });
        }
        throw Object.assign(new Error(`Port ${requestedPort} is already in use`), { code: 'EADDRINUSE' });
      }
      throw listenErr;
    }

    logger.info('server', 'server_started', {
      url: `http://${host}:${actualPort}`,
      mode: dev ? 'dev' : 'production'
    });
    return { port: actualPort, url: `http://${host}:${actualPort}`, alreadyRunning };
  }

  async function close() {
    if (typeof yad2Collector?.close === 'function') {
      await yad2Collector.close();
    }
    if (typeof agyPool?.close === 'function') {
      agyPool.close();
    }
    if (typeof enrichService?.close === 'function') {
      enrichService.close();
    }
    if (viteServer && typeof viteServer.close === 'function') {
      await viteServer.close();
      viteServer = null;
    }
    if (server.listening) {
      await new Promise((resolve) => {
        server.close(() => resolve());
        if (typeof server.closeAllConnections === 'function') {
          server.closeAllConnections();
        }
      });
    }
    if (ownsDb && db && typeof db.close === 'function') {
      db.close();
    }
  }

  return {
    server,
    db,
    enrichService,
    agyPool,
    yad2Collector,
    gitInspector,
    bootId,
    logger,
    start,
    close,
    getPort: () => actualPort
  };
}

const isDirect = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isDirect) {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
  loadDotEnv({ rootDir: repoRoot });
  const isDev = process.argv.includes('--dev');
  const app = createAppServer({
    dev: isDev,
    onRestartRequested: async (meta) => {
      const supervised = process.env.RE_SIM_SUPERVISED === '1';
      const depsChanged = Boolean(meta?.depsChanged);
      app.logger.info('server', 'server_restarting_now', { supervised, depsChanged });
      await app.close();
      if (supervised) {
        process.exit(depsChanged ? RESTART_INSTALL_EXIT_CODE : RESTART_EXIT_CODE);
      }
      const childEnv = {
        ...process.env,
        ...(process.env.RE_SIM_SKIP_RESTART_BUILD === '1' ? {} : { RE_SIM_FORCE_REBUILD: '1' })
      };
      const replacement = spawn(process.execPath, [...process.execArgv, ...process.argv.slice(1)], {
        cwd: process.cwd(),
        detached: true,
        stdio: 'ignore',
        env: childEnv
      });
      replacement.unref();
      process.exit(0);
    }
  });
  try {
    const info = await app.start();
    if (info.alreadyRunning) {
      console.log(`RE / EQUITY already running at ${info.url}`);
      await app.close();
      process.exit(0);
    }
    console.log(`RE / EQUITY running at ${info.url} (${isDev ? 'dev HMR' : 'dist'})`);

    const shutdown = async (signal) => {
      app.logger.info('server', 'server_stopping', { signal });
      await app.close();
      process.exit(0);
    };
    process.on('SIGINT', () => { void shutdown('SIGINT'); });
    process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
  } catch (err) {
    console.error(`Failed to start RE / EQUITY server: ${err?.message || String(err)}`);
    await app.close();
    process.exit(1);
  }
}

export default createAppServer;
