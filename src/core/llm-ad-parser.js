/**
 * src/core/llm-ad-parser.js
 * Unified LLM Ad Description Parser, Description Hasher, Schema Normalizer,
 * Credibility Cross-Checker, CLI Output Extractor, and Gemini API Fallback.
 *
 * Pure ES Module (shared between Node server agy-pool, CLI script, browser & Vitest).
 */
import defaultLogger from './app-logger.js';

export const SESSION_KEY_STORAGE = 're_sim_gemini_api_key_session';

export const VALID_PB_STAGES = [
  'none',
  'early_talk',
  'signatures',
  'developer_selected',
  'deposited',
  'approved',
  'permit_soon'
];

export const VALID_CONDITIONS = [
  'renovated',
  'livable',
  'needs_renovation',
  'unknown'
];

export const STAGE_LABELS_HE = {
  none: 'ללא אזכור פ"ב',
  early_talk: 'דיבורים ראשוניים',
  signatures: 'איסוף חתימות',
  developer_selected: 'יזם נבחר',
  deposited: 'תב"ע בהפקדה',
  approved: 'טוען: מאושר',
  permit_soon: 'טוען: לקראת היתר'
};

export const CONDITION_LABELS_HE = {
  renovated: 'משופצת',
  livable: 'שמורה / למגורים',
  needs_renovation: 'לשיפוץ',
  unknown: 'לא צוין'
};

function trimStr(v) {
  return v === null || v === undefined ? '' : String(v).trim();
}

function logLlm(level, event, meta) {
  if (defaultLogger && typeof defaultLogger.log === 'function') {
    defaultLogger.log(level, 'llm-ad-parser', event, meta);
  }
}

/**
 * Deterministic fast 64-bit FNV-1a hex digest of normalized ad description.
 * Returns '' if description is empty. Works identically in Browser & Node.
 */
export function computeDescriptionHash(description) {
  const norm = trimStr(description).replace(/\s+/g, ' ');
  if (!norm) return '';

  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < norm.length; i++) {
    const c = norm.charCodeAt(i);
    h1 ^= c;
    h1 = Math.imul(h1, 0x01000193);
    h2 ^= (c + i) & 0xffff;
    h2 = Math.imul(h2, 0x85ebca6b);
  }
  return ((h1 >>> 0).toString(16).padStart(8, '0')) + ((h2 >>> 0).toString(16).padStart(8, '0'));
}

export function normalizeLlmResult(raw) {
  if (!raw || typeof raw !== 'object') {
    return {
      pb_stage_claimed: 'none',
      claimed_extra_sqm: null,
      claimed_developer: null,
      condition: 'unknown',
      red_flags: [],
      summary_he: ''
    };
  }

  const stage = VALID_PB_STAGES.includes(raw.pb_stage_claimed) ? raw.pb_stage_claimed : 'none';
  const condition = VALID_CONDITIONS.includes(raw.condition) ? raw.condition : 'unknown';

  let extraSqm = null;
  if (raw.claimed_extra_sqm !== null && raw.claimed_extra_sqm !== undefined && raw.claimed_extra_sqm !== '') {
    const n = Number(raw.claimed_extra_sqm);
    if (Number.isFinite(n) && n > 0 && n <= 80) extraSqm = n;
  }

  const dev = trimStr(raw.claimed_developer) || null;
  const redFlags = Array.isArray(raw.red_flags)
    ? raw.red_flags.map(trimStr).filter(Boolean).slice(0, 6)
    : [];
  const summaryHe = trimStr(raw.summary_he).slice(0, 240);

  return {
    pb_stage_claimed: stage,
    claimed_extra_sqm: extraSqm,
    claimed_developer: dev,
    condition,
    red_flags: redFlags,
    summary_he: summaryHe
  };
}

