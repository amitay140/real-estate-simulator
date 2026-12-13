/**
 * src/server/git-version.js
 * Lightweight, cached local + remote Git HEAD inspector for commit-driven Hot Restart.
 * Reads `.git/HEAD`, ref files, and `FETCH_HEAD` mtime first so unchanged `/api/health`
 * polls spawn zero subprocesses, while supporting throttled background `git fetch`
 * and safe fast-forward `git pull --ff-only` before restarting.
 */

import fs from 'node:fs';
import path from 'node:path';
import { execFile, execFileSync } from 'node:child_process';

export const RESTART_EXIT_CODE = 75;
export const RESTART_INSTALL_EXIT_CODE = 76;

const DEFAULT_FETCH_COOLDOWN_MS = 60_000;
const DEFAULT_FETCH_TIMEOUT_MS = 20_000;
const DEFAULT_PULL_TIMEOUT_MS = 30_000;

const EMPTY_COMMIT_META = {
  available: false,
  commit: null,
  shortCommit: null,
  subject: null,
  committedAt: null
};

const EMPTY_INSPECTED_STATE = {
  ...EMPTY_COMMIT_META,
  branch: null,
  upstream: null,
  upstreamFullRef: null,
  upstreamAvailable: false,
  remoteCommit: null,
  remoteShortCommit: null,
  remoteSubject: null,
  remoteCommittedAt: null,
  behindCount: 0,
  aheadCount: 0
};

/**
 * Builds Git arguments with an explicit repo-scoped `safe.directory` override so
 * service accounts (e.g. Windows `NT AUTHORITY\SYSTEM` or Linux `systemd` users)
 * can run Git read/fetch/pull commands without dubious-ownership errors.
 * @param {string} rootDir
 * @param {string[]} args
 * @returns {string[]}
 */
export function buildGitSafeDirArgs(rootDir, args) {
  const normalized = path.resolve(rootDir || process.cwd()).replace(/\\/g, '/');
  return ['-c', `safe.directory=${normalized}`, ...args];
}

/**
 * Classifies `git pull --ff-only` stderr/errors into structured codes + clear Hebrew messages.
 * @param {string} rawError
 * @returns {{ code: string, error: string }}
 */
export function classifyPullError(rawError) {
  const text = String(rawError || '').trim();
  if (/would be overwritten by merge|Please commit your changes or stash them|cannot pull with rebase/i.test(text)) {
    return {
      code: 'local_changes_conflict',
      error: 'לא ניתן למשוך עדכונים כי יש שינויים מקומיים בשרת שמתנגשים עם הקומיט החדש.'
    };
  }
  if (/not possible to fast-forward|diverging branches|non-fast-forward/i.test(text)) {
    return {
      code: 'not_fast_forward',
      error: 'היסטוריית ה-Git בשרת התפצלה מהענף המרוחק ולא ניתן לבצע משיכה מהירה (ff-only).'
    };
  }
  if (/could not resolve host|failed to connect|unable to access|connection timed out|network is unreachable|timed out/i.test(text)) {
    return {
      code: 'network_error',
      error: 'שגיאת רשת בגישה ל-Git המרוחק. בדוק חיבור לאינטרנט ונסה שוב.'
    };
  }
  if (/authentication failed|permission denied|could not read username|terminal prompts disabled/i.test(text)) {
    return {
      code: 'auth_error',
      error: 'אימות מול מאגר ה-Git המרוחק נכשל.'
    };
  }
  return {
    code: 'pull_failed',
    error: text ? `משיכת עדכונים מ-Git נכשלה: ${text.split(/\r?\n/)[0].slice(0, 180)}` : 'משיכת עדכונים מ-Git נכשלה.'
  };
}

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
 * Creates a cached local + remote Git commit inspector anchored at process boot.
 * @param {object} [options]
 */
