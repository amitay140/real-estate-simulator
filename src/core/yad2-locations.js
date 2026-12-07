/**
 * src/core/yad2-locations.js
 * Pure location catalog schema, deterministic serialization, zero-churn merge,
 * autocomplete JSON extraction, and LLM alias reconciliation helpers.
 * Zero Node fs / DOM dependencies.
 */

import { normalizeNeighbourhoodName } from './yad2-parser.js';

export const LOCATIONS_SCHEMA_VERSION = 1;

export const DEFAULT_SEED_LOCATIONS = {
  schemaVersion: 1,
  cities: {
    '8600': {
      name: 'רמת גן',
      pathSlug: 'tel-aviv-area',
      syncedAt: null,
      unmappedOverNames: [],
      neighborhoods: {
        '1477': {
          name: 'מרכז העיר א',
          aliases: ["מרכז העיר א'"],
          source: 'seed',
          verifiedAt: '2026-12-07T00:00:00.000Z'
        }
      }
    }
  }
};

/**
 * @param {unknown} v
 * @returns {number|null}
 */
function toPosInt(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

/**
 * @param {unknown} v
 * @returns {string}
 */
function cleanStr(v) {
  return typeof v === 'string' ? v.trim() : String(v ?? '').trim();
}

/**
 * @param {unknown} rawSlug
 * @returns {string}
 */
export function sanitizePathSlug(rawSlug) {
  const s = cleanStr(rawSlug).replace(/^\/+|\/+$/g, '');
  if (!s || s === 'item' || s === 'map') return '';
  return /^[a-z]{3,}(?:-[a-z]+)*$/i.test(s) ? s.toLowerCase() : '';
}

/**
 * @returns {{ schemaVersion: number, cities: Record<string, any> }}
 */
export function createEmptyLocationsConfig() {
  return { schemaVersion: LOCATIONS_SCHEMA_VERSION, cities: {} };
}

/**
 * Splits a Yad2 autocomplete v2 `fullTitleText` ("שכונת חשמונאים, מרכז העיר א, רמת גן")
 * on the LAST comma so compound neighborhood names with internal commas stay intact.
 * @param {unknown} raw
 * @returns {{ hoodName: string, cityName: string }}
 */
export function parseFullTitleText(raw) {
  const s = cleanStr(raw);
  if (!s) return { hoodName: '', cityName: '' };
  const lastComma = s.lastIndexOf(',');
  if (lastComma > 0) {
    return {
      hoodName: s.slice(0, lastComma).trim(),
      cityName: s.slice(lastComma + 1).trim()
    };
  }
  return { hoodName: s, cityName: '' };
}

/**
 * Deduplicates aliases against canonical name and each other using normalized comparison.
 * @param {unknown} rawAliases
 * @param {string} canonicalName
 * @returns {string[]}
 */
function sanitizeAliases(rawAliases, canonicalName) {
  const list = Array.isArray(rawAliases) ? rawAliases : [];
  const canon = cleanStr(canonicalName);
  /** @type {Set<string>} */
  const seen = new Set();
  for (let i = 0; i < list.length; i++) {
    const val = cleanStr(list[i]).slice(0, 100);
    if (!val || val === canon) continue;
    seen.add(val);
  }
  return Array.from(seen).sort((a, b) => a.localeCompare(b, 'he'));
}

/**
 * Collects normalized keys of all mapped canonical names and aliases in a city's neighborhoods map.
 * @param {Record<string, { name: string, aliases?: string[] }>} neighborhoodsObj
 * @returns {Set<string>}
 */
function buildMappedNormSet(neighborhoodsObj) {
  /** @type {Set<string>} */
  const mappedNorms = new Set();
  if (!neighborhoodsObj || typeof neighborhoodsObj !== 'object') return mappedNorms;
  for (const nb of Object.values(neighborhoodsObj)) {
    if (!nb || typeof nb !== 'object') continue;
    const cNorm = normalizeNeighbourhoodName(nb.name);
    if (cNorm) mappedNorms.add(cNorm);
    if (Array.isArray(nb.aliases)) {
      for (let i = 0; i < nb.aliases.length; i++) {
        const aNorm = normalizeNeighbourhoodName(nb.aliases[i]);
        if (aNorm) mappedNorms.add(aNorm);
      }
    }
  }
  return mappedNorms;
}

/**
 * Sanitizes, deduplicates, prunes mapped entries from, and sorts confirmed-unmapped `over.org.il` names.
 * @param {unknown} rawNames
 * @param {Record<string, { name: string, aliases?: string[] }>} neighborhoodsObj
 * @returns {string[]}
 */
function sanitizeUnmappedNames(rawNames, neighborhoodsObj) {
  const list = Array.isArray(rawNames) ? rawNames : [];
  const mappedNorms = buildMappedNormSet(neighborhoodsObj);
  /** @type {Map<string, string>} */
  const seen = new Map();
  for (let i = 0; i < list.length; i++) {
    const val = cleanStr(list[i]).slice(0, 100);
    if (!val) continue;
    const norm = normalizeNeighbourhoodName(val);
    if (!norm || mappedNorms.has(norm) || seen.has(norm)) continue;
    seen.set(norm, val);
  }
  return Array.from(seen.values()).sort((a, b) => a.localeCompare(b, 'he'));
}

/**
 * @param {string[]} a
 * @param {string[]} b
 * @returns {boolean}
 */
function arraysEqual(a, b) {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

/**
 * Validates and normalizes a raw location catalog config object.
 * @param {unknown} raw
 * @returns {{ schemaVersion: number, cities: Record<string, { name: string, pathSlug: string, syncedAt: string|null, unmappedOverNames: string[], neighborhoods: Record<string, { name: string, aliases: string[], source: string, verifiedAt: string|null }> }> }}
 */
export function sanitizeLocationsConfig(raw) {
  const out = createEmptyLocationsConfig();
  const srcCities = raw && typeof raw === 'object' && /** @type {any} */ (raw).cities && typeof /** @type {any} */ (raw).cities === 'object'
    ? /** @type {any} */ (raw).cities
    : {};

  for (const [rawCityKey, rawCity] of Object.entries(srcCities)) {
    const cityCode = toPosInt(rawCityKey);
    if (!cityCode || !rawCity || typeof rawCity !== 'object') continue;
    const cKey = String(cityCode);
    const cityName = cleanStr(rawCity.name).slice(0, 80);
    const pathSlug = sanitizePathSlug(rawCity.pathSlug);
    const syncedAt = typeof rawCity.syncedAt === 'string' && rawCity.syncedAt.trim() ? rawCity.syncedAt.trim() : null;
    /** @type {Record<string, { name: string, aliases: string[], source: string, verifiedAt: string|null }>} */
    const neighborhoods = {};

    const rawNbs = rawCity.neighborhoods && typeof rawCity.neighborhoods === 'object' ? rawCity.neighborhoods : {};
    for (const [rawNbKey, rawNb] of Object.entries(rawNbs)) {
      const nbId = toPosInt(rawNbKey);
      if (!nbId || !rawNb || typeof rawNb !== 'object') continue;
      const nbName = cleanStr(rawNb.name).slice(0, 100);
      if (!nbName) continue;
      neighborhoods[String(nbId)] = {
        name: nbName,
        aliases: sanitizeAliases(rawNb.aliases, nbName),
        source: cleanStr(rawNb.source) || 'learned',
        verifiedAt: typeof rawNb.verifiedAt === 'string' && rawNb.verifiedAt.trim() ? rawNb.verifiedAt.trim() : null
      };
    }

    out.cities[cKey] = {
      name: cityName,
      pathSlug,
      syncedAt,
      unmappedOverNames: sanitizeUnmappedNames(rawCity.unmappedOverNames, neighborhoods),
      neighborhoods
    };
  }
  return out;
}

/**
 * Converts legacy `{ [cityCode]: { [name]: yad2Id } }` flat map into mergeable records.
 * @param {unknown} flatCatalog
 */
export function convertLegacyCatalogToRecords(flatCatalog) {
  /** @type {Array<{ cityCode: number, yad2Id: number, name: string, source: string }>} */
  const out = [];
  if (!flatCatalog || typeof flatCatalog !== 'object') return out;
  for (const [rawCityKey, nbMap] of Object.entries(flatCatalog)) {
    const cityCode = toPosInt(rawCityKey);
    if (!cityCode || !nbMap || typeof nbMap !== 'object') continue;
    for (const [rawName, rawId] of Object.entries(nbMap)) {
      const yad2Id = toPosInt(rawId);
      const name = cleanStr(rawName);
      if (yad2Id && name) {
        out.push({ cityCode, yad2Id, name, source: 'legacy-db' });
      }
    }
  }
  return out;
}

/**
 * Flattens catalog into `{ [cityCode]: { [nameOrAlias]: yad2Id } }` compatible with `resolveAreaSearch`.
 * @param {unknown} config
 * @returns {Record<string, Record<string, number>>}
 */
export function toFlatCatalog(config) {
  const clean = sanitizeLocationsConfig(config);
  /** @type {Record<string, Record<string, number>>} */
  const flat = {};
  for (const [cityCode, city] of Object.entries(clean.cities)) {
    /** @type {Record<string, number>} */
    const map = {};
    for (const [nbIdStr, nb] of Object.entries(city.neighborhoods)) {
      const nbId = Number(nbIdStr);
      if (!nbId) continue;
      if (nb.name && map[nb.name] === undefined) map[nb.name] = nbId;
      for (let i = 0; i < nb.aliases.length; i++) {
        const alias = nb.aliases[i];
        if (alias && map[alias] === undefined) map[alias] = nbId;
      }
    }
    flat[cityCode] = map;
  }
  return flat;
}

/**
 * @param {unknown} config
 * @param {number|string} cityCode
 * @returns {string}
 */
export function getCityPathSlug(config, cityCode) {
  const key = String(toPosInt(cityCode) || '');
  if (!key || !config || typeof config !== 'object') return '';
  return sanitizePathSlug(/** @type {any} */ (config).cities?.[key]?.pathSlug || '');
}

/**
 * @param {unknown} config
 * @param {number|string} cityCode
 * @returns {boolean}
 */
export function isCitySynced(config, cityCode) {
  const key = String(toPosInt(cityCode) || '');
  if (!key || !config || typeof config !== 'object') return false;
  return Boolean(/** @type {any} */ (config).cities?.[key]?.syncedAt);
}

/**
 * Returns confirmed-unmapped over.org.il neighborhood names stored for a city.
 * @param {unknown} config
 * @param {number|string} cityCode
 * @returns {string[]}
 */
export function getCityUnmappedOverNames(config, cityCode) {
  const key = String(toPosInt(cityCode) || '');
  if (!key || !config || typeof config !== 'object') return [];
  const rawCity = /** @type {any} */ (config).cities?.[key];
  if (!rawCity || typeof rawCity !== 'object') return [];
  return sanitizeUnmappedNames(rawCity.unmappedOverNames, rawCity.neighborhoods || {});
}

/**
 * Checks whether an over.org.il neighborhood name is already recorded as unmapped in Yad2 for a city.
 * @param {unknown} config
 * @param {number|string} cityCode
 * @param {unknown} name
 * @returns {boolean}
 */
export function isOverNameKnownUnmapped(config, cityCode, name) {
  const norm = normalizeNeighbourhoodName(name);
  if (!norm) return false;
  const unmapped = getCityUnmappedOverNames(config, cityCode);
  return unmapped.some((u) => normalizeNeighbourhoodName(u) === norm);
}

/**
 * Summarizes city sync coverage against an authoritative list of over.org.il neighborhood names.
 * Note: For legacy synced cities where `unmappedOverNames` is empty and unmatched names remain,
 * `pendingCount > 0` and `allResolvedOrChecked === false` so a fresh sync can still run.
 * @param {unknown} config
 * @param {number|string} cityCode
 * @param {string[]} [overNames]
 * @returns {{ synced: boolean, syncedAt: string|null, totalOverCount: number, mappedCount: number, unmappedCount: number, pendingCount: number, yad2Count: number, allResolvedOrChecked: boolean }}
 */
export function getCitySyncStatus(config, cityCode, overNames = []) {
  const clean = sanitizeLocationsConfig(config);
  const key = String(toPosInt(cityCode) || '');
  const city = key ? clean.cities[key] : null;
  const syncedAt = city?.syncedAt || null;
  const synced = Boolean(syncedAt);
  const yad2Count = city ? Object.keys(city.neighborhoods).length : 0;

  const mappedNorms = city ? buildMappedNormSet(city.neighborhoods) : new Set();
  const unmappedNorms = new Set(
    (city?.unmappedOverNames || []).map((n) => normalizeNeighbourhoodName(n)).filter(Boolean)
  );

  /** @type {Set<string>} */
  const seenOver = new Set();
  const list = Array.isArray(overNames) ? overNames : [];
  let mappedCount = 0;
  let unmappedCount = 0;
  let pendingCount = 0;

  for (let i = 0; i < list.length; i++) {
    const norm = normalizeNeighbourhoodName(list[i]);
    if (!norm || seenOver.has(norm)) continue;
    seenOver.add(norm);
    if (mappedNorms.has(norm)) {
      mappedCount++;
    } else if (unmappedNorms.has(norm)) {
      unmappedCount++;
    } else {
      pendingCount++;
    }
  }

  const totalOverCount = seenOver.size;
  const allResolvedOrChecked = synced && pendingCount === 0;

  return {
    synced,
    syncedAt,
    totalOverCount,
    mappedCount,
    unmappedCount,
    pendingCount,
    yad2Count,
    allResolvedOrChecked
  };
}

/**
 * Returns sorted neighborhood entries for a city.
 * @param {unknown} config
 * @param {number|string} cityCode
 * @returns {Array<{ yad2Id: number, name: string, aliases: string[], source: string }>}
 */
export function listCityNeighborhoodEntries(config, cityCode) {
  const clean = sanitizeLocationsConfig(config);
  const key = String(toPosInt(cityCode) || '');
  const city = key ? clean.cities[key] : null;
  if (!city) return [];
  return Object.entries(city.neighborhoods)
    .map(([idStr, nb]) => ({
      yad2Id: Number(idStr),
      name: nb.name,
      aliases: nb.aliases.slice(),
      source: nb.source
    }))
    .sort((a, b) => a.yad2Id - b.yad2Id);
}

/**
 * Zero-churn merge of location records into the catalog.
 * Only sets `changed: true` or updates timestamps when new IDs, names, aliases, slugs, or sync markers change.
 * @param {unknown} config
 * @param {Array<{ cityCode: number|string, cityName?: string, pathSlug?: string, yad2Id?: number|string|null, name?: string, aliases?: string[], source?: string }>} records
 * @param {{ nowIso?: string, markCitySyncedCode?: number|string|null, forceSyncTimestamp?: boolean, replaceUnmappedOverNames?: { cityCode: number|string, cityName?: string, pathSlug?: string, names: string[] } | null }} [options]
 */
export function mergeLocationRecords(config, records, options = {}) {
  const opts = options || {};
  const nowIso = typeof opts.nowIso === 'string' && opts.nowIso.trim() ? opts.nowIso.trim() : new Date().toISOString();
  const nextConfig = sanitizeLocationsConfig(config);
  const list = Array.isArray(records) ? records : [];

  let changed = false;
  let addedCount = 0;
  let updatedCount = 0;
  let aliasesAdded = 0;
  /** @type {Set<string>} */
  const unmappedChangedCities = new Set();
  /** @type {Array<{ cityCode: number, yad2Id: number, prevName: string, nextName: string }>} */
  const driftEvents = [];

  for (let i = 0; i < list.length; i++) {
    const rec = list[i];
    if (!rec || typeof rec !== 'object') continue;
    const cityCode = toPosInt(rec.cityCode);
    if (!cityCode) continue;
    const cKey = String(cityCode);

    if (!nextConfig.cities[cKey]) {
      nextConfig.cities[cKey] = {
        name: cleanStr(rec.cityName).slice(0, 80),
        pathSlug: sanitizePathSlug(rec.pathSlug),
        syncedAt: null,
        unmappedOverNames: [],
        neighborhoods: {}
      };
      changed = true;
    } else {
      const cityObj = nextConfig.cities[cKey];
      const nextCityName = cleanStr(rec.cityName).slice(0, 80);
      if (nextCityName && !cityObj.name) {
        cityObj.name = nextCityName;
        changed = true;
      }
      const nextSlug = sanitizePathSlug(rec.pathSlug);
      if (nextSlug && cityObj.pathSlug !== nextSlug) {
        cityObj.pathSlug = nextSlug;
        changed = true;
      }
    }

    const nbId = toPosInt(rec.yad2Id);
    const recName = cleanStr(rec.name).slice(0, 100);
    const recAliases = Array.isArray(rec.aliases) ? rec.aliases : [];
    const recSource = cleanStr(rec.source) || 'learned';
    if (!nbId || (!recName && recAliases.length === 0)) continue;

    const cityNbs = nextConfig.cities[cKey].neighborhoods;
    const nbKey = String(nbId);
    const existing = cityNbs[nbKey];

    if (!existing) {
      if (!recName) continue;
      cityNbs[nbKey] = {
        name: recName,
        aliases: sanitizeAliases(recAliases, recName),
        source: recSource,
        verifiedAt: nowIso
      };
      addedCount++;
      changed = true;
      continue;
    }

    // Drift detection when an authoritative source reports a different canonical name for an existing ID
    if (
      recName &&
      recSource !== 'alias-only' &&
      normalizeNeighbourhoodName(existing.name) !== normalizeNeighbourhoodName(recName)
    ) {
      driftEvents.push({
        cityCode,
        yad2Id: nbId,
        prevName: existing.name,
        nextName: recName
      });
      const prevAliases = existing.aliases.concat([existing.name], recAliases);
      existing.name = recName;
      existing.aliases = sanitizeAliases(prevAliases, recName);
      existing.source = recSource;
      existing.verifiedAt = nowIso;
      updatedCount++;
      changed = true;
      continue;
    }

    // Merge only truly new aliases without churning verifiedAt
    const mergedAliases = sanitizeAliases(existing.aliases.concat(recAliases), existing.name);
    if (mergedAliases.length > existing.aliases.length) {
      aliasesAdded += (mergedAliases.length - existing.aliases.length);
      existing.aliases = mergedAliases;
      changed = true;
    }
  }

  // Prune any confirmed-unmapped names that now match a newly discovered neighborhood or alias
  for (const [cKey, cityObj] of Object.entries(nextConfig.cities)) {
    if (cityObj.unmappedOverNames.length > 0) {
      const pruned = sanitizeUnmappedNames(cityObj.unmappedOverNames, cityObj.neighborhoods);
      if (!arraysEqual(pruned, cityObj.unmappedOverNames)) {
        cityObj.unmappedOverNames = pruned;
        unmappedChangedCities.add(cKey);
        changed = true;
      }
    }
  }

  // Optionally replace the confirmed-unmapped over.org.il names list after a complete audit
  if (opts.replaceUnmappedOverNames && typeof opts.replaceUnmappedOverNames === 'object') {
    const rCode = toPosInt(opts.replaceUnmappedOverNames.cityCode);
    if (rCode) {
      const rKey = String(rCode);
      if (!nextConfig.cities[rKey] && cleanStr(opts.replaceUnmappedOverNames.cityName)) {
        nextConfig.cities[rKey] = {
          name: cleanStr(opts.replaceUnmappedOverNames.cityName).slice(0, 80),
          pathSlug: sanitizePathSlug(opts.replaceUnmappedOverNames.pathSlug),
          syncedAt: null,
          unmappedOverNames: [],
          neighborhoods: {}
        };
        changed = true;
      }
      if (nextConfig.cities[rKey]) {
        const target = nextConfig.cities[rKey];
        const nextUnmapped = sanitizeUnmappedNames(opts.replaceUnmappedOverNames.names, target.neighborhoods);
        if (!arraysEqual(nextUnmapped, target.unmappedOverNames)) {
          target.unmappedOverNames = nextUnmapped;
          unmappedChangedCities.add(rKey);
          changed = true;
        }
      }
    }
  }

  const syncCode = toPosInt(opts.markCitySyncedCode);
  if (syncCode && nextConfig.cities[String(syncCode)]) {
    const sKey = String(syncCode);
    const targetCity = nextConfig.cities[sKey];
    const nbCount = Object.keys(targetCity.neighborhoods).length;
    if (nbCount > 0 || targetCity.unmappedOverNames.length > 0 || opts.forceSyncTimestamp) {
      const shouldUpdateSyncTs =
        !targetCity.syncedAt ||
        Boolean(opts.forceSyncTimestamp) ||
        addedCount > 0 ||
        updatedCount > 0 ||
        aliasesAdded > 0 ||
        unmappedChangedCities.has(sKey);
      if (shouldUpdateSyncTs && targetCity.syncedAt !== nowIso) {
        targetCity.syncedAt = nowIso;
        changed = true;
      }
    }
  }

  return {
    nextConfig,
    changed,
    addedCount,
    updatedCount,
    aliasesAdded,
    driftEvents
  };
}

/**
 * Produces canonical sorted JSON so diffs are deterministic and clean.
 * @param {unknown} config
 * @returns {string}
 */
export function serializeLocationsConfig(config) {
  const clean = sanitizeLocationsConfig(config);
  /** @type {Record<string, any>} */
  const sortedCities = {};
  const cityKeys = Object.keys(clean.cities).sort((a, b) => Number(a) - Number(b));

  for (let i = 0; i < cityKeys.length; i++) {
    const cKey = cityKeys[i];
    const c = clean.cities[cKey];
    /** @type {Record<string, any>} */
    const sortedNbs = {};
    const nbKeys = Object.keys(c.neighborhoods).sort((a, b) => Number(a) - Number(b));
    for (let j = 0; j < nbKeys.length; j++) {
      const nKey = nbKeys[j];
      const nb = c.neighborhoods[nKey];
      sortedNbs[nKey] = {
        name: nb.name,
        aliases: sanitizeAliases(nb.aliases, nb.name),
        source: nb.source,
        verifiedAt: nb.verifiedAt
      };
    }
    const serializedCity = {
      name: c.name,
      pathSlug: c.pathSlug,
      syncedAt: c.syncedAt
    };
    const cleanUnmapped = sanitizeUnmappedNames(c.unmappedOverNames, sortedNbs);
    if (cleanUnmapped.length > 0) {
      /** @type {any} */ (serializedCity).unmappedOverNames = cleanUnmapped;
    }
    /** @type {any} */ (serializedCity).neighborhoods = sortedNbs;
    sortedCities[cKey] = serializedCity;
  }

  return JSON.stringify({
    schemaVersion: LOCATIONS_SCHEMA_VERSION,
    cities: sortedCities
  }, null, 2) + '\n';
}

/**
 * Extracts normalized `{ cityCode, cityName, pathSlug, yad2Id, name, source }` records
 * from Yad2 autocomplete, search-options, or `__NEXT_DATA__` payloads.
 * @param {any[]} payloads
 * @param {{ fallbackCityCode?: number|string|null, fallbackCityName?: string, pathSlug?: string }} [options]
 */
export function extractLocationsFromAutocompletePayloads(payloads, options = {}) {
  const list = Array.isArray(payloads) ? payloads : [payloads];
  const opts = options || {};
  const fallbackCityCode = toPosInt(opts.fallbackCityCode);
  const fallbackCityName = cleanStr(opts.fallbackCityName);
  const fallbackSlug = sanitizePathSlug(opts.pathSlug);

  /** @type {Map<string, { cityCode: number, cityName: string, pathSlug: string, yad2Id: number, name: string, source: string }>} */
  const out = new Map();
  const seenNodes = new Set();

  const addRecord = (cityCodeRaw, cityNameRaw, slugRaw, nbIdRaw, nbNameRaw, source = 'autocomplete') => {
    const cityCode = toPosInt(cityCodeRaw) || fallbackCityCode;
    const yad2Id = toPosInt(nbIdRaw);
    const name = cleanStr(nbNameRaw);
    if (!cityCode || !yad2Id || !name) return;
    const key = `${cityCode}|${yad2Id}`;
    const existing = out.get(key);
    const matchesFallbackCity = Boolean(fallbackCityCode && cityCode === fallbackCityCode);
    const cityName = cleanStr(cityNameRaw) || (matchesFallbackCity ? fallbackCityName : '') || existing?.cityName || '';
    const pathSlug = sanitizePathSlug(slugRaw) || (matchesFallbackCity ? fallbackSlug : '') || existing?.pathSlug || '';
    if (!existing) {
      out.set(key, { cityCode, cityName, pathSlug, yad2Id, name, source });
    } else {
      if (cityName && !existing.cityName) existing.cityName = cityName;
      if (pathSlug && !existing.pathSlug) existing.pathSlug = pathSlug;
    }
  };

  function pickText(val) {
    if (typeof val === 'string') return val.trim();
    if (val && typeof val === 'object') {
      return cleanStr(val.text ?? val.name ?? val.label ?? val.title ?? '');
    }
    return '';
  }

  function walk(node, depth, ctxCityCode, ctxCityName, ctxSlug) {
    if (!node || typeof node !== 'object' || depth > 10 || seenNodes.has(node)) return;
    seenNodes.add(node);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        walk(node[i], depth + 1, ctxCityCode, ctxCityName, ctxSlug);
      }
      return;
    }

    const nodeSlug = sanitizePathSlug(node.areaSlug ?? node.pathSlug ?? node.regionSlug) || ctxSlug;
    let curCityCode = ctxCityCode;
    let curCityName = ctxCityName;

    // Listing-style address object: { city: { id, text }, neighborhood: { id, text } }
    if (node.address && typeof node.address === 'object') {
      const addr = node.address;
      const addrCityId = toPosInt(addr.city?.id ?? addr.cityId);
      const addrCityText = pickText(addr.city);
      const addrNbId = toPosInt(addr.neighborhood?.id ?? addr.neighbourhood?.id);
      const addrNbText = pickText(addr.neighborhood) || pickText(addr.neighbourhood);
      if (addrNbId && addrNbText) {
        addRecord(addrCityId || curCityCode, addrCityText || curCityName, nodeSlug, addrNbId, addrNbText, 'listing');
      }
    }

    // Explicit city container or city object
    const explicitCityId = toPosInt(node.cityId ?? node.city_id ?? node.cityCode ?? node.settlementCode);
    const explicitCityName = cleanStr(node.cityText ?? node.cityName ?? node.city_text ?? pickText(node.city));
    const nodeType = cleanStr(node.type ?? node.entityType ?? node.category).toLowerCase();

    if (explicitCityId) {
      curCityCode = explicitCityId;
      if (explicitCityName) curCityName = explicitCityName;
    } else if (/^city$|^settlement$/.test(nodeType)) {
      const cId = toPosInt(node.id ?? node.value ?? node.code);
      const cText = pickText(node);
      if (cId) curCityCode = cId;
      if (cText) curCityName = cText;
    }

    // Direct neighborhood fields on autocomplete item
    const directNbId = toPosInt(node.hoodId ?? node.hood_id ?? node.neighborhoodId ?? node.neighborhood_id ?? node.neighbourhoodId);
    const explicitDirectNbName = cleanStr(node.hoodText ?? node.hood_text ?? node.neighborhoodText ?? node.neighborhood_text ?? node.title ?? node.text ?? node.name ?? node.label);
    const parsedDirectFullTitle = !explicitDirectNbName && typeof node.fullTitleText === 'string'
      ? parseFullTitleText(node.fullTitleText)
      : null;
    const directNbName = explicitDirectNbName || parsedDirectFullTitle?.hoodName || '';
    const directCityName = curCityName || parsedDirectFullTitle?.cityName || '';
    if (directNbId && directNbName) {
      addRecord(curCityCode, directCityName, nodeSlug, directNbId, directNbName, 'autocomplete');
    } else if (/hood|neighbor|neighbour/.test(nodeType)) {
      const typedId = toPosInt(node.id ?? node.value ?? node.code);
      const typedName = pickText(node) || (typeof node.fullTitleText === 'string' ? parseFullTitleText(node.fullTitleText).hoodName : '');
      const typedCityName = curCityName || (typeof node.fullTitleText === 'string' ? parseFullTitleText(node.fullTitleText).cityName : '');
      const typedCityId = toPosInt(node.cityId ?? node.city_id ?? node.parentId ?? node.parent_id) || curCityCode;
      if (typedId && typedName) {
        addRecord(typedCityId, typedCityName, nodeSlug, typedId, typedName, 'autocomplete');
      }
    }

    // Nested neighborhood arrays under a city entry
    const childArrays = [node.hoods, node.neighborhoods, node.neighbourhoods, node.items, node.suggestions, node.results, node.data];
    for (let i = 0; i < childArrays.length; i++) {
      const arr = childArrays[i];
      if (!arr) continue;
      if (Array.isArray(arr) && (i <= 2)) {
        for (let j = 0; j < arr.length; j++) {
          const entry = arr[j];
          if (entry && typeof entry === 'object') {
            const eId = toPosInt(entry.hoodId ?? entry.hood_id ?? entry.neighborhoodId ?? entry.neighborhood_id ?? entry.id ?? entry.value);
            const explicitEntryName = cleanStr(entry.hoodText ?? entry.hood_text ?? entry.neighborhoodText ?? entry.neighborhood_text ?? pickText(entry));
            const parsedEntryFullTitle = !explicitEntryName && typeof entry.fullTitleText === 'string'
              ? parseFullTitleText(entry.fullTitleText)
              : null;
            const eName = explicitEntryName || parsedEntryFullTitle?.hoodName || '';
            const eCityCode = toPosInt(entry.cityId ?? entry.city_id ?? entry.cityCode ?? entry.settlementCode) || curCityCode;
            const eCityName = cleanStr(entry.cityText ?? entry.cityName) || parsedEntryFullTitle?.cityName || curCityName;
            const eSlug = sanitizePathSlug(entry.areaSlug ?? entry.pathSlug ?? entry.regionSlug) || nodeSlug;
            if (eId && eName) {
              addRecord(eCityCode, eCityName, eSlug, eId, eName, 'autocomplete');
            }
          }
        }
      }
      walk(arr, depth + 1, curCityCode, curCityName, nodeSlug);
    }

    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i++) {
      const val = node[keys[i]];
      if (val && typeof val === 'object') {
        walk(val, depth + 1, curCityCode, curCityName, nodeSlug);
      }
    }
  }

  for (let i = 0; i < list.length; i++) {
    walk(list[i], 0, fallbackCityCode, fallbackCityName, '');
  }
  return Array.from(out.values());
}