export function evaluateCredibility(listing) {
  if (!listing || !listing.llm) {
    return { status: 'none', warning: null };
  }
  const llm = normalizeLlmResult(listing.llm);
  const gov = listing.gov || {};
  const strongClaim =
    llm.pb_stage_claimed === 'approved' ||
    llm.pb_stage_claimed === 'permit_soon' ||
    llm.pb_stage_claimed === 'deposited';

  if (gov.ageClass === 'already_new_or_renewed' && llm.pb_stage_claimed !== 'none') {
    return {
      status: 'mismatch',
      warning: 'סתירה: המודעה טוענת לפינוי-בינוי אך הבניין כבר חדש/התחדש ברשות המסים'
    };
  }

  if (strongClaim && gov.gisStatus === 'outside') {
    return {
      status: 'mismatch',
      warning: 'סתירה: המודעה טוענת "' + (STAGE_LABELS_HE[llm.pb_stage_claimed] || llm.pb_stage_claimed) + '" אך החלקה מחוץ לפוליגון GIS רשמי'
    };
  }

  if (strongClaim && (gov.gisStatus === 'approved' || gov.gisStatus === 'declared_in_progress')) {
    return { status: 'corroborated', warning: null };
  }

  return { status: 'unverified', warning: null };
}

export function buildSingleAdPrompt(listing) {
  const l = listing || {};
  const compact = {
    canonicalId: l.canonicalId || l.sourceId || '',
    address: l.displayAddress || l.address || '',
    price: l.price || 0,
    sqm: l.sqm || 0,
    rooms: l.rooms || 0,
    description: trimStr(l.description).slice(0, 1800)
  };
  return [
    'You are an objective Israeli real-estate underwriting analyst.',
    'Do NOT call any tools or read any files. Respond directly with JSON matching the schema only.',
    'Extract ONLY facts explicitly stated in this listing Hebrew `description`. Do NOT guess or invent.',
    'Rules:',
    '1. Map `pb_stage_claimed` strictly to: "none", "early_talk", "signatures", "developer_selected", "deposited", "approved", "permit_soon". If no Pinui-Binui / TAMA renewal is mentioned, set "none".',
    '2. Extract `claimed_extra_sqm` ONLY if an explicit interior addition in sqm is stated (number 1..80), else null.',
    '3. Extract `claimed_developer` ONLY if a developer company name is explicitly written, else null.',
    '4. Map `condition` strictly to: "renovated", "livable", "needs_renovation", "unknown".',
    '5. Keep `red_flags` concise in Hebrew. ALWAYS explicitly check for & flag special occupancy/ownership risks: "דייר מוגן", "זכות מגורים ללא שכירות", "דמי מפתח", "בעלות חלקית", "חלק מדירה", "שותפות במושע", "כונס נכסים", "מושכרת לטווח ארוך", "חריגת בנייה", "קומת קרקע", "ללא מעלית". Do NOT flag negated phrases like "ללא דייר מוגן" or "ללא דמי מפתח".',
    '6. Return a single JSON object matching the schema with the exact `canonicalId` and one concise Hebrew sentence in `summary_he`.',
    'Listing:',
    JSON.stringify(compact, null, 2)
  ].join('\n');
}

export function buildExtractionPrompt(listings, options = {}) {
  const compact = (Array.isArray(listings) ? listings : []).map((l) => ({
    canonicalId: l.canonicalId || l.sourceId || '',
    address: l.displayAddress || l.address || '',
    price: l.price || 0,
    sqm: l.sqm || 0,
    rooms: l.rooms || 0,
    description: trimStr(l.description).slice(0, 1500)
  }));

  const lines = [
    'You are an objective Israeli real-estate underwriting analyst.',
    'Extract ONLY facts explicitly stated in each listing description. Do NOT guess or invent.'
  ];
  if (options.noTools) {
    lines.push('Do NOT call any tools or read any files. Respond directly with JSON only.');
  }
  lines.push(
    'ALWAYS check for and tag special occupancy/ownership risks in `red_flags` in Hebrew: "דייר מוגן", "זכות מגורים ללא שכירות", "דמי מפתח", "בעלות חלקית", "כונס נכסים", "מושכרת לטווח ארוך", "חריגת בנייה", "קומת קרקע", "ללא מעלית".',
    'Map `pb_stage_claimed` strictly to: "none", "early_talk", "signatures", "developer_selected", "deposited", "approved", "permit_soon".',
    'Return strictly valid JSON with shape: { "results": [ { "canonicalId": string, "pb_stage_claimed": "none"|"early_talk"|"signatures"|"developer_selected"|"deposited"|"approved"|"permit_soon", "claimed_extra_sqm": number|null, "claimed_developer": string|null, "condition": "renovated"|"livable"|"needs_renovation"|"unknown", "red_flags": string[], "summary_he": string } ] }.',
    'Listings:',
    JSON.stringify(compact, null, 2)
  );
  return lines.join('\n');
}

