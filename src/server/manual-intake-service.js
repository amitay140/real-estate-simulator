/**
 * src/server/manual-intake-service.js
 * Server-side Single-Ad Manual / Broker Intake Service:
 *  - SSRF-safe public URL fetcher (blocks localhost, private RFC1918, link-local, Tailscale CGNAT, IPv6 ULA)
 *  - Single-call structured LLM extraction (Gemini API primary -> agy CLI fallback -> local heuristic fallback)
 *  - Atomic SQLite persistence + immediate single-listing GIS/Tax verification
 */

import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildListingFromManualDraft,
  buildManualIntakePrompt,
  dryRunManualExtract,
  extractDomainLabel,
  extractReadableTextFromHtml,
  findPotentialDuplicates,
  normalizeManualIntakeDraft
} from '../core/manual-ad-intake.js';
import { parseJsonResponseText } from '../core/llm-ad-parser.js';
import {
  createGeminiClient,
  resolveGeminiModel,
  resolveLlmProviderConfig
} from './gemini-client.js';
import { normalizeAgyModel, resolveAgyBinary } from './agy-pool.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const MAX_FETCH_BYTES = 1024 * 1024; // 1MB
const MAX_REDIRECTS = 3;
const FETCH_TIMEOUT_MS = 10000;

/**
 * Checks whether an IPv4 or IPv6 literal belongs to a private, loopback,
 * link-local, multicast, or CGNAT/Tailscale address space.
 * @param {string} ip
 * @returns {boolean}
 */
export function isPrivateOrReservedIp(ip) {
  const raw = String(ip || '').trim().toLowerCase();
  if (!raw) return true;

  // Handle IPv4-mapped IPv6 addresses like ::ffff:127.0.0.1
  if (raw.startsWith('::ffff:')) {
    const mapped = raw.slice('::ffff:'.length);
    if (net.isIPv4(mapped)) return isPrivateOrReservedIp(mapped);
  }

  if (net.isIPv4(raw)) {
    const parts = raw.split('.').map((n) => Number(n));
    if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) {
      return true;
    }
    const [a, b] = parts;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT & Tailscale
    if (a >= 224) return true; // Multicast & reserved
    return false;
  }

  if (net.isIPv6(raw)) {
    if (raw === '::' || raw === '::1') return true;
    if (raw.startsWith('fc') || raw.startsWith('fd')) return true; // ULA fc00::/7
    if (raw.startsWith('fe8') || raw.startsWith('fe9') || raw.startsWith('fea') || raw.startsWith('feb')) return true; // fe80::/10
    if (raw.startsWith('ff')) return true; // multicast
    return false;
  }

  return true;
}

/**
 * Validates that a URL is strictly public HTTP(S) and resolves only to public IPs.
 * @param {string} rawUrl
 * @param {{ lookupImpl?: (hostname: string, opts?: any) => Promise<any>, allowPrivate?: boolean }} [opts]
 * @returns {Promise<{ ok: boolean, url?: URL, code?: string, error?: string }>}
 */
