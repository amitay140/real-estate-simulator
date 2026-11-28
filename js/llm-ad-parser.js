/**
 * js/llm-ad-parser.js
 * Pure Phase 5D LLM Ad Description Parser, Schema Normalizer,
 * Credibility Cross-Checker, and Optional Direct Browser Gemini API Client.
 *
 * Zero DOM dependencies. API key (when used) lives in sessionStorage ONLY.
 * UMD/global (window.LlmAdParser / module.exports).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  }
  root.LlmAdParser = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const SESSION_KEY_STORAGE = 're_sim_gemini_api_key_session';

  const VALID_PB_STAGES = [
    'none',
    'early_talk',
    'signatures',
    'developer_selected',
    'deposited',
    'approved',
    'permit_soon'
  ];

  const VALID_CONDITIONS = [
    'renovated',
    'livable',
    'needs_renovation',
    'unknown'
  ];

  const STAGE_LABELS_HE = {
    none: 'ללא אזכור פ"ב',
    early_talk: 'דיבורים ראשוניים',
    signatures: 'איסוף חתימות',
    developer_selected: 'יזם נבחר',
    deposited: 'תב"ע בהפקדה',
    approved: 'טוען: מאושר',
    permit_soon: 'טוען: לקראת היתר'
  };

  const CONDITION_LABELS_HE = {
    renovated: 'משופצת',
    livable: 'שמורה / למגורים',
    needs_renovation: 'לשיפוץ',
    unknown: 'לא צוין'
  };

  function trimStr(v) {
    return v === null || v === undefined ? '' : String(v).trim();
  }

  function normalizeLlmResult(raw) {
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

  function evaluateCredibility(listing) {
    if (!listing || !listing.llm) {
      return { status: 'none', warning: null };
    }
    const llm = normalizeLlmResult(listing.llm);
    const gov = listing.gov || {};
    const strongClaim = llm.pb_stage_claimed === 'approved' || llm.pb_stage_claimed === 'permit_soon' || llm.pb_stage_claimed === 'deposited';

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

  function buildExtractionPrompt(listings) {
    const compact = (Array.isArray(listings) ? listings : []).map(function (l) {
      return {
        canonicalId: l.canonicalId || l.sourceId || '',
        address: l.displayAddress || l.address || '',
        price: l.price || 0,
        sqm: l.sqm || 0,
        rooms: l.rooms || 0,
        description: trimStr(l.description).slice(0, 1500)
      };
    });

    return [
      'You are an objective Israeli real-estate underwriting analyst.',
      'Extract ONLY facts explicitly stated in each listing description. Do NOT guess or invent.',
      'ALWAYS check for and tag special occupancy/ownership risks in `red_flags` in Hebrew: "דייר מוגן", "זכות מגורים ללא שכירות", "דמי מפתח", "בעלות חלקית", "כונס נכסים", "מושכרת לטווח ארוך", "חריגת בנייה".',
      'Return strictly valid JSON with shape: { "results": [ { "canonicalId": string, "pb_stage_claimed": "none"|"early_talk"|"signatures"|"developer_selected"|"deposited"|"approved"|"permit_soon", "claimed_extra_sqm": number|null, "claimed_developer": string|null, "condition": "renovated"|"livable"|"needs_renovation"|"unknown", "red_flags": string[], "summary_he": string } ] }.',
      'Listings:',
      JSON.stringify(compact, null, 2)
    ].join('\n');
  }

  function logLlm(level, event, meta) {
    const logger = typeof globalThis !== 'undefined' && globalThis.AppLogger ? globalThis.AppLogger : null;
    if (logger && typeof logger.log === 'function') {
      logger.log(level, 'llm-ad-parser', event, meta);
    }
  }

  function parseJsonResponseText(text) {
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

  async function analyzeListingsWithGeminiApi(listings, options) {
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

    const eligible = (Array.isArray(listings) ? listings : []).filter(l => trimStr(l && l.description).length >= 5);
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

  function getSessionApiKey() {
    try {
      return typeof sessionStorage !== 'undefined' ? (sessionStorage.getItem(SESSION_KEY_STORAGE) || '') : '';
    } catch (e) {
      logLlm('warn', 'session_key_read_failed', { error: e && e.message ? e.message : String(e) });
      return '';
    }
  }

  function setSessionApiKey(key) {
    try {
      if (typeof sessionStorage === 'undefined') return;
      const clean = trimStr(key);
      if (clean) sessionStorage.setItem(SESSION_KEY_STORAGE, clean);
      else sessionStorage.removeItem(SESSION_KEY_STORAGE);
    } catch (e) {
      logLlm('warn', 'session_key_write_failed', { error: e && e.message ? e.message : String(e) });
    }
  }

  return {
    VALID_PB_STAGES,
    VALID_CONDITIONS,
    STAGE_LABELS_HE,
    CONDITION_LABELS_HE,
    normalizeLlmResult,
    evaluateCredibility,
    buildExtractionPrompt,
    analyzeListingsWithGeminiApi,
    getSessionApiKey,
    setSessionApiKey
  };
});