/**
 * Builds the one-time LLM prompt to reconcile unmatched over.org.il neighborhood names
 * against canonical Yad2 neighborhood entries for a city.
 * @param {{ cityName: string, cityCode: number|string, overNames: string[], yad2Entries: Array<{ yad2Id: number, name: string, aliases?: string[] }> }} params
 */
export function buildAliasReconciliationPrompt({ cityName, cityCode, overNames, yad2Entries }) {
  const payload = {
    cityName: cleanStr(cityName),
    cityCode: toPosInt(cityCode) || 0,
    unmatchedOverNames: (Array.isArray(overNames) ? overNames : []).slice(0, 80),
    yad2Neighborhoods: (Array.isArray(yad2Entries) ? yad2Entries : []).slice(0, 120).map((e) => ({
      yad2Id: e.yad2Id,
      name: e.name,
      aliases: Array.isArray(e.aliases) ? e.aliases : []
    }))
  };
  return [
    'You are an expert Israeli municipal GIS and real-estate data analyst.',
    'Do NOT call any tools or read any files. Respond ONLY with JSON matching the schema.',
    'Task: Match each official Israeli neighborhood name in `unmatchedOverNames` (from Tax Authority / over.org.il) to the exact corresponding `yad2Id` from `yad2Neighborhoods` for this city.',
    'Rules:',
    '1. ONLY choose a `yad2Id` that explicitly exists in `yad2Neighborhoods`. NEVER invent or guess an ID not listed there.',
    '2. Handle Hebrew spelling variants (e.g. "קרית"/"קריית", geresh/quotes, spaces), known neighborhood synonyms (e.g. "חשמונאים" <-> "מרכז העיר א"), and compound Yad2 buckets (e.g. "נווה יהושע, ערמונים" <-> "נווה יהושע").',
    '3. If a neighborhood has NO clear match in `yad2Neighborhoods`, set `yad2Id: null` and `confidence: 0`. Never force a questionable match.',
    '4. Rate `confidence` between 0 and 1 (use >= 0.80 only when geographically certain).',
    'Input:',
    JSON.stringify(payload, null, 2)
  ].join('\n');
}