export function parseJsonResponseText(text) {
  const raw = trimStr(text);
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch (e) {
    const m = raw.match(/```(?:json)?\s*([\s\S]*?)\s*```/);
    if (m) {
      try {
        return JSON.parse(m[1]);
      } catch (e2) {
        logLlm('debug', 'json_fence_parse_failed', { error: e2 && e2.message ? e2.message : String(e2) });
      }
    }
    const lines = raw.split(/\r?\n/);
    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i].trim();
      if (line.startsWith('{') && line.endsWith('}')) {
        try {
          return JSON.parse(line);
        } catch (eLine) {
          void eLine;
        }
      }
    }
    const mObj = raw.match(/\{[\s\S]*\}/);
    if (mObj) {
      try {
        return JSON.parse(mObj[0]);
      } catch (e3) {
        logLlm('warn', 'json_extract_parse_failed', { error: e3 && e3.message ? e3.message : String(e3) });
      }
    }
    logLlm('warn', 'json_response_unparseable', { error: e && e.message ? e.message : String(e), sampleLen: raw.length });
    return null;
  }
}

export function extractResultsFromCliOutput(stdoutText) {
  const raw = trimStr(stdoutText);
  if (!raw) return [];
  const parsed = parseJsonResponseText(raw);
  if (!parsed) return [];
  if (Array.isArray(parsed)) return parsed;
  if (typeof parsed === 'object') {
    if (Array.isArray(parsed.results)) return parsed.results;
    const envelopeKeys = ['structured_output', 'output', 'result', 'response', 'text', 'content'];
    for (let i = 0; i < envelopeKeys.length; i++) {
      const val = parsed[envelopeKeys[i]];
      if (val && typeof val === 'object') {
        if (Array.isArray(val.results)) return val.results;
        if (val.canonicalId || val.pb_stage_claimed) return [val];
      }
      if (typeof val === 'string') {
        const inner = parseJsonResponseText(val);
        if (inner && Array.isArray(inner.results)) return inner.results;
        if (inner && typeof inner === 'object' && (inner.canonicalId || inner.pb_stage_claimed)) return [inner];
      }
    }
    if (parsed.canonicalId || parsed.pb_stage_claimed) return [parsed];
  }
  return [];
}

export function extractSingleResultFromCliOutput(stdoutText, fallbackCanonicalId = '') {
  const rows = extractResultsFromCliOutput(stdoutText);
  if (rows.length === 0) return null;
  const match = fallbackCanonicalId
    ? (rows.find((r) => r && r.canonicalId === fallbackCanonicalId) || rows[0])
    : rows[0];
  if (!match || typeof match !== 'object') return null;
  return {
    canonicalId: trimStr(match.canonicalId) || trimStr(fallbackCanonicalId),
    ...normalizeLlmResult(match)
  };
}