export async function assertSafePublicUrl(rawUrl, opts = {}) {
  const str = String(rawUrl || '').trim();
  if (!str) {
    return { ok: false, code: 'missing_url', error: 'נא להזין כתובת URL תקינה.' };
  }

  let parsed;
  try {
    parsed = new URL(str);
  } catch (err) {
    void err;
    return { ok: false, code: 'invalid_url', error: 'כתובת ה-URL אינה תקינה.' };
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return { ok: false, code: 'unsupported_protocol', error: 'נתמכים רק קישורי http או https.' };
  }

  const host = String(parsed.hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) {
    return { ok: false, code: 'invalid_host', error: 'חסר שם שרת בקישור.' };
  }

  if (opts.allowPrivate === true) {
    return { ok: true, url: parsed };
  }

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host.endsWith('.ts.net')
  ) {
    return { ok: false, code: 'ssrf_blocked', error: 'חסום מסיבות אבטחה: לא ניתן לשלוף כתובות מקומיות או פנימיות.' };
  }

  if (net.isIP(host)) {
    if (isPrivateOrReservedIp(host)) {
      return { ok: false, code: 'ssrf_blocked', error: 'חסום מסיבות אבטחה: כתובת IP פנימית אינה מותרת.' };
    }
    return { ok: true, url: parsed };
  }

  const lookupFn = opts.lookupImpl || dns.promises.lookup;
  try {
    const records = await lookupFn(host, { all: true });
    const list = Array.isArray(records) ? records : [records];
    if (list.length === 0) {
      return { ok: false, code: 'dns_empty', error: 'לא נמצאה כתובת רשת עבור הקישור.' };
    }
    for (let i = 0; i < list.length; i++) {
      const addr = list[i]?.address;
      if (!addr || isPrivateOrReservedIp(addr)) {
        return { ok: false, code: 'ssrf_blocked', error: 'חסום מסיבות אבטחה: הדומיין מפנה לכתובת רשת פנימית.' };
      }
    }
    return { ok: true, url: parsed };
  } catch (err) {
    return {
      ok: false,
      code: 'dns_failed',
      error: 'לא ניתן לפתור את כתובת האתר (DNS): ' + (err?.message || String(err))
    };
  }
}

/**
 * Reads up to `maxBytes` from a Fetch Response body safely.
 * @param {Response} resp
 * @param {number} maxBytes
 * @returns {Promise<string>}
 */
async function readResponseTextCapped(resp, maxBytes = MAX_FETCH_BYTES) {
  if (resp.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const decoder = new TextDecoder('utf-8', { fatal: false });
    let total = 0;
    const chunks = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        total += value.byteLength;
        if (total > maxBytes) {
          const allowed = value.byteLength - (total - maxBytes);
          if (allowed > 0) {
            chunks.push(decoder.decode(value.subarray(0, allowed), { stream: false }));
          }
          try { await reader.cancel(); } catch (err) { void err; }
          break;
        }
        chunks.push(decoder.decode(value, { stream: true }));
      }
    }
    chunks.push(decoder.decode());
    return chunks.join('');
  }
  const full = await resp.text();
  return full.slice(0, maxBytes);
}

/**
 * Creates the server-side manual single-ad intake service.
 * @param {object} deps
 */
