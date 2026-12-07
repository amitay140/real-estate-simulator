/**
 * src/server/yad2-location-store.js
 * Atomic file-backed store for `config/yad2-locations.json` with:
 *  - Legacy SQLite `yad2_neighbourhood_catalog` one-time migration
 *  - Deterministic, zero-churn writes (tmp -> renameSync)
 *  - Isolated `git commit --only` auto-commit that never captures unrelated dirty files
 *  - Hot Restart exclusion via `gitInspector.acknowledgeCommit(...)`
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import {
  DEFAULT_SEED_LOCATIONS,
  convertLegacyCatalogToRecords,
  getCityPathSlug,
  getCitySyncStatus,
  getCityUnmappedOverNames,
  isCitySynced,
  isOverNameKnownUnmapped,
  mergeLocationRecords,
  sanitizeLocationsConfig,
  serializeLocationsConfig,
  toFlatCatalog
} from '../core/yad2-locations.js';
import { resolveGitDirs } from './git-version.js';

export const APP_STATE_NB_CATALOG_KEY = 'yad2_neighbourhood_catalog';
export const LOCATIONS_REL_PATH = 'config/yad2-locations.json';

/**
 * @param {object} [options]
 */
export function createYad2LocationStore(options = {}) {
  const opts = options || {};
  const rootDir = opts.rootDir || process.cwd();
  const db = opts.db || null;
  const logger = opts.logger || null;
  const gitInspector = opts.gitInspector || null;
  const autoGitCommit = opts.autoGitCommit !== undefined ? Boolean(opts.autoGitCommit) : true;
  const fsImpl = opts.fsImpl || fs;
  const execFileSyncImpl = opts.execFileSyncImpl || execFileSync;

  const filePath = opts.filePath || path.join(rootDir, LOCATIONS_REL_PATH);

  function canAccessDb() {
    if (!db) return false;
    if (db.db && db.db.isOpen === false) return false;
    return true;
  }

  function readFromDiskOrSeed() {
    try {
      if (fsImpl.existsSync(filePath)) {
        const raw = fsImpl.readFileSync(filePath, 'utf8');
        const parsed = JSON.parse(raw);
        return sanitizeLocationsConfig(parsed);
      }
    } catch (err) {
      logger?.warn('yad2-locations', 'config_read_failed', { filePath, error: err?.message || String(err) });
    }
    return sanitizeLocationsConfig(DEFAULT_SEED_LOCATIONS);
  }

  function writeAtomic(config) {
    const serialized = serializeLocationsConfig(config);
    const dir = path.dirname(filePath);
    fsImpl.mkdirSync(dir, { recursive: true });
    const tmpPath = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fsImpl.writeFileSync(tmpPath, serialized, 'utf8');
    fsImpl.renameSync(tmpPath, filePath);
  }

  function mirrorToDb(config) {
    if (!canAccessDb()) return;
    try {
      db.saveAppState(APP_STATE_NB_CATALOG_KEY, toFlatCatalog(config));
    } catch (err) {
      logger?.warn('yad2-locations', 'db_mirror_failed', { error: err?.message || String(err) });
    }
  }

  function runGit(args) {
    return String(execFileSyncImpl('git', args, {
      cwd: rootDir,
      encoding: 'utf8',
      timeout: 5000,
      stdio: ['ignore', 'pipe', 'pipe']
    }) || '').trim();
  }

  /**
   * Safely commits ONLY `config/yad2-locations.json` when inside a clean-index git repo.
   * @param {string} summary
   * @returns {{ committed: boolean, commitSha: string|null, reason?: string }}
   */
  function commitConfigFile(summary) {
    const dirs = resolveGitDirs(rootDir, fsImpl);
    if (!dirs) {
      logger?.debug?.('yad2-locations', 'git_commit_skipped_no_repo', { rootDir });
      return { committed: false, commitSha: null, reason: 'no_git_repo' };
    }

    const lockPath = path.join(dirs.gitDir, 'index.lock');
    if (fsImpl.existsSync(lockPath)) {
      logger?.warn('yad2-locations', 'git_commit_skipped_lock', { lockPath });
      return { committed: false, commitSha: null, reason: 'index_lock' };
    }

    try {
      const prevHead = runGit(['rev-parse', 'HEAD']);
      let isTracked = false;
      try {
        runGit(['ls-files', '--error-unmatch', LOCATIONS_REL_PATH]);
        isTracked = true;
      } catch (untrackedErr) {
        logger?.debug?.('yad2-locations', 'config_file_untracked', { error: untrackedErr?.message || String(untrackedErr) });
        isTracked = false;
      }

      const msg = `chore(config): update yad2-locations (${summary})`;
      if (isTracked) {
        const diffOut = runGit(['status', '--porcelain', '--', LOCATIONS_REL_PATH]);
        if (!diffOut) {
          return { committed: false, commitSha: null, reason: 'no_changes' };
        }
        runGit(['commit', '--only', '-m', msg, '--', LOCATIONS_REL_PATH]);
      } else {
        // Avoid sweeping pre-existing staged changes if the config file is brand new
        const stagedOut = runGit(['diff', '--cached', '--name-only']);
        if (stagedOut) {
          logger?.warn('yad2-locations', 'git_commit_skipped_staged_index', { stagedOut });
          return { committed: false, commitSha: null, reason: 'staged_index_busy' };
        }
        runGit(['add', '--', LOCATIONS_REL_PATH]);
        runGit(['commit', '-m', msg, '--', LOCATIONS_REL_PATH]);
      }

      const newHead = runGit(['rev-parse', 'HEAD']);
      if (gitInspector && typeof gitInspector.acknowledgeCommit === 'function') {
        gitInspector.acknowledgeCommit(newHead, prevHead);
      }
      logger?.info('yad2-locations', 'git_auto_committed', {
        commit: newHead,
        summary
      });
      return { committed: true, commitSha: newHead };
    } catch (err) {
      logger?.warn('yad2-locations', 'git_auto_commit_failed', { error: err?.message || String(err) });
      return { committed: false, commitSha: null, reason: 'git_error' };
    }
  }

  // Boot load + one-time migration from SQLite legacy catalog (file write only, no startup git commit)
  let currentConfig = readFromDiskOrSeed();
  if (!fsImpl.existsSync(filePath)) {
    try {
      writeAtomic(currentConfig);
    } catch (err) {
      logger?.warn('yad2-locations', 'seed_write_failed', { filePath, error: err?.message || String(err) });
    }
  }
  if (canAccessDb()) {
    try {
      const legacy = db.getAppState(APP_STATE_NB_CATALOG_KEY);
      const legacyRecords = convertLegacyCatalogToRecords(legacy);
      if (legacyRecords.length > 0) {
        const mig = mergeLocationRecords(currentConfig, legacyRecords);
        if (mig.changed) {
          currentConfig = mig.nextConfig;
          writeAtomic(currentConfig);
          logger?.info('yad2-locations', 'migrated_legacy_sqlite_catalog', {
            addedCount: mig.addedCount,
            aliasesAdded: mig.aliasesAdded
          });
        }
      }
    } catch (err) {
      logger?.warn('yad2-locations', 'legacy_sqlite_migration_failed', { error: err?.message || String(err) });
    }
  }

  function getConfig() {
    return sanitizeLocationsConfig(currentConfig);
  }

  function getFlatCatalog() {
    return toFlatCatalog(currentConfig);
  }

  function getPublicSnapshot() {
    const clean = getConfig();
    return {
      schemaVersion: clean.schemaVersion,
      filePath: LOCATIONS_REL_PATH,
      cities: clean.cities,
      catalog: toFlatCatalog(clean)
    };
  }

  /**
   * @param {Array<any>} records
   * @param {{ nowIso?: string, markCitySyncedCode?: number|string|null, forceSyncTimestamp?: boolean, replaceUnmappedOverNames?: { cityCode: number|string, cityName?: string, pathSlug?: string, names: string[] } | null, commit?: boolean }} [mergeOpts]
   */
  function mergeRecords(records, mergeOpts = {}) {
    const optsArg = mergeOpts || {};
    const res = mergeLocationRecords(currentConfig, records, {
      nowIso: optsArg.nowIso,
      markCitySyncedCode: optsArg.markCitySyncedCode,
      forceSyncTimestamp: optsArg.forceSyncTimestamp,
      replaceUnmappedOverNames: optsArg.replaceUnmappedOverNames || null
    });

    if (res.driftEvents.length > 0) {
      logger?.warn('yad2-locations', 'location_id_drift_detected', { driftEvents: res.driftEvents });
    }

    if (!res.changed) {
      return {
        changed: false,
        addedCount: 0,
        updatedCount: 0,
        aliasesAdded: 0,
        driftEvents: res.driftEvents,
        gitCommitted: false,
        commitSha: null
      };
    }

    currentConfig = res.nextConfig;
    writeAtomic(currentConfig);
    mirrorToDb(currentConfig);

    logger?.info('yad2-locations', 'locations_updated', {
      addedCount: res.addedCount,
      updatedCount: res.updatedCount,
      aliasesAdded: res.aliasesAdded
    });

    let gitRes = { committed: false, commitSha: null };
    if (autoGitCommit && optsArg.commit !== false) {
      const parts = [];
      if (res.addedCount > 0) parts.push(`+${res.addedCount} ids`);
      if (res.aliasesAdded > 0) parts.push(`+${res.aliasesAdded} aliases`);
      if (res.updatedCount > 0) parts.push(`${res.updatedCount} updated`);
      if (parts.length === 0) parts.push('sync metadata');
      gitRes = commitConfigFile(parts.join(', '));
    }

    return {
      changed: true,
      addedCount: res.addedCount,
      updatedCount: res.updatedCount,
      aliasesAdded: res.aliasesAdded,
      driftEvents: res.driftEvents,
      gitCommitted: gitRes.committed,
      commitSha: gitRes.commitSha
    };
  }

  function commitIfDirty(summary = 'sync update') {
    if (!autoGitCommit) return { committed: false, commitSha: null, reason: 'auto_commit_disabled' };
    return commitConfigFile(summary);
  }

  return {
    filePath,
    getConfig,
    getFlatCatalog,
    getPublicSnapshot,
    isCitySynced: (cityCode) => isCitySynced(currentConfig, cityCode),
    getCityPathSlug: (cityCode) => getCityPathSlug(currentConfig, cityCode),
    getCityUnmappedOverNames: (cityCode) => getCityUnmappedOverNames(currentConfig, cityCode),
    isOverNameKnownUnmapped: (cityCode, name) => isOverNameKnownUnmapped(currentConfig, cityCode, name),
    getCitySyncStatus: (cityCode, overNames) => getCitySyncStatus(currentConfig, cityCode, overNames),
    mergeRecords,
    commitIfDirty
  };
}

export default createYad2LocationStore;