const RISK_TERM_ALT = '(?:דייר(?:ים)?\\s*מוג(?:ן|נים)|דמי\\s*מפתח|זכות\\s*מגורים(?:\\s*(?:ללא\\s*שכירות|לכל\\s*החיים))?|בעלות\\s*חלקית|חלק\\s*מ(?:ה)?דירה|שותפות\\s*במושע)';
export const NEGATED_RISK_PHRASES_RE = new RegExp(
  '(?:ללא|בלי|אין|לא|אינ(?:ה|ו)|מבלי|נקי(?:י?ה)?\\s*מ)\\s*(?:[בל]\\s*)?' +
    RISK_TERM_ALT +
    '(?:\\s*(?:,|\\/|ו\\/או|או|ו)\\s*(?:[בל]\\s*)?' + RISK_TERM_ALT + ')*',
  'g'
);

export function stripNegatedRiskPhrases(text) {
  return trimStr(text).replace(NEGATED_RISK_PHRASES_RE, ' ');
}

export function dryRunExtract(listings) {
  return (Array.isArray(listings) ? listings : []).map((item) => {
    const desc = String((item && item.description) || '');
    const positiveDesc = stripNegatedRiskPhrases(desc);
    let stage = 'none';
    if (desc.includes('היתר')) stage = 'permit_soon';
    else if (desc.includes('מאושר') || desc.includes('תב"ע מאושרת')) stage = 'approved';
    else if (desc.includes('הופקדה') || desc.includes('להפקדה')) stage = 'deposited';
    else if (desc.includes('יזם נבחר') || desc.includes('נבחר יזם')) stage = 'developer_selected';
    else if (desc.includes('חתימות')) stage = 'signatures';
    else if (desc.includes('פינוי בינוי') || desc.includes('התחדשות עירונית')) stage = 'early_talk';

    let cond = 'unknown';
    if (desc.includes('משופצ')) cond = 'renovated';
    else if (desc.includes('לשיפוץ')) cond = 'needs_renovation';
    else if (desc.includes('שמור') || desc.includes('מושכרת')) cond = 'livable';

    const extraM = desc.match(/\+\s*(\d{1,2})\s*מ["״']ר/);
    const extraSqm = extraM ? Number(extraM[1]) : null;

    const flags = [];
    if (['דייר מוגן', 'דיירים מוגנים', 'דמי מפתח', 'זכות מגורים', 'ללא שכירות', 'לכל החיים', 'קשיש', 'מבוגר'].some((k) => positiveDesc.includes(k))) {
      flags.push('דייר מוגן / זכות מגורים ללא שכירות');
    }
    if (['בעלות חלקית', 'חלק מדירה', 'חלק מהדירה', 'שותפות במושע', 'שותפות'].some((k) => positiveDesc.includes(k))) {
      flags.push('בעלות חלקית');
    }
    if (desc.includes('כונס')) flags.push('כונס נכסים');
    if (desc.includes('מושכרת')) flags.push('מושכרת');
    if (desc.includes('תיווך')) flags.push('תיווך');

    return normalizeLlmResult({
      canonicalId: (item && (item.canonicalId || item.sourceId)) || '',
      pb_stage_claimed: stage,
      claimed_extra_sqm: extraSqm,
      claimed_developer: null,
      condition: cond,
      red_flags: flags,
      summary_he: 'בדיקת dry-run מקומית ללא קריאת מודל.'
    });
  });
}

export async function analyzeListingsWithGeminiApi(listings, options = {}) {
  const opts = options || {};
  const apiKey = trimStr(opts.apiKey);
  const model = trimStr(opts.model) || 'gemini-2.5-flash';
  const fetchImpl = opts.fetchImpl || (typeof fetch === 'function' ? fetch.bind(globalThis) : null);

  if (!apiKey) {
    return { ok: false, error: 'נדרש מפתח Gemini API (או השתמש בסקריפט agy המקומי ללא מפתח).', enrichedByCanonicalId: {} };
  }
  if (!fetchImpl) {
    return { ok: false, error: 'fetch אינו זמין בסביבה זו.', enrichedByCanonicalId: {} };
  }

  const eligible = (Array.isArray(listings) ? listings : []).filter((l) => trimStr(l && l.description).length >= 5);
  if (eligible.length === 0) {
    return { ok: false, error: 'אין מודעות עם טקסט תיאור (Pass 2) לניתוח.', enrichedByCanonicalId: {} };
  }

  const url = 'https://generativelanguage.googleapis.com/v1beta/models/' + encodeURIComponent(model) + ':generateContent?key=' + encodeURIComponent(apiKey);
  const prompt = buildExtractionPrompt(eligible);

  let resp;
  try {
    resp = await fetchImpl(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        contents: [{ role: 'user', parts: [{ text: prompt }] }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: 'application/json'
        }
      })
    });
  } catch (err) {
    return { ok: false, error: 'שגיאת רשת מול Gemini API: ' + (err && err.message ? err.message : String(err)), enrichedByCanonicalId: {} };
  }

  if (!resp || !resp.ok) {
    return { ok: false, error: 'Gemini API החזיר שגיאה HTTP ' + (resp ? resp.status : 'unknown'), enrichedByCanonicalId: {} };
  }

  let json;
  try {
    json = await resp.json();
  } catch (err) {
    logLlm('warn', 'gemini_json_parse_failed', { error: err && err.message ? err.message : String(err) });
    return { ok: false, error: 'תגובת Gemini API אינה JSON תקין.', enrichedByCanonicalId: {} };
  }

  const partText =
    json &&
    json.candidates &&
    json.candidates[0] &&
    json.candidates[0].content &&
    json.candidates[0].content.parts &&
    json.candidates[0].content.parts[0] &&
    json.candidates[0].content.parts[0].text;

  const parsed = parseJsonResponseText(partText);
  const rows = parsed && Array.isArray(parsed.results) ? parsed.results : (Array.isArray(parsed) ? parsed : []);
  if (rows.length === 0) {
    return { ok: false, error: 'המודל לא החזיר רשומות מנותחות בפורמט הצפוי.', enrichedByCanonicalId: {} };
  }

  const map = {};
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    const cid = trimStr(r && r.canonicalId);
    if (!cid) continue;
    map[cid] = normalizeLlmResult(r);
  }

  return {
    ok: true,
    analyzedCount: eligible.length,
    matchedCount: Object.keys(map).length,
    enrichedByCanonicalId: map
  };
}

