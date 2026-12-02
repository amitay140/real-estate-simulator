/**
 * src/core/spatial-valuation.js
 * Pure Spatial-Temporal Micro-Location Valuation, Pinui-Binui Hope-Value
 * De-Contamination, and Step-by-Step Per-Listing Explainability Engine.
 *
 * Zero DOM dependencies, zero network dependencies, zero emojis.
 */

import {
  analyzeParcels,
  getGeometryBbox,
  haversineMeters,
  normalizeDeal,
  normalizeUrbanRenewalFeature,
  pointInPolygon
} from './market-engine.js';

export const SPATIAL_RADIUS_PRESETS = [150, 300, 500];

const DAY_MS = 24 * 60 * 60 * 1000;
const MONTH_MS = 30.4375 * DAY_MS;

function trimStr(v) {
  return v === null || v === undefined ? '' : String(v).trim();
}

function cleanCell(v) {
  return String(v ?? '').replace(/[\s\u00a0]+/g, ' ').trim();
}

export function cleanStreetName(rawStreet) {
  return trimStr(rawStreet)
    .replace(/^(?:רחוב|רח['״׳])\s+/, '')
    .replace(/["״׳']/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function escHtml(v) {
  return String(v ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtILS(n) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  return '₪' + Math.round(Number(n)).toLocaleString('en-US');
}

function fmtPct(n, decimals = 1) {
  if (n === null || n === undefined || !Number.isFinite(Number(n))) return '—';
  const num = Number(n);
  const sign = num > 0 ? '+' : '';
  return `${sign}${num.toFixed(decimals)}%`;
}

function encodeBase64Utf8(str) {
  const txt = String(str || '');
  if (typeof Buffer !== 'undefined') {
    return Buffer.from(txt, 'utf8').toString('base64');
  }
  const bytes = new TextEncoder().encode(txt);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin);
}

export function buildOverSqlExplorerUrl(sql) {
  return 'https://www.over.org.il/data?q=' + encodeURIComponent(encodeBase64Utf8(sql));
}

/**
 * Parses `YYYY-MM-DD`, `DD/MM/YYYY`, `MM/YYYY`, or `YYYY` into UTC ms.
 * @param {unknown} raw
 * @returns {number}
 */
export function parseFlexibleYearMonthTs(raw) {
  const s = cleanCell(raw);
  if (!s) return NaN;

  let m = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
  if (m) {
    const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]);
    if (y >= 1950 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      return Date.UTC(y, mo - 1, d);
    }
  }

  m = s.match(/^(\d{1,2})[\/.](\d{1,2})[\/.](\d{4})/);
  if (m) {
    const d = Number(m[1]), mo = Number(m[2]), y = Number(m[3]);
    if (y >= 1950 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
      return Date.UTC(y, mo - 1, d);
    }
  }

  m = s.match(/^(\d{1,2})[\/.](\d{4})$/);
  if (m) {
    const mo = Number(m[1]), y = Number(m[2]);
    if (y >= 1950 && y <= 2100 && mo >= 1 && mo <= 12) {
      return Date.UTC(y, mo - 1, 1);
    }
  }

  m = s.match(/\b((?:19|20)\d{2})\b/);
  if (m) {
    const y = Number(m[1]);
    return Date.UTC(y, 0, 1);
  }

  return NaN;
}

/**
 * Computes Kish effective sample size `N_eff = (sum w)^2 / sum(w^2)`.
 * @param {number[]} weights
 * @returns {number}
 */
export function computeEffectiveN(weights) {
  if (!Array.isArray(weights) || weights.length === 0) return 0;
  let sumW = 0;
  let sumW2 = 0;
  for (let i = 0; i < weights.length; i++) {
    const w = Number(weights[i]);
    if (!Number.isFinite(w) || w <= 0) continue;
    sumW += w;
    sumW2 += w * w;
  }
  if (sumW <= 0 || sumW2 <= 0) return 0;
  return (sumW * sumW) / sumW2;
}

/**
 * Computes weighted quantile over `{ value, weight }[]`.
 * @param {{ value: number, weight: number }[]} items
 * @param {number} q
 * @returns {number|null}
 */
export function weightedQuantile(items, q) {
  const list = Array.isArray(items)
    ? items.filter((it) => it && Number.isFinite(Number(it.value)) && Number.isFinite(Number(it.weight)) && Number(it.weight) > 0)
    : [];
  if (list.length === 0) return null;
  if (list.length === 1) return Number(list[0].value);

  const sorted = list
    .map((it) => ({ value: Number(it.value), weight: Number(it.weight) }))
    .sort((a, b) => a.value - b.value);

  let totalW = 0;
  for (let i = 0; i < sorted.length; i++) totalW += sorted[i].weight;
  if (totalW <= 0) return null;

  const target = Math.max(0, Math.min(1, Number(q) || 0.5));
  let cum = 0;
  const points = [];
  for (let i = 0; i < sorted.length; i++) {
    const midCum = (cum + sorted[i].weight * 0.5) / totalW;
    points.push({ p: midCum, v: sorted[i].value });
    cum += sorted[i].weight;
  }

  if (target <= points[0].p) return points[0].v;
  if (target >= points[points.length - 1].p) return points[points.length - 1].v;

  for (let i = 1; i < points.length; i++) {
    if (target <= points[i].p) {
      const p0 = points[i - 1];
      const p1 = points[i];
      const span = p1.p - p0.p;
      if (span <= 0) return p1.v;
      const t = (target - p0.p) / span;
      return p0.v + t * (p1.v - p0.v);
    }
  }
  return points[points.length - 1].v;
}

/**
 * Normalizes a `/nadlan/point` parcel item into an indexed Map<parcelKey, parcelRecord>.
 * @param {any[]} rawParcels
 * @returns {Map<string, any>}
 */
export function indexPointParcels(rawParcels) {
  const map = new Map();
  const list = Array.isArray(rawParcels) ? rawParcels : [];
  for (let i = 0; i < list.length; i++) {
    const p = list[i];
    if (!p || typeof p !== 'object') continue;
    const id = p.identity || {};
    const gush = trimStr(id.gush ?? p.gush);
    const helka = trimStr(id.helka ?? p.helka);
    if (!gush || !helka) continue;
    const parcelKey = `${gush}/${helka}`;
    const pt = id.point || {};
    const lon = Number(pt.lon ?? p.lon);
    const lat = Number(pt.lat ?? p.lat);
    const gaz = p.sources?.gazetteer?.fields || {};
    const stat = p.stat_area || {};
    const prev = map.get(parcelKey);
    const streets = Array.isArray(id.streets) ? id.streets.map(cleanStreetName).filter(Boolean) : [];
    const addresses = Array.isArray(id.addresses)
      ? id.addresses.map((a) => cleanStreetName(typeof a === 'string' ? a : (a?.street || ''))).filter(Boolean)
      : [];

    map.set(parcelKey, {
      parcelKey,
      gush,
      helka,
      lon: Number.isFinite(lon) ? lon : (prev?.lon ?? null),
      lat: Number.isFinite(lat) ? lat : (prev?.lat ?? null),
      buildingYearMin: gaz.building_year_min ? Number(gaz.building_year_min) : (prev?.buildingYearMin ?? null),
      buildingYearMax: gaz.building_year_max ? Number(gaz.building_year_max) : (prev?.buildingYearMax ?? null),
      dwellings: gaz.n_dwellings !== undefined && gaz.n_dwellings !== null ? Number(gaz.n_dwellings) : (prev?.dwellings ?? null),
      statAreaCode: trimStr(stat.code || stat.stat_area_code || prev?.statAreaCode) || null,
      streets: Array.from(new Set([...(prev?.streets || []), ...streets, ...addresses]))
    });
  }
  return map;
}

/**
 * Builds per-parcel Pinui-Binui taint cutoffs (`T_taint`).
 * Policy (`q2 = gis_plus_24m_pre_taint`):
 *  - Declaration date minus 24 months
 *  - Taba validity approval date minus 36 months
 *  - First `קומבינציה` deal on the parcel minus 24 months
 *  - Undated active GIS complex polygon: last 6 years tainted
 *
 * @param {{ parcelsByKey?: Map<string, any>, gisFeatureCollection?: any, tabularRows?: any[], rawDeals?: any[], cleanedDeals?: any[], refTimestampMs?: number }} [params]
 * @returns {Map<string, any>}
 */
export function buildParcelTaintIndex(params = {}) {
  const p = /** @type {any} */ (params || {});
  const parcelsByKey = p.parcelsByKey instanceof Map ? p.parcelsByKey : new Map();
  const refTs = Number.isFinite(Number(p.refTimestampMs)) ? Number(p.refTimestampMs) : Date.now();
  const tabularRows = Array.isArray(p.tabularRows) ? p.tabularRows : [];
  const rawInputDeals = Array.isArray(p.rawDeals) ? p.rawDeals : (Array.isArray(p.cleanedDeals) ? p.cleanedDeals : []);
  const normalizedForTaint = rawInputDeals.map((d) => (d && d.__normalized ? d : normalizeDeal(d))).filter(Boolean);

  const tabById = new Map();
  const tabByPlan = new Map();
  const tabByName = new Map();
  for (let i = 0; i < tabularRows.length; i++) {
    const r = tabularRows[i];
    if (!r || typeof r !== 'object') continue;
    const pid = cleanCell(r.MisparMitham);
    const plan = cleanCell(r.MisparTochnit);
    const name = cleanCell(r.ShemMitcham);
    const row = {
      projectId: pid,
      planName: plan,
      name,
      declarationDate: cleanCell(r.TaarichHachraza),
      approvalYear: /^\d{4}$/.test(cleanCell(r.ShnatMatanTokef)) ? cleanCell(r.ShnatMatanTokef) : ''
    };
    if (pid) tabById.set(pid, row);
    if (plan) tabByPlan.set(plan, row);
    if (name) tabByName.set(name, row);
  }

  const features = p.gisFeatureCollection && Array.isArray(p.gisFeatureCollection.features)
    ? p.gisFeatureCollection.features
    : (Array.isArray(p.gisFeatureCollection) ? p.gisFeatureCollection : []);

  const preparedPolys = [];
  for (let i = 0; i < features.length; i++) {
    const feat = features[i];
    if (!feat) continue;
    const meta = normalizeUrbanRenewalFeature(feat);
    const props = feat.properties || {};
    const tab = (meta.projectId && tabById.get(meta.projectId))
      || (meta.planName && tabByPlan.get(meta.planName))
      || (meta.name && tabByName.get(meta.name))
      || null;

    const declRaw = cleanCell(tab?.declarationDate || props.TaarichHachraza || '');
    const apprRaw = cleanCell(props.taarichTok || tab?.approvalYear || '');
    const declTs = parseFlexibleYearMonthTs(declRaw);
    const apprTs = parseFlexibleYearMonthTs(apprRaw);
    const candidates = [];
    if (Number.isFinite(declTs)) {
      candidates.push({ ts: declTs - 24 * MONTH_MS, reason: `מתחם פ"ב מוכרז (${tab?.name || meta.name}, חלון הקדמה 24 ח׳)` });
    }
    if (Number.isFinite(apprTs)) {
      candidates.push({ ts: apprTs - 36 * MONTH_MS, reason: `תב"ע מאושרת (${tab?.name || meta.name}, חלון הקדמה 36 ח׳)` });
    }
    candidates.sort((a, b) => a.ts - b.ts);

    const bbox = getGeometryBbox(feat);
    preparedPolys.push({
      feat,
      bbox,
      name: tab?.name || meta.name,
      planName: meta.planName || tab?.planName || '',
      declarationDate: declRaw,
      approvalDate: apprRaw || meta.approvalDate || '',
      polyCutoffTs: candidates.length > 0 ? candidates[0].ts : (refTs - 6 * 365.25 * DAY_MS),
      polyReasonHe: candidates.length > 0
        ? candidates[0].reason
        : `פוליגון GIS פעיל ללא תאריך רשמי (${tab?.name || meta.name}, סינון 6 שנים אחרונות)`
    });
  }

  const parcelSignalsMap = analyzeParcels(normalizedForTaint);
  const allParcelKeys = new Set([...parcelsByKey.keys(), ...parcelSignalsMap.keys()]);
  const result = new Map();

  for (const parcelKey of allParcelKeys) {
    const parcel = parcelsByKey.get(parcelKey) || null;
    const sig = parcelSignalsMap.get(parcelKey) || {
      hasCombinationDeal: false,
      combinationCount: 0,
      combinationYears: [],
      isMixedEra: false
    };

    let matchedPoly = null;
    if (parcel && Number.isFinite(parcel.lon) && Number.isFinite(parcel.lat)) {
      for (let i = 0; i < preparedPolys.length; i++) {
        const pp = preparedPolys[i];
        if (pp.bbox) {
          if (parcel.lon < pp.bbox.minLon || parcel.lon > pp.bbox.maxLon || parcel.lat < pp.bbox.minLat || parcel.lat > pp.bbox.maxLat) {
            continue;
          }
        }
        if (pointInPolygon(parcel.lon, parcel.lat, pp.feat)) {
          matchedPoly = pp;
          break;
        }
      }
    }

    const combYears = Array.isArray(sig.combinationYears)
      ? sig.combinationYears.filter((y) => Number(y) > 1950)
      : [];
    const firstCombYear = combYears.length > 0 ? Math.min(...combYears) : null;
    const combTs = firstCombYear ? parseFlexibleYearMonthTs(String(firstCombYear)) : NaN;
    const combCutoffTs = Number.isFinite(combTs) ? (combTs - 24 * MONTH_MS) : NaN;

    let taintStartTs = null;
    let taintReasonHe = '';
    if (matchedPoly && Number.isFinite(combCutoffTs)) {
      if (combCutoffTs <= matchedPoly.polyCutoffTs) {
        taintStartTs = combCutoffTs;
        taintReasonHe = `אות עסקת קומבינציה (${firstCombYear}, חלון הקדמה 24 ח׳)`;
      } else {
        taintStartTs = matchedPoly.polyCutoffTs;
        taintReasonHe = matchedPoly.polyReasonHe;
      }
    } else if (matchedPoly) {
      taintStartTs = matchedPoly.polyCutoffTs;
      taintReasonHe = matchedPoly.polyReasonHe;
    } else if (Number.isFinite(combCutoffTs)) {
      taintStartTs = combCutoffTs;
      taintReasonHe = `עסקת קומבינציה בחלקה (${firstCombYear}, חלון הקדמה 24 ח׳)`;
    }

    const buildingMinYr = parcel?.buildingYearMin || null;
    const isAlreadyRenewed = Boolean(sig.isMixedEra || (buildingMinYr && buildingMinYr >= 2015));

    result.set(parcelKey, {
      parcelKey,
      insideGis: Boolean(matchedPoly),
      complexName: matchedPoly?.name || null,
      planName: matchedPoly?.planName || null,
      declarationDate: matchedPoly?.declarationDate || '',
      approvalDate: matchedPoly?.approvalDate || '',
      hasCombinationDeal: Boolean(sig.hasCombinationDeal),
      firstCombinationYear: firstCombYear,
      isMixedEra: isAlreadyRenewed,
      taintStartTs,
      taintReasonHe
    });
  }

  return result;
}

function summarizeWeightedCategory(entries, targetRooms, expectedRoomOffset, radiusLimitM, sigmaRadiusM, allowStatAreaExpansion, targetStatArea, refTs, includeTaintReason = false) {
  const weightedItems = [];
  const sampleRows = [];
  const targetRoomNum = Number(targetRooms) || 0;
  const expectedRooms = targetRoomNum > 0 ? (targetRoomNum + expectedRoomOffset) : 0;

  for (let i = 0; i < entries.length; i++) {
    const ent = entries[i];
    const deal = ent.deal;
    const parcel = ent.parcel;
    const distM = ent.distM;
    const sameStat = Boolean(targetStatArea && parcel?.statAreaCode && String(parcel.statAreaCode) === String(targetStatArea));
    const inRadius = distM <= radiusLimitM;
    const inStatExpansion = Boolean(allowStatAreaExpansion && sameStat && distM <= 750);
    if (!inRadius && !inStatExpansion) continue;

    const ageMonths = Number.isFinite(deal.dealTimestamp) ? (refTs - deal.dealTimestamp) / MONTH_MS : 12;
    const wDist = inRadius ? Math.exp(-0.5 * Math.pow(distM / Math.max(40, 0.55 * sigmaRadiusM), 2)) : 0.25;
    const wTime = Math.pow(0.5, Math.max(0, ageMonths) / 15);
    const wRooms = expectedRooms > 0 && deal.rooms > 0
      ? Math.exp(-Math.pow((deal.rooms - expectedRooms) / 1.25, 2))
      : 0.85;
    const weight = wDist * wTime * wRooms;
    if (!Number.isFinite(weight) || weight <= 0) continue;

    weightedItems.push({ value: deal.pricePerSqm, weight });
    sampleRows.push({
      dateIso: deal.dateIso || '',
      parcelKey: deal.parcelKey || '',
      address: (Array.isArray(deal.addresses) && deal.addresses[0]) || (parcel?.streets?.[0] || '') || deal.parcelKey,
      rooms: deal.rooms || null,
      areaSqm: deal.areaSqm || null,
      yearBuilt: deal.yearBuilt || parcel?.buildingYearMin || null,
      amount: Math.round(deal.amount || 0),
      ppsqm: Math.round(deal.pricePerSqm),
      distanceMeters: Math.round(distM),
      weight: Number(weight.toFixed(3)),
      ...(includeTaintReason && ent.taintReasonHe ? { taintReasonHe: ent.taintReasonHe } : {})
    });
  }

  sampleRows.sort((a, b) => b.weight - a.weight);
  const weights = weightedItems.map((x) => x.weight);
  const p50 = weightedQuantile(weightedItems, 0.5);
  return {
    count: weightedItems.length,
    nEff: Number(computeEffectiveN(weights).toFixed(2)),
    p25: weightedQuantile(weightedItems, 0.25),
    p50,
    p75: weightedQuantile(weightedItems, 0.75),
    samples: sampleRows
  };
}

/**
 * Computes an adaptive spatial-temporal weighted benchmark ring with PB hope-value separation.
 * @param {object} [params]
 */
export function computeAdaptiveRingBenchmark(params = {}) {
  const p = /** @type {any} */ (params || {});
  const targetLon = Number(p.targetLon);
  const targetLat = Number(p.targetLat);
  const targetParcelKey = trimStr(p.targetParcelKey);
  const targetRooms = Number(p.targetRooms) || 0;
  const targetStatArea = trimStr(p.targetStatArea) || null;
  const baseRadiusM = Math.max(100, Math.min(800, Math.round(Number(p.baseRadiusM ?? 300) || 300)));
  const expandedRadiusM = Math.min(650, Math.round(baseRadiusM * 1.8333));
  const parcelsByKey = p.parcelsByKey instanceof Map ? p.parcelsByKey : new Map();
  const cleanedDeals = Array.isArray(p.cleanedDeals) ? p.cleanedDeals : [];
  const taintIndex = p.taintIndex instanceof Map ? p.taintIndex : new Map();
  const refTs = Number.isFinite(Number(p.refTimestampMs)) ? Number(p.refTimestampMs) : Date.now();

  const pureOldPool = [];
  const pbTaintedPool = [];
  const newPool = [];

  if (!Number.isFinite(targetLon) || !Number.isFinite(targetLat)) {
    return {
      baseRadiusM,
      expandedRadiusM,
      radiusUsedOldMeters: baseRadiusM,
      radiusUsedNewMeters: baseRadiusM,
      expandedOld: false,
      expandedNew: false,
      pureOld: { count: 0, nEff: 0, p25: null, p50: null, p75: null, samples: [] },
      pbTainted: { count: 0, nEff: 0, p25: null, p50: null, p75: null, samples: [] },
      newComp: { count: 0, nEff: 0, p25: null, p50: null, p75: null, samples: [] }
    };
  }

  for (let i = 0; i < cleanedDeals.length; i++) {
    const deal = cleanedDeals[i];
    if (!deal || !deal.parcelKey || !deal.pricePerSqm || !Number.isFinite(deal.dealTimestamp)) continue;
    const ageMonths = (refTs - deal.dealTimestamp) / MONTH_MS;
    if (ageMonths < -1 || ageMonths > 42) continue;

    const parcel = parcelsByKey.get(deal.parcelKey) || null;
    let distM = NaN;
    if (targetParcelKey && deal.parcelKey === targetParcelKey) {
      distM = 0;
    } else if (parcel && Number.isFinite(parcel.lon) && Number.isFinite(parcel.lat)) {
      distM = haversineMeters(targetLon, targetLat, parcel.lon, parcel.lat);
    }
    if (!Number.isFinite(distM) || distM > 800) continue;

    const taint = taintIndex.get(deal.parcelKey) || null;
    if (deal.ageBucket === 'old') {
      if (taint?.isMixedEra) continue;
      if (taint?.taintStartTs && deal.dealTimestamp >= taint.taintStartTs) {
        pbTaintedPool.push({ deal, parcel, distM, taintReasonHe: taint.taintReasonHe || 'מתחם פינוי-בינוי' });
      } else {
        pureOldPool.push({ deal, parcel, distM });
      }
    } else if (deal.ageBucket === 'new_yad2' || deal.ageBucket === 'off_plan') {
      newPool.push({ deal, parcel, distM });
    }
  }

  let pureOldRes = summarizeWeightedCategory(pureOldPool, targetRooms, 0, baseRadiusM, baseRadiusM, false, targetStatArea, refTs);
  let radiusUsedOldMeters = baseRadiusM;
  let expandedOld = false;
  if (pureOldRes.nEff < 8 && expandedRadiusM > baseRadiusM) {
    const expanded = summarizeWeightedCategory(pureOldPool, targetRooms, 0, expandedRadiusM, baseRadiusM, true, targetStatArea, refTs);
    if (expanded.nEff > pureOldRes.nEff || expanded.count > pureOldRes.count) {
      pureOldRes = expanded;
      radiusUsedOldMeters = expandedRadiusM;
      expandedOld = true;
    }
  }

  let newRes = summarizeWeightedCategory(newPool, targetRooms, 0.75, baseRadiusM, baseRadiusM, false, targetStatArea, refTs);
  let radiusUsedNewMeters = baseRadiusM;
  let expandedNew = false;
  if (newRes.nEff < 5 && expandedRadiusM > baseRadiusM) {
    const expandedNewRes = summarizeWeightedCategory(newPool, targetRooms, 0.75, expandedRadiusM, baseRadiusM, true, targetStatArea, refTs);
    if (expandedNewRes.nEff > newRes.nEff || expandedNewRes.count > newRes.count) {
      newRes = expandedNewRes;
      radiusUsedNewMeters = expandedRadiusM;
      expandedNew = true;
    }
  }

  const pbTaintedRes = summarizeWeightedCategory(pbTaintedPool, targetRooms, 0, radiusUsedOldMeters, baseRadiusM, expandedOld, targetStatArea, refTs, true);

  return {
    baseRadiusM,
    expandedRadiusM,
    radiusUsedOldMeters,
    radiusUsedNewMeters,
    expandedOld,
    expandedNew,
    pureOld: pureOldRes,
    pbTainted: pbTaintedRes,
    newComp: newRes
  };
}

/**
 * Computes time-differenced historical Micro-Location multiplier (`lambda_loc`)
 * over pre-`T_taint` `pure_old` transactions on the exact parcel (weight 1.0)
 * and same street within 150m (weight 0.7), regularized with Empirical Bayes shrinkage (`k = 5`).
 *
 * @param {object} [params]
 */
export function estimateMicroLocationAlpha(params = {}) {
  const p = /** @type {any} */ (params || {});
  const targetLon = Number(p.targetLon);
  const targetLat = Number(p.targetLat);
  const targetParcelKey = trimStr(p.targetParcelKey);
  const cleanTargetStreet = cleanStreetName(p.targetStreet || '');
  const targetRooms = Number(p.targetRooms) || 0;
  const baselineRadiusM = Math.max(550, Number(p.baseRadiusM) || 300);
  const parcelsByKey = p.parcelsByKey instanceof Map ? p.parcelsByKey : new Map();
  const cleanedDeals = Array.isArray(p.cleanedDeals) ? p.cleanedDeals : [];
  const taintIndex = p.taintIndex instanceof Map ? p.taintIndex : new Map();
  const refTs = Number.isFinite(Number(p.refTimestampMs)) ? Number(p.refTimestampMs) : Date.now();
  const refYear = new Date(refTs).getUTCFullYear();
  const minHistYear = refYear - 16;

  if (!Number.isFinite(targetLon) || !Number.isFinite(targetLat) || !targetParcelKey) {
    return {
      lambdaRaw: 1,
      lambdaLoc: 1,
      lambdaNew: 1,
      microLocationPct: 0,
      nEff: 0,
      dealCount: 0,
      samples: []
    };
  }

  const baselineByYear = new Map();
  const candidateSubjectDeals = [];

  for (let i = 0; i < cleanedDeals.length; i++) {
    const deal = cleanedDeals[i];
    if (!deal || !deal.parcelKey || !deal.pricePerSqm || !Number.isFinite(deal.dealTimestamp)) continue;
    if (deal.ageBucket !== 'old') continue;
    const yr = deal.dealYear || new Date(deal.dealTimestamp).getUTCFullYear();
    if (yr < minHistYear || yr > refYear) continue;

    const taint = taintIndex.get(deal.parcelKey) || null;
    if (taint?.isMixedEra) continue;
    if (taint?.taintStartTs && deal.dealTimestamp >= taint.taintStartTs) continue;

    const parcel = parcelsByKey.get(deal.parcelKey) || null;
    let distM = NaN;
    if (deal.parcelKey === targetParcelKey) {
      distM = 0;
    } else if (parcel && Number.isFinite(parcel.lon) && Number.isFinite(parcel.lat)) {
      distM = haversineMeters(targetLon, targetLat, parcel.lon, parcel.lat);
    }
    if (!Number.isFinite(distM) || distM > baselineRadiusM) continue;

    if (deal.parcelKey !== targetParcelKey) {
      if (!baselineByYear.has(yr)) baselineByYear.set(yr, []);
      baselineByYear.get(yr).push({ deal, distM });
    }

    if (deal.parcelKey === targetParcelKey) {
      candidateSubjectDeals.push({ deal, parcel, distM, locWeight: 1.0, scopeHe: 'אותה חלקה' });
    } else if (cleanTargetStreet && distM <= 150) {
      const dealStreets = [
        ...(Array.isArray(deal.addresses) ? deal.addresses.map((a) => cleanStreetName(typeof a === 'string' ? a : (a?.street || ''))) : []),
        ...(Array.isArray(parcel?.streets) ? parcel.streets : [])
      ].filter(Boolean);
      const streetMatch = dealStreets.some((st) => st === cleanTargetStreet || st.startsWith(cleanTargetStreet + ' '));
      if (streetMatch) {
        candidateSubjectDeals.push({ deal, parcel, distM, locWeight: 0.7, scopeHe: 'אותו רחוב (≤150 מ׳)' });
      }
    }
  }

  function resolveYearBaseline(year) {
    const exact = baselineByYear.get(year) || [];
    let pool = exact;
    if (exact.length < 3) {
      pool = [
        ...(baselineByYear.get(year - 1) || []),
        ...exact,
        ...(baselineByYear.get(year + 1) || [])
      ];
    }
    if (pool.length < 2) return null;
    const weighted = pool.map((x) => ({
      value: x.deal.pricePerSqm,
      weight: Math.exp(-0.5 * Math.pow(x.distM / (0.65 * baselineRadiusM), 2))
    }));
    return weightedQuantile(weighted, 0.5);
  }

  const ratioItems = [];
  const samples = [];

  for (let i = 0; i < candidateSubjectDeals.length; i++) {
    const item = candidateSubjectDeals[i];
    const d = item.deal;
    const yr = d.dealYear || new Date(d.dealTimestamp).getUTCFullYear();
    const basePpsqm = resolveYearBaseline(yr);
    if (!basePpsqm || basePpsqm <= 0) continue;

    const rawRatio = d.pricePerSqm / basePpsqm;
    const clampedRatio = Math.max(0.55, Math.min(1.65, rawRatio));
    const ageYears = Math.max(0, refYear - yr);
    const wTime = Math.pow(0.5, ageYears / 8);
    const wRooms = targetRooms > 0 && d.rooms > 0
      ? Math.exp(-Math.pow((d.rooms - targetRooms) / 1.25, 2))
      : 0.85;
    const weight = item.locWeight * wTime * wRooms;
    if (!Number.isFinite(weight) || weight <= 0) continue;

    ratioItems.push({ value: clampedRatio, weight });
    samples.push({
      dateIso: d.dateIso || '',
      year: yr,
      parcelKey: d.parcelKey,
      address: (Array.isArray(d.addresses) && d.addresses[0]) || item.parcel?.streets?.[0] || d.parcelKey,
      scopeHe: item.scopeHe,
      distanceMeters: Math.round(item.distM),
      rooms: d.rooms || null,
      areaSqm: d.areaSqm || null,
      ppsqm: Math.round(d.pricePerSqm),
      baselineYearPpsqm: Math.round(basePpsqm),
      ratio: Number(clampedRatio.toFixed(3)),
      weight: Number(weight.toFixed(3))
    });
  }

  samples.sort((a, b) => b.weight - a.weight);
  const weights = ratioItems.map((x) => x.weight);
  const nEff = computeEffectiveN(weights);
  const lambdaRaw = nEff > 0 ? weightedQuantile(ratioItems, 0.5) : 1.0;
  const shrunk = nEff > 0 ? ((nEff * lambdaRaw + 5 * 1.0) / (nEff + 5)) : 1.0;
  const lambdaLoc = Math.max(0.80, Math.min(1.20, shrunk));
  const lambdaNew = 1 + 0.65 * (lambdaLoc - 1);

  return {
    lambdaRaw: Number((lambdaRaw ?? 1).toFixed(4)),
    lambdaLoc: Number(lambdaLoc.toFixed(4)),
    lambdaNew: Number(lambdaNew.toFixed(4)),
    microLocationPct: Number(((lambdaLoc - 1) * 100).toFixed(1)),
    nEff: Number(nEff.toFixed(2)),
    dealCount: samples.length,
    samples
  };
}

/**
 * Computes full spatial + de-contaminated + historical micro-location valuation
 * summary for a verified parcel across all preset radii (`150m`, `300m`, `500m`).
 *
 * @param {object} [params]
 */
export function computeListingSpatialValuation(params = {}) {
  const p = /** @type {any} */ (params || {});
  const targetLon = Number(p.targetLon);
  const targetLat = Number(p.targetLat);
  const targetParcelKey = trimStr(p.targetParcelKey);
  const parcelsByKey = p.parcelsByKey instanceof Map ? p.parcelsByKey : new Map();
  const cleanedDeals = Array.isArray(p.cleanedDeals) ? p.cleanedDeals : [];
  const taintIndex = p.taintIndex instanceof Map ? p.taintIndex : new Map();
  const refTimestampMs = Number.isFinite(Number(p.refTimestampMs)) ? Number(p.refTimestampMs) : Date.now();

  if (!Number.isFinite(targetLon) || !Number.isFinite(targetLat)) {
    return { status: 'missing_coordinates', ringsByRadius: {}, microLocation: null };
  }

  const targetParcel = parcelsByKey.get(targetParcelKey) || null;
  const targetStatArea = trimStr(p.targetStatArea || targetParcel?.statAreaCode) || null;
  const gushSet = new Set();
  const targetGush = trimStr(p.gush || targetParcel?.gush || targetParcelKey.split('/')[0]);
  if (targetGush) gushSet.add(targetGush);

  let parcelsIn600m = 0;
  for (const parcel of parcelsByKey.values()) {
    if (!parcel || !Number.isFinite(parcel.lon) || !Number.isFinite(parcel.lat)) continue;
    const dM = haversineMeters(targetLon, targetLat, parcel.lon, parcel.lat);
    if (dM <= 650) {
      parcelsIn600m++;
      if (parcel.gush) gushSet.add(String(parcel.gush));
    }
  }

  const microLocation = estimateMicroLocationAlpha({
    targetLon,
    targetLat,
    targetParcelKey,
    targetStreet: p.targetStreet || targetParcel?.streets?.[0] || '',
    targetRooms: p.targetRooms,
    baseRadiusM: 550,
    parcelsByKey,
    cleanedDeals,
    taintIndex,
    refTimestampMs
  });

  const radiiList = Array.from(new Set([
    ...SPATIAL_RADIUS_PRESETS,
    ...(Number(p.baseRadiusM) > 0 ? [Math.round(Number(p.baseRadiusM))] : [])
  ])).sort((a, b) => a - b);

  /** @type {Record<string, any>} */
  const ringsByRadius = {};
  for (let i = 0; i < radiiList.length; i++) {
    const r = radiiList[i];
    const ring = computeAdaptiveRingBenchmark({
      targetLon,
      targetLat,
      targetParcelKey,
      targetRooms: p.targetRooms,
      targetStatArea,
      baseRadiusM: r,
      parcelsByKey,
      cleanedDeals,
      taintIndex,
      refTimestampMs
    });
    const pureOldP50 = ring.pureOld.p50 ? Math.round(ring.pureOld.p50) : null;
    const newP50 = ring.newComp.p50 ? Math.round(ring.newComp.p50) : null;
    ringsByRadius[String(r)] = {
      baseRadiusM: r,
      radiusUsedOldMeters: ring.radiusUsedOldMeters,
      radiusUsedNewMeters: ring.radiusUsedNewMeters,
      expandedOld: ring.expandedOld,
      expandedNew: ring.expandedNew,
      pureOldCount: ring.pureOld.count,
      pureOldNeff: ring.pureOld.nEff,
      pureOldP25: ring.pureOld.p25 ? Math.round(ring.pureOld.p25) : null,
      pureOldP50,
      pureOldP75: ring.pureOld.p75 ? Math.round(ring.pureOld.p75) : null,
      pbTaintedCount: ring.pbTainted.count,
      pbTaintedP50: ring.pbTainted.p50 ? Math.round(ring.pbTainted.p50) : null,
      newCount: ring.newComp.count,
      newNeff: ring.newComp.nEff,
      newP50,
      pureOldSamples: ring.pureOld.samples.slice(0, 6),
      pbTaintedSamples: ring.pbTainted.samples.slice(0, 4),
      newSamples: ring.newComp.samples.slice(0, 5)
    };
  }

  return {
    status: 'ok',
    refTimestampMs,
    defaultRadiusMeters: 300,
    parcelKey: targetParcelKey,
    gush: targetGush,
    helka: trimStr(p.helka || targetParcel?.helka || targetParcelKey.split('/')[1]),
    statAreaCode: targetStatArea,
    gushesQueried: Array.isArray(p.gushesQueried) && p.gushesQueried.length > 0
      ? p.gushesQueried
      : Array.from(gushSet).sort((a, b) => Number(a) - Number(b)),
    parcelsInRadiusCount: parcelsIn600m,
    microLocation: {
      ...microLocation,
      samples: microLocation.samples.slice(0, 6)
    },
    ringsByRadius
  };
}

/**
 * Resolves the spatial + micro-adjusted benchmark numbers for a specific `radiusMeters`.
 * @param {any} spatial
 * @param {number} [radiusMeters]
 */
export function resolveSpatialBenchmarkForRadius(spatial, radiusMeters = 300) {
  if (!spatial || spatial.status !== 'ok' || !spatial.ringsByRadius) {
    return { ok: false };
  }
  const keys = Object.keys(spatial.ringsByRadius);
  if (keys.length === 0) return { ok: false };

  const targetR = Number(radiusMeters) || 300;
  let chosenKey = keys[0];
  let bestDiff = Infinity;
  for (let i = 0; i < keys.length; i++) {
    const diff = Math.abs(Number(keys[i]) - targetR);
    if (diff < bestDiff) {
      bestDiff = diff;
      chosenKey = keys[i];
    }
  }

  const ring = spatial.ringsByRadius[chosenKey];
  const micro = spatial.microLocation || { lambdaRaw: 1, lambdaLoc: 1, lambdaNew: 1, microLocationPct: 0, nEff: 0, dealCount: 0, samples: [] };
  const lambdaLoc = Number.isFinite(Number(micro.lambdaLoc)) ? Number(micro.lambdaLoc) : 1;
  const lambdaNew = Number.isFinite(Number(micro.lambdaNew)) ? Number(micro.lambdaNew) : 1;
  const pureOldRingPpsqm = ring.pureOldP50 || null;
  const pureOldLocPpsqm = pureOldRingPpsqm ? Math.round(pureOldRingPpsqm * lambdaLoc) : null;
  const newRingPpsqm = ring.newP50 || null;
  const newLocPpsqm = newRingPpsqm ? Math.round(newRingPpsqm * lambdaNew) : null;

  return {
    ok: true,
    baseRadiusM: ring.baseRadiusM,
    radiusUsedMeters: ring.radiusUsedOldMeters || ring.baseRadiusM,
    radiusUsedNewMeters: ring.radiusUsedNewMeters || ring.baseRadiusM,
    expandedRing: Boolean(ring.expandedOld),
    expandedNew: Boolean(ring.expandedNew),
    pureOldRingPpsqm,
    pureOldLocPpsqm,
    pureOldCount: ring.pureOldCount || 0,
    pureOldNeff: ring.pureOldNeff || 0,
    pbTaintedOldPpsqm: ring.pbTaintedP50 || null,
    pbTaintedCount: ring.pbTaintedCount || 0,
    newRingPpsqm,
    newLocPpsqm,
    newCount: ring.newCount || 0,
    newNeff: ring.newNeff || 0,
    lambdaRaw: micro.lambdaRaw ?? 1,
    lambdaLoc,
    lambdaNew,
    microLocationPct: micro.microLocationPct ?? 0,
    microDealCount: micro.dealCount || 0,
    microNeff: micro.nEff || 0,
    pureOldSamples: ring.pureOldSamples || [],
    pbTaintedSamples: ring.pbTaintedSamples || [],
    newSamples: ring.newSamples || [],
    historicalSamples: micro.samples || []
  };
}

/**
 * Builds curated, annotated manual verification links explaining each external/internal source.
 * @param {any} item
 * @param {any} opts
 */
export function buildVerificationLinks(item, opts = {}) {
  const g = item?.gov || {};
  const spatial = g.spatial || null;
  const radiusM = Number(opts.radiusMeters || item?.score?.compRadiusMeters || 300);
  const mode = opts.mode || item?.score?.valuationMode || 'spatial';
  const gush = trimStr(g.gush || spatial?.gush);
  const helka = trimStr(g.helka || spatial?.helka);
  const lat = Number(g.lat);
  const lon = Number(g.lon);
  const links = [];

  if (item?.url) {
    links.push({
      id: 'yad2-ad',
      category: 'listing',
      categoryLabelHe: 'מקור המודעה',
      titleHe: 'מודעת המקור ביד2',
      url: item.url,
      isInternal: false,
      explanationHe: 'אימות המחיר המבוקש, השטח המוצהר, הקומה וניסוח תיאור המוכר (לזיהוי התחייבויות פ"ב או דגלים אדומים).'
    });
  }

  if (gush && helka) {
    links.push({
      id: 'tab2-inspector',
      category: 'inspector',
      categoryLabelHe: 'בתוך האפליקציה',
      titleHe: `מפקח החלקות בטאב 2 (גוש ${gush} / חלקה ${helka})`,
      url: `/market/inspector?gush=${encodeURIComponent(gush)}&helka=${encodeURIComponent(helka)}`,
      isInternal: true,
      explanationHe: 'פתיחת טאב 2 עם היסטוריית העסקאות בחלקה, שנת הבנייה, איתור עסקאות קומבינציה והצלבת התחדשות עירונית.'
    });

    links.push({
      id: 'over-parcel-deals',
      category: 'tax',
      categoryLabelHe: 'רשות המסים (API)',
      titleHe: `כל העסקאות הרשמיות בחלקה ${gush}/${helka} (over.org.il JSON)`,
      url: `https://www.over.org.il/api/nadlan/parcel/${encodeURIComponent(gush)}/${encodeURIComponent(helka)}/deals?limit=150`,
      isInternal: false,
      explanationHe: 'נתוני המקור הגולמיים מרשות המסים לבניין הספציפי — מאפשר לבדוק ידנית שטח רשום לדירת N חדרים ואת עסקאות העבר לחישוב lambda_loc.'
    });

    const parcelSql = `SELECT deal_date, deal_amount, asset_area, room_num, year_built, deal_nature, gush, chelka FROM "public"."append_taxes_nadlan_full_f41fb496_fd06f5ae" WHERE gush = ${Number(gush) || gush} AND chelka = ${Number(helka) || helka} ORDER BY deal_date DESC LIMIT 200`;
    links.push({
      id: 'over-sql-parcel',
      category: 'sql',
      categoryLabelHe: 'קונסולת SQL',
      titleHe: `שאילתת SQL ישירה בחלקה ${gush}/${helka} באתר over.org.il`,
      url: buildOverSqlExplorerUrl(parcelSql),
      isInternal: false,
      explanationHe: 'פותח את ממשק הטבלאות של over.org.il עם שאילתה מוכנה על חלקה זו להשוואה ידנית מול שורת העסקאות הממשלתית.'
    });
  }

  if (Number.isFinite(lat) && Number.isFinite(lon)) {
    const queryR = Math.min(650, Number(item?.score?.radiusUsedMeters) || radiusM);
    links.push({
      id: 'over-point-ring',
      category: 'spatial',
      categoryLabelHe: 'מפת שכנים במטרים',
      titleHe: `רשימת כל החלקות ברדיוס ${queryR} מ׳ סביב הנכס (nadlan/point)`,
      url: `https://www.over.org.il/api/nadlan/point?lat=${lat.toFixed(6)}&lon=${lon.toFixed(6)}&radius_m=${queryR}&limit=200&deals=true&stat_area=true`,
      isInternal: false,
      explanationHe: 'מחזיר את כל החלקות הסמוכות ממוינות לפי מרחק במטרים (distance_m), שנת בנייה (building_year_min) ואזור סטטיסטי למ"ס.'
    });
  }

  const gushes = Array.isArray(spatial?.gushesQueried) ? spatial.gushesQueried.slice(0, 3) : [];
  if (mode === 'spatial' && gushes.length > 0) {
    for (let i = 0; i < gushes.length; i++) {
      const gCode = gushes[i];
      links.push({
        id: `over-gush-deals-${gCode}`,
        category: 'comps',
        categoryLabelHe: 'עסקאות השוואה בסביבה',
        titleHe: `עסקאות רשות המסים בגוש ${gCode} (מיון מהחדשה לישנה)`,
        url: `https://www.over.org.il/api/deals/search?gush=${encodeURIComponent(gCode)}&sort=date_desc&limit=200`,
        isInternal: false,
        explanationHe: `שליפת העסקאות בגוש ${gCode} המקיף את הרדיוס — הבסיס הישיר שממנו נוקו עסקאות הפ"ב וחושבו חציוני השווי הנקיים.`
      });
    }
  } else if (item?.city && (g.neighborhoodMatchedName || item?.neighbourhood)) {
    const nb = g.neighborhoodMatchedName || item.neighbourhood;
    const yearFrom = (new Date().getFullYear() - 2) + '-01-01';
    links.push({
      id: 'over-nb-deals',
      category: 'comps',
      categoryLabelHe: 'בסיס שכונה נאיבי',
      titleHe: `עסקאות השוואה בשכונת "${nb}" (${item.city})`,
      url: `https://www.over.org.il/api/deals/search?settlement=${encodeURIComponent(item.city)}&neighbourhood=${encodeURIComponent(nb)}&date_from=${yearFrom}&sort=date_desc&limit=200`,
      isInternal: false,
      explanationHe: 'מקור הנתונים של מצב "שכונתי נאיבי" (ללא סינון גבולות רחוב וללא ניקוי פ"ב) כפי שנשלף מ-over.org.il.'
    });
  }

  if (g.govMapUrl) {
    links.push({
      id: 'govmap',
      category: 'gis',
      categoryLabelHe: 'מיפוי ממלכתי',
      titleHe: 'מפת GovMap — בדיקת גבולות, כבישים ומתחמי התחדשות',
      url: g.govMapUrl,
      isInternal: false,
      explanationHe: 'בדיקה ויזואלית על מפת ישראל הממשלתית: קרבה לצירים ראשיים או מוקדי רעש, ואימות גבול פוליגון ההתחדשות.'
    });
  }

  if (g.gisComplex?.mavatUrl) {
    links.push({
      id: 'mavat',
      category: 'gis',
      categoryLabelHe: 'מנהל התכנון',
      titleHe: `תיק התוכנית במבא"ת (${g.gisComplex.planName || g.gisComplex.name || 'מתחם פ"ב'})`,
      url: g.gisComplex.mavatUrl,
      isInternal: false,
      explanationHe: 'אימות מסמכי התב"ע הרשמיים, תאריכי אישור והפקדה, מטרז׳ תמורה ממוצע לדיירים ומצב רישוי.'
    });
  }

  return links;
}

/**
 * Generates a full transparent step-by-step audit report for a scored listing
 * in either `spatial` or `naive` mode, including side-by-side comparison and links.
 *
 * @param {any} item
 * @param {any} [config]
 */
export function buildListingExplanation(item, config = {}) {
  const s = item?.score || {};
  const g = item?.gov || {};
  const mode = s.valuationMode === 'naive' ? 'naive' : 'spatial';
  const requestedMode = s.requestedValuationMode || config.valuationMode || mode;
  const radiusM = Number(s.compRadiusMeters || config.compRadiusMeters || 300);
  const spatial = g.spatial || null;
  const spResolved = spatial?.status === 'ok' ? resolveSpatialBenchmarkForRadius(spatial, radiusM) : null;

  const extraSqm = Number(s.usedExtraSqm || config.extraInteriorSqm || 12);
  const effectiveSqm = Number(s.effectiveSqm || item?.sqm || 0);
  const price = Number(item?.price || 0);
  const askingPpsqm = Number(item?.askingPpsqm || (price && item?.sqm ? price / item.sqm : 0));

  const naiveOldPpsqm = g.neighborhoodOldPpsqm || g.parcelMedianPpsqm || 0;
  const naiveNewPpsqm = g.neighborhoodNewPpsqm || Number(config.neighborhoodNewPpsqm) || 0;
  const naiveNewVal = naiveNewPpsqm > 0 && effectiveSqm > 0 ? Math.round((effectiveSqm + extraSqm) * naiveNewPpsqm) : null;
  const naiveUpliftPct = naiveNewVal && price > 0 ? ((naiveNewVal - price) / price) * 100 : null;

  const spOldPpsqm = spResolved?.ok ? (spResolved.pureOldLocPpsqm || naiveOldPpsqm) : null;
  const spNewPpsqm = spResolved?.ok ? (spResolved.newLocPpsqm || (naiveNewPpsqm ? Math.round(naiveNewPpsqm * (spResolved.lambdaNew || 1)) : 0)) : null;
  const spPureOldFloor = spOldPpsqm && effectiveSqm > 0 ? Math.round(spOldPpsqm * effectiveSqm) : null;
  const spNewVal = spNewPpsqm && effectiveSqm > 0 ? Math.round((effectiveSqm + extraSqm) * spNewPpsqm) : null;
  const spHopeSharePct = (spPureOldFloor && spNewVal && spNewVal > spPureOldFloor * 1.03 && price > 0)
    ? ((price - spPureOldFloor) / (spNewVal - spPureOldFloor)) * 100
    : null;

  const steps = [];
  let stepNum = 1;

  // Step 1: Cadastral & Effective Area
  const sqmNote = item?.isSqmInflated
    ? `שטח המודעה (${item.sqm} מ"ר) נופח ביחס לחציון חלקה (${Math.round(g.parcelSameRoomMedianSqm || 0)} מ"ר) ולכן נחתך שמרנית ל-${effectiveSqm} מ"ר.`
    : `נעשה שימוש בשטח הדירה (${effectiveSqm} מ"ר)${g.parcelSameRoomMedianSqm ? ` תוך בדיקת סבירות מול חציון רשות המסים בחלקה (${Math.round(g.parcelSameRoomMedianSqm)} מ"ר)` : ''}.`;

  steps.push({
    stepNum: stepNum++,
    titleHe: 'אימות זהות החלקה, שנת הבנייה והשטח האפקטיבי',
    formulaLtr: `Asking_PPSQM = Price / Declared_Sqm ; Effective_Sqm = min_guard(Declared_Sqm, Parcel_Median_Sqm)`,
    substitutionLtr: `${fmtILS(price)} / ${item?.sqm || 0} sqm = ${fmtILS(askingPpsqm)}/sqm | Parcel=${g.parcelKey || 'N/A'} | YearMin=${g.buildingYearMin || '?'}`,
    resultHe: `שטח אפקטיבי לחישוב: ${effectiveSqm} מ"ר · ${g.parcelKey ? `גוש/חלקה ${g.parcelKey}` : 'כתובת טרם אומתה'}`,
    detailsHe: sqmNote
  });

  if (mode === 'spatial' && spResolved?.ok) {
    // Step 2: Adaptive Spatial Ring & Hope-Value De-Contamination
    const ringDiffNote = spResolved.pbTaintedCount > 0 && spResolved.pbTaintedOldPpsqm
      ? `נוקו ${spResolved.pbTaintedCount} עסקאות ישנות בתוך מתחמי פ"ב (שנסחרו סביב ${fmtILS(spResolved.pbTaintedOldPpsqm)}/מ"ר) לעומת ${fmtILS(spResolved.pureOldRingPpsqm)}/מ"ר בסביבה הנקייה.`
      : `לא נמצאו עסקאות ישנות מזוהמות פ"ב ברדיוס הנמדד.`;

    const expandNote = spResolved.expandedRing
      ? `גודל המדגם האפקטיבי (N_eff) בטבעת ${spResolved.baseRadiusM} מ׳ היה קטן מ-8, ולכן הטבעת הורחבה אוטומטית ל-${spResolved.radiusUsedMeters} מ׳ (+ אזור סטטיסטי זהה).`
      : `דגימה חזקה בתוך רדיוס הבסיס ${spResolved.baseRadiusM} מ׳ (N_eff=${spResolved.pureOldNeff}, ${spResolved.pureOldCount} עסקאות נקיות).`;

    steps.push({
      stepNum: stepNum++,
      titleHe: `טבעת מרחק אדפטיבית (${spResolved.radiusUsedMeters} מ׳) וניקוי רעשי פ״ב (PureOld)`,
      formulaLtr: `w_i = exp(-0.5*(d_i / (0.55*R))^2) * 0.5^(age_mo/15) * w_rooms ; PureOld = weightedMedian(old & pre-T_taint)`,
      substitutionLtr: `PureOld_Ring=${fmtILS(spResolved.pureOldRingPpsqm)}/sqm (N=${spResolved.pureOldCount}, N_eff=${spResolved.pureOldNeff}) | Excluded_PB=${spResolved.pbTaintedCount} (@${fmtILS(spResolved.pbTaintedOldPpsqm)}/sqm) | New_Ring=${fmtILS(spResolved.newRingPpsqm)}/sqm`,
      resultHe: `בסיס ישן נקי בטבעת: ${fmtILS(spResolved.pureOldRingPpsqm)}/מ"ר · בסיס חדש בטבעת: ${spResolved.newRingPpsqm ? fmtILS(spResolved.newRingPpsqm) + '/מ"ר' : 'גיבוי שכונה'}`,
      detailsHe: `${expandNote} ${ringDiffNote}`
    });

    // Step 3: Historical Micro-Location Multiplier lambda_loc
    const histDesc = spResolved.microDealCount > 0
      ? `נמצאו ${spResolved.microDealCount} עסקאות עבר נקיות (מלפני T_taint) בחלקה/ברחוב עד 150 מ׳ (N_eff=${spResolved.microNeff}). היחס הגולמי (${spResolved.lambdaRaw}) כווץ בייסיאנית מול קבוע k=5 ל-${spResolved.lambdaLoc} (${fmtPct(spResolved.microLocationPct)}).`
      : `אין מספיק עסקאות עבר טהורות בחלקה/ברחוב הספציפי (N=0), ולכן Empirical Bayes משאיר מקדם ניטרלי lambda_loc = 1.00 (0.0%).`;

    steps.push({
      stepNum: stepNum++,
      titleHe: 'מקדם מיקרו-מיקום היסטורי (lambda_loc עם כיווץ בייסיאני)',
      formulaLtr: `lambda_raw = weightedMed(PPSQM_clean_t / PPSQM_ring_t) ; lambda_loc = clamp((N_eff*lambda_raw + 5*1.0)/(N_eff+5), 0.80, 1.20) ; lambda_new = 1 + 0.65*(lambda_loc - 1)`,
      substitutionLtr: `N_eff=${spResolved.microNeff}, raw=${spResolved.lambdaRaw} -> lambda_loc=${spResolved.lambdaLoc} (${fmtPct(spResolved.microLocationPct)}) | lambda_new=${spResolved.lambdaNew}`,
      resultHe: `התאמת מיקום לשווי ישן: ${fmtPct(spResolved.microLocationPct)} -> ${fmtILS(spResolved.pureOldLocPpsqm)}/מ"ר`,
      detailsHe: histDesc
    });

    // Step 4: Pure Floor, Post-Renewal Exit & Implied Hope Share %
    const hopeDesc = s.impliedHopeSharePct !== null && s.impliedHopeSharePct !== undefined
      ? (s.impliedHopeSharePct <= 20
        ? `המוכר דורש רק ${s.impliedHopeSharePct.toFixed(1)}% מפער ההתחדשות — אופציית הפינוי-בינוי ניתנת כמעט בחינם.`
        : (s.impliedHopeSharePct > 55
          ? `אזהרה: המוכר כבר גילם ${s.impliedHopeSharePct.toFixed(1)}% מהשבחת הפ"ב במחיר המבוקש (>55%).`
          : `תמחור ביניים: ${s.impliedHopeSharePct.toFixed(1)}% מהשבחת הפ"ב מגולמים במחיר המבוקש.`))
      : 'אין תחולת חישוב גילום פ"ב (נכס ללא אופציית פ"ב או חסר נתון).';

    steps.push({
      stepNum: stepNum++,
      titleHe: 'שווי רצפה נקי, תקן 21 ואחוז פ״ב המגולם במחיר (Implied Hope Share %)',
      formulaLtr: `Floor = Effective_Sqm * PureOld_Loc ; ExpectedNew = (Effective_Sqm + ExtraSqm) * New_Loc ; HopeShare% = 100 * (Price - Floor) / (ExpectedNew - Floor)`,
      substitutionLtr: `Floor=${fmtILS(s.pureOldFloorValue)} (${effectiveSqm}*${fmtILS(s.usedOldPpsqm)}) | Exit=${fmtILS(s.expectedNewValue)} ((${effectiveSqm}+${extraSqm})*${fmtILS(s.usedNewPpsqm)}) | HopeShare=${s.impliedHopeSharePct !== null && s.impliedHopeSharePct !== undefined ? s.impliedHopeSharePct.toFixed(1) + '%' : 'N/A'}`,
      resultHe: `רצפה נקייה: ${fmtILS(s.pureOldFloorValue)} · יציאה צפויה: ${fmtILS(s.expectedNewValue)} (${fmtPct(s.impliedPbUpliftPct)})`,
      detailsHe: hopeDesc
    });
  } else {
    // Naive Steps 2 & 3
    steps.push({
      stepNum: stepNum++,
      titleHe: 'מדד שכונתי נאיבי (ללא סינון רדיוס או ניקוי פ״ב)',
      formulaLtr: `Neighborhood_Old = median(old in neighbourhood, 2y) ; Neighborhood_New = median(new_all in neighbourhood, 2y)`,
      substitutionLtr: `Matched="${g.neighborhoodMatchedName || item?.neighbourhood || 'Fallback'}" | Old=${fmtILS(s.usedOldPpsqm || naiveOldPpsqm)}/sqm | New=${fmtILS(s.usedNewPpsqm || naiveNewPpsqm)}/sqm | AskingVsComps=${fmtPct(s.askingVsCompsPct ?? g.askingVsCompsPct)}`,
      resultHe: `חציון שכונתי ישן: ${fmtILS(s.usedOldPpsqm || naiveOldPpsqm)}/מ"ר · חדש: ${fmtILS(s.usedNewPpsqm || naiveNewPpsqm)}/מ"ר`,
      detailsHe: requestedMode === 'spatial'
        ? 'הנכס טרם עבר העשרה מרחבית (נדרש "אמת מול רשות המסים ו-GIS"), ולכן מוצג בינתיים חישוב הגיבוי הנאיבי.'
        : 'מצב נאיבי משתמש ישירות בחציוני השכונה הגולמיים מ-over.org.il (שנתיים אחרונות) ללא התאמת רדיוס מיקרו-רחוב וללא הדחת עסקאות מתוך מתחמי פ"ב.'
    });

    steps.push({
      stepNum: stepNum++,
      titleHe: 'אומדן קפיצת פ״ב לפי תקן 21 (מצב שכונתי)',
      formulaLtr: `ExpectedNew = (Effective_Sqm + ExtraSqm) * UsedNewPpsqm ; Uplift% = 100 * (ExpectedNew - Price) / Price`,
      substitutionLtr: `(${effectiveSqm} + ${extraSqm}) * ${fmtILS(s.usedNewPpsqm)} = ${fmtILS(s.expectedNewValue)} | Uplift=${fmtPct(s.impliedPbUpliftPct)}`,
      resultHe: `שווי יציאה חזוי: ${fmtILS(s.expectedNewValue)} (${fmtPct(s.impliedPbUpliftPct)})`,
      detailsHe: `תוספת תמורה: +${extraSqm} מ"ר. אופק המתנה לפי סטטוס GIS (${g.gisStatus || 'unknown'}): ${s.noPb ? 'ללא פ"ב' : `${s.inferredPbYear || '—'} שנים`}.`
    });
  }

  // Final Step: 0% Leveraged IRR vs Stock Market
  steps.push({
    stepNum: stepNum++,
    titleHe: 'תשואה שנתית ממונפת (IRR) ב-0% עליית מחירים מול שוק ההון + Downside',
    formulaLtr: `PB_IRR vs Stock_IRR @ horizon=${s.evalYear || '—'}y (25% Equity) ; Grade A if Spread>=2% & GIS-backed & HopeShare<=55%`,
    substitutionLtr: `PB_IRR=${s.pbIrrPct !== null && s.pbIrrPct !== undefined ? s.pbIrrPct.toFixed(2) + '%' : 'N/A'} | Stock_IRR=${s.stockIrrPct !== null && s.stockIrrPct !== undefined ? s.stockIrrPct.toFixed(2) + '%' : 'N/A'} | NoPB_IRR=${s.noPbIrrPct !== null && s.noPbIrrPct !== undefined ? s.noPbIrrPct.toFixed(2) + '%' : 'N/A'} | Grade=${s.dealGrade || '—'}`,
    resultHe: s.pbIrrPct !== null && s.pbIrrPct !== undefined
      ? `IRR פ"ב: ${s.pbIrrPct.toFixed(1)}% מול מניות ${s.stockIrrPct.toFixed(1)}% · ללא פ"ב: ${s.noPbIrrPct !== null ? s.noPbIrrPct.toFixed(1) + '%' : '—'} · ציון ${s.dealGrade}`
      : `סטטוס: ${item?.disqualifyReason || 'ממתין לחישוב סימולציה'}`,
    detailsHe: mode === 'spatial'
      ? 'תרחיש No-PB עוגן את שווי היציאה לרצפת השימוש הנקייה מפ"ב (PureOld * lambda_loc) במקרה שהפרויקט לא יוצא לפועל.'
      : 'במצב נאיבי תרחיש No-PB נבחן ב-0% עליית ערך על מחיר הרכישה המקורי.'
  });

  return {
    canonicalId: item?.canonicalId || '',
    address: item?.displayAddress || item?.street || item?.canonicalId || 'כתובת לא צוינה',
    city: item?.city || '',
    neighbourhood: item?.neighbourhood || '',
    parcelKey: g.parcelKey || '',
    mode,
    requestedMode,
    spatialAvailable: Boolean(spResolved?.ok),
    radiusMeters: radiusM,
    radiusUsedMeters: s.radiusUsedMeters || spResolved?.radiusUsedMeters || radiusM,
    price,
    sqm: item?.sqm || 0,
    effectiveSqm,
    rooms: item?.rooms || null,
    summaryMetrics: {
      dealGrade: s.dealGrade || '—',
      pbIrrPct: s.pbIrrPct ?? null,
      stockIrrPct: s.stockIrrPct ?? null,
      irrSpreadPct: s.irrSpreadPct ?? null,
      noPbIrrPct: s.noPbIrrPct ?? null,
      pureOldFloorValue: s.pureOldFloorValue ?? spPureOldFloor,
      expectedNewValue: s.expectedNewValue ?? null,
      impliedHopeSharePct: s.impliedHopeSharePct ?? spHopeSharePct,
      microLocationPct: s.microLocationPct ?? spResolved?.microLocationPct ?? null,
      lambdaLoc: s.lambdaLoc ?? spResolved?.lambdaLoc ?? null,
      pbTaintedExcludedCount: s.pbTaintedExcludedCount ?? spResolved?.pbTaintedCount ?? 0,
      usedOldPpsqm: s.usedOldPpsqm || 0,
      usedNewPpsqm: s.usedNewPpsqm || 0
    },
    comparison: {
      naive: {
        oldPpsqm: naiveOldPpsqm || null,
        newPpsqm: naiveNewPpsqm || null,
        expectedNewValue: naiveNewVal,
        impliedPbUpliftPct: naiveUpliftPct
      },
      spatial: spResolved?.ok ? {
        oldPpsqm: spOldPpsqm,
        newPpsqm: spNewPpsqm,
        pureOldFloorValue: spPureOldFloor,
        expectedNewValue: spNewVal,
        impliedHopeSharePct: spHopeSharePct,
        lambdaLoc: spResolved.lambdaLoc,
        microLocationPct: spResolved.microLocationPct,
        pbTaintedCount: spResolved.pbTaintedCount,
        pbTaintedOldPpsqm: spResolved.pbTaintedOldPpsqm,
        radiusUsedMeters: spResolved.radiusUsedMeters
      } : null
    },
    steps,
    samples: {
      pureOld: spResolved?.pureOldSamples || [],
      pbTainted: spResolved?.pbTaintedSamples || [],
      newComp: spResolved?.newSamples || [],
      historical: spResolved?.historicalSamples || []
    },
    verificationLinks: buildVerificationLinks(item, { mode, radiusMeters: radiusM })
  };
}

/**
 * Renders a self-contained RTL Hebrew dark-mode standalone HTML audit document
 * (`GET /api/listings/:id/explain`) with zero emojis and zero inline event handlers.
 *
 * @param {any} explanation
 * @returns {string}
 */
export function renderStandaloneExplainHtml(explanation) {
  const ex = explanation || {};
  const m = ex.summaryMetrics || {};
  const cmp = ex.comparison || {};
  const isSpatial = ex.mode === 'spatial';

  const modeSwitchBase = `/api/listings/${encodeURIComponent(ex.canonicalId || '')}/explain`;
  const stepsHtml = (Array.isArray(ex.steps) ? ex.steps : []).map((st) => `
    <section class="card">
      <div class="step-head">
        <span class="step-num">שלב ${escHtml(st.stepNum)}</span>
        <h2>${escHtml(st.titleHe)}</h2>
      </div>
      <div class="formula">${escHtml(st.formulaLtr)}</div>
      <div class="subline">${escHtml(st.substitutionLtr)}</div>
      <div class="step-res">${escHtml(st.resultHe)}</div>
      <p class="step-desc">${escHtml(st.detailsHe)}</p>
    </section>
  `).join('');

  const linksHtml = (Array.isArray(ex.verificationLinks) ? ex.verificationLinks : []).map((lnk) => `
    <div class="link-card">
      <div class="link-meta">
        <span class="badge">${escHtml(lnk.categoryLabelHe || lnk.category)}</span>
        <a href="${escHtml(lnk.url)}" target="_blank" rel="noopener noreferrer" class="link-title">${escHtml(lnk.titleHe)} ↗</a>
      </div>
      <div class="link-url" dir="ltr">${escHtml(lnk.url)}</div>
      <p class="link-desc">${escHtml(lnk.explanationHe)}</p>
    </div>
  `).join('');

  function renderSamplesTable(title, rows, extraCol) {
    if (!Array.isArray(rows) || rows.length === 0) return '';
    const trs = rows.map((r) => `
      <tr>
        <td class="tnum">${escHtml(r.dateIso || r.year || '—')}</td>
        <td>${escHtml(r.address || r.parcelKey || '—')} <small class="muted">(${escHtml(r.parcelKey || '')})</small></td>
        <td class="tnum">${r.distanceMeters !== undefined ? escHtml(r.distanceMeters + ' מ׳') : '—'}</td>
        <td class="tnum">${escHtml(r.rooms || '—')} / ${escHtml(r.areaSqm || '—')}</td>
        <td class="tnum">${fmtILS(r.ppsqm)}</td>
        <td class="tnum">${extraCol === 'ratio'
          ? `${escHtml(r.scopeHe || '')} · מול ${fmtILS(r.baselineYearPpsqm)} = <strong>${escHtml(r.ratio)}</strong>`
          : (extraCol === 'taint' ? escHtml(r.taintReasonHe || 'פ"ב') : `משקל ${escHtml(r.weight)}`)}</td>
      </tr>
    `).join('');
    return `
      <section class="card">
        <h3>${escHtml(title)}</h3>
        <div class="tbl-wrap">
          <table>
            <thead>
              <tr>
                <th>תאריך</th>
                <th>כתובת / חלקה</th>
                <th>מרחק</th>
                <th>חד׳ / מ"ר</th>
                <th>₪/מ"ר</th>
                <th>${extraCol === 'ratio' ? 'בסיס יחסי היסטורי' : (extraCol === 'taint' ? 'סיבת הדחה' : 'משקל')}</th>
              </tr>
            </thead>
            <tbody>${trs}</tbody>
          </table>
        </div>
      </section>
    `;
  }

  return `<!doctype html>
<html lang="he" dir="rtl">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>דוח הסבר שמאי — ${escHtml(ex.address || '')}</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; background: #0d0e12; color: #e6e9f2; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Heebo", Arial, sans-serif; font-size: 14px; line-height: 1.6; padding: 28px 20px 60px; }
    .wrap { max-width: 960px; margin: 0 auto; display: flex; flex-direction: column; gap: 16px; }
    .tnum { font-variant-numeric: tabular-nums; }
    .card { background: #13151c; border: 1px solid #22252f; border-radius: 12px; padding: 16px 18px; }
    .header-card { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: flex-start; gap: 12px; }
    h1 { margin: 4px 0 6px; font-size: 21px; color: #fff; }
    h2 { margin: 0; font-size: 15px; color: #f8fafc; }
    h3 { margin: 0 0 10px; font-size: 14px; color: #f8fafc; }
    .muted { color: #94a3b8; font-size: 12px; }
    .kpis { display: grid; grid-template-columns: repeat(4, minmax(0, 1fr)); gap: 10px; }
    @media (max-width: 780px) { .kpis { grid-template-columns: repeat(2, minmax(0, 1fr)); } }
    .kpi { background: #0a0b0f; border: 1px solid #22252f; border-radius: 8px; padding: 10px 12px; }
    .kpi-lbl { font-size: 11px; color: #94a3b8; }
    .kpi-val { font-size: 15px; font-weight: 700; color: #fff; margin-top: 2px; }
    .step-head { display: flex; align-items: center; gap: 8px; margin-bottom: 8px; }
    .step-num { font-size: 11px; font-weight: 700; color: #93c5fd; background: rgba(79,140,255,0.14); border: 1px solid rgba(79,140,255,0.35); padding: 2px 8px; border-radius: 5px; }
    .formula { direction: ltr; text-align: left; font-family: ui-monospace, Menlo, monospace; font-size: 12px; color: #c7d6ff; background: #0a0b0f; border: 1px solid #22252f; border-radius: 6px; padding: 8px 10px; overflow-x: auto; }
    .subline { direction: ltr; text-align: left; font-family: ui-monospace, Menlo, monospace; font-size: 12px; color: #86efac; margin-top: 6px; padding: 4px 2px; overflow-x: auto; }
    .step-res { font-weight: 700; color: #fff; margin: 8px 0 4px; }
    .step-desc { margin: 0; color: #cbd5e1; font-size: 13px; }
    .mode-links { display: flex; gap: 8px; flex-wrap: wrap; }
    .mode-pill { text-decoration: none; font-size: 12px; font-weight: 600; padding: 6px 11px; border-radius: 7px; border: 1px solid #2e3446; color: #cbd5e1; background: #191c26; }
    .mode-pill.active { background: #4f46e5; border-color: #6366f1; color: #fff; }
    .links-grid { display: grid; gap: 10px; }
    .link-card { background: #0a0b0f; border: 1px solid #22252f; border-radius: 8px; padding: 11px 13px; }
    .link-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin-bottom: 4px; }
    .badge { font-size: 11px; font-weight: 600; color: #93c5fd; background: rgba(79,140,255,0.12); border: 1px solid rgba(79,140,255,0.3); padding: 1px 7px; border-radius: 4px; }
    .link-title { color: #f8fafc; font-weight: 700; text-decoration: underline; }
    .link-url { font-family: ui-monospace, Menlo, monospace; font-size: 11px; color: #64748b; word-break: break-all; margin-bottom: 4px; }
    .link-desc { margin: 0; font-size: 12.5px; color: #cbd5e1; }
    .tbl-wrap { overflow-x: auto; }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { text-align: right; padding: 7px 8px; border-bottom: 1px solid #1f2330; }
    th { color: #94a3b8; font-weight: 600; background: #0a0b0f; }
  </style>
</head>
<body>
  <div class="wrap">
    <header class="card header-card">
      <div>
        <div class="muted">דוח שקיפות חישוב מלא · Real Estate vs. Stock Simulator</div>
        <h1>${escHtml(ex.address || '')}</h1>
        <div class="muted tnum">${ex.parcelKey ? `גוש/חלקה ${escHtml(ex.parcelKey)} · ` : ''}${fmtILS(ex.price)} · ${escHtml(ex.sqm)} מ"ר (אפקטיבי ${escHtml(ex.effectiveSqm)}) · ${escHtml(ex.rooms || '—')} חד׳</div>
      </div>
      <div class="mode-links">
        <a class="mode-pill ${isSpatial ? 'active' : ''}" href="${escHtml(`${modeSwitchBase}?mode=spatial&radius=${ex.radiusMeters || 300}`)}">מצב מיקרו-רדיוס וניקוי פ"ב (${escHtml(ex.radiusMeters || 300)} מ׳)</a>
        <a class="mode-pill ${!isSpatial ? 'active' : ''}" href="${escHtml(`${modeSwitchBase}?mode=naive&radius=${ex.radiusMeters || 300}`)}">מצב שכונתי נאיבי</a>
      </div>
    </header>

    <section class="kpis tnum">
      <div class="kpi"><div class="kpi-lbl">ציון ו-IRR פ"ב</div><div class="kpi-val">${escHtml(m.dealGrade || '—')} · ${m.pbIrrPct !== null && m.pbIrrPct !== undefined ? m.pbIrrPct.toFixed(1) + '%' : '—'}</div></div>
      <div class="kpi"><div class="kpi-lbl">רצפת שווי נקי (No-PB)</div><div class="kpi-val">${fmtILS(m.pureOldFloorValue)}</div></div>
      <div class="kpi"><div class="kpi-lbl">מיקרו-מיקום היסטורי</div><div class="kpi-val">${m.microLocationPct !== null && m.microLocationPct !== undefined ? fmtPct(m.microLocationPct) + ` (x${m.lambdaLoc})` : '—'}</div></div>
      <div class="kpi"><div class="kpi-lbl">גילום פ"ב במחיר המבוקש</div><div class="kpi-val">${m.impliedHopeSharePct !== null && m.impliedHopeSharePct !== undefined ? m.impliedHopeSharePct.toFixed(1) + '%' : '—'}</div></div>
    </section>

    ${cmp.spatial ? `
    <section class="card">
      <h3>השוואה מהירה: שכונתי נאיבי מול מיקרו-רדיוס נקי (${escHtml(cmp.spatial.radiusUsedMeters)} מ׳)</h3>
      <div class="muted tnum">נאיבי: ישן ${fmtILS(cmp.naive?.oldPpsqm)}/מ"ר · חדש ${fmtILS(cmp.naive?.newPpsqm)}/מ"ר | מיקרו-רדיוס נקי: ישן מותאם ${fmtILS(cmp.spatial.oldPpsqm)}/מ"ר · נוקו ${escHtml(cmp.spatial.pbTaintedCount)} עסקאות מתוך מתחמי פ"ב · גילום פ"ב ${cmp.spatial.impliedHopeSharePct !== null ? cmp.spatial.impliedHopeSharePct.toFixed(1) + '%' : '—'}</div>
    </section>
    ` : ''}

    ${stepsHtml}

    <section class="card">
      <h3>קישורים להדרכה ובדיקה ידנית של כל מקורות הנתונים</h3>
      <div class="links-grid">${linksHtml}</div>
    </section>

    ${renderSamplesTable('מדגם עסקאות ישנות נקיות שנכללו בטבעת (PureOld)', ex.samples?.pureOld, 'weight')}
    ${renderSamplesTable('עסקאות שהודחו כנגועות פ"ב (Hope Value)', ex.samples?.pbTainted, 'taint')}
    ${renderSamplesTable('עסקאות היסטוריות באותה חלקה/רחוב לחישוב lambda_loc', ex.samples?.historical, 'ratio')}
  </div>
</body>
</html>`;
}

const SpatialValuation = {
  SPATIAL_RADIUS_PRESETS,
  cleanStreetName,
  parseFlexibleYearMonthTs,
  computeEffectiveN,
  weightedQuantile,
  indexPointParcels,
  buildParcelTaintIndex,
  computeAdaptiveRingBenchmark,
  estimateMicroLocationAlpha,
  computeListingSpatialValuation,
  resolveSpatialBenchmarkForRadius,
  buildOverSqlExplorerUrl,
  buildVerificationLinks,
  buildListingExplanation,
  renderStandaloneExplainHtml
};

export default SpatialValuation;
