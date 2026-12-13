/**
 * src/core/manual-ad-intake.js
 * Pure Manual / Broker Single-Ad Intake Engine:
 *  - SSRF-agnostic HTML readable text & JSON-LD / OpenGraph extractor
 *  - Hebrew price & property metric normalizer
 *  - Unified single-call LLM prompt builder (card fields + underwriting claims)
 *  - Draft normalizer, missing-field diagnostics & deterministic manual canonicalId
 *  - Duplicate-address matcher against existing Yad2 / manual listings
 *
 * 100% Pure ES Module (zero DOM or Node-only dependencies).
 */

import {
  computeDescriptionHash,
  dryRunExtract,
  normalizeLlmResult
} from './llm-ad-parser.js';
import {
  extractYad2ItemId,
  parseIsraeliAddress,
  resolveCanonicalCity
} from './deal-ranker.js';
import { cleanStreetName } from './spatial-valuation.js';

const KNOWN_SOURCE_DOMAINS = [
  { match: /(?:^|\.)yad2\.co\.il$/i, label: 'יד2' },
  { match: /(?:^|\.)madlan\.co\.il$/i, label: 'מדלן' },
  { match: /(?:^|\.)remax(?:-israel)?\.co(?:\.il|m)$/i, label: 'רימקס' },
  { match: /(?:^|\.)anglo-saxon\.co\.il$/i, label: 'אנגלו-סכסון' },
  { match: /(?:^|\.)kwisrael\.co\.il$/i, label: 'קלר וויליאמס' },
  { match: /(?:^|\.)homeless\.co\.il$/i, label: 'הומלס' },
  { match: /(?:^|\.)winwin\.co\.il$/i, label: 'WinWin' },
  { match: /(?:^|\.)onmap\.co\.il$/i, label: 'OnMap' },
  { match: /(?:^|\.)facebook\.com$/i, label: 'פייסבוק' },
  { match: /(?:^|\.)whatsapp\.com$/i, label: 'וואטסאפ' }
];

const ANTI_BOT_PATTERNS = [
  /just a moment\.\.\./i,
  /attention required!\s*\|\s*cloudflare/i,
  /cf-browser-verification/i,
  /challenge-platform/i,
  /verify you are human/i,
  /are you a human/i,
  /shieldsquare/i,
  /perimeterx/i,
  /px-captcha/i,
  /g-recaptcha/i,
  /h-captcha/i,
  /turnstile/i,
  /access denied/i,
  /request blocked/i,
  /enable javascript and cookies/i
];

function trimStr(v) {
  return v === null || v === undefined ? '' : String(v).trim();
}

/**
 * Decodes common HTML entities (named & numeric decimal/hex).
 * @param {string} str
 * @returns {string}
 */
export function decodeHtmlEntities(str) {
  const s = String(str || '');
  if (!s) return '';
  return s
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    })
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = parseInt(dec, 10);
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : '';
    });
}

/**
 * Derives a clean Hebrew source label from a URL (or falls back to 'מתווך / ידני').
 * @param {string} rawUrl
 * @param {string} [fallback]
 * @returns {string}
 */
export function extractDomainLabel(rawUrl, fallback = 'מתווך / ידני') {
  const u = trimStr(rawUrl);
  if (!u) return fallback;
  try {
    const parsed = new URL(u);
    const host = String(parsed.hostname || '').toLowerCase().replace(/^www\./, '');
    for (let i = 0; i < KNOWN_SOURCE_DOMAINS.length; i++) {
      if (KNOWN_SOURCE_DOMAINS[i].match.test(host)) {
        return KNOWN_SOURCE_DOMAINS[i].label;
      }
    }
    return host || fallback;
  } catch (err) {
    void err;
    return fallback;
  }
}

/**
 * Parses Israeli asking prices from raw numbers or Hebrew phrases ("2.18 מיליון", "2,150 אלף", "2,180,000 ₪").
 * @param {unknown} raw
 * @returns {number}
 */
