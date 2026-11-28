/**
 * src/core/deal-ranker.js
 * Pure Yad2 Listing Normalizer, Timestamped Snapshot Store, Government Ground-Truth
 * Enricher (via OverAPI + MarketEngine + Pluggable Parcel/GIS Cache Adapters),
 * and Conservative 0%-Appreciation Deal Ranker.
 *
 * Pure ES Module, zero DOM dependencies.
 */
import defaultLogger from './app-logger.js';
import { calcIsraeliPurchaseTax } from './sim-engine.js';
import { computeDescriptionHash, evaluateCredibility, stripNegatedRiskPhrases } from './llm-ad-parser.js';
import { resolveCityCatalogEntry } from './market-engine.js';

export const DEFAULT_WAIT_HORIZONS = {
  approved: 6,
  inProgress: 8,
  outsideOld: 12
};

export const PARCEL_CACHE_STORAGE_KEY = 're_sim_parcel_cache_v1';
export const PARCEL_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
export const PARCEL_CACHE_MAX_ENTRIES = 800; // Fallback LRU cap when using flat KV storage

export const CITY_BBOXES = {
  'רמת גן': { minLon: 34.795, minLat: 32.045, maxLon: 34.858, maxLat: 32.108 },
  'גבעתיים': { minLon: 34.798, minLat: 32.060, maxLon: 34.825, maxLat: 32.084 },
  'תל אביב -יפו': { minLon: 34.740, minLat: 32.025, maxLon: 34.855, maxLat: 32.145 },
  'בני ברק': { minLon: 34.820, minLat: 32.070, maxLon: 34.855, maxLat: 32.105 },
  'פתח תקווה': { minLon: 34.845, minLat: 32.060, maxLon: 34.935, maxLat: 32.125 },
  'חולון': { minLon: 34.745, minLat: 31.995, maxLon: 34.820, maxLat: 32.035 },
  'בת ים': { minLon: 34.730, minLat: 31.995, maxLon: 34.770, maxLat: 32.035 },
  'ראשון לציון': { minLon: 34.730, minLat: 31.930, maxLon: 34.845, maxLat: 32.005 },
  'הרצליה': { minLon: 34.790, minLat: 32.145, maxLon: 34.875, maxLat: 32.195 },
  'נתניה': { minLon: 34.825, minLat: 32.265, maxLon: 34.900, maxLat: 32.365 },
  'ירושלים': { minLon: 35.140, minLat: 31.720, maxLon: 35.270, maxLat: 31.835 },
  'חיפה': { minLon: 34.950, minLat: 32.765, maxLon: 35.060, maxLat: 32.845 }
};

const CITY_ALIASES = {
  'רמת-גן': 'רמת גן',
  'תל אביב': 'תל אביב -יפו',
  'תל-אביב': 'תל אביב -יפו',
  'תל אביב יפו': 'תל אביב -יפו',
  'תל אביב - יפו': 'תל אביב -יפו',
  'תל-אביב - יפו': 'תל אביב -יפו',
  'תל-אביב-יפו': 'תל אביב -יפו',
  'פתח-תקווה': 'פתח תקווה',
  'בת-ים': 'בת ים',
  'ראשון-לציון': 'ראשון לציון'
};

function trimStr(v) {
  return v === null || v === undefined ? '' : String(v).trim();
}

export function resolveCanonicalCity(cityName) {
  const clean = trimStr(cityName).replace(/\s+/g, ' ');
  if (!clean) return '';
  if (CITY_ALIASES[clean]) return CITY_ALIASES[clean];
  const entry = resolveCityCatalogEntry(clean);
  return entry ? entry.key : clean;
}

export function getCanonicalCityBbox(cityName) {
  const canon = resolveCanonicalCity(cityName);
  if (canon && CITY_BBOXES[canon]) return { ...CITY_BBOXES[canon] };
  const entry = resolveCityCatalogEntry(canon || cityName);
  return entry && entry.bbox ? { ...entry.bbox } : null;
}

function getLogger(deps) {
  return (deps && deps.logger) || defaultLogger;
}

function emitLog(deps, level, event, meta, extra) {
  const logger = getLogger(deps);
  if (logger && typeof logger.log === 'function') {
    logger.log(level, 'deal-ranker', event, meta, extra);
  }
}

function resolveParcelStorage(deps) {
  if (deps && deps.parcelStorageImpl !== undefined) return deps.parcelStorageImpl;
  return null;
}

export function compactDealsForCache(rawDeals) {
  const list = Array.isArray(rawDeals) ? rawDeals : [];
  const out = [];
  for (let i = 0; i < Math.min(list.length, 40); i++) {
    const d = list[i];
    if (!d || typeof d !== 'object') continue;
    out.push({
      date: d.date || d.deal_date || '',
      amount: d.amount ?? d.deal_amount ?? 0,
      nature: d.nature || d.deal_nature || '',
      area_sqm: d.area_sqm ?? d.asset_area ?? d.areaSqm ?? 0,
      rooms: d.rooms ?? d.room_num ?? 0,
      year_built: d.year_built ?? 0,
      portion_fraction: d.portion_fraction ?? d.portion ?? 1
    });
  }
  return out;
}

