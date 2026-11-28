#!/usr/bin/env node
/**
 * scripts/diagnose.js
 * Reads rotating server/client logs (`data/logs/app.jsonl`) and probes `/api/health`
 * for instant troubleshooting without guessing.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createServerLogger } from '../src/server/logger.js';
import { createAppDb } from '../src/server/db.js';

/**
 * @param {object} [options]
 */
export async function collectDiagnostics(options = {}) {
  const rootDir = options.rootDir || process.cwd();
  const logFile = options.logFile || path.join(rootDir, 'data/logs/app.jsonl');
  const dbPath = options.dbPath || path.join(rootDir, 'data/simulator.db');
  const distIndex = options.distIndex || path.join(rootDir, 'dist/index.html');
  const port = Number(options.port) || Number(process.env.PORT) || 8787;
  const baseUrl = options.baseUrl || `http://127.0.0.1:${port}`;
  const limit = Number(options.limit) || 200;

  const logger = createServerLogger({ logFile });
  const recentLogs = logger.queryLogs({ limit });
  const errors = recentLogs.filter((l) => l.level === 'error');
  const warns = recentLogs.filter((l) => l.level === 'warn');

  let dbSummary = { exists: fs.existsSync(dbPath), stats: null, latestRuns: [], error: null };
  if (dbSummary.exists) {
    let db = null;
    try {
      db = createAppDb({ dbPath });
      dbSummary.stats = db.getStats();
      dbSummary.latestRuns = db.getPipelineRuns(5);
    } catch (err) {
      dbSummary.error = err?.message || String(err);
    } finally {
      if (db) db.close();
    }
  }

  let health = { reachable: false, status: null, data: null, error: null };
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 1500);
    const res = await fetch(`${baseUrl}/api/health`, { signal: controller.signal });
    clearTimeout(timer);
    health.status = res.status;
    health.reachable = res.ok;
    if (res.ok) {
      health.data = await res.json();
    }
  } catch (err) {
    health.error = err?.message || String(err);
  }

  return {
    generatedAt: new Date().toISOString(),
    nodeVersion: process.version,
    distBuilt: fs.existsSync(distIndex),
    logFile,
    logFileExists: fs.existsSync(logFile),
    recentLogCount: recentLogs.length,
    errorCount: errors.length,
    warnCount: warns.length,
    recentErrors: errors.slice(-10),
    recentWarns: warns.slice(-10),
    db: dbSummary,
    serverHealth: health
  };
}

function printHumanReport(diag) {
  console.log('=== RE / EQUITY Diagnostics ===');
  console.log(`Node: ${diag.nodeVersion} | dist built: ${diag.distBuilt ? 'yes' : 'no'}`);
  console.log(`Server (${diag.serverHealth.reachable ? 'ONLINE' : 'OFFLINE'}): ${diag.serverHealth.reachable ? JSON.stringify(diag.serverHealth.data) : diag.serverHealth.error || 'unreachable'}`);
  if (diag.db?.exists) {
    console.log(`SQLite (${diag.db.stats ? JSON.stringify(diag.db.stats) : diag.db.error})`);
  } else {
    console.log('SQLite: not initialized yet');
  }
  console.log(`Logs (${diag.logFile}): ${diag.recentLogCount} recent entries | ${diag.errorCount} errors | ${diag.warnCount} warns`);
  if (diag.recentErrors.length > 0) {
    console.log('\nRecent Errors:');
    diag.recentErrors.forEach((e) => {
      console.log(`  [${e.ts}] (${e.module}) ${e.event} ${e.meta ? JSON.stringify(e.meta) : ''}`);
    });
  }
  if (diag.recentWarns.length > 0) {
    console.log('\nRecent Warnings:');
    diag.recentWarns.forEach((w) => {
      console.log(`  [${w.ts}] (${w.module}) ${w.event} ${w.meta ? JSON.stringify(w.meta) : ''}`);
    });
  }
}

const isDirect = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isDirect) {
  const args = process.argv.slice(2);
  const asJson = args.includes('--json');
  const diag = await collectDiagnostics();
  if (asJson) {
    console.log(JSON.stringify(diag, null, 2));
  } else {
    printHumanReport(diag);
  }
}

export default collectDiagnostics;