export function parseHebrewPrice(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw) : 0;
  }
  const s = trimStr(raw);
  if (!s) return 0;

  const normalized = s.replace(/,/g, '').replace(/[₪]/g, ' ').replace(/\s+/g, ' ').trim();

  const mMil = normalized.match(/(\d+(?:\.\d+)?)\s*(?:מיליון|מליון|מ['״׳]|m\b)/i);
  if (mMil) {
    const val = Number(mMil[1]);
    if (Number.isFinite(val) && val > 0 && val < 100) {
      return Math.round(val * 1_000_000);
    }
  }

  const mThou = normalized.match(/(\d+(?:\.\d+)?)\s*(?:אלף|א['״׳]|k\b)/i);
  if (mThou) {
    const val = Number(mThou[1]);
    if (Number.isFinite(val) && val > 0 && val < 100000) {
      return Math.round(val * 1_000);
    }
  }

  const plainDigits = normalized.replace(/[^\d.]/g, '');
  const n = Number(plainDigits);
  if (Number.isFinite(n) && n > 0) {
    return Math.round(n);
  }
  return 0;
}

/**
 * Parses a positive number (rooms, sqm, rent) from string or number.
 * @param {unknown} raw
 * @param {{ min?: number, max?: number, allowZero?: boolean }} [bounds]
 * @returns {number|null}
 */
function parseBoundedNumber(raw, bounds = {}) {
  if (raw === null || raw === undefined || raw === '') return null;
  let n;
  if (typeof raw === 'number') {
    n = raw;
  } else {
    const cleaned = String(raw).replace(/,/g, '').match(/-?\d+(?:\.\d+)?/);
    n = cleaned ? Number(cleaned[0]) : NaN;
  }
  if (!Number.isFinite(n)) return null;
  if (!bounds.allowZero && n === 0) return null;
  if (bounds.min !== undefined && n < bounds.min) return null;
  if (bounds.max !== undefined && n > bounds.max) return null;
  return n;
}

/**
 * Extracts readable text, OpenGraph metadata, and JSON-LD hints from raw HTML.
 * Also detects anti-bot/Cloudflare challenge walls or empty JS-only shells.
 *
 * @param {string} html
 * @param {string} [sourceUrl]
 */
export function extractReadableTextFromHtml(html, sourceUrl = '') {
  const raw = String(html || '');
  if (!raw.trim()) {
    return {
      ok: false,
      blockedReason: 'empty_response',
      messageHe: 'העמוד החזיר תוכן ריק — הדבק את טקסט המודעה ידנית.',
      title: '',
      text: '',
      structuredHints: null,
      charCount: 0
    };
  }

  const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]).replace(/\s+/g, ' ').trim() : '';

  const ogParts = [];
  const metaRe = /<meta\s+[^>]*>/gi;
  let metaMatch;
  while ((metaMatch = metaRe.exec(raw)) !== null) {
    const tag = metaMatch[0];
    const propM = tag.match(/(?:property|name)\s*=\s*["']([^"']+)["']/i);
    const contentM = tag.match(/content\s*=\s*["']([^"']*)["']/i);
    if (!propM || !contentM) continue;
    const prop = propM[1].toLowerCase();
    if (prop === 'og:title' || prop === 'og:description' || prop === 'description' || prop === 'twitter:description') {
      const val = decodeHtmlEntities(contentM[1]).replace(/\s+/g, ' ').trim();
      if (val && !ogParts.includes(val)) ogParts.push(val);
    }
  }

  const jsonLdHints = [];
  const ldRe = /<script[^>]*type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let ldMatch;
  while ((ldMatch = ldRe.exec(raw)) !== null) {
    const body = trimStr(ldMatch[1]);
    if (!body || body.length > 40000) continue;
    try {
      const parsed = JSON.parse(body);
      jsonLdHints.push(parsed);
    } catch (err) {
      void err;
    }
  }

  const stripped = raw
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<noscript[\s\S]*?<\/noscript>/gi, ' ')
    .replace(/<svg[\s\S]*?<\/svg>/gi, ' ')
    .replace(/<iframe[\s\S]*?<\/iframe>/gi, ' ')
    .replace(/<(?:br|p|div|li|tr|h[1-6]|section|article)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ');

  const visibleText = decodeHtmlEntities(stripped)
    .replace(/[ \t\r\f\v]+/g, ' ')
    .replace(/\n\s*\n+/g, '\n')
    .trim();

  const sampleForBotCheck = (title + '\n' + visibleText.slice(0, 2500)).toLowerCase();
  const hitBotPattern = ANTI_BOT_PATTERNS.some((re) => re.test(sampleForBotCheck));
  if (hitBotPattern && visibleText.length < 3000) {
    return {
      ok: false,
      blockedReason: 'anti_bot_or_challenge',
      messageHe: 'האתר חסם שליפה אוטומטית (הגנת אנטי-בוט / Cloudflare) — העתק והדבק את טקסט המודעה ידנית (⌘A → ⌘C → ⌘V).',
      title,
      text: '',
      structuredHints: null,
      charCount: visibleText.length
    };
  }

  const combinedParts = [];
  if (title) combinedParts.push('כותרת עמוד: ' + title);
  if (ogParts.length > 0) combinedParts.push('תקציר מטא: ' + ogParts.join(' | '));
  if (jsonLdHints.length > 0) {
    try {
      const ldCompact = JSON.stringify(jsonLdHints).slice(0, 2500);
      combinedParts.push('JSON-LD: ' + ldCompact);
    } catch (err) {
      void err;
    }
  }
  if (visibleText) combinedParts.push(visibleText);

  const fullText = combinedParts.join('\n\n').slice(0, 8000).trim();
  const isTooShort = visibleText.length < 90 && ogParts.join('').length < 80 && jsonLdHints.length === 0;
  if (isTooShort) {
    return {
      ok: false,
      blockedReason: 'js_rendered_or_empty',
      messageHe: 'העמוד דורש טעינת JavaScript בדפדפן ולא הכיל מספיק טקסט — העתק והדבק את טקסט המודעה ידנית.',
      title,
      text: fullText,
      structuredHints: jsonLdHints.length > 0 ? jsonLdHints : null,
      charCount: fullText.length
    };
  }

  return {
    ok: true,
    blockedReason: null,
    messageHe: null,
    title,
    text: fullText,
    sourceLabel: extractDomainLabel(sourceUrl),
    structuredHints: jsonLdHints.length > 0 ? jsonLdHints : null,
    charCount: fullText.length
  };
}

/**
 * Builds the single unified LLM prompt that extracts BOTH structured apartment card fields
 * AND underwriting/Pinui-Binui claims & red flags in one call.
 *
 * @param {{ text?: string, url?: string, defaultCity?: string }} input
 * @returns {string}
 */
export function buildManualIntakePrompt(input = {}) {
  const rawText = trimStr(input.text).slice(0, 7000);
  const url = trimStr(input.url);
  const defaultCity = trimStr(input.defaultCity);

  return [
    'You are an expert Israeli real-estate underwriting analyst parsing a single property message or webpage into a structured listing card.',
    'Do NOT call any tools or read any files. Respond ONLY with a single JSON object matching the exact schema.',
    'Extract ONLY facts explicitly present in the provided text/URL. NEVER guess or fabricate a houseNumber, street, price, or sqm.',
    'Rules:',
    '1. `city`: Israeli city name in Hebrew (e.g., "רמת גן", "גבעתיים", "תל אביב -יפו"). If omitted in text and defaultCity is given only as context, leave null unless clearly implied.',
    '2. `neighbourhood`: Hebrew neighbourhood name if stated (e.g., "מרום נווה", "שיכון ותיקים"), else null.',
    '3. `street`: Hebrew street name WITHOUT the prefix "רחוב " and WITHOUT house number (e.g., "הרא\\"ה", "הרצל"), else null.',
    '4. `houseNumber`: Digits only as string (e.g., "42", "184") ONLY if explicitly written. Brokers often omit house numbers — if missing, return null.',
    '5. `price`: Asking price in integer ILS (shekels). Convert Hebrew shorthand accurately: "2.18 מיליון" -> 2180000, "2,150 אלף" -> 2150000, "2.3M" -> 2300000. Return null if missing.',
    '6. `sqm`: Built interior area in square meters (number, 15..500). Do NOT confuse balcony sqm or Pinui-Binui extra sqm with current interior sqm. Return null if missing.',
    '7. `rooms`: Number of rooms (e.g., 2.5, 3, 3.5, 4). Return null if missing.',
    '8. `floor`: Floor number as integer (0 for קומת קרקע), else null.',
    '9. `monthlyRentEstimate`: Current or stated monthly rent in ILS (integer) if explicitly mentioned (e.g., "מושכרת ב-5,600"), else null.',
    '10. `sourceLabel`: Short Hebrew label for the broker/agency/source if visible (e.g., "מתווך (רימקס)", "מתווך - יוסי כהן", "אנגלו-סכסון", "מתווך"), else null.',
    '11. `cleanDescription`: Concise cleaned Hebrew description preserving all property facts, renewal claims, and caveats (max 1200 chars).',
    '12. Underwriting LLM fields:',
    '    - `pb_stage_claimed`: strictly one of "none", "early_talk", "signatures", "developer_selected", "deposited", "approved", "permit_soon".',
    '    - `claimed_extra_sqm`: number 1..80 ONLY if Pinui-Binui/TAMA interior sqm addition is stated, else null.',
    '    - `claimed_developer`: developer company name if stated, else null.',
    '    - `condition`: strictly one of "renovated", "livable", "needs_renovation", "unknown".',
    '    - `red_flags`: concise Hebrew warnings. Check for "דייר מוגן", "זכות מגורים ללא שכירות", "דמי מפתח", "בעלות חלקית", "חלק מדירה", "שותפות במושע", "כונס נכסים", "מושכרת לטווח ארוך", "חריגת בנייה", "קומת קרקע", "ללא מעלית", "תיווך". Do NOT flag negated phrases like "ללא דייר מוגן" or "ללא תיווך".',
    '    - `summary_he`: one concise Hebrew sentence summarizing the deal and renewal claims.',
    '13. `missing_fields`: array of field keys missing from the input among ["city","street","houseNumber","price","sqm","rooms"].',
    '14. `extraction_notes_he`: short Hebrew note highlighting ambiguities (e.g., "חסר מספר בית מדויק — לא ניתן לבדוק גוש/חלקה עד השלמה") or empty string.',
    '',
    'Input:',
    JSON.stringify({
      url: url || null,
      defaultCityHint: defaultCity || null,
      rawText
    }, null, 2)
  ].join('\n');
}

/**
 * Deterministic regex/heuristic fallback extractor (used for offline dry-runs & unit tests).
 * @param {string} rawText
 * @param {{ url?: string, defaultCity?: string }} [meta]
 */
export function dryRunManualExtract(rawText, meta = {}) {
  const text = trimStr(rawText);
  const url = trimStr(meta.url);
  const defaultCity = trimStr(meta.defaultCity);

  const cityCandidates = [
    'רמת גן', 'רמת-גן', 'גבעתיים', 'תל אביב -יפו', 'תל אביב', 'תל-אביב',
    'בני ברק', 'פתח תקווה', 'פתח-תקווה', 'חולון', 'בת ים', 'בת-ים',
    'ראשון לציון', 'ראשון-לציון', 'הרצליה', 'נתניה', 'ירושלים', 'חיפה', 'רעננה', 'כפר סבא'
  ];
  let city = '';
  for (let i = 0; i < cityCandidates.length; i++) {
    if (text.includes(cityCandidates[i])) {
      city = resolveCanonicalCity(cityCandidates[i]);
      break;
    }
  }
  if (!city && defaultCity) city = resolveCanonicalCity(defaultCity);

  let street = '';
  let houseNumber = '';
  const stWithNum = text.match(/(?:ברחוב|רחוב|רח['״׳])\s+([א-ת"'״׳\-]+(?:\s+[א-ת"'״׳\-]+){0,2})\s+(\d{1,4})(?![\d.,]*\s*(?:מ["״']ר|חד|ש["״']ח|₪|מיליון))/);
  if (stWithNum) {
    street = trimStr(stWithNum[1]);
    houseNumber = trimStr(stWithNum[2]);
  } else {
    const stOnly = text.match(/(?:ברחוב|רחוב|רח['״׳])\s+([א-ת"'״׳\-]+(?:\s+[א-ת"'״׳\-]+){0,2})/);
    if (stOnly) {
      street = trimStr(stOnly[1]).replace(/\s+(?:ליד|פינת|בשכונת|במרכז).*$/, '').trim();
    }
  }

  let price = 0;
  const milM = text.match(/(\d+(?:\.\d+)?)\s*(?:מיליון|מליון|M\b)/i);
  if (milM) {
    price = parseHebrewPrice(milM[0]);
  } else {
    const ilsM = text.match(/(\d{1,2}[,\s]\d{3}[,\s]\d{3})\s*(?:₪|ש["״']ח)?/);
    if (ilsM) price = parseHebrewPrice(ilsM[1]);
  }

  const sqmM = text.match(/(?<!\+\s*)(\d{2,3}(?:\.\d+)?)\s*מ["״']ר/);
  const sqm = sqmM ? Number(sqmM[1]) : null;

  const roomsM = text.match(/(\d(?:\.5)?)\s*חד(?:רים|'|׳|\.)/);
  const rooms = roomsM ? Number(roomsM[1]) : null;

  let floor = null;
  if (/קומת\s*קרקע/.test(text)) {
    floor = 0;
  } else {
    const floorM = text.match(/קומה\s*(\d{1,2})/);
    if (floorM) floor = Number(floorM[1]);
  }

  let monthlyRentEstimate = null;
  const rentM = text.match(/(?:מושכרת|שכירות)[^\d]{0,14}(\d{1,2}[,]?\d{3})/);
  if (rentM) monthlyRentEstimate = Number(rentM[1].replace(/,/g, ''));

  const [llmRes] = dryRunExtract([{ canonicalId: 'manual:dryrun', description: text }]);
  const sourceLabel = url ? extractDomainLabel(url, 'מתווך / ידני') : (text.includes('תיווך') || text.includes('בלעדיות') ? 'מתווך' : 'ידני');

  return normalizeManualIntakeDraft({
    city,
    neighbourhood: '',
    street,
    houseNumber,
    price,
    sqm,
    rooms,
    floor,
    monthlyRentEstimate,
    sourceLabel,
    cleanDescription: text.slice(0, 1200),
    ...llmRes,
    summary_he: llmRes?.summary_he || 'חילוץ מקומי בסיסי (dry-run).'
  }, { url, rawText: text });
}

/**
 * Normalizes raw LLM extraction or user-edited form data into a canonical manual intake draft.
 *
 * @param {any} raw
 * @param {{ url?: string, rawText?: string, defaultCity?: string }} [fallbackMeta]
 */
export function normalizeManualIntakeDraft(raw, fallbackMeta = {}) {
  const r = raw && typeof raw === 'object' ? raw : {};
  const meta = fallbackMeta && typeof fallbackMeta === 'object' ? fallbackMeta : {};

  const url = trimStr(r.url || meta.url);
  let city = resolveCanonicalCity(r.city || '');
  let street = trimStr(r.street);
  let houseNumber = trimStr(r.houseNumber);
  const neighbourhood = trimStr(r.neighbourhood || r.neighborhood);

  if ((!street || !houseNumber || !city) && r.address) {
    const parsed = parseIsraeliAddress(r.address, city || meta.defaultCity || '');
    if (!street && parsed.street) street = parsed.street;
    if (!houseNumber && parsed.houseNumber) houseNumber = parsed.houseNumber;
    if (!city && parsed.city) city = resolveCanonicalCity(parsed.city);
  }

  street = street.replace(/^(?:רחוב|רח['״׳])\s+/, '').trim();
  if (street && !houseNumber) {
    const embeddedNum = street.match(/^(.+?)\s+(\d{1,4})([א-ת]?)$/);
    if (embeddedNum) {
      street = embeddedNum[1].trim();
      houseNumber = embeddedNum[2].trim();
    }
  }
  houseNumber = houseNumber.replace(/[^\d]/g, '');
  if (street && city && street === city) street = '';

  const price = parseHebrewPrice(r.price);
  const sqm = parseBoundedNumber(r.sqm, { min: 15, max: 600 });
  const rooms = parseBoundedNumber(r.rooms, { min: 1, max: 12 });
  const floor = parseBoundedNumber(r.floor, { min: -2, max: 80, allowZero: true });
  const monthlyRentEstimate = parseBoundedNumber(
    r.monthlyRentEstimate !== undefined ? r.monthlyRentEstimate : r.monthlyRent,
    { min: 1000, max: 100000 }
  );

  const description = trimStr(r.cleanDescription || r.description || meta.rawText).slice(0, 1800);
  const sourceLabel = trimStr(r.sourceLabel) || extractDomainLabel(url, 'מתווך / ידני');
  const llm = normalizeLlmResult(r.llm && typeof r.llm === 'object' ? r.llm : r);

  /** @type {string[]} */
  const missingFields = [];
  if (!city) missingFields.push('city');
  if (!street) missingFields.push('street');
  if (!houseNumber) missingFields.push('houseNumber');
  if (!(price > 0)) missingFields.push('price');
  if (!(sqm && sqm > 0)) missingFields.push('sqm');
  if (!(rooms && rooms > 0)) missingFields.push('rooms');

  const hasExactAddress = Boolean(city && street && houseNumber);
  const notes = [];
  if (trimStr(r.extraction_notes_he)) notes.push(trimStr(r.extraction_notes_he));
  if (!hasExactAddress && !notes.some((n) => n.includes('מספר בית'))) {
    if (city && street && !houseNumber) {
      notes.push('חסר מספר בית מדויק — בלי מספר בית המערכת לא תוכל לשלוף גוש/חלקה ו-GIS מדויק.');
    } else if (!street) {
      notes.push('חסרה כתובת מלאה (רחוב ומספר בית) — השלם לפני אימות GIS.');
    }
  }

  return {
    canonicalId: trimStr(r.canonicalId),
    url,
    city,
    neighbourhood,
    street,
    houseNumber,
    hasExactAddress,
    price,
    sqm: sqm || 0,
    rooms: rooms || 0,
    floor: floor !== null ? Math.round(floor) : null,
    monthlyRentEstimate: monthlyRentEstimate ? Math.round(monthlyRentEstimate) : null,
    sourceType: 'manual',
    sourceLabel,
    description,
    llm,
    missingFields,
    extractionNotesHe: notes.join(' '),
    starred: r.starred !== undefined ? Boolean(r.starred) : true
  };
}

/**
 * Generates a deterministic canonicalId for a manual intake draft:
 *  - Preserves existing `draft.canonicalId` when editing
 *  - Uses `yad2:<id>` if a valid Yad2 item URL is supplied (deduplicating cleanly)
 *  - Otherwise generates `manual:<12-char hash>`
 *
 * @param {any} draft
 * @param {{ nowIso?: string }} [options]
 * @returns {string}
 */
export function buildManualCanonicalId(draft, options = {}) {
  const d = draft || {};
  if (trimStr(d.canonicalId)) return trimStr(d.canonicalId);

  const yad2Id = extractYad2ItemId(d.url);
  if (yad2Id) return 'yad2:' + yad2Id;

  const seedParts = [
    resolveCanonicalCity(d.city || ''),
    cleanStreetName(d.street || ''),
    trimStr(d.houseNumber),
    String(Number(d.sqm) || 0),
    String(Number(d.rooms) || 0),
    trimStr(d.url).replace(/[?#].*$/, ''),
    !d.street && !d.url ? trimStr(d.description).slice(0, 120) : '',
    !d.street && !d.url && !d.description ? String(options.nowIso || Date.now()) : ''
  ].join('|');

  const hash = computeDescriptionHash(seedParts) || Date.now().toString(36);
  return 'manual:' + hash.slice(0, 12);
}

/**
 * Converts a validated manual draft into a listing payload ready for `db.upsertListings`.
 *
 * @param {any} rawDraft
 * @param {{ nowIso?: string }} [options]
 */
export function buildListingFromManualDraft(rawDraft, options = {}) {
  const nowIso = trimStr(options.nowIso) || new Date().toISOString();
  const draft = normalizeManualIntakeDraft(rawDraft);
  const canonicalId = buildManualCanonicalId(draft, { nowIso });
  const description = draft.description;
  const descriptionHash = description ? computeDescriptionHash(description) : '';
  const hasLlmSignals = Boolean(
    draft.llm &&
    (draft.llm.summary_he ||
      draft.llm.pb_stage_claimed !== 'none' ||
      draft.llm.claimed_developer ||
      draft.llm.claimed_extra_sqm ||
      draft.llm.condition !== 'unknown' ||
      (Array.isArray(draft.llm.red_flags) && draft.llm.red_flags.length > 0))
  );

  return {
    canonicalId,
    sourceId: canonicalId.startsWith('yad2:') ? canonicalId.slice(5) : canonicalId,
    sourceType: 'manual',
    sourceLabel: draft.sourceLabel || 'מתווך / ידני',
    feedBucket: 'manual',
    url: draft.url,
    city: draft.city,
    neighbourhood: draft.neighbourhood,
    street: draft.street,
    houseNumber: draft.houseNumber,
    price: draft.price,
    sqm: draft.sqm,
    rooms: draft.rooms,
    floor: draft.floor,
    monthlyRent: draft.monthlyRentEstimate,
    description,
    descriptionHash,
    capturedAt: nowIso,
    lastCheckedAt: nowIso,
    pass2FetchedAt: description ? nowIso : null,
    starred: draft.starred !== false,
    llm: hasLlmSignals
      ? {
          ...draft.llm,
          descriptionHash,
          analyzedAt: nowIso,
          provider: trimStr(rawDraft?.llm?.provider) || 'manual-intake'
        }
      : null
  };
}

/**
 * Finds existing listings that likely represent the same apartment or building
 * (same canonical city + normalized street + matching house number, or same street + similar rooms/sqm).
 *
 * @param {any} draft
 * @param {any[]} existingListings
 */
export function findPotentialDuplicates(draft, existingListings) {
  const d = draft || {};
  const list = Array.isArray(existingListings) ? existingListings : [];
  const targetCity = resolveCanonicalCity(d.city || '');
  const targetStreet = cleanStreetName(d.street || '');
  const targetNum = trimStr(d.houseNumber);
  const targetId = trimStr(d.canonicalId);
  const targetYad2Id = extractYad2ItemId(d.url);
  const targetSqm = Number(d.sqm) || 0;
  const targetRooms = Number(d.rooms) || 0;

  if (!targetCity && !targetYad2Id) return [];

  /** @type {any[]} */
  const matches = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (!item || !item.canonicalId) continue;
    if (targetId && item.canonicalId === targetId) continue;

    if (targetYad2Id && item.canonicalId === 'yad2:' + targetYad2Id) {
      matches.push({
        canonicalId: item.canonicalId,
        matchType: 'same_url',
        displayAddress: item.displayAddress || '',
        price: Number(item.price) || 0,
        sqm: Number(item.sqm) || 0,
        rooms: Number(item.rooms) || 0,
        sourceType: item.sourceType || (String(item.canonicalId).startsWith('manual:') ? 'manual' : 'yad2'),
        sourceLabel: item.sourceLabel || (String(item.canonicalId).startsWith('manual:') ? 'ידני' : 'יד2'),
        priceDiffIls: (Number(d.price) || 0) > 0 && (Number(item.price) || 0) > 0
          ? (Number(d.price) - Number(item.price))
          : null
      });
      continue;
    }

    if (!targetStreet) continue;
    const itemCity = resolveCanonicalCity(item.city || '');
    if (targetCity && itemCity && targetCity !== itemCity) continue;

    const itemStreet = cleanStreetName(item.street || '');
    if (!itemStreet || itemStreet !== targetStreet) continue;

    const itemNum = trimStr(item.houseNumber);
    const sameBuilding = Boolean(targetNum && itemNum && targetNum === itemNum);
    const sameMetrics = Boolean(
      (targetRooms > 0 && Number(item.rooms) === targetRooms) &&
      (targetSqm > 0 && Number(item.sqm) > 0 && Math.abs(Number(item.sqm) - targetSqm) <= Math.max(6, targetSqm * 0.12))
    );

    if (sameBuilding || (!targetNum && sameMetrics)) {
      matches.push({
        canonicalId: item.canonicalId,
        matchType: sameBuilding ? 'same_building' : 'same_street_metrics',
        displayAddress: item.displayAddress || '',
        price: Number(item.price) || 0,
        sqm: Number(item.sqm) || 0,
        rooms: Number(item.rooms) || 0,
        sourceType: item.sourceType || (String(item.canonicalId).startsWith('manual:') ? 'manual' : 'yad2'),
        sourceLabel: item.sourceLabel || (String(item.canonicalId).startsWith('manual:') ? 'ידני' : 'יד2'),
        priceDiffIls: (Number(d.price) || 0) > 0 && (Number(item.price) || 0) > 0
          ? (Number(d.price) - Number(item.price))
          : null
      });
    }
  }

  return matches.slice(0, 5);
}

const ManualAdIntake = {
  decodeHtmlEntities,
  extractDomainLabel,
  parseHebrewPrice,
  extractReadableTextFromHtml,
  buildManualIntakePrompt,
  dryRunManualExtract,
  normalizeManualIntakeDraft,
  buildManualCanonicalId,
  buildListingFromManualDraft,
  findPotentialDuplicates
};

export default ManualAdIntake;
