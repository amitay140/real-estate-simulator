#!/usr/bin/env node
/**
 * scripts/start-supervised.js
 * Lightweight single-process supervisor for `src/server/index.js`.
 * When the server shuts down cleanly with `RESTART_EXIT_CODE` (75),
 * it automatically respawns a fresh Node process (forcing `dist/` rebuild unless skipped).
 */

import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadDotEnv } from '../src/server/env-loader.js';
import { RESTART_EXIT_CODE } from '../src/server/git-version.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const repoRoot = path.resolve(__dirname, '..');
const serverEntry = path.join(repoRoot, 'src/server/index.js');
const forwardedArgs = process.argv.slice(2);

let shuttingDown = false;
/** @type {import('node:child_process').ChildProcess | null} */
let currentChild = null;
/** @type {ReturnType<typeof setTimeout> | null} */
let respawnTimer = null;

/**
 * @param {boolean} forceRebuildOnRestart
 */
function spawnServer(forceRebuildOnRestart) {
  if (shuttingDown) return;

  const childEnv = {
    ...process.env,
    RE_SIM_SUPERVISED: '1',
    RE_SIM_FORCE_REBUILD: forceRebuildOnRestart && process.env.RE_SIM_SKIP_RESTART_BUILD !== '1' ? '1' : '0'
  };

  const child = spawn(process.execPath, [...process.execArgv, serverEntry, ...forwardedArgs], {
    cwd: process.cwd(),
    stdio: 'inherit',
    env: childEnv
  });
  currentChild = child;

  child.on('error', (err) => {
    console.error(`[RE / EQUITY] Supervised server error: ${err?.message || String(err)}`);
    if (currentChild === child) currentChild = null;
    process.exit(1);
  });

  child.on('exit', (code, signal) => {
    if (currentChild === child) currentChild = null;

    if (!shuttingDown && code === RESTART_EXIT_CODE) {
      console.log('[RE / EQUITY] Hot restart triggered — rebuilding if needed and respawning server...');
      respawnTimer = setTimeout(() => {
        respawnTimer = null;
        spawnServer(true);
      }, 80);
      return;
    }

    if (signal) {
      process.exit(0);
      return;
    }
    process.exit(code ?? 0);
  });
}

/**
 * @param {NodeJS.Signals} signal
 */
function forwardSignal(signal) {
  shuttingDown = true;
  if (respawnTimer) {
    clearTimeout(respawnTimer);
    respawnTimer = null;
    process.exit(0);
    return;
  }
  if (currentChild && currentChild.exitCode === null) {
    currentChild.kill(signal);
  } else {
    process.exit(0);
  }
}

process.on('SIGINT', () => forwardSignal('SIGINT'));
process.on('SIGTERM', () => forwardSignal('SIGTERM'));

loadDotEnv({ rootDir: repoRoot });
spawnServer(false);