export function getSessionApiKey(storageOverride) {
  try {
    const s = storageOverride !== undefined
      ? storageOverride
      : (typeof sessionStorage !== 'undefined' ? sessionStorage : null);
    return s && typeof s.getItem === 'function' ? (s.getItem(SESSION_KEY_STORAGE) || '') : '';
  } catch (e) {
    logLlm('warn', 'session_key_read_failed', { error: e && e.message ? e.message : String(e) });
    return '';
  }
}

export function setSessionApiKey(key, storageOverride) {
  try {
    const s = storageOverride !== undefined
      ? storageOverride
      : (typeof sessionStorage !== 'undefined' ? sessionStorage : null);
    if (!s || typeof s.setItem !== 'function') return;
    const clean = trimStr(key);
    if (clean) s.setItem(SESSION_KEY_STORAGE, clean);
    else if (typeof s.removeItem === 'function') s.removeItem(SESSION_KEY_STORAGE);
  } catch (e) {
    logLlm('warn', 'session_key_write_failed', { error: e && e.message ? e.message : String(e) });
  }
}

const LlmAdParser = {
  SESSION_KEY_STORAGE,
  VALID_PB_STAGES,
  VALID_CONDITIONS,
  STAGE_LABELS_HE,
  CONDITION_LABELS_HE,
  computeDescriptionHash,
  stripNegatedRiskPhrases,
  normalizeLlmResult,
  evaluateCredibility,
  buildSingleAdPrompt,
  buildExtractionPrompt,
  parseJsonResponseText,
  extractResultsFromCliOutput,
  extractSingleResultFromCliOutput,
  dryRunExtract,
  analyzeListingsWithGeminiApi,
  getSessionApiKey,
  setSessionApiKey
};

export default LlmAdParser;