function loadParcelCacheMap(storage, deps) {
  if (!storage || typeof storage.getItem !== 'function') return {};
  try {
    const raw = storage.getItem(PARCEL_CACHE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch (err) {
    emitLog(deps, 'warn', 'parcel_cache_read_error', { error: err && err.message ? err.message : String(err) });
    return {};
  }
}

function saveParcelCacheMap(storage, cacheMap, maxEntries, deps) {
  if (!storage || typeof storage.setItem !== 'function') return false;
  const limit = Math.max(10, Number(maxEntries) || PARCEL_CACHE_MAX_ENTRIES);
  const keys = Object.keys(cacheMap);
  if (keys.length > limit) {
    keys.sort((a, b) => {
      const ta = (cacheMap[a] && (cacheMap[a].lastAccessAt || cacheMap[a].cachedAt)) || 0;
      const tb = (cacheMap[b] && (cacheMap[b].lastAccessAt || cacheMap[b].cachedAt)) || 0;
      return tb - ta;
    });
    const trimmed = {};
    for (let i = 0; i < limit; i++) {
      trimmed[keys[i]] = cacheMap[keys[i]];
    }
    cacheMap = trimmed;
  }
  try {
    storage.setItem(PARCEL_CACHE_STORAGE_KEY, JSON.stringify(cacheMap));
    return true;
  } catch (err) {
    emitLog(deps, 'warn', 'parcel_cache_write_error', { count: Object.keys(cacheMap).length, error: err && err.message ? err.message : String(err) });
    return false;
  }
}

export function clearParcelCache(storageOverride) {
  const storage = storageOverride !== undefined ? storageOverride : null;
  if (!storage || typeof storage.removeItem !== 'function') return false;
  try {
    storage.removeItem(PARCEL_CACHE_STORAGE_KEY);
    emitLog(null, 'info', 'parcel_cache_cleared', {});
    return true;
  } catch (err) {
    emitLog(null, 'warn', 'parcel_cache_clear_error', { error: err && err.message ? err.message : String(err) });
    return false;
  }
}

export function getParcelCacheStats(storageOverride, nowMs) {
  const storage = storageOverride !== undefined ? storageOverride : null;
  const now = typeof nowMs === 'number' ? nowMs : Date.now();
  const map = loadParcelCacheMap(storage, null);
  const keys = Object.keys(map);
  let active = 0;
  let expired = 0;
  for (let i = 0; i < keys.length; i++) {
    const e = map[keys[i]];
    if (e && e.cachedAt && (now - e.cachedAt) <= PARCEL_CACHE_TTL_MS) active++;
    else expired++;
  }
  return { total: keys.length, active, expired, maxEntries: PARCEL_CACHE_MAX_ENTRIES, ttlDays: 30 };
}

function toNum(v) {
  if (v === null || v === undefined || v === '') return 0;
  if (typeof v === 'number') return Number.isFinite(v) ? v : 0;
  const cleaned = String(v).replace(/[₪,\s]/g, '').trim();
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : 0;
}

export function parseIsraeliAddress(rawAddress, defaultCity) {
  const fallbackCity = trimStr(defaultCity);
  const raw = trimStr(rawAddress);
  if (!raw) {
    return { street: '', houseNumber: '', suffix: '', city: fallbackCity, hasExactAddress: false };
  }

  const parts = raw.split(',').map((s) => s.trim()).filter(Boolean);
  let streetPart = parts[0] || '';
  let city = fallbackCity;
  if (parts.length >= 2) {
    city = parts[parts.length - 1] || fallbackCity;
  }

  streetPart = streetPart.replace(/^(?:רחוב|רח['״׳])\s+/, '').trim();

  const m = streetPart.match(/^(.+?)\s+(\d{1,4})([א-ת]?)(?:\/\d+)?$/);
  if (m) {
    const street = m[1].trim();
    const houseNumber = m[2].trim();
    const suffix = m[3] || '';
    return {
      street,
      houseNumber,
      suffix,
      city,
      hasExactAddress: Boolean(street && houseNumber && city)
    };
  }

  return {
    street: streetPart,
    houseNumber: '',
    suffix: '',
    city,
    hasExactAddress: false
  };
}

export function extractYad2ItemId(url) {
  const u = trimStr(url);
  if (!u) return '';
  const m = u.match(/\/(?:item|realestate\/item)\/([a-zA-Z0-9_-]+)/);
  return m ? m[1] : '';
}

export function normalizeListing(raw, options = {}) {
  if (!raw || typeof raw !== 'object') return null;
  const opts = options || {};
  const nowIso = opts.now || new Date().toISOString();

  const price = toNum(
    raw.price !== undefined ? raw.price
      : (raw.askingPrice !== undefined ? raw.askingPrice
        : (raw.asking_price !== undefined ? raw.asking_price : raw.amount))
  );
  const sqm = toNum(
    raw.sqm !== undefined ? raw.sqm
      : (raw.area !== undefined ? raw.area
        : (raw.area_sqm !== undefined ? raw.area_sqm : raw.areaSqm))
  );
  const rooms = toNum(
    raw.rooms !== undefined ? raw.rooms
      : (raw.room_num !== undefined ? raw.room_num : raw.roomsCount)
  );
  const floor = raw.floor !== undefined && raw.floor !== null && raw.floor !== ''
    ? toNum(raw.floor)
    : null;

  const defaultCity = trimStr(raw.city || raw.settlement || opts.defaultCity);
  let street = trimStr(raw.street);
  let houseNumber = trimStr(raw.houseNumber !== undefined ? raw.houseNumber : (raw.house !== undefined ? raw.house : raw.number));
  let city = defaultCity;

  if ((!street || !houseNumber) && (raw.address || raw.title)) {
    const parsed = parseIsraeliAddress(raw.address || raw.title, defaultCity);
    if (!street) street = parsed.street;
    if (!houseNumber) houseNumber = parsed.houseNumber;
    if (!city) city = parsed.city;
  }

  street = street.replace(/^(?:רחוב|רח['״׳])\s+/, '').trim();
  houseNumber = houseNumber.replace(/[^\d]/g, '');

  if (street && city && street === city) {
    street = '';
  }

  const neighbourhood = trimStr(raw.neighbourhood || raw.neighborhood || opts.defaultNeighbourhood);
  const description = trimStr(raw.description || raw.info_text || raw.notes);
  const descriptionHash = description ? computeDescriptionHash(description) : (trimStr(raw.descriptionHash) || '');
  const url = trimStr(raw.url || raw.link || raw.adUrl);
  const sourceId = trimStr(raw.sourceId || raw.id || raw.ad_id || raw.token) || extractYad2ItemId(url);
  const capturedAt = trimStr(raw.capturedAt || raw.scrapedAt) || nowIso;

  let canonicalId = trimStr(raw.canonicalId);
  if (!canonicalId) {
    if (sourceId) {
      canonicalId = 'yad2:' + sourceId;
    } else if (url) {
      canonicalId = 'url:' + url.replace(/^https?:\/\//, '').replace(/[?#].*$/, '').replace(/\/+$/, '');
    } else {
      canonicalId = 'addr:' + [city, street, houseNumber, rooms, sqm].join('|');
    }
  }

  const displayAddress = [
    (street + (houseNumber ? ' ' + houseNumber : '')).trim(),
    neighbourhood,
    city
  ].filter(Boolean).join(', ');

  const askingPpsqm = price > 0 && sqm > 0 ? price / sqm : 0;

  return {
    canonicalId,
    sourceId,
    url,
    city,
    neighbourhood,
    street,
    houseNumber,
    displayAddress: displayAddress || trimStr(raw.address || raw.title) || 'כתובת לא צוינה',
    hasExactAddress: Boolean(city && street && houseNumber),
    price,
    sqm,
    rooms,
    floor,
    askingPpsqm,
    description,
    descriptionHash,
    capturedAt,
    monthlyRentEstimate: toNum(raw.monthlyRent || raw.estimatedRent) || null,
    llm: raw.llm || null,
    gov: raw.gov || undefined
  };
}

function computeSnapshotMetrics(record) {
  const snaps = Array.isArray(record.snapshots) ? record.snapshots : [];
  if (snaps.length === 0) {
    return {
      ...record,
      initialPrice: record.price,
      priceDeltaIls: 0,
      priceDeltaPct: 0,
      hasPriceDrop: false,
      daysOnMarket: 0,
      descriptionChanged: false
    };
  }

  const first = snaps[0];
  const latest = snaps[snaps.length - 1];
  const initialPrice = first.price || record.price;
  const currentPrice = latest.price || record.price;
  const priceDeltaIls = initialPrice > 0 && currentPrice > 0 ? currentPrice - initialPrice : 0;
  const priceDeltaPct = initialPrice > 0 ? (priceDeltaIls / initialPrice) * 100 : 0;

  const firstTs = Date.parse(record.firstSeenAt || first.capturedAt);
  const lastTs = Date.parse(record.lastSeenAt || latest.capturedAt);
  const daysOnMarket = Number.isFinite(firstTs) && Number.isFinite(lastTs) && lastTs >= firstTs
    ? Math.round((lastTs - firstTs) / 86400000)
    : 0;

  const nonEmptyDescs = snaps.map((s) => trimStr(s.description)).filter(Boolean);
  const descriptionChanged = nonEmptyDescs.length >= 2 && nonEmptyDescs[0] !== nonEmptyDescs[nonEmptyDescs.length - 1];

  return {
    ...record,
    price: currentPrice,
    sqm: latest.sqm || record.sqm,
    rooms: latest.rooms || record.rooms,
    askingPpsqm: currentPrice > 0 && (latest.sqm || record.sqm) > 0
      ? currentPrice / (latest.sqm || record.sqm)
      : record.askingPpsqm,
    initialPrice,
    priceDeltaIls,
    priceDeltaPct,
    hasPriceDrop: priceDeltaIls <= -1000,
    daysOnMarket,
    descriptionChanged
  };
}

export function mergeListingSnapshots(existingListings, incomingRawListings, options = {}) {
  const opts = options || {};
  const byId = new Map();

  const prevList = Array.isArray(existingListings) ? existingListings : [];
  for (let i = 0; i < prevList.length; i++) {
    const item = prevList[i];
    if (!item || !item.canonicalId) continue;
    const cloned = {
      ...item,
      snapshots: Array.isArray(item.snapshots) ? item.snapshots.slice() : []
    };
    if (cloned.snapshots.length === 0) {
      cloned.snapshots.push({
        capturedAt: cloned.firstSeenAt || cloned.capturedAt || new Date().toISOString(),
        price: cloned.price,
        sqm: cloned.sqm,
        rooms: cloned.rooms,
        description: cloned.description || ''
      });
    }
    byId.set(cloned.canonicalId, cloned);
  }

  let addedCount = 0;
  let updatedCount = 0;

  const incoming = Array.isArray(incomingRawListings) ? incomingRawListings : [];
  for (let i = 0; i < incoming.length; i++) {
    const norm = normalizeListing(incoming[i], opts);
    if (!norm) continue;

    const snap = {
      capturedAt: norm.capturedAt,
      price: norm.price,
      sqm: norm.sqm,
      rooms: norm.rooms,
      description: norm.description
    };

    const existing = byId.get(norm.canonicalId);
    if (!existing) {
      const rec = {
        ...norm,
        firstSeenAt: norm.capturedAt,
        lastSeenAt: norm.capturedAt,
        snapshots: [snap]
      };
      if (rec.gov === undefined) delete rec.gov;
      byId.set(norm.canonicalId, rec);
      addedCount++;
    } else {
      const lastSnap = existing.snapshots[existing.snapshots.length - 1];
      const prevTs = Date.parse(lastSnap.capturedAt);
      const nextTs = Date.parse(snap.capturedAt);
      const isDifferentDay = Number.isFinite(prevTs) && Number.isFinite(nextTs) && Math.abs(nextTs - prevTs) >= 86400000;

      const effectiveDesc = snap.description || existing.description || '';
      const changed =
        snap.price !== lastSnap.price ||
        snap.sqm !== lastSnap.sqm ||
        snap.rooms !== lastSnap.rooms ||
        (snap.description && snap.description !== lastSnap.description);

      if (changed || isDifferentDay || opts.alwaysRecordSnapshot) {
        existing.snapshots.push({
          ...snap,
          description: effectiveDesc
        });
        existing.snapshots.sort((a, b) => (Date.parse(a.capturedAt) || 0) - (Date.parse(b.capturedAt) || 0));
        updatedCount++;
      }

      existing.description = effectiveDesc;
      existing.descriptionHash = effectiveDesc ? computeDescriptionHash(effectiveDesc) : (existing.descriptionHash || '');
      if (norm.url) existing.url = norm.url;
      if (norm.street && norm.houseNumber) {
        existing.street = norm.street;
        existing.houseNumber = norm.houseNumber;
        existing.hasExactAddress = norm.hasExactAddress;
        existing.displayAddress = norm.displayAddress;
      }
      if (norm.neighbourhood && !existing.neighbourhood) existing.neighbourhood = norm.neighbourhood;
      if (norm.llm) existing.llm = norm.llm;
      if (norm.gov && !existing.gov) existing.gov = norm.gov;

      const curFirst = Date.parse(existing.firstSeenAt) || Infinity;
      const curLast = Date.parse(existing.lastSeenAt) || 0;
      const ts = Date.parse(norm.capturedAt);
      if (Number.isFinite(ts)) {
        if (ts < curFirst) existing.firstSeenAt = norm.capturedAt;
        if (ts > curLast) existing.lastSeenAt = norm.capturedAt;
      }
    }
  }

  const merged = [];
  let priceDropsCount = 0;
  for (const rec of byId.values()) {
    const enrichedRec = computeSnapshotMetrics(rec);
    if (enrichedRec.hasPriceDrop) priceDropsCount++;
    merged.push(enrichedRec);
  }

  return {
    listings: merged,
    addedCount,
    updatedCount,
    priceDropsCount
  };
}

export function extractNeighborhoodCandidates(rawNb) {
  const clean = trimStr(rawNb);
  if (!clean) return [];
  const parts = clean.split(',').map((p) => p.trim().replace(/['״׳]+$/g, '').trim()).filter(Boolean);
  return [...new Set(parts.slice().reverse())];
}

export async function prefetchNeighborhoodBenchmarks(listings, deps = {}) {
  const overApi = deps.overApi;
  const marketEngine = deps.marketEngine;
  const benchmarks = {};
  if (!overApi || typeof overApi.searchDeals !== 'function' || !marketEngine) {
    return benchmarks;
  }

  const uniquePairs = new Map();
  for (let i = 0; i < listings.length; i++) {
    const l = listings[i];
    if (!l || !l.city || !l.neighbourhood) continue;
    const cands = extractNeighborhoodCandidates(l.neighbourhood);
    if (cands.length === 0) continue;
    const key = l.city + '|' + l.neighbourhood;
    if (!uniquePairs.has(key)) {
      uniquePairs.set(key, { city: l.city, rawNb: l.neighbourhood, candidates: cands });
    }
  }

  const yearFrom = (new Date().getFullYear() - 2) + '-01-01';
  for (const [key, info] of uniquePairs.entries()) {
    for (let c = 0; c < info.candidates.length; c++) {
      const cand = info.candidates[c];
      try {
        const res = await overApi.searchDeals({
          settlement: info.city,
          neighbourhood: cand,
          date_from: yearFrom,
          sort: 'date_desc'
        }, { maxRows: 200, pageSize: 200, runId: deps.runId || null });
        if (res && res.ok && Array.isArray(res.data) && res.data.length >= 5) {
          const cleaned = marketEngine.cleanDeals(res.data);
          const analysis = marketEngine.analyzeMarket(cleaned.deals, { oldRooms: 'all', newRooms: 'all', extraInteriorSqm: 12 });
          const newPpsqm = analysis.buckets.new_all.medianPricePerSqm || analysis.buckets.all.medianPricePerSqm || null;
          const oldPpsqm = analysis.buckets.old.medianPricePerSqm || analysis.buckets.all.medianPricePerSqm || null;
          if (newPpsqm || oldPpsqm) {
            benchmarks[key] = {
              matchedName: cand,
              newPpsqm: newPpsqm ? Math.round(newPpsqm) : null,
              oldPpsqm: oldPpsqm ? Math.round(oldPpsqm) : null,
              newCount: analysis.buckets.new_all.count || 0,
              oldCount: analysis.buckets.old.count || 0
            };
            break;
          }
        }
      } catch (err) {
        emitLog(deps, 'warn', 'benchmark_fetch_failed', {
          city: info.city,
          candidate: cand,
          error: err && err.message ? err.message : String(err)
        }, { runId: deps.runId || null });
      }
    }
  }
  return benchmarks;
}

export function computeParcelSameRoomMedianSqm(rawDeals, targetRooms) {
  const list = Array.isArray(rawDeals) ? rawDeals : [];
  const aptAreas = [];
  const sameRoomAreas = [];
  const rTarget = Number(targetRooms) || 0;

  for (let i = 0; i < list.length; i++) {
    const d = list[i];
    if (!d) continue;
    const nat = String(d.nature || d.deal_nature || '');
    if (!nat.includes('דירה') && !nat.includes('מגורים')) continue;
    const area = toNum(d.area_sqm ?? d.asset_area ?? d.areaSqm);
    const amt = toNum(d.amount ?? d.deal_amount);
    if (area < 20 || area > 240 || amt < 250000) continue;
    aptAreas.push(area);
    const rooms = toNum(d.rooms ?? d.room_num);
    if (rTarget > 0 && rooms > 0 && Math.abs(rooms - rTarget) <= 0.55) {
      sameRoomAreas.push(area);
    }
  }

  const chosen = sameRoomAreas.length > 0 ? sameRoomAreas : aptAreas;
  if (chosen.length === 0) return null;
  chosen.sort((a, b) => a - b);
  const mid = Math.floor(chosen.length / 2);
  return chosen.length % 2 === 0 ? (chosen[mid - 1] + chosen[mid]) / 2 : chosen[mid];
}

function buildVerifiedGovFromDossier(listing, dossier, rawDeals, marketEngine, nbBench, refOldPpsqm, refNewPpsqm, fromParcelCache) {
  const id = dossier.identity || {};
  const pt = id.point || {};
  const lon = Number(pt.lon);
  const lat = Number(pt.lat);
  const summary = marketEngine.buildParcelSummary(dossier, rawDeals);
  const minYear = summary.gazetteer.buildingYearMin || summary.renewalSignals.minYearBuilt;
  const maxYear = summary.gazetteer.buildingYearMax || summary.renewalSignals.maxYearBuilt;

  let ageClass = 'unknown';
  if (summary.renewalSignals.isMixedEra || (minYear && minYear >= 2015)) {
    ageClass = 'already_new_or_renewed';
  } else if (minYear && minYear <= 1980) {
    ageClass = 'verified_old';
  } else if (minYear && minYear <= 2014) {
    ageClass = 'mid_age';
  }

  const parcelMedianPpsqm = summary.dealsStats.recentPricing && summary.dealsStats.recentPricing.medianPricePerSqm
    ? summary.dealsStats.recentPricing.medianPricePerSqm
    : null;
  const parcelSameRoomMedianSqm = computeParcelSameRoomMedianSqm(rawDeals, listing.rooms);
  const sqmInflationPct = parcelSameRoomMedianSqm && listing.sqm > 0
    ? ((listing.sqm - parcelSameRoomMedianSqm) / parcelSameRoomMedianSqm) * 100
    : null;
  const compRefPpsqm = refOldPpsqm || parcelMedianPpsqm || 0;
  const askingVsCompsPct = compRefPpsqm > 0 && listing.askingPpsqm > 0
    ? ((listing.askingPpsqm - compRefPpsqm) / compRefPpsqm) * 100
    : null;

  const gov = {
    status: 'verified',
    gush: summary.identity.gush,
    helka: summary.identity.helka,
    parcelKey: summary.identity.parcelKey,
    govMapUrl: summary.identity.govMapUrl,
    lat: Number.isFinite(lat) ? lat : null,
    lon: Number.isFinite(lon) ? lon : null,
    buildingYearMin: minYear,
    buildingYearMax: maxYear,
    dwellings: summary.gazetteer.dwellings,
    floorsMax: summary.gazetteer.floorsMax,
    eshkol: summary.socioEconomic.eshkol,
    ageClass,
    gisStatus: summary.renewalSignals.hasCombinationDeal ? 'combination_signal' : 'unknown',
    gisComplex: null,
    nearbyComplexes: [],
    hasCombinationDeal: summary.renewalSignals.hasCombinationDeal,
    combinationCount: summary.renewalSignals.combinationCount,
    isMixedEra: summary.renewalSignals.isMixedEra,
    parcelMedianPpsqm,
    parcelSameRoomMedianSqm,
    sqmInflationPct,
    neighborhoodMatchedName: nbBench ? nbBench.matchedName : null,
    neighborhoodNewPpsqm: refNewPpsqm,
    neighborhoodOldPpsqm: compRefPpsqm || null,
    askingVsCompsPct,
    error: null
  };
  if (fromParcelCache) {
    gov.fromParcelCache = true;
  }
  return { ...listing, gov };
}

async function enrichSingleListing(listing, deps) {
  const overApi = deps.overApi;
  const marketEngine = deps.marketEngine;
  const nbBench = deps.neighborhoodBenchmarks && listing.city && listing.neighbourhood
    ? deps.neighborhoodBenchmarks[listing.city + '|' + listing.neighbourhood]
    : null;
  const refOldPpsqm = (nbBench && nbBench.oldPpsqm) || Number(deps.neighborhoodOldMedianPpsqm) || 0;
  const refNewPpsqm = (nbBench && nbBench.newPpsqm) || null;

  const baseGov = {
    status: 'unverified_address',
    gush: '',
    helka: '',
    parcelKey: '',
    govMapUrl: '',
    lat: null,
    lon: null,
    buildingYearMin: null,
    buildingYearMax: null,
    dwellings: null,
    floorsMax: null,
    eshkol: null,
    ageClass: 'unknown',
    gisStatus: 'unknown',
    gisComplex: null,
    nearbyComplexes: [],
    hasCombinationDeal: false,
    combinationCount: 0,
    isMixedEra: false,
    parcelMedianPpsqm: null,
    parcelSameRoomMedianSqm: null,
    sqmInflationPct: null,
    neighborhoodMatchedName: nbBench ? nbBench.matchedName : null,
    neighborhoodNewPpsqm: refNewPpsqm,
    neighborhoodOldPpsqm: refOldPpsqm || null,
    askingVsCompsPct: refOldPpsqm > 0 && listing.askingPpsqm > 0
      ? ((listing.askingPpsqm - refOldPpsqm) / refOldPpsqm) * 100
      : null,
    error: null
  };

  if (!listing.hasExactAddress || !overApi || !marketEngine) {
    return { ...listing, gov: baseGov };
  }

  const addrCache = deps._addrCache || null;
  const parcelCacheMap = deps._parcelCacheMap || null;
  const parcelCacheAdapter = deps.parcelCacheAdapter || null;
  const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  const ttlMs = Number(deps.parcelCacheTtlMs) || PARCEL_CACHE_TTL_MS;
  const addrKey = resolveCanonicalCity(listing.city) + '|' + listing.street + '|' + listing.houseNumber;

  // 1. Pluggable external Parcel Cache Adapter (e.g. SQLite unlimited cache)
  if (!deps.bypassParcelCache && parcelCacheAdapter && typeof parcelCacheAdapter.get === 'function') {
    try {
      const cached = await parcelCacheAdapter.get(addrKey, nowMs);
      if (cached && cached.dossier && cached.cachedAt && (nowMs - cached.cachedAt) <= ttlMs) {
        if (deps._stats) deps._stats.cacheHits++;
        const rawDeals = Array.isArray(cached.rawDeals) ? cached.rawDeals : [];
        return buildVerifiedGovFromDossier(listing, cached.dossier, rawDeals, marketEngine, nbBench, refOldPpsqm, refNewPpsqm, true);
      }
    } catch (err) {
      emitLog(deps, 'warn', 'parcel_adapter_read_error', { addrKey, error: err && err.message ? err.message : String(err) }, { runId: deps.runId || null });
    }
  }

  // 2. Fallback flat-map Parcel Cache (for tests / optional storageImpl)
  if (!deps.bypassParcelCache && parcelCacheMap && parcelCacheMap[addrKey]) {
    const cached = parcelCacheMap[addrKey];
    if (cached && cached.dossier && cached.cachedAt && (nowMs - cached.cachedAt) <= ttlMs) {
      cached.lastAccessAt = nowMs;
      if (deps._stats) deps._stats.cacheHits++;
      if (deps._parcelCacheDirty) deps._parcelCacheDirty.dirty = true;
      const rawDeals = Array.isArray(cached.rawDeals) ? cached.rawDeals : [];
      return buildVerifiedGovFromDossier(listing, cached.dossier, rawDeals, marketEngine, nbBench, refOldPpsqm, refNewPpsqm, true);
    }
  }

  let addrRes;
  if (addrCache && addrCache.has(addrKey)) {
    if (deps._stats) deps._stats.cacheHits++;
    addrRes = await addrCache.get(addrKey);
  } else {
    if (deps._stats) deps._stats.cacheMisses++;
    const addrReqOpts = { runId: deps.runId || null };
    if (deps.bypassHttpCache) addrReqOpts.bypassCache = true;
    const p = overApi.lookupAddress({
      city: listing.city,
      street: listing.street,
      number: listing.houseNumber
    }, addrReqOpts);
    if (addrCache) addrCache.set(addrKey, p);
    addrRes = await p;
    if (addrRes && addrRes.retries && deps._stats) deps._stats.retries += addrRes.retries;
  }

  if (!addrRes || !addrRes.ok || !addrRes.first) {
    const isApiErr = Boolean(addrRes && !addrRes.ok);
    if (isApiErr && deps._stats) deps._stats.apiErrors++;
    if (isApiErr) {
      emitLog(deps, 'warn', 'address_lookup_api_error', { addrKey, error: addrRes.error, status: addrRes.status }, { runId: deps.runId || null });
    }
    return {
      ...listing,
      gov: {
        ...baseGov,
        status: isApiErr ? 'api_error' : 'address_not_found',
        error: isApiErr ? addrRes.error : null
      }
    };
  }

  const dossier = addrRes.first;
  const id = dossier.identity || {};
  const gush = trimStr(id.gush);
  const helka = trimStr(id.helka);

  const parcelDealsCache = deps._parcelDealsCache || null;
  const parcelKey = gush && helka ? (gush + '/' + helka) : '';
  let dealsRes = { ok: false, data: [] };
  if (parcelKey) {
    if (parcelDealsCache && parcelDealsCache.has(parcelKey)) {
      dealsRes = await parcelDealsCache.get(parcelKey);
    } else {
      const dealsReqOpts = { limit: 150, runId: deps.runId || null };
      if (deps.bypassHttpCache) dealsReqOpts.bypassCache = true;
      const dp = overApi.getParcelDeals(gush, helka, dealsReqOpts);
      if (parcelDealsCache) parcelDealsCache.set(parcelKey, dp);
      dealsRes = await dp;
      if (dealsRes && dealsRes.retries && deps._stats) deps._stats.retries += dealsRes.retries;
      if (dealsRes && !dealsRes.ok) {
        emitLog(deps, 'warn', 'parcel_deals_fetch_error', { parcelKey, error: dealsRes.error }, { runId: deps.runId || null });
      }
    }
  }

  const rawDeals = dealsRes && dealsRes.ok ? dealsRes.data : [];
  const cacheEntry = {
    cachedAt: nowMs,
    lastAccessAt: nowMs,
    dossier,
    rawDeals: compactDealsForCache(rawDeals)
  };

  if (parcelCacheAdapter && typeof parcelCacheAdapter.set === 'function') {
    try {
      await parcelCacheAdapter.set(addrKey, cacheEntry);
    } catch (err) {
      emitLog(deps, 'warn', 'parcel_adapter_write_error', { addrKey, error: err && err.message ? err.message : String(err) }, { runId: deps.runId || null });
    }
  }

  if (parcelCacheMap) {
    parcelCacheMap[addrKey] = cacheEntry;
    if (deps._parcelCacheDirty) deps._parcelCacheDirty.dirty = true;
  }

  return buildVerifiedGovFromDossier(listing, dossier, rawDeals, marketEngine, nbBench, refOldPpsqm, refNewPpsqm, false);
}

/**
 * @param {any[]} listings
 * @param {any} [deps]
 * @returns {Promise<any[] & { scorecard?: any }>}
 */
export async function enrichListingsWithGovData(listings, deps = {}) {
  const list = Array.isArray(listings) ? listings : [];
  const d = deps || {};
  const overApi = d.overApi;
  const marketEngine = d.marketEngine;
  const logger = getLogger(d);
  const tStart = Date.now();
  const runId = logger && typeof logger.startRun === 'function'
    ? logger.startRun('deal-ranker', { total: list.length, bypassParcelCache: Boolean(d.bypassParcelCache) })
    : null;

  const parcelStorage = resolveParcelStorage(d);
  const parcelCacheMap = parcelStorage ? loadParcelCacheMap(parcelStorage, d) : null;
  const parcelCacheDirty = { dirty: false };
  const runStats = { cacheHits: 0, cacheMisses: 0, retries: 0, apiErrors: 0 };

  const neighborhoodBenchmarks = d.neighborhoodBenchmarks || await prefetchNeighborhoodBenchmarks(list, { ...d, runId });
  const benchmarksLoaded = Object.keys(neighborhoodBenchmarks || {}).length;

  const sharedDeps = {
    ...d,
    runId,
    neighborhoodBenchmarks,
    _addrCache: new Map(),
    _parcelDealsCache: new Map(),
    _parcelCacheMap: parcelCacheMap,
    _parcelCacheDirty: parcelCacheDirty,
    _stats: runStats
  };

  const concurrency = Math.max(1, Math.min(6, Number(d.concurrency) || 3));
  const results = new Array(list.length);
  let nextIdx = 0;
  let doneCount = 0;

  async function worker() {
    while (nextIdx < list.length) {
      const idx = nextIdx++;
      results[idx] = await enrichSingleListing(list[idx], sharedDeps);
      doneCount++;
      if (typeof d.onProgress === 'function') {
        try {
          d.onProgress({ completed: doneCount, total: list.length, listing: results[idx] });
        } catch (cbErr) {
          emitLog(d, 'warn', 'enrich_progress_callback_error', { error: cbErr && cbErr.message ? cbErr.message : String(cbErr) }, { runId });
        }
      }
    }
  }

  const workers = [];
  for (let w = 0; w < Math.min(concurrency, list.length); w++) {
    workers.push(worker());
  }
  await Promise.all(workers);

  if (parcelStorage && parcelCacheMap && parcelCacheDirty.dirty) {
    saveParcelCacheMap(parcelStorage, parcelCacheMap, d.parcelCacheMaxEntries || PARCEL_CACHE_MAX_ENTRIES, d);
  }

  let gisCallMs = null;
  let gisFeatures = 0;
  let gisInside = 0;
  if (overApi && marketEngine) {
    const verifiedItems = results.filter(
      (r) => r && r.gov && r.gov.status === 'verified' && Number.isFinite(r.gov.lon) && Number.isFinite(r.gov.lat)
    );
    const coords = verifiedItems.map((r) => ({ lon: r.gov.lon, lat: r.gov.lat }));

    if (coords.length > 0) {
      let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
      for (let i = 0; i < coords.length; i++) {
        if (coords[i].lon < minLon) minLon = coords[i].lon;
        if (coords[i].lat < minLat) minLat = coords[i].lat;
        if (coords[i].lon > maxLon) maxLon = coords[i].lon;
        if (coords[i].lat > maxLat) maxLat = coords[i].lat;
      }

      const primaryCity = resolveCanonicalCity(d.city || (verifiedItems[0] && verifiedItems[0].city) || '');
      const canonicalBbox = d.cityBbox || (d.useCanonicalCityBbox !== false ? getCanonicalCityBbox(primaryCity) : null);
      if (canonicalBbox) {
        minLon = Math.min(minLon, Number(canonicalBbox.minLon));
        minLat = Math.min(minLat, Number(canonicalBbox.minLat));
        maxLon = Math.max(maxLon, Number(canonicalBbox.maxLon));
        maxLat = Math.max(maxLat, Number(canonicalBbox.maxLat));
      }

      const pad = canonicalBbox ? 0.002 : 0.008;
      let gisRes = { ok: false, data: null };
      const tGis = Date.now();
      const nowMs = typeof d.nowMs === 'number' ? d.nowMs : Date.now();
      const gisCacheKey = primaryCity || [minLon.toFixed(3), minLat.toFixed(3), maxLon.toFixed(3), maxLat.toFixed(3)].join(',');

      let servedFromGisAdapter = false;
      if (!d.bypassGisCache && d.gisCacheAdapter && typeof d.gisCacheAdapter.get === 'function') {
        try {
          const cachedFc = await d.gisCacheAdapter.get(gisCacheKey, nowMs);
          if (cachedFc && Array.isArray(cachedFc.features)) {
            gisRes = { ok: true, data: cachedFc, fromCache: true, retries: 0 };
            servedFromGisAdapter = true;
          }
        } catch (err) {
          emitLog(d, 'warn', 'gis_adapter_read_error', { gisCacheKey, error: err && err.message ? err.message : String(err) }, { runId });
        }
      }

      if (!servedFromGisAdapter) {
        try {
          if (typeof overApi.getUrbanRenewalPolygonsInBbox === 'function') {
            const gisReqOpts = { runId };
            if (d.bypassHttpCache) gisReqOpts.bypassCache = true;
            gisRes = await overApi.getUrbanRenewalPolygonsInBbox(minLon - pad, minLat - pad, maxLon + pad, maxLat + pad, gisReqOpts);
          } else if (typeof overApi.getUrbanRenewalPolygons === 'function') {
            const centerLon = (minLon + maxLon) / 2;
            const centerLat = (minLat + maxLat) / 2;
            const delta = Math.max(0.008, (maxLon - minLon) / 2 + pad, (maxLat - minLat) / 2 + pad);
            const gisReqOpts = { delta, runId };
            if (d.bypassHttpCache) gisReqOpts.bypassCache = true;
            gisRes = await overApi.getUrbanRenewalPolygons(centerLon, centerLat, gisReqOpts);
          }
        } catch (gisErr) {
          emitLog(d, 'error', 'gis_prefetch_exception', { error: gisErr && gisErr.message ? gisErr.message : String(gisErr) }, { runId });
          gisRes = { ok: false, data: null, error: gisErr && gisErr.message ? gisErr.message : String(gisErr) };
        }
        if (gisRes && gisRes.ok && gisRes.data && d.gisCacheAdapter && typeof d.gisCacheAdapter.set === 'function') {
          try {
            await d.gisCacheAdapter.set(gisCacheKey, gisRes.data, nowMs);
          } catch (err) {
            emitLog(d, 'warn', 'gis_adapter_write_error', { gisCacheKey, error: err && err.message ? err.message : String(err) }, { runId });
          }
        }
      }

      gisCallMs = Date.now() - tGis;
      if (gisRes && gisRes.retries) runStats.retries += gisRes.retries;

      if (!gisRes || !gisRes.ok || !gisRes.data) {
        runStats.apiErrors++;
        emitLog(d, 'error', 'gis_prefetch_failed', { error: gisRes && gisRes.error ? gisRes.error : 'Empty GIS response', gisCallMs }, { runId, durationMs: gisCallMs });
      } else {
        gisFeatures = Array.isArray(gisRes.data.features) ? gisRes.data.features.length : 0;
        emitLog(d, 'info', 'gis_prefetch_ok', {
          city: primaryCity || null,
          features: gisFeatures,
          coordsChecked: coords.length,
          fromCache: Boolean(gisRes.fromCache)
        }, { runId, durationMs: gisCallMs });
      }

      for (let i = 0; i < results.length; i++) {
        const item = results[i];
        if (!item || !item.gov || item.gov.status !== 'verified') continue;
        if (!Number.isFinite(item.gov.lon) || !Number.isFinite(item.gov.lat)) continue;

        if (!gisRes || !gisRes.ok || !gisRes.data) {
          item.gov.gisStatus = item.gov.hasCombinationDeal ? 'combination_signal' : 'gis_error';
          continue;
        }

        const gisMatches = marketEngine.findUrbanRenewalMatches(item.gov.lon, item.gov.lat, gisRes.data);
        const gisComplex = gisMatches.inside.length > 0 ? gisMatches.inside[0] : null;
        let gisStatus = 'outside';
        if (gisComplex && gisComplex.approvalDate) {
          gisStatus = 'approved';
          gisInside++;
        } else if (gisComplex) {
          gisStatus = 'declared_in_progress';
          gisInside++;
        } else if (item.gov.hasCombinationDeal) {
          gisStatus = 'combination_signal';
        }

        item.gov.gisStatus = gisStatus;
        item.gov.gisComplex = gisComplex;
        item.gov.nearbyComplexes = gisMatches.nearby || [];
      }
    }
  }

  const verifiedCount = results.filter((r) => r && r.gov && r.gov.status === 'verified').length;
  const unverifiedCount = results.length - verifiedCount;
  const totalLookups = runStats.cacheHits + runStats.cacheMisses;
  const scorecard = {
    runId,
    total: results.length,
    verified: verifiedCount,
    unverified: unverifiedCount,
    apiErrors: runStats.apiErrors,
    retries: runStats.retries,
    cacheHits: runStats.cacheHits,
    cacheMisses: runStats.cacheMisses,
    cacheHitRate: totalLookups > 0 ? Math.round((runStats.cacheHits / totalLookups) * 1000) / 10 : 0,
    gisCallMs,
    gisFeatures,
    gisInside,
    benchmarksLoaded,
    elapsedMs: Date.now() - tStart
  };

  if (logger && runId && typeof logger.endRun === 'function') {
    logger.endRun(runId, scorecard);
  }
  if (typeof d.onScorecard === 'function') {
    try {
      d.onScorecard(scorecard);
    } catch (scErr) {
      emitLog(d, 'warn', 'scorecard_callback_error', { error: scErr && scErr.message ? scErr.message : String(scErr) }, { runId });
    }
  }

  Object.defineProperty(results, 'scorecard', { value: scorecard, enumerable: false, configurable: true });
  return results;
}

const SEVERE_RED_FLAG_MATCHERS = [
  { label: 'דייר מוגן', re: /דייר(?:ים)?\s*מוג(?:ן|נים)/ },
  { label: 'דמי מפתח', re: /דמי\s*מפתח/ },
  { label: 'זכות מגורים', re: /זכות\s*מגורים/ },
  { label: 'ללא שכירות', re: /ללא\s*שכירות/ },
  { label: 'לכל החיים', re: /לכל\s*החיים/ },
  { label: 'בעלות חלקית', re: /בעלות\s*חלקית/ },
  { label: 'חלק מדירה', re: /חלק\s*מ(?:ה)?דירה/ },
  { label: 'שותפות במושע', re: /שותפות\s*במושע/ }
];

const PB_MENTION_RE = /(?:פינוי[\s-]*בינוי|התחדשות\s*עירונית|תמ["״']א|פ["״']ב|תב["״']ע|מתחם\s*מאושר)/;

export function detectSevereRedFlags(item) {
  if (!item || typeof item !== 'object') {
    return { hasSevereRedFlag: false, matchedFlags: [] };
  }
  const sources = [];
  if (item.llm && Array.isArray(item.llm.red_flags)) {
    for (let i = 0; i < item.llm.red_flags.length; i++) {
      sources.push(stripNegatedRiskPhrases(item.llm.red_flags[i]));
    }
  }
  if (item.description) {
    sources.push(stripNegatedRiskPhrases(item.description));
  }

  const matched = new Set();
  for (let i = 0; i < sources.length; i++) {
    const txt = sources[i];
    if (!txt) continue;
    for (let j = 0; j < SEVERE_RED_FLAG_MATCHERS.length; j++) {
      const m = SEVERE_RED_FLAG_MATCHERS[j];
      if (m.re.test(txt)) {
        matched.add(m.label);
      }
    }
  }
  const matchedFlags = Array.from(matched);
  return {
    hasSevereRedFlag: matchedFlags.length > 0,
    matchedFlags
  };
}

export function isSilentGisAlphaListing(item) {
  if (!item || item.disqualified || item.isSuspiciousPrice || item.isLikelyDuplicate) return false;
  const severe = item.hasSevereRedFlag !== undefined
    ? Boolean(item.hasSevereRedFlag)
    : detectSevereRedFlags(item).hasSevereRedFlag;
  if (severe) return false;
  const gisStatus = item.gov?.gisStatus;
  if (gisStatus !== 'approved' && gisStatus !== 'declared_in_progress') return false;
  if (item.llm) {
    return item.llm.pb_stage_claimed === 'none';
  }
  const desc = trimStr(item.description);
  if (!desc) return false;
  return !PB_MENTION_RE.test(desc);
}

export function scoreAndRankListings(enrichedListings, config = {}) {
  const cfg = {
    runSimulation: null,
    neighborhoodNewPpsqm: 0,
    extraInteriorSqm: 12,
    offPlanDiscountPct: 0,
    waitHorizons: DEFAULT_WAIT_HORIZONS,
    conservativeAppreciation: 0,
    equityPct: 25,
    mortgageRate: 3.75,
    stockReturn: 10.0,
    grossRentYieldPct: 3.1,
    taxProfile: 'single',
    calcIsraeliPurchaseTax,
    sellingCostPct: 2.0,
    exitFee: 18000,
    stockTax: 25,
    cashflowDca: true,
    ...(config || {})
  };

  const horizons = { ...DEFAULT_WAIT_HORIZONS, ...(cfg.waitHorizons || {}) };
  const discountMult = 1 - (Number(cfg.offPlanDiscountPct) || 0) / 100;
  const fallbackNewPpsqm = (Number(cfg.neighborhoodNewPpsqm) || 0) * discountMult;
  const list = Array.isArray(enrichedListings) ? enrichedListings : [];

  const dupBestBySig = new Map();
  for (let i = 0; i < list.length; i++) {
    const it = list[i];
    if (!it || !it.price || !it.sqm) continue;
    const sig = [trimStr(it.city), trimStr(it.neighbourhood), Math.round(it.price), Math.round(it.sqm), Number(it.rooms) || 0].join('|');
    const prevIdx = dupBestBySig.get(sig);
    if (prevIdx === undefined) {
      dupBestBySig.set(sig, i);
    } else {
      const prev = list[prevIdx];
      const prevScore = (prev.hasExactAddress ? 4 : 0) + (prev.street ? 2 : 0) + (trimStr(prev.description).length > 10 ? 1 : 0);
      const curScore = (it.hasExactAddress ? 4 : 0) + (it.street ? 2 : 0) + (trimStr(it.description).length > 10 ? 1 : 0);
      if (curScore > prevScore) dupBestBySig.set(sig, i);
    }
  }

  const scored = list.map((item, idx) => {
    const gov = item.gov || { ageClass: 'unknown', gisStatus: 'unknown', askingVsCompsPct: null };
    const reasons = [];
    const dataQualityWarnings = [];
    let disqualified = false;
    let disqualifyReason = '';

    if (!item.price || item.price < 500000 || !item.sqm || item.sqm < 20) {
      disqualified = true;
      disqualifyReason = 'חסר מחיר או שטח תקין';
    } else if (gov.ageClass === 'already_new_or_renewed') {
      disqualified = true;
      disqualifyReason = gov.isMixedEra
        ? 'הבניין כבר עבר התחדשות עירונית'
        : 'בניין חדש (2015+) — לא מועמד לפ"ב';
    }

    const rawNewPpsqm = (gov.neighborhoodNewPpsqm && gov.neighborhoodNewPpsqm > 0)
      ? gov.neighborhoodNewPpsqm
      : (Number(cfg.neighborhoodNewPpsqm) || 0);
    const effectiveNewPpsqm = rawNewPpsqm * discountMult;
    const refOldPpsqm = (gov.neighborhoodOldPpsqm && gov.neighborhoodOldPpsqm > 0)
      ? gov.neighborhoodOldPpsqm
      : ((gov.parcelMedianPpsqm && gov.parcelMedianPpsqm > 0) ? gov.parcelMedianPpsqm : (fallbackNewPpsqm > 0 ? fallbackNewPpsqm * 0.78 : 28000));

    let isSuspiciousPrice = false;
    if (!disqualified && item.askingPpsqm > 0 && refOldPpsqm > 0 && item.askingPpsqm < refOldPpsqm * 0.55) {
      isSuspiciousPrice = true;
      const pctBelow = Math.round(((item.askingPpsqm - refOldPpsqm) / refOldPpsqm) * 100);
      dataQualityWarnings.push('מחיר חריג (' + pctBelow + '% מול שוק) — בדוק דייר מוגן / זכות מגורים / שותפות');
    }

    const dupSig = item.price && item.sqm
      ? [trimStr(item.city), trimStr(item.neighbourhood), Math.round(item.price), Math.round(item.sqm), Number(item.rooms) || 0].join('|')
      : '';
    const isLikelyDuplicate = Boolean(dupSig && dupBestBySig.has(dupSig) && dupBestBySig.get(dupSig) !== idx);
    if (isLikelyDuplicate) {
      dataQualityWarnings.push('כפילות מתווך משוערת');
    }

    let effectiveSqm = item.sqm;
    let isSqmInflated = false;
    if (!disqualified && item.sqm > 0) {
      if (gov.parcelSameRoomMedianSqm && gov.sqmInflationPct !== null && gov.sqmInflationPct >= 25) {
        isSqmInflated = true;
        effectiveSqm = Math.round(gov.parcelSameRoomMedianSqm * 1.15);
        dataQualityWarnings.push(
          'שטח יד2 מנופח (+' + Math.round(gov.sqmInflationPct) + '% מול רשות המסים: ' +
          Math.round(gov.parcelSameRoomMedianSqm) + ' מ"ר) — חושב שמרנית לפי ' + effectiveSqm + ' מ"ר'
        );
      } else if (item.rooms > 0 && ((item.rooms <= 3 && item.sqm >= 95) || (item.rooms <= 3.5 && item.sqm >= 105))) {
        isSqmInflated = true;
        effectiveSqm = Math.round(item.rooms * 24);
        dataQualityWarnings.push(
          'שטח חשוד ל-' + item.rooms + ' חד׳ (' + item.sqm + ' מ"ר) — חושב שמרנית לפי ' + effectiveSqm + ' מ"ר'
        );
      }
    }

    const llmExtra = item.llm && Number(item.llm.claimed_extra_sqm) > 0 && Number(item.llm.claimed_extra_sqm) <= 45
      ? Number(item.llm.claimed_extra_sqm)
      : null;
    const usedExtraSqm = llmExtra !== null ? llmExtra : (Number(cfg.extraInteriorSqm) || 12);

    let inferredPbYear = null;
    let noPb = false;
    if (disqualified || gov.ageClass === 'mid_age') {
      noPb = true;
      if (gov.ageClass === 'mid_age') reasons.push('בניין ביניים (1981–2014) — ללא הנחת פ"ב');
    } else if (gov.gisStatus === 'approved') {
      inferredPbYear = horizons.approved;
      reasons.push('מתחם פ"ב מאושר ב-GIS (' + horizons.approved + ' ש׳)');
    } else if (gov.gisStatus === 'declared_in_progress' || gov.gisStatus === 'combination_signal') {
      inferredPbYear = horizons.inProgress;
      reasons.push(gov.gisStatus === 'combination_signal' ? 'זוהתה עסקת קומבינציה (' + horizons.inProgress + ' ש׳)' : 'מתחם פ"ב בהליך GIS (' + horizons.inProgress + ' ש׳)');
    } else {
      inferredPbYear = horizons.outsideOld;
      reasons.push(gov.ageClass === 'verified_old' ? 'בניין ישן מאומת מחוץ ל-GIS (' + horizons.outsideOld + ' ש׳)' : 'כתובת לא מאומתת — אופק שמרני (' + horizons.outsideOld + ' ש׳)');
    }

    const expectedNewValue = !noPb && effectiveNewPpsqm > 0 && effectiveSqm > 0
      ? (effectiveSqm + usedExtraSqm) * effectiveNewPpsqm
      : null;
    const impliedPbUpliftPct = expectedNewValue && item.price > 0
      ? ((expectedNewValue - item.price) / item.price) * 100
      : 0;

    const credibility = evaluateCredibility({ ...item, gov });
    const credibilityStatus = credibility.status;
    const credibilityWarning = credibility.warning || null;
    if (credibilityWarning) {
      reasons.push(credibilityWarning);
    }

    const severeEval = detectSevereRedFlags(item);
    const hasSevereRedFlag = severeEval.hasSevereRedFlag;
    if (hasSevereRedFlag) {
      dataQualityWarnings.push(
        'דגל סיכון חמור (' + severeEval.matchedFlags.join(', ') + ') — חשש לדייר מוגן / בעלות חלקית'
      );
    }

    const isSilentGisAlpha = isSilentGisAlphaListing({
      ...item,
      gov,
      disqualified,
      isSuspiciousPrice,
      isLikelyDuplicate,
      hasSevereRedFlag
    });

    if (item.hasPriceDrop) {
      reasons.push('ירידת מחיר: ' + Math.round(item.priceDeltaIls).toLocaleString('he-IL') + ' ₪');
    }

    let simMetrics = {
      inferredPbYear,
      evalYear: null,
      noPb,
      usedExtraSqm,
      effectiveSqm,
      usedNewPpsqm: Math.round(effectiveNewPpsqm),
      expectedNewValue,
      impliedPbUpliftPct,
      pbIrrPct: null,
      stockIrrPct: null,
      irrSpreadPct: null,
      netAdvantageIls: null,
      noPbIrrPct: null,
      estimatedMonthlyRent: null,
      estimatedBuyCosts: null
    };

    if (!disqualified && typeof cfg.runSimulation === 'function') {
      const equityAmt = Math.round(item.price * (cfg.equityPct / 100));
      const buyTax = cfg.calcIsraeliPurchaseTax(item.price, cfg.taxProfile);
      const buyCosts = Math.round((buyTax + 35000) / 1000) * 1000;
      const monthlyRent = item.monthlyRentEstimate || Math.round((item.price * (cfg.grossRentYieldPct / 100)) / 12 / 100) * 100;
      const evalYear = Math.max(2, Math.min(25, inferredPbYear || 10));

      const baseOverrides = {
        mode: 'yad2',
        propertyPrice: item.price,
        mortgageRate: cfg.mortgageRate,
        stockReturn: cfg.stockReturn,
        capitalSources: [{ id: 1, name: 'הון עצמי', amount: equityAmt, type: 'equity', costRate: 0 }],
        advanced: {
          monthlyRent,
          appreciation: cfg.conservativeAppreciation,
          rentGrowth: 0,
          maintenance: 0,
          buyCosts,
          exitFee: cfg.exitFee,
          sellingCostPct: cfg.sellingCostPct,
          pbUplift: Math.max(0, impliedPbUpliftPct),
          mortgageYears: 25,
          mortgageMethod: 'spitzer',
          pbReplace: 'replace',
          stockTax: cfg.stockTax,
          taxProfile: cfg.taxProfile,
          reCapGainsTax: cfg.taxProfile === 'investor' ? 25 : 0,
          cashflowDca: cfg.cashflowDca,
          pbRentStepUp: true
        }
      };

      const pbSim = cfg.runSimulation({
        ...baseOverrides,
        pbYear: evalYear,
        noPb
      });
      const noPbSim = cfg.runSimulation({
        ...baseOverrides,
        noPb: true
      });

      const rowPb = pbSim.yearsData[evalYear - 1];
      const rowNoPb = noPbSim.yearsData[evalYear - 1];

      simMetrics = {
        inferredPbYear: noPb ? null : evalYear,
        evalYear,
        noPb,
        usedExtraSqm,
        effectiveSqm,
        usedNewPpsqm: Math.round(effectiveNewPpsqm),
        expectedNewValue,
        impliedPbUpliftPct,
        pbIrrPct: rowPb.cagrTotalCapital,
        stockIrrPct: rowPb.cagrStock,
        irrSpreadPct: rowPb.cagrTotalCapital - rowPb.cagrStock,
        netAdvantageIls: rowPb.netWorthRealEstate - rowPb.netWorthStock,
        noPbIrrPct: rowNoPb.cagrTotalCapital,
        estimatedMonthlyRent: monthlyRent,
        estimatedBuyCosts: buyCosts
      };
    }

    const isVerified = gov.status === 'verified';
    let rankTier = 0;
    if (disqualified) rankTier = 3;
    else if (isSuspiciousPrice || isLikelyDuplicate || hasSevereRedFlag) rankTier = 2;
    else if (!isVerified) rankTier = 1;

    let dealGrade = 'D';
    const isGisBacked = gov.gisStatus === 'approved' || gov.gisStatus === 'declared_in_progress' || gov.gisStatus === 'combination_signal';
    if (disqualified) {
      dealGrade = 'Disqualified';
    } else if (isSuspiciousPrice) {
      dealGrade = 'C';
    } else if (simMetrics.irrSpreadPct !== null) {
      if (simMetrics.irrSpreadPct >= 2.0 && isGisBacked) {
        dealGrade = 'A';
      } else if (simMetrics.irrSpreadPct >= 0) {
        dealGrade = 'B';
      } else if (simMetrics.irrSpreadPct >= -2.5) {
        dealGrade = 'C';
      } else {
        dealGrade = 'D';
      }
    }
    if (hasSevereRedFlag && (dealGrade === 'A' || dealGrade === 'B')) {
      dealGrade = 'C';
    }

    return {
      ...item,
      gov,
      disqualified,
      disqualifyReason,
      isSuspiciousPrice,
      isSqmInflated,
      isLikelyDuplicate,
      hasSevereRedFlag,
      severeRedFlags: severeEval.matchedFlags,
      isSilentGisAlpha,
      dataQualityWarnings,
      credibilityStatus,
      credibilityWarning,
      reasons,
      score: {
        ...simMetrics,
        dealGrade,
        isGisBacked,
        rankTier
      }
    };
  });

  scored.sort((a, b) => {
    if (a.score.rankTier !== b.score.rankTier) return a.score.rankTier - b.score.rankTier;
    const sa = a.score.irrSpreadPct !== null ? a.score.irrSpreadPct : -999;
    const sb = b.score.irrSpreadPct !== null ? b.score.irrSpreadPct : -999;
    if (Math.abs(sb - sa) > 0.05) return sb - sa;
    if (a.score.isGisBacked !== b.score.isGisBacked) return a.score.isGisBacked ? -1 : 1;
    const ca = a.gov.askingVsCompsPct !== null ? a.gov.askingVsCompsPct : 999;
    const cb = b.gov.askingVsCompsPct !== null ? b.gov.askingVsCompsPct : 999;
    return ca - cb;
  });

  return scored;
}

function deriveNextStepHe(item) {
  const g = item.gov || {};
  if (g.status !== 'verified') {
    return 'אמת כתובת מלאה ומספר בית (Pass 2) להוצאת גוש/חלקה ובדיקת GIS';
  }
  if (item.credibilityStatus === 'mismatch' || item.credibilityWarning) {
    return 'אמת סטטוס תב"ע במבא"ת — קיימת סתירה בין טענת המודעה למצב ה-GIS';
  }
  if (g.gisStatus === 'approved') {
    const planTag = g.gisComplex?.planName ? ' (' + g.gisComplex.planName + ')' : '';
    return 'הפק נסח טאבו היסטורי ובדוק היתרים במבא"ת' + planTag;
  }
  if (g.gisStatus === 'declared_in_progress') {
    return 'בדוק שלב סטטוטורי במבא"ת, יחס חתימות וזהות יזם מול מנהלת ההתחדשות';
  }
  if (!item.description || trimStr(item.description).length < 10) {
    return 'פתח את המודעה ביד2 (Pass 2) לקריאת התיאור המלא ואיתור דגלים אדומים';
  }
  return 'הפק נסח טאבו, בדוק צו בית משותף והתייעץ לגבי פוטנציאל התחדשות בבניין';
}

function collectPickRisks(item) {
  const risks = [];
  const g = item.gov || {};
  if (item.credibilityWarning) risks.push(item.credibilityWarning);
  if (Array.isArray(item.dataQualityWarnings)) {
    for (let i = 0; i < item.dataQualityWarnings.length; i++) {
      risks.push(item.dataQualityWarnings[i]);
    }
  }
  if (item.llm && Array.isArray(item.llm.red_flags)) {
    for (let i = 0; i < item.llm.red_flags.length; i++) {
      risks.push('LLM: ' + item.llm.red_flags[i]);
    }
  }
  if (g.status !== 'verified') {
    risks.push('כתובת טרם אומתה במרשם רשות המסים');
  } else if (g.gisStatus === 'outside') {
    risks.push('הבניין מחוץ לפוליגון פ"ב מוכרז ב-GIS');
  } else if (g.gisStatus === 'gis_error') {
    risks.push('שגיאת שליפת GIS — נדרש אימות חוזר');
  }
  if (g.ageClass === 'mid_age') {
    risks.push('בניין ביניים (1981–2014) — סיכוי נמוך לפ"ב');
  }
  return Array.from(new Set(risks));
}

export function buildExecutiveVerdict(scoredListings, options = {}) {
  const list = Array.isArray(scoredListings) ? scoredListings : [];
  const maxPicks = Math.max(1, Number(options.maxPicks) || 3);

  let verified = 0;
  let silentAlphaCount = 0;
  let contradictionsCount = 0;
  let severeFlagsCount = 0;
  let duplicatesCount = 0;

  const normalized = list.map((item) => {
    const silentAlpha = item.isSilentGisAlpha !== undefined
      ? Boolean(item.isSilentGisAlpha)
      : isSilentGisAlphaListing(item);
    const cred = item.credibilityStatus === 'mismatch'
      || Boolean(item.credibilityWarning)
      || evaluateCredibility(item).status === 'mismatch';
    const severe = item.hasSevereRedFlag !== undefined
      ? Boolean(item.hasSevereRedFlag)
      : detectSevereRedFlags(item).hasSevereRedFlag;

    if (item.gov?.status === 'verified') verified++;
    if (silentAlpha) silentAlphaCount++;
    if (cred) contradictionsCount++;
    if (severe) severeFlagsCount++;
    if (item.isLikelyDuplicate) duplicatesCount++;

    return {
      item,
      silentAlpha,
      cred,
      severe
    };
  });

  const eligiblePicks = normalized
    .filter(({ item, severe }) => {
      if (!item || item.disqualified) return false;
      if (item.isSuspiciousPrice || item.isLikelyDuplicate || severe) return false;
      const tier = item.score?.rankTier ?? 0;
      return tier <= 1;
    })
    .slice(0, maxPicks)
    .map(({ item, silentAlpha }) => ({
      ...item,
      isSilentGisAlpha: silentAlpha,
      risks: collectPickRisks(item),
      nextStepHe: deriveNextStepHe(item)
    }));

  return {
    topPicks: eligiblePicks,
    counts: {
      total: list.length,
      verified,
      silentAlphaCount,
      contradictionsCount,
      severeFlagsCount,
      duplicatesCount
    }
  };
}

const DealRanker = {
  DEFAULT_WAIT_HORIZONS,
  PARCEL_CACHE_STORAGE_KEY,
  PARCEL_CACHE_TTL_MS,
  PARCEL_CACHE_MAX_ENTRIES,
  CITY_BBOXES,
  resolveCanonicalCity,
  getCanonicalCityBbox,
  compactDealsForCache,
  clearParcelCache,
  getParcelCacheStats,
  parseIsraeliAddress,
  extractYad2ItemId,
  normalizeListing,
  mergeListingSnapshots,
  extractNeighborhoodCandidates,
  prefetchNeighborhoodBenchmarks,
  computeParcelSameRoomMedianSqm,
  enrichListingsWithGovData,
  detectSevereRedFlags,
  isSilentGisAlphaListing,
  scoreAndRankListings,
  buildExecutiveVerdict
};

export default DealRanker;
