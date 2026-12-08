/**
 * src/server/env-loader.js
 * Zero-dependency `.env` parser & loader for direct server/supervisor startup.
 */

import fs from 'node:fs';
import path from 'node:path';

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Unescapes common escape sequences inside double-quoted `.env` values.
 * @param {string} raw
 * @returns {string}
 */
function unescapeDoubleQuoted(raw) {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (ch === '\\' && i + 1 < raw.length) {
      const next = raw[i + 1];
      if (next === 'n') {
        out += '\n';
        i++;
        continue;
      }
      if (next === 'r') {
        out += '\r';
        i++;
        continue;
      }
      if (next === 't') {
        out += '\t';
        i++;
        continue;
      }
      if (next === '"' || next === '\\') {
        out += next;
        i++;
        continue;
      }
    }
    out += ch;
  }
  return out;
}

/**
 * Parses raw value portion after `=`.
 * @param {string} rawVal
 * @returns {string}
 */
function parseEnvValue(rawVal) {
  const trimmed = rawVal.trim();
  if (!trimmed) return '';

  const quote = trimmed[0];
  if (quote === '"') {
    let endIdx = -1;
    for (let i = 1; i < trimmed.length; i++) {
      if (trimmed[i] === '\\') {
        i++;
        continue;
      }
      if (trimmed[i] === '"') {
        endIdx = i;
        break;
      }
    }
    if (endIdx !== -1) {
      return unescapeDoubleQuoted(trimmed.slice(1, endIdx));
    }
    return unescapeDoubleQuoted(trimmed.slice(1));
  }

  if (quote === "'") {
    const endIdx = trimmed.indexOf("'", 1);
    if (endIdx !== -1) {
      return trimmed.slice(1, endIdx);
    }
    return trimmed.slice(1);
  }

  const inlineCommentMatch = trimmed.match(/\s+#/);
  if (inlineCommentMatch && typeof inlineCommentMatch.index === 'number') {
    return trimmed.slice(0, inlineCommentMatch.index).trimEnd();
  }
  return trimmed;
}

/**
 * Parses `.env` file contents into key/value pairs without mutating `process.env`.
 * @param {string} rawText
 * @returns {Record<string, string>}
 */
export function parseEnvContent(rawText) {
  /** @type {Record<string, string>} */
  const out = {};
  if (!rawText || typeof rawText !== 'string') return out;

  const cleanText = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText;
  const lines = cleanText.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trim();
    if (!line || line.startsWith('#')) continue;

    const withoutExport = line.startsWith('export ') ? line.slice(7).trim() : line;
    const eqIdx = withoutExport.indexOf('=');
    if (eqIdx <= 0) continue;

    const key = withoutExport.slice(0, eqIdx).trim();
    if (!ENV_KEY_RE.test(key)) continue;

    const rawVal = withoutExport.slice(eqIdx + 1);
    out[key] = parseEnvValue(rawVal);
  }

  return out;
}

/**
 * Loads `<rootDir>/.env` (or `envPath`) into `targetEnv` if present.
 * Never overrides existing defined keys unless `override: true`.
 * @param {{ rootDir?: string, envPath?: string, targetEnv?: Record<string, string|undefined>, override?: boolean, fsImpl?: typeof fs }} [options]
 * @returns {{ loaded: boolean, path: string, keys: string[] }}
 */
export function loadDotEnv(options = {}) {
  const opts = options || {};
  const fsImpl = opts.fsImpl || fs;
  const rootDir = opts.rootDir || process.cwd();
  const filePath = opts.envPath || path.join(rootDir, '.env');
  const targetEnv = opts.targetEnv || process.env;
  const override = Boolean(opts.override);

  if (!fsImpl.existsSync(filePath)) {
    return { loaded: false, path: filePath, keys: [] };
  }

  const rawText = fsImpl.readFileSync(filePath, 'utf8');
  const parsed = parseEnvContent(rawText);
  /** @type {string[]} */
  const appliedKeys = [];

  for (const [k, v] of Object.entries(parsed)) {
    if (override || targetEnv[k] === undefined) {
      targetEnv[k] = v;
      appliedKeys.push(k);
    }
  }

  return { loaded: true, path: filePath, keys: appliedKeys };
}

export default { parseEnvContent, loadDotEnv };
