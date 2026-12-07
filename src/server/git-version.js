/**
 * src/server/git-version.js
 * Lightweight, cached local Git HEAD inspector for commit-driven Hot Restart.
 * Reads `.git/HEAD` and ref files first so unchanged `/api/health` polls spawn zero subprocesses.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

export const RESTART_EXIT_CODE = 75;

const EMPTY_COMMIT_META = {
  available: false,
  commit: null,
  shortCommit: null,
  subject: null,
  committedAt: null
};

/**
 * Resolves `{ gitDir, commonDir }` for standard repos or linked worktrees.
 * @param {string} rootDir
 * @param {any} [fsImpl]
 * @returns {{ gitDir: string, commonDir: string } | null}
 */
export function resolveGitDirs(rootDir, fsImpl = fs) {
  if (!rootDir) return null;
  const dotGitPath = path.join(rootDir, '.git');
  try {
    if (!fsImpl.existsSync(dotGitPath)) return null;
    const stat = fsImpl.statSync(dotGitPath);
    let gitDir = '';
    if (stat.isDirectory()) {
      gitDir = dotGitPath;
    } else if (stat.isFile()) {
      const raw = String(fsImpl.readFileSync(dotGitPath, 'utf8') || '').trim();
      const m = raw.match(/^gitdir:\s*(.+)$/i);
      if (!m || !m[1]) return null;
      gitDir = path.resolve(rootDir, m[1].trim());
    } else {
      return null;
    }

    let commonDir = gitDir;
    const commonDirFile = path.join(gitDir, 'commondir');
    if (fsImpl.existsSync(commonDirFile)) {
      const relCommon = String(fsImpl.readFileSync(commonDirFile, 'utf8') || '').trim();
      if (relCommon) {
        commonDir = path.resolve(gitDir, relCommon);
      }
    }
    return { gitDir, commonDir };
  } catch (err) {
    void err;
    return null;
  }
}

/**
 * Creates a cached local Git commit inspector anchored at process boot.
 * @param {object} [options]
 */
export function createGitInspector(options = {}) {
  const opts = options || {};
  const rootDir = opts.rootDir || process.cwd();
  const logger = opts.logger || null;
  const fsImpl = opts.fsImpl || fs;
  const execFileSyncImpl = opts.execFileSyncImpl || execFileSync;

  let hasCache = false;
  /** @type {string | null} */
  let cachedToken = null;
  let cachedInfo = { ...EMPTY_COMMIT_META };

  /**
   * Computes a cheap token representing current HEAD/ref target without spawning `git`.
   * @returns {string | null}
   */
  function computeStateToken() {
    const dirs = resolveGitDirs(rootDir, fsImpl);
    if (!dirs) return null;
    const { gitDir, commonDir } = dirs;
    const headPath = path.join(gitDir, 'HEAD');
    try {
      const headRaw = String(fsImpl.readFileSync(headPath, 'utf8') || '').trim();
      if (!headRaw) return null;
      if (headRaw.startsWith('ref:')) {
        const refRel = headRaw.slice(4).trim();
        if (!refRel) return null;
        const candidateDirs = commonDir === gitDir ? [gitDir] : [gitDir, commonDir];
        for (const baseDir of candidateDirs) {
          const refPath = path.join(baseDir, refRel);
          if (fsImpl.existsSync(refPath)) {
            const looseSha = String(fsImpl.readFileSync(refPath, 'utf8') || '').trim();
            if (looseSha) return `ref:${refRel}:${looseSha}`;
          }
        }
        const packedPath = path.join(commonDir, 'packed-refs');
        if (fsImpl.existsSync(packedPath)) {
          const stat = fsImpl.statSync(packedPath);
          return `packed:${refRel}:${stat.mtimeMs}`;
        }
        return `unborn:${refRel}`;
      }
      return `detached:${headRaw}`;
    } catch (err) {
      logger?.debug?.('git-version', 'head_read_failed', { error: err?.message || String(err) });
      return null;
    }
  }

  /**
   * Resolves commit metadata using `git log -1`, falling back to raw SHA from the ref token.
   * @param {string | null} token
   */
  function readCommitMetadata(token) {
    if (!token || token.startsWith('unborn:')) {
      return { ...EMPTY_COMMIT_META };
    }
    try {
      const raw = execFileSyncImpl('git', ['log', '-1', '--format=%H%n%h%n%s%n%cI'], {
        cwd: rootDir,
        encoding: 'utf8',
        timeout: 1500,
        stdio: ['ignore', 'pipe', 'ignore']
      });
      const [commitRaw, shortRaw, subjectRaw, committedAtRaw] = String(raw || '').split(/\r?\n/);
      const commit = (commitRaw || '').trim();
      if (/^[0-9a-f]{7,64}$/i.test(commit)) {
        return {
          available: true,
          commit,
          shortCommit: (shortRaw || commit.slice(0, 7)).trim(),
          subject: (subjectRaw || '').trim() || null,
          committedAt: (committedAtRaw || '').trim() || null
        };
      }
    } catch (err) {
      logger?.debug?.('git-version', 'git_log_read_failed', { error: err?.message || String(err) });
    }

    const shaMatch = token.match(/([0-9a-f]{40})$/i);
    if (shaMatch) {
      return {
        available: true,
        commit: shaMatch[1],
        shortCommit: shaMatch[1].slice(0, 7),
        subject: null,
        committedAt: null
      };
    }
    return { ...EMPTY_COMMIT_META };
  }

  function readCurrent() {
    const token = computeStateToken();
    if (hasCache && token === cachedToken) {
      return cachedInfo;
    }
    cachedToken = token;
    cachedInfo = readCommitMetadata(token);
    hasCache = true;
    return cachedInfo;
  }

  const bootInfo = { ...readCurrent() };

  function getStatus() {
    const current = readCurrent();
    const updateAvailable = Boolean(
      bootInfo.available &&
      current.available &&
      bootInfo.commit &&
      current.commit &&
      bootInfo.commit !== current.commit
    );
    return {
      available: current.available,
      bootCommit: bootInfo.commit,
      bootShortCommit: bootInfo.shortCommit,
      headCommit: current.commit,
      headShortCommit: current.shortCommit,
      headSubject: current.subject,
      headCommittedAt: current.committedAt,
      updateAvailable
    };
  }

  /**
   * Advances bootInfo when the server itself creates a data-only config commit,
   * so benign config updates never trigger a false Hot Restart banner while
   * preserving pending real code updates (`bootInfo.commit !== expectedPrevCommitSha`).
   * @param {string | null | undefined} newCommitSha
   * @param {string | null | undefined} expectedPrevCommitSha
   */
  function acknowledgeCommit(newCommitSha, expectedPrevCommitSha) {
    const nextSha = typeof newCommitSha === 'string' ? newCommitSha.trim() : '';
    const prevSha = typeof expectedPrevCommitSha === 'string' ? expectedPrevCommitSha.trim() : '';
    if (!nextSha || !prevSha) return false;
    if (!bootInfo.available || !bootInfo.commit || bootInfo.commit !== prevSha) {
      return false;
    }
    bootInfo.commit = nextSha;
    bootInfo.shortCommit = nextSha.slice(0, 7);
    hasCache = false;
    return true;
  }

  return {
    getBootInfo: () => ({ ...bootInfo }),
    getCurrentInfo: () => ({ ...readCurrent() }),
    acknowledgeCommit,
    getStatus
  };
}

export default createGitInspector;