export function createManualIntakeService(deps = {}) {
  const db = deps.db;
  const enrichService = deps.enrichService || null;
  const logger = deps.logger || null;
  const fetchImpl = deps.fetchImpl || globalThis.fetch;
  const lookupImpl = deps.lookupImpl || dns.promises.lookup;
  const spawnImpl = deps.spawnImpl || spawn;
  const rootDir = deps.rootDir || process.cwd();
  const allowPrivateUrls = Boolean(deps.allowPrivateUrls);
  const schemaPath = deps.schemaPath || path.join(__dirname, 'schemas/manual-intake.schema.json');

  let cachedSchema = null;
  function loadSchema() {
    if (cachedSchema) return cachedSchema;
    try {
      cachedSchema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
    } catch (err) {
      logger?.warn?.('manual-intake', 'schema_load_failed', { schemaPath, error: err?.message || String(err) });
      cachedSchema = null;
    }
    return cachedSchema;
  }

  const providerCfg = resolveLlmProviderConfig(deps);
  const geminiClient = deps.geminiClient || (
    providerCfg.provider === 'gemini-api' && providerCfg.apiKey
      ? createGeminiClient({
          apiKey: providerCfg.apiKey,
          defaultModel: deps.geminiModel,
          rpm: deps.geminiRpm,
          logger
        })
      : null
  );

  /**
   * Fetches a public webpage safely (SSRF-checked) and extracts readable text.
   * Never bypasses CAPTCHA/Cloudflare or Yad2 anti-bot protections.
   *
   * @param {string} rawUrl
   */
  async function fetchUrlReadableText(rawUrl) {
    const urlStr = String(rawUrl || '').trim();
    const safeCheck = await assertSafePublicUrl(urlStr, { lookupImpl, allowPrivate: allowPrivateUrls });
    if (!safeCheck.ok) {
      return {
        ok: false,
        blockedReason: safeCheck.code,
        messageHe: safeCheck.error,
        url: urlStr,
        sourceLabel: extractDomainLabel(urlStr),
        text: ''
      };
    }

    const host = safeCheck.url.hostname.toLowerCase();
    if (/(?:^|\.)yad2\.co\.il$/i.test(host)) {
      return {
        ok: false,
        blockedReason: 'yad2_requires_paste',
        messageHe: 'אתר יד2 חוסם שליפת שרת ישירה — העתק והדבק את טקסט המודעה מעמוד יד2 (⌘A → ⌘C → ⌘V), והקישור יישמר אוטומטית כמקור.',
        url: urlStr,
        sourceLabel: 'יד2',
        text: ''
      };
    }

    if (typeof fetchImpl !== 'function') {
      return {
        ok: false,
        blockedReason: 'fetch_unavailable',
        messageHe: 'שליפת רשת אינה זמינה — הדבק את טקסט המודעה ידנית.',
        url: urlStr,
        sourceLabel: extractDomainLabel(urlStr),
        text: ''
      };
    }

    let currentUrl = safeCheck.url.toString();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();

    try {
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const resp = await fetchImpl(currentUrl, {
          method: 'GET',
          redirect: 'manual',
          signal: controller.signal,
          headers: {
            Accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.5',
            'Accept-Language': 'he-IL,he;q=0.9,en-US;q=0.7,en;q=0.6',
            'User-Agent': 'RealEstateSimulator-LocalIntake/1.0'
          }
        });

        if (resp.status >= 300 && resp.status < 400) {
          const loc = resp.headers?.get?.('location');
          if (!loc || hop === MAX_REDIRECTS) {
            return {
              ok: false,
              blockedReason: 'too_many_redirects',
              messageHe: 'הקישור ביצע יותר מדי הפניות — הדבק את טקסט המודעה ידנית.',
              url: currentUrl,
              sourceLabel: extractDomainLabel(currentUrl),
              text: ''
            };
          }
          const nextResolved = new URL(loc, currentUrl).toString();
          const nextSafe = await assertSafePublicUrl(nextResolved, { lookupImpl, allowPrivate: allowPrivateUrls });
          if (!nextSafe.ok) {
            return {
              ok: false,
              blockedReason: nextSafe.code,
              messageHe: nextSafe.error,
              url: currentUrl,
              sourceLabel: extractDomainLabel(currentUrl),
              text: ''
            };
          }
          currentUrl = nextSafe.url.toString();
          continue;
        }

        if (resp.status === 401 || resp.status === 403 || resp.status === 429) {
          return {
            ok: false,
            blockedReason: `http_${resp.status}`,
            statusCode: resp.status,
            messageHe: `האתר חסם שליפה אוטומטית (HTTP ${resp.status}) — העתק והדבק את טקסט המודעה ידנית (⌘A → ⌘C → ⌘V).`,
            url: currentUrl,
            sourceLabel: extractDomainLabel(currentUrl),
            text: ''
          };
        }

        if (!resp.ok) {
          return {
            ok: false,
            blockedReason: `http_${resp.status}`,
            statusCode: resp.status,
            messageHe: `לא ניתן לטעון את הקישור (HTTP ${resp.status}) — הדבק את טקסט המודעה ידנית.`,
            url: currentUrl,
            sourceLabel: extractDomainLabel(currentUrl),
            text: ''
          };
        }

        const ct = String(resp.headers?.get?.('content-type') || '').toLowerCase();
        if (ct && !ct.includes('text/') && !ct.includes('html') && !ct.includes('xml') && !ct.includes('json')) {
          return {
            ok: false,
            blockedReason: 'unsupported_content_type',
            messageHe: 'הקישור מצביע לקובץ שאינו דף טקסט (למשל PDF/תמונה) — העתק את הטקסט והדבק אותו בתיבה.',
            url: currentUrl,
            sourceLabel: extractDomainLabel(currentUrl),
            text: ''
          };
        }

        const bodyText = await readResponseTextCapped(resp, MAX_FETCH_BYTES);
        if (ct.includes('text/plain') && !/<html|<body|<div/i.test(bodyText.slice(0, 500))) {
          const cleanPlain = bodyText.trim().slice(0, 8000);
          return {
            ok: cleanPlain.length >= 20,
            blockedReason: cleanPlain.length >= 20 ? null : 'empty_response',
            messageHe: cleanPlain.length >= 20 ? null : 'הקישור החזיר טקסט קצר מדי — הדבק את פרטי המודעה ידנית.',
            url: currentUrl,
            title: '',
            sourceLabel: extractDomainLabel(currentUrl),
            text: cleanPlain,
            charCount: cleanPlain.length
          };
        }

        const extracted = extractReadableTextFromHtml(bodyText, currentUrl);
        return {
          ...extracted,
          url: currentUrl,
          sourceLabel: extracted.sourceLabel || extractDomainLabel(currentUrl)
        };
      }

      return {
        ok: false,
        blockedReason: 'redirect_loop',
        messageHe: 'הפניה לא תקינה — הדבק את טקסט המודעה ידנית.',
        url: currentUrl,
        sourceLabel: extractDomainLabel(currentUrl),
        text: ''
      };
    } catch (err) {
      const isAbort = err?.name === 'AbortError';
      logger?.warn?.('manual-intake', 'url_fetch_failed', { url: currentUrl, error: err?.message || String(err) });
      return {
        ok: false,
        blockedReason: isAbort ? 'timeout' : 'network_error',
        messageHe: isAbort
          ? 'שליפת העמוד חרגה מזמן ההמתנה (10 שנ׳) — העתק והדבק את הטקסט ידנית.'
          : 'שגיאת רשת בשליפת הקישור — העתק והדבק את טקסט המודעה ידנית.',
        url: currentUrl,
        sourceLabel: extractDomainLabel(currentUrl),
        text: ''
      };
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * Runs single-ad extraction via `agy` CLI when Gemini API key is not configured.
   * @param {string} prompt
   * @param {string} [model]
   */
  function runWithAgyCli(prompt, model) {
    const agyBin = resolveAgyBinary({ agyBin: deps.agyBin });
    if (!agyBin) {
      return Promise.resolve({ ok: false, error: 'agy binary not found' });
    }
    const sandboxDir = path.join(rootDir, 'data/agy-sandbox');
    try { fs.mkdirSync(sandboxDir, { recursive: true }); } catch (err) { void err; }

    const targetModel = normalizeAgyModel(model);
    const args = ['-p', prompt, '--output-format', 'json', '--output-schema', schemaPath];
    if (targetModel && targetModel !== 'default') {
      args.push('--model', targetModel);
    }

    return new Promise((resolve) => {
      let stdout = '';
      let stderr = '';
      let settled = false;
      const child = spawnImpl(agyBin, args, {
        cwd: sandboxDir,
        stdio: ['ignore', 'pipe', 'pipe']
      });
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { child.kill('SIGTERM'); } catch (err) { void err; }
        resolve({ ok: false, error: 'agy CLI timed out after 60s' });
      }, 60000);
      if (typeof timer.unref === 'function') timer.unref();

      child.stdout?.on('data', (chunk) => { stdout += String(chunk); });
      child.stderr?.on('data', (chunk) => { stderr += String(chunk); });
      child.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ ok: false, error: err?.message || String(err) });
      });
      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (code !== 0) {
          resolve({ ok: false, error: stderr.trim() || `agy exited with code ${code}` });
          return;
        }
        const parsed = parseJsonResponseText(stdout);
        const unwrapped = parsed?.structured_output || parsed?.output || parsed?.result || parsed;
        const obj = typeof unwrapped === 'string' ? parseJsonResponseText(unwrapped) : unwrapped;
        if (obj && typeof obj === 'object') {
          resolve({ ok: true, data: obj, model: targetModel, provider: 'agy-cli' });
        } else {
          resolve({ ok: false, error: 'Could not parse JSON from agy output' });
        }
      });
    });
  }

  /**
   * Extracts a structured editable draft from free text and/or URL in a single LLM call.
   * @param {{ text?: string, url?: string, fetchUrl?: boolean, model?: string, dryRun?: boolean, defaultCity?: string }} params
   */
  async function extractDraft(params = {}) {
    const p = params || {};
    const url = String(p.url || '').trim();
    const userText = String(p.text || '').trim();
    const defaultCity = String(p.defaultCity || '').trim();

    let fetchMeta = null;
    let combinedText = userText;

    if (url && (!userText || p.fetchUrl === true)) {
      fetchMeta = await fetchUrlReadableText(url);
      if (fetchMeta.ok && fetchMeta.text) {
        combinedText = userText
          ? `${userText}\n\n--- תוכן שנשלף מהקישור ---\n${fetchMeta.text}`
          : fetchMeta.text;
      } else if (!userText) {
        return {
          ok: false,
          code: fetchMeta.blockedReason || 'url_fetch_failed',
          error: fetchMeta.messageHe || 'לא ניתן היה לשלוף טקסט מהקישור — הדבק את הטקסט ידנית.',
          fetchMeta
        };
      }
    }

    if (!combinedText || combinedText.length < 8) {
      return {
        ok: false,
        code: 'empty_input',
        error: 'נא להדביק טקסט מודעה (לפחות שורה אחת) או קישור תקין.',
        fetchMeta
      };
    }

    const existingListings = db && typeof db.getListings === 'function' ? db.getListings() : [];

    if (p.dryRun === true) {
      const draft = dryRunManualExtract(combinedText, { url, defaultCity });
      return {
        ok: true,
        provider: 'dry-run',
        model: 'dry-run',
        draft,
        fetchMeta,
        duplicates: findPotentialDuplicates(draft, existingListings),
        warningHe: null
      };
    }

    const prompt = buildManualIntakePrompt({ text: combinedText, url, defaultCity });
    const schema = loadSchema();
    let llmResp = null;
    let usedProvider = 'heuristic-fallback';
    let usedModel = 'heuristic';
    let warningHe = null;

    if (geminiClient && geminiClient.isConfigured()) {
      const targetModel = resolveGeminiModel(p.model, geminiClient.defaultModel);
      llmResp = await geminiClient.generateJson({
        prompt,
        schema,
        model: targetModel,
        timeoutMs: 45000
      });
      if (llmResp?.ok && llmResp.data) {
        usedProvider = 'gemini-api';
        usedModel = llmResp.model || targetModel;
      } else {
        logger?.warn?.('manual-intake', 'gemini_extract_failed', { error: llmResp?.error || 'unknown' });
      }
    } else {
      const agyRes = await runWithAgyCli(prompt, p.model);
      if (agyRes?.ok && agyRes.data) {
        llmResp = agyRes;
        usedProvider = 'agy-cli';
        usedModel = agyRes.model || 'agy';
      } else {
        logger?.warn?.('manual-intake', 'agy_extract_failed', { error: agyRes?.error || 'unknown' });
      }
    }

    let draft;
    if (llmResp?.ok && llmResp.data) {
      draft = normalizeManualIntakeDraft(llmResp.data, { url, rawText: combinedText, defaultCity });
      if (draft.llm) {
        draft.llm.provider = usedProvider;
      }
    } else {
      draft = dryRunManualExtract(combinedText, { url, defaultCity });
      warningHe = 'חילוץ ה-LLM לא היה זמין (' + (llmResp?.error || 'ללא מפתח API / CLI') + ') — בוצע חילוץ בסיסי, נא לעבור על השדות ולאמת.';
    }

    logger?.info?.('manual-intake', 'draft_extracted', {
      provider: usedProvider,
      model: usedModel,
      hasExactAddress: draft.hasExactAddress,
      missingCount: draft.missingFields.length,
      hasUrl: Boolean(url)
    });

    return {
      ok: true,
      provider: usedProvider,
      model: usedModel,
      draft,
      fetchMeta,
      duplicates: findPotentialDuplicates(draft, existingListings),
      warningHe
    };
  }

  /**
   * Commits a human-reviewed manual draft into SQLite and immediately runs
   * single-listing Gov/GIS/Spatial verification via `enrichService.verifyListings`.
   *
   * @param {{ draft?: any, skipVerify?: boolean }} [params]
   */
  async function commitDraft(params = {}) {
    const rawDraft = params?.draft || params;
    const normalizedDraft = normalizeManualIntakeDraft(rawDraft);
    if (!normalizedDraft.city && !normalizedDraft.street && !(normalizedDraft.price > 0)) {
      return {
        ok: false,
        code: 'invalid_draft',
        error: 'נא למלא לפחות עיר, רחוב או מחיר לפני שמירה ואימות.'
      };
    }

    const listingPayload = buildListingFromManualDraft(rawDraft);
    const existingBefore = db?.getListingById ? db.getListingById(listingPayload.canonicalId) : null;
    const addressChanged = Boolean(
      existingBefore && (
        existingBefore.city !== listingPayload.city ||
        existingBefore.street !== listingPayload.street ||
        existingBefore.houseNumber !== listingPayload.houseNumber
      )
    );

    const upsertRes = db.upsertListings([listingPayload]);
    if (listingPayload.llm && typeof db.mergeListingLlm === 'function') {
      db.mergeListingLlm(listingPayload.canonicalId, listingPayload.llm);
    }

    let scorecard = null;
    let finalListings = upsertRes.listings;

    if (!params?.skipVerify && enrichService && typeof enrichService.verifyListings === 'function') {
      const verifyRes = await enrichService.verifyListings({
        canonicalIds: [listingPayload.canonicalId],
        bypassParcelCache: addressChanged
      });
      scorecard = verifyRes?.scorecard || null;
      if (Array.isArray(verifyRes?.listings)) {
        finalListings = verifyRes.listings;
      }
    } else if (typeof db.getListings === 'function') {
      finalListings = db.getListings();
    }

    const savedListing = finalListings.find((l) => l && l.canonicalId === listingPayload.canonicalId)
      || (db?.getListingById ? db.getListingById(listingPayload.canonicalId) : listingPayload);

    logger?.info?.('manual-intake', 'draft_committed', {
      canonicalId: listingPayload.canonicalId,
      isEdit: Boolean(existingBefore),
      addressChanged,
      verified: Boolean(savedListing?.gov?.status === 'verified'),
      gisStatus: savedListing?.gov?.gisStatus || null
    });

    return {
      ok: true,
      canonicalId: listingPayload.canonicalId,
      isEdit: Boolean(existingBefore),
      addedCount: upsertRes.addedCount,
      updatedCount: upsertRes.updatedCount,
      priceDropsCount: upsertRes.priceDropsCount,
      listing: savedListing,
      listings: finalListings,
      scorecard
    };
  }

  return {
    fetchUrlReadableText,
    extractDraft,
    commitDraft,
    getProviderSummary: () => ({
      provider: geminiClient && geminiClient.isConfigured() ? 'gemini-api' : (resolveAgyBinary({ agyBin: deps.agyBin }) ? 'agy-cli' : 'heuristic-fallback'),
      model: geminiClient && geminiClient.isConfigured() ? geminiClient.defaultModel : 'agy'
    })
  };
}

export default createManualIntakeService;
