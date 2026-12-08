#!/usr/bin/env node
/**
 * scripts/backup-db.js
 * Cross-platform WAL-safe online SQLite backup using `VACUUM INTO`.
 */

import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { loadDotEnv } from '../src/server/env-loader.js';

const BACKUP_FILE_RE = /^simulator-(\d{8}-\d{6})(?:-(\d+))?\.db$/;

/**
 * Formats a UTC-based or local timestamp as `YYYYMMDD-HHMMSS`.
 * @param {Date} date
 * @returns {string}
 */
function formatBackupTimestamp(date) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getFullYear(),
    pad(date.getMonth() + 1),
    pad(date.getDate())
  ].join('') + '-' + [
    pad(date.getHours()),
    pad(date.getMinutes()),
    pad(date.getSeconds())
  ].join('');
}

/**
 * Compares backup filenames newest-first (`YYYYMMDD-HHMMSS`, optional numeric suffix).
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareBackupNamesDesc(a, b) {
  const ma = BACKUP_FILE_RE.exec(a);
  const mb = BACKUP_FILE_RE.exec(b);
  const tsA = ma ? ma[1] : '';
  const tsB = mb ? mb[1] : '';
  if (tsA !== tsB) return tsB.localeCompare(tsA);
  const seqA = ma && ma[2] ? Number(ma[2]) : 0;
  const seqB = mb && mb[2] ? Number(mb[2]) : 0;
  return seqB - seqA;
}

/**
 * Creates a consistent, WAL-safe snapshot of `dbPath` inside `backupDir` via `VACUUM INTO`
 * and prunes older snapshots beyond `keep`.
 *
 * @param {{ dbPath: string, backupDir: string, keep?: number, now?: Date }} options
 * @returns {{ ok: true, backupPath: string, bytes: number, pruned: number }}
 */
export function backupSqliteDb(options) {
  const opts = /** @type {{ dbPath?: string, backupDir?: string, keep?: number, now?: Date }} */ (options || {});
  const dbPath = path.resolve(String(opts.dbPath || ''));
  const backupDir = path.resolve(String(opts.backupDir || ''));
  const keepRaw = opts.keep !== undefined ? Number(opts.keep) : 14;
  const keep = Number.isFinite(keepRaw) && keepRaw >= 1 ? Math.round(keepRaw) : 14;
  const now = opts.now instanceof Date ? opts.now : new Date();

  if (!dbPath || !fs.existsSync(dbPath)) {
    throw new Error(`SQLite database not found at ${dbPath}`);
  }

  fs.mkdirSync(backupDir, { recursive: true });

  const stamp = formatBackupTimestamp(now);
  let targetPath = path.join(backupDir, `simulator-${stamp}.db`);
  let suffix = 1;
  while (fs.existsSync(targetPath)) {
    suffix++;
    targetPath = path.join(backupDir, `simulator-${stamp}-${suffix}.db`);
  }

  const db = new DatabaseSync(dbPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    const escapedTarget = targetPath.replace(/'/g, "''");
    db.exec(`VACUUM INTO '${escapedTarget}';`);
  } finally {
    db.close();
  }

  const bytes = fs.statSync(targetPath).size;
  const existing = fs.readdirSync(backupDir)
    .filter((name) => BACKUP_FILE_RE.test(name))
    .sort(compareBackupNamesDesc);

  let pruned = 0;
  for (let i = keep; i < existing.length; i++) {
    fs.unlinkSync(path.join(backupDir, existing[i]));
    pruned++;
  }

  return {
    ok: true,
    backupPath: targetPath,
    bytes,
    pruned
  };
}

/**
 * @param {string[]} argv
 */
function parseCliArgs(argv) {
  /** @type {{ dbPath?: string, backupDir?: string, keep?: number }} */
  const parsed = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--db' && argv[i + 1]) {
      parsed.dbPath = argv[++i];
    } else if (arg === '--out' && argv[i + 1]) {
      parsed.backupDir = argv[++i];
    } else if (arg === '--keep' && argv[i + 1]) {
      parsed.keep = Number(argv[++i]);
    }
  }
  return parsed;
}

const isDirect = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isDirect) {
  const __dirname = path.dirname(fileURLToPath(import.meta.url));
  const repoRoot = path.resolve(__dirname, '..');
  loadDotEnv({ rootDir: repoRoot });

  const args = parseCliArgs(process.argv.slice(2));
  const dbPath = args.dbPath || path.join(repoRoot, 'data/simulator.db');
  const backupDir = args.backupDir || path.join(repoRoot, 'data/backups');
  const keep = args.keep !== undefined ? args.keep : 14;

  try {
    const res = backupSqliteDb({ dbPath, backupDir, keep });
    console.log(JSON.stringify(res));
  } catch (err) {
    console.error(`[backup-db] Failed: ${err?.message || String(err)}`);
    process.exit(1);
  }
}

export default backupSqliteDb;