export function createGitInspector(options = {}) {
  const opts = options || {};
  const rootDir = opts.rootDir || process.cwd();
  const logger = opts.logger || null;
  const fsImpl = opts.fsImpl || fs;
  const execFileSyncImpl = opts.execFileSyncImpl || execFileSync;
  const execFileImpl = opts.execFileImpl || execFile;

  const envCooldown = process.env.RE_SIM_GIT_FETCH_INTERVAL_MS !== undefined
    ? Number(process.env.RE_SIM_GIT_FETCH_INTERVAL_MS)
    : NaN;
  const fetchCooldownMs = opts.fetchCooldownMs !== undefined
    ? Math.max(0, Number(opts.fetchCooldownMs) || 0)
    : (Number.isFinite(envCooldown) && envCooldown >= 0 ? envCooldown : DEFAULT_FETCH_COOLDOWN_MS);
  const fetchTimeoutMs = Math.max(1000, Number(opts.fetchTimeoutMs) || DEFAULT_FETCH_TIMEOUT_MS);
  const pullTimeoutMs = Math.max(1000, Number(opts.pullTimeoutMs) || DEFAULT_PULL_TIMEOUT_MS);
  const autoFetch = opts.autoFetch !== undefined
    ? Boolean(opts.autoFetch)
    : (process.env.RE_SIM_GIT_AUTO_FETCH !== '0' && !process.env.VITEST);

  const gitEnv = {
    ...process.env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never'
  };

  let hasCache = false;
  /** @type {string | null} */
  let cachedToken = null;
  let cachedInfo = { ...EMPTY_INSPECTED_STATE };
  /** @type {string | null} */
  let knownUpstreamFullRef = null;

  /** @type {string | null} */
  let lastFetchAt = null;
  /** @type {string | null} */
  let lastFetchError = null;
  let lastFetchAttemptMs = 0;
  /** @type {Promise<any> | null} */
  let activeFetchPromise = null;
  /** @type {Promise<any> | null} */
  let activePullPromise = null;

  /**
   * @param {string[]} args
   * @param {number} [timeoutMs]
   */
  function runGitSync(args, timeoutMs = 2000) {
    return String(execFileSyncImpl('git', buildGitSafeDirArgs(rootDir, args), {
      cwd: rootDir,
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: gitEnv
    }) || '');
  }

  /**
   * @param {string[]} args
   * @param {number} [timeoutMs]
   * @returns {Promise<{ stdout: string, stderr: string }>}
   */
  function runGitAsync(args, timeoutMs = fetchTimeoutMs) {
    return new Promise((resolve, reject) => {
      execFileImpl(
        'git',
        buildGitSafeDirArgs(rootDir, args),
        {
          cwd: rootDir,
          encoding: 'utf8',
          timeout: timeoutMs,
          env: gitEnv
        },
        (err, stdout, stderr) => {
          if (err) {
            const enriched = Object.assign(err, {
              stdout: String(stdout || ''),
              stderr: String(stderr || '')
            });
            reject(enriched);
            return;
          }
          resolve({
            stdout: String(stdout || ''),
            stderr: String(stderr || '')
          });
        }
      );
    });
  }

  /**
   * Reads a cheap ref state token from loose refs or `packed-refs`.
   * @param {{ gitDir: string, commonDir: string }} dirs
   * @param {string} refRel
   * @returns {string}
   */
  function readRefToken(dirs, refRel) {
    const { gitDir, commonDir } = dirs;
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

  /**
   * Computes a cheap token representing local HEAD + remote tracking ref state without spawning `git`.
   * @returns {string | null}
   */
  function computeStateToken() {
    const dirs = resolveGitDirs(rootDir, fsImpl);
    if (!dirs) return null;
    const { gitDir } = dirs;
    const headPath = path.join(gitDir, 'HEAD');
    try {
      const headRaw = String(fsImpl.readFileSync(headPath, 'utf8') || '').trim();
      if (!headRaw) return null;
      let localToken = '';
      if (headRaw.startsWith('ref:')) {
        const refRel = headRaw.slice(4).trim();
        if (!refRel) return null;
        localToken = readRefToken(dirs, refRel);
      } else {
        localToken = `detached:${headRaw}`;
      }

      const upstreamPart = knownUpstreamFullRef
        ? `|up:${readRefToken(dirs, knownUpstreamFullRef)}`
        : '';

      let fetchHeadPart = '';
      const fetchHeadPath = path.join(gitDir, 'FETCH_HEAD');
      if (fsImpl.existsSync(fetchHeadPath)) {
        const fhStat = fsImpl.statSync(fetchHeadPath);
        fetchHeadPart = `|fh:${fhStat.mtimeMs}:${fhStat.size}`;
      }

      return `${localToken}${upstreamPart}${fetchHeadPart}`;
    } catch (err) {
      logger?.debug?.('git-version', 'head_read_failed', { error: err?.message || String(err) });
      return null;
    }
  }

  /**
   * Reads commit metadata for a specific ref (`HEAD`, `@{u}`, etc.).
   * @param {string} refSpec
   */
  function readCommitMetaForRef(refSpec) {
    try {
      const raw = runGitSync(['log', '-1', '--format=%H%n%h%n%s%n%cI', refSpec], 2000);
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
      logger?.debug?.('git-version', 'git_log_read_failed', {
        refSpec,
        error: err?.message || String(err)
      });
    }
    return { ...EMPTY_COMMIT_META };
  }

  /**
   * Resolves local HEAD + branch + upstream remote tracking metadata.
   * @param {string | null} token
   */
  function readFullMetadata(token) {
    if (!token || token.startsWith('unborn:')) {
      return { ...EMPTY_INSPECTED_STATE };
    }

    let headMeta = readCommitMetaForRef('HEAD');
    if (!headMeta.available) {
      const localPart = token.split('|')[0] || '';
      const shaMatch = localPart.match(/([0-9a-f]{40})$/i);
      if (shaMatch) {
        headMeta = {
          available: true,
          commit: shaMatch[1],
          shortCommit: shaMatch[1].slice(0, 7),
          subject: null,
          committedAt: null
        };
      } else {
        return { ...EMPTY_INSPECTED_STATE };
      }
    }

    /** @type {string | null} */
    let branch = null;
    try {
      const b = runGitSync(['symbolic-ref', '--short', 'HEAD'], 1500).trim();
      if (b) branch = b;
    } catch (err) {
      logger?.debug?.('git-version', 'branch_read_detached_or_failed', { error: err?.message || String(err) });
    }

    /** @type {string | null} */
    let upstream = null;
    /** @type {string | null} */
    let upstreamFullRef = null;
    let upstreamAvailable = false;
    /** @type {string | null} */
    let remoteCommit = null;
    /** @type {string | null} */
    let remoteShortCommit = null;
    /** @type {string | null} */
    let remoteSubject = null;
    /** @type {string | null} */
    let remoteCommittedAt = null;
    let aheadCount = 0;
    let behindCount = 0;

    if (branch) {
      try {
        const upShort = runGitSync(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], 1500).trim();
        const upFull = runGitSync(['rev-parse', '--symbolic-full-name', '@{u}'], 1500).trim();
        if (upShort && upFull) {
          upstream = upShort;
          upstreamFullRef = upFull;
          knownUpstreamFullRef = upFull;

          const remoteMeta = readCommitMetaForRef('@{u}');
          if (remoteMeta.available) {
            upstreamAvailable = true;
            remoteCommit = remoteMeta.commit;
            remoteShortCommit = remoteMeta.shortCommit;
            remoteSubject = remoteMeta.subject;
            remoteCommittedAt = remoteMeta.committedAt;

            const countsRaw = runGitSync(['rev-list', '--left-right', '--count', 'HEAD...@{u}'], 1500).trim();
            const parts = countsRaw.split(/\s+/);
            const ahead = Number(parts[0]);
            const behind = Number(parts[1]);
            aheadCount = Number.isFinite(ahead) && ahead > 0 ? ahead : 0;
            behindCount = Number.isFinite(behind) && behind > 0 ? behind : 0;
          }
        }
      } catch (err) {
        logger?.debug?.('git-version', 'upstream_read_skipped', { error: err?.message || String(err) });
      }
    }

    return {
      ...headMeta,
      branch,
      upstream,
      upstreamFullRef,
      upstreamAvailable,
      remoteCommit,
      remoteShortCommit,
      remoteSubject,
      remoteCommittedAt,
      behindCount,
      aheadCount
    };
  }

  function readCurrent() {
    const token = computeStateToken();
    if (hasCache && token === cachedToken) {
      return cachedInfo;
    }
    const nextInfo = readFullMetadata(token);
    cachedInfo = nextInfo;
    cachedToken = computeStateToken();
    hasCache = true;
    return cachedInfo;
  }

  const bootInfo = { ...readCurrent() };

  function getStatus() {
    const current = readCurrent();
    const localUpdateAvailable = Boolean(
      bootInfo.available &&
      current.available &&
      bootInfo.commit &&
      current.commit &&
      bootInfo.commit !== current.commit
    );
    const remoteUpdateAvailable = Boolean(
      current.available &&
      current.upstreamAvailable &&
      current.behindCount > 0
    );
    const updateAvailable = Boolean(localUpdateAvailable || remoteUpdateAvailable);
    const updateSource = remoteUpdateAvailable
      ? 'remote'
      : (localUpdateAvailable ? 'local' : null);

    return {
      available: current.available,
      branch: current.branch,
      upstream: current.upstream,
      bootCommit: bootInfo.commit,
      bootShortCommit: bootInfo.shortCommit,
      headCommit: current.commit,
      headShortCommit: current.shortCommit,
      headSubject: current.subject,
      headCommittedAt: current.committedAt,
      remoteCommit: current.remoteCommit,
      remoteShortCommit: current.remoteShortCommit,
      remoteSubject: current.remoteSubject,
      remoteCommittedAt: current.remoteCommittedAt,
      behindCount: current.behindCount,
      aheadCount: current.aheadCount,
      localUpdateAvailable,
      remoteUpdateAvailable,
      updateAvailable,
      updateSource,
      lastFetchAt,
      lastFetchError,
      fetching: Boolean(activeFetchPromise)
    };
  }

  /**
   * Resolves the Git remote name for the current branch (e.g. `origin`).
   * @param {string | null} branch
   * @param {string | null} upstream
   * @returns {string | null}
   */
  function resolveRemoteName(branch, upstream) {
    if (branch) {
      try {
        const configured = runGitSync(['config', '--get', `branch.${branch}.remote`], 1500).trim();
        if (configured) return configured;
      } catch (err) {
        logger?.debug?.('git-version', 'remote_config_read_failed', { branch, error: err?.message || String(err) });
      }
    }
    if (upstream && upstream.includes('/')) {
      return upstream.split('/')[0];
    }
    return null;
  }

  /**
   * Runs `git fetch --quiet` asynchronously against the configured upstream remote.
   * Deduplicates concurrent calls and respects `fetchCooldownMs` unless `force: true`.
   * @param {{ force?: boolean }} [fetchOpts]
   */
  async function fetchRemote(fetchOpts = {}) {
    const force = Boolean(fetchOpts && fetchOpts.force);
    if (activeFetchPromise) {
      return activeFetchPromise;
    }

    const current = readCurrent();
    if (!current.available) {
      return { ok: false, fetched: false, skipped: true, reason: 'no_git_repo', status: getStatus() };
    }
    if (!current.upstream) {
      return { ok: true, fetched: false, skipped: true, reason: 'no_upstream', status: getStatus() };
    }
    if (!force && fetchCooldownMs > 0 && lastFetchAttemptMs > 0 && (Date.now() - lastFetchAttemptMs) < fetchCooldownMs) {
      return { ok: true, fetched: false, skipped: true, reason: 'cooldown', status: getStatus() };
    }

    const remoteName = resolveRemoteName(current.branch, current.upstream);
    const fetchArgs = remoteName ? ['fetch', '--quiet', remoteName] : ['fetch', '--quiet'];
    lastFetchAttemptMs = Date.now();

    const p = (async () => {
      try {
        await runGitAsync(fetchArgs, fetchTimeoutMs);
        lastFetchAt = new Date().toISOString();
        lastFetchError = null;
        hasCache = false;
        const status = getStatus();
        if (status.remoteUpdateAvailable) {
          logger?.info?.('git-version', 'git_fetch_update_found', {
            remote: remoteName || 'default',
            behindCount: status.behindCount,
            remoteShortCommit: status.remoteShortCommit,
            remoteSubject: status.remoteSubject
          });
        } else {
          logger?.debug?.('git-version', 'git_fetch_up_to_date', {
            remote: remoteName || 'default',
            headShortCommit: status.headShortCommit
          });
        }
        return { ok: true, fetched: true, skipped: false, status };
      } catch (err) {
        const rawErr = String(err?.stderr || err?.message || err || '').trim();
        const concise = rawErr.split(/\r?\n/)[0]?.slice(0, 220) || 'git fetch failed';
        lastFetchError = concise;
        logger?.warn?.('git-version', 'git_fetch_failed', {
          remote: remoteName || 'default',
          error: concise
        });
        return { ok: false, fetched: false, skipped: false, error: concise, status: getStatus() };
      } finally {
        if (activeFetchPromise === p) {
          activeFetchPromise = null;
        }
      }
    })();

    activeFetchPromise = p;
    return p;
  }

  /**
   * Triggers a non-blocking throttled `git fetch` when `autoFetch` is enabled.
   * Safe to call inside `/api/health` without adding latency.
   */
  function maybeBackgroundFetch() {
    if (!autoFetch || fetchCooldownMs <= 0 || activeFetchPromise || activePullPromise) {
      return false;
    }
    if (lastFetchAttemptMs > 0 && (Date.now() - lastFetchAttemptMs) < fetchCooldownMs) {
      return false;
    }
    const current = readCurrent();
    if (!current.available || !current.upstream) {
      return false;
    }
    void fetchRemote({ force: false });
    return true;
  }

  /**
   * Fetches latest remote commits and runs a safe `git pull --ff-only`.
   * Reports whether `package-lock.json` or `package.json` changed so the supervisor
   * can run `npm ci` cleanly before respawning.
   */
  async function pullFastForward() {
    if (activePullPromise) {
      return activePullPromise;
    }

    const p = (async () => {
      const fetchRes = await fetchRemote({ force: true });
      if (!fetchRes.ok && !fetchRes.skipped) {
        const classified = classifyPullError(fetchRes.error || '');
        return {
          ok: false,
          pulled: false,
          code: classified.code === 'pull_failed' ? 'fetch_failed' : classified.code,
          error: classified.code === 'pull_failed'
            ? `בדיקת עדכונים מ-Git נכשלה: ${fetchRes.error}`
            : classified.error,
          stderr: fetchRes.error || '',
          depsChanged: false,
          status: getStatus()
        };
      }

      hasCache = false;
      const preStatus = getStatus();
      if (!preStatus.available) {
        return {
          ok: false,
          pulled: false,
          code: 'no_git_repo',
          error: 'מאגר Git לא זמין בשרת.',
          depsChanged: false,
          status: preStatus
        };
      }
      if (!preStatus.branch) {
        return {
          ok: false,
          pulled: false,
          code: 'detached_head',
          error: 'השרת נמצא במצב Detached HEAD — לא ניתן למשוך עדכונים אוטומטית.',
          depsChanged: false,
          status: preStatus
        };
      }
      if (!preStatus.upstream) {
        return {
          ok: false,
          pulled: false,
          code: 'no_upstream',
          error: 'לא מוגדר ענף מרוחק (upstream) למשיכת עדכונים.',
          depsChanged: false,
          status: preStatus
        };
      }
      if (preStatus.behindCount === 0) {
        return {
          ok: true,
          pulled: false,
          previousCommit: preStatus.headCommit,
          newCommit: preStatus.headCommit,
          depsChanged: false,
          status: preStatus
        };
      }
      if (preStatus.aheadCount > 0) {
        return {
          ok: false,
          pulled: false,
          code: 'not_fast_forward',
          error: 'קיימים קומיטים מקומיים בשרת שמתנגשים עם הענף המרוחק (נדרש מיזוג ידני).',
          depsChanged: false,
          status: preStatus
        };
      }

      const prevHead = preStatus.headCommit;
      try {
        await runGitAsync(['pull', '--ff-only'], pullTimeoutMs);
        hasCache = false;
        const nextStatus = getStatus();
        let depsChanged = false;
        if (prevHead && nextStatus.headCommit && prevHead !== nextStatus.headCommit) {
          try {
            const changedFiles = runGitSync(['diff', '--name-only', prevHead, nextStatus.headCommit], 2000)
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean);
            depsChanged = changedFiles.some((f) => f === 'package-lock.json' || f === 'package.json');
          } catch (diffErr) {
            logger?.debug?.('git-version', 'pull_diff_check_failed', { error: diffErr?.message || String(diffErr) });
          }
        }
        logger?.info?.('git-version', 'git_pull_succeeded', {
          previousCommit: prevHead,
          newCommit: nextStatus.headCommit,
          depsChanged
        });
        return {
          ok: true,
          pulled: Boolean(prevHead && nextStatus.headCommit && prevHead !== nextStatus.headCommit),
          previousCommit: prevHead,
          newCommit: nextStatus.headCommit,
          depsChanged,
          status: nextStatus
        };
      } catch (err) {
        const rawErr = String(err?.stderr || err?.message || err || '').trim();
        const classified = classifyPullError(rawErr);
        logger?.warn?.('git-version', 'git_pull_failed', {
          code: classified.code,
          error: rawErr.slice(0, 400)
        });
        hasCache = false;
        return {
          ok: false,
          pulled: false,
          code: classified.code,
          error: classified.error,
          stderr: rawErr.slice(0, 400),
          depsChanged: false,
          status: getStatus()
        };
      } finally {
        if (activePullPromise === p) {
          activePullPromise = null;
        }
      }
    })();

    activePullPromise = p;
    return p;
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
    fetchRemote,
    maybeBackgroundFetch,
    pullFastForward,
    isPulling: () => Boolean(activePullPromise),
    getStatus
  };
}

export default createGitInspector;