/**
 * Anti-hallucination validator for LLM alias reconciliation results.
 * @param {any} rawResult
 * @param {Set<number>|Array<number>} validYad2Ids
 * @param {number} [minConfidence]
 */
export function normalizeAliasReconciliationResult(rawResult, validYad2Ids, minConfidence = 0.75) {
  const idSet = validYad2Ids instanceof Set
    ? validYad2Ids
    : new Set((Array.isArray(validYad2Ids) ? validYad2Ids : []).map((x) => Number(x)).filter((n) => n > 0));

  const rawMatches = Array.isArray(rawResult?.matches) ? rawResult.matches : [];
  /** @type {Map<string, { overName: string, yad2Id: number, confidence: number, reason: string }>} */
  const accepted = new Map();
  let rejectedCount = 0;

  for (let i = 0; i < rawMatches.length; i++) {
    const m = rawMatches[i];
    if (!m || typeof m !== 'object') {
      rejectedCount++;
      continue;
    }
    const overName = cleanStr(m.overName);
    const yad2Id = toPosInt(m.yad2Id);
    const confidence = Number(m.confidence);
    if (!overName || !yad2Id || !idSet.has(yad2Id) || !Number.isFinite(confidence) || confidence < minConfidence) {
      rejectedCount++;
      continue;
    }
    const key = normalizeNeighbourhoodName(overName);
    const prev = accepted.get(key);
    if (!prev || confidence > prev.confidence) {
      accepted.set(key, {
        overName,
        yad2Id,
        confidence: Math.min(1, Math.round(confidence * 100) / 100),
        reason: cleanStr(m.reason).slice(0, 160)
      });
    }
  }

  return {
    matches: Array.from(accepted.values()),
    rejectedCount
  };
}

const Yad2Locations = {
  LOCATIONS_SCHEMA_VERSION,
  DEFAULT_SEED_LOCATIONS,
  sanitizePathSlug,
  parseFullTitleText,
  createEmptyLocationsConfig,
  sanitizeLocationsConfig,
  convertLegacyCatalogToRecords,
  toFlatCatalog,
  getCityPathSlug,
  isCitySynced,
  getCityUnmappedOverNames,
  isOverNameKnownUnmapped,
  getCitySyncStatus,
  listCityNeighborhoodEntries,
  mergeLocationRecords,
  serializeLocationsConfig,
  extractLocationsFromAutocompletePayloads,
  buildAliasReconciliationPrompt,
  normalizeAliasReconciliationResult
};

export default Yad2Locations;
