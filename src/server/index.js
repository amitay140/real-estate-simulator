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
import { URL, pathToFileURL } from 'node:url';
import { createServerLogger } from './logger.js';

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
 * Rebuilds extension parser (if stale) and Vite `dist/` (if stale).
 * @param {string} rootDir
 * @param {any} [logger]
 */
export async function ensureFreshBuild(rootDir, logger) {
  const yad2Src = path.join(rootDir, 'src/core/yad2-parser.js');
  const extOut = path.join(rootDir, 'chrome-extension/parser.js');
  if (fs.existsSync(yad2Src)) {
    const extMtime = fs.existsSync(extOut) ? fs.statSync(extOut).mtimeMs : 0;
    if (fs.statSync(yad2Src).mtimeMs > extMtime) {
      const { buildExtensionParser } = await import('../../scripts/build-ext.js');
      await buildExtensionParser({ rootDir });
      logger?.info('server', 'extension_parser_rebuilt', { outFile: extOut });
    }
  }

  if (isDistStale(rootDir)) {
    logger?.info('server', 'dist_rebuild_started', { reason: 'missing_or_stale' });
    const { build } = await import('vite');
    await build({ root: rootDir, logLevel: 'warn' });
    logger?.info('server', 'dist_rebuild_finished', { outDir: path.join(rootDir, 'dist') });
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

/**
 * @param {object} [options]
 */
export function createAppServer(options = {}) {
  const opts = options || {};
  const rootDir = opts.rootDir || process.cwd();
  const distDir = opts.distDir || path.join(rootDir, 'dist');
  const dev = Boolean(opts.dev);
  const host = opts.host || '127.0.0.1';
  const requestedPort = opts.port !== undefined ? Number(opts.port) : (Number(process.env.PORT) || 8787);
  const logger = opts.logger || createServerLogger({
    logFile: opts.logFile || path.join(rootDir, 'data/logs/app.jsonl')
  });

  /** @type {any} */
  let viteServer = null;
  let actualPort = requestedPort;
  const startedAt = Date.now();

  const writeMethods = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

  const server = http.createServer(async (req, res) => {
    const method = (req.method || 'GET').toUpperCase();
    const rawHost = req.headers.host || `${host}:${actualPort}`;
    const urlObj = new URL(req.url || '/', `http://${rawHost}`);
    const pathname = urlObj.pathname;

    try {
      if ((method === 'GET' || method === 'HEAD') && pathname === '/' && String(req.headers.host || '').toLowerCase().startsWith('localhost')) {
        const target = `http://127.0.0.1:${actualPort}${urlObj.pathname}${urlObj.search}`;
        res.writeHead(302, { Location: target });
        res.end();
        return;
      }

      if (writeMethods.has(method)) {
        if (!isLoopbackHostHeader(req.headers.host) || !isLoopbackOriginHeader(/** @type {string|undefined} */ (req.headers.origin))) {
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
        sendJson(res, 200, {
          ok: true,
          mode: dev ? 'dev' : 'production',
          pid: process.pid,
          uptimeSec: Math.round((Date.now() - startedAt) / 1000),
          nodeVersion: process.version,
          port: actualPort,
          dbReady: false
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

  async function start() {
    if (dev) {
      const { createServer } = await import('vite');
      viteServer = await createServer({
        root: rootDir,
        server: { middlewareMode: true },
        appType: 'spa'
      });
    } else if (!opts.skipBuildCheck) {
      await ensureFreshBuild(rootDir, logger);
    }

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

    logger.info('server', 'server_started', {
      url: `http://${host}:${actualPort}`,
      mode: dev ? 'dev' : 'production'
    });
    return { port: actualPort, url: `http://${host}:${actualPort}` };
  }

  async function close() {
    if (viteServer && typeof viteServer.close === 'function') {
      await viteServer.close();
      viteServer = null;
    }
    if (server.listening) {
      await new Promise((resolve) => server.close(() => resolve()));
    }
  }

  return {
    server,
    logger,
    start,
    close,
    getPort: () => actualPort
  };
}

const isDirect = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isDirect) {
  const isDev = process.argv.includes('--dev');
  const app = createAppServer({ dev: isDev });
  const info = await app.start();
  console.log(`RE / EQUITY running at ${info.url} (${isDev ? 'dev HMR' : 'dist'})`);

  const shutdown = async (signal) => {
    app.logger.info('server', 'server_stopping', { signal });
    await app.close();
    process.exit(0);
  };
  process.on('SIGINT', () => { void shutdown('SIGINT'); });
  process.on('SIGTERM', () => { void shutdown('SIGTERM'); });
}

export default createAppServer;
