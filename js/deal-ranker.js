/**
 * js/deal-ranker.js
 * Pure Yad2 Listing Normalizer, Timestamped Snapshot Store, Government Ground-Truth
 * Enricher (via OverAPI + MarketEngine), and Conservative 0%-Appreciation Deal Ranker.
 *
 * Zero DOM dependencies. UMD/global (window.DealRanker / module.exports).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
  }
  root.DealRanker = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (globalRoot) {
  'use strict';

  const DEFAULT_WAIT_HORIZONS = {
    approved: 6,
    inProgress: 8,
    outsideOld: 12
  };

  const PARCEL_CACHE_STORAGE_KEY = 're_sim_parcel_cache_v1';
  const PARCEL_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000; // 30 days
  const PARCEL_CACHE_MAX_ENTRIES = 800; // LRU cap

  function getLogger(deps) {
    return (deps && deps.logger) || (globalRoot && globalRoot.AppLogger) || null;
  }

  function emitLog(deps, level, event, meta, extra) {
    const logger = getLogger(deps);
    if (logger && typeof logger.log === 'function') {
      logger.log(level, 'deal-ranker', event, meta, extra);
    }
  }

  function resolveParcelStorage(deps) {
    if (deps && deps.parcelStorageImpl !== undefined) return deps.parcelStorageImpl;
    try {
      return (globalRoot && globalRoot.localStorage) || null;
    } catch (err) {
      emitLog(deps, 'warn', 'parcel_storage_unavailable', { error: err && err.message ? err.message : String(err) });
      return null;
    }
  }

  function compactDealsForCache(rawDeals) {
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
      keys.sort(function (a, b) {
        const ta = (cacheMap[a] && (cacheMap[a].lastAccessAt || cacheMap[a].cachedAt)) || 0;
        const tb = (cacheMap[b] && (cacheMap[b].lastAccessAt || cacheMap[b].cachedAt)) || 0;
        return tb - ta; // newest accessed kept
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

  function clearParcelCache(storageOverride) {
    const storage = storageOverride !== undefined ? storageOverride : resolveParcelStorage(null);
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

  function getParcelCacheStats(storageOverride, nowMs) {
    const storage = storageOverride !== undefined ? storageOverride : resolveParcelStorage(null);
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

  function trimStr(v) {
    return v === null || v === undefined ? '' : String(v).trim();
  }

  // --- Israeli Address Parser ---
  function parseIsraeliAddress(rawAddress, defaultCity) {
    const fallbackCity = trimStr(defaultCity);
    const raw = trimStr(rawAddress);
    if (!raw) {
      return { street: '', houseNumber: '', suffix: '', city: fallbackCity, hasExactAddress: false };
    }

    // Split by comma: "החשמונאים 10, רמת גן" or "החשמונאים 10, מרכז העיר א, רמת גן"
    const parts = raw.split(',').map(s => s.trim()).filter(Boolean);
    let streetPart = parts[0] || '';
    let city = fallbackCity;
    if (parts.length >= 2) {
      city = parts[parts.length - 1] || fallbackCity;
    }

    // Remove common prefixes ("רחוב ", "רח׳ ", "רח' ")
    streetPart = streetPart.replace(/^(?:רחוב|רח['״׳])\s+/, '').trim();

    // Match trailing house number (optionally with Hebrew letter suffix e.g. "25א" or "25/2")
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

  function extractYad2ItemId(url) {
    const u = trimStr(url);
    if (!u) return '';
    const m = u.match(/\/(?:item|realestate\/item)\/([a-zA-Z0-9_-]+)/);
    return m ? m[1] : '';
  }

  // --- Listing Normalizer ---
  function normalizeListing(raw, options) {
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

    // Strip any stray "רחוב " prefix if passed explicitly
    street = street.replace(/^(?:רחוב|רח['״׳])\s+/, '').trim();
    houseNumber = houseNumber.replace(/[^\d]/g, '');

    // Guard against Yad2 putting the city name in the title when street is hidden ("רמת גן, רמת עמידר, רמת גן")
    if (street && city && street === city) {
      street = '';
    }

    const neighbourhood = trimStr(raw.neighbourhood || raw.neighborhood || opts.defaultNeighbourhood);
    const description = trimStr(raw.description || raw.info_text || raw.notes);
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
      capturedAt,
      monthlyRentEstimate: toNum(raw.monthlyRent || raw.estimatedRent) || null,
      llm: raw.llm || null
    };
  }

  // --- Timestamped Snapshot History Store ---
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

    const nonEmptyDescs = snaps.map(s => trimStr(s.description)).filter(Boolean);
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

  function mergeListingSnapshots(existingListings, incomingRawListings, options) {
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
        byId.set(norm.canonicalId, {
          ...norm,
          firstSeenAt: norm.capturedAt,
          lastSeenAt: norm.capturedAt,
          snapshots: [snap]
        });
        addedCount++;
      } else {
        const lastSnap = existing.snapshots[existing.snapshots.length - 1];
        const prevTs = Date.parse(lastSnap.capturedAt);
        const nextTs = Date.parse(snap.capturedAt);
        const isDifferentDay = Number.isFinite(prevTs) && Number.isFinite(nextTs) && Math.abs(nextTs - prevTs) >= 86400000;

        // Preserve existing description if incoming search-page snapshot has empty description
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
          // Keep snapshots sorted chronologically
          existing.snapshots.sort((a, b) => (Date.parse(a.capturedAt) || 0) - (Date.parse(b.capturedAt) || 0));
          updatedCount++;
        }

        // Update top-level fields without losing enriched fields or Pass-2 description
        existing.description = effectiveDesc;
        if (norm.url) existing.url = norm.url;
        if (norm.street && norm.houseNumber) {
          existing.street = norm.street;
          existing.houseNumber = norm.houseNumber;
          existing.hasExactAddress = norm.hasExactAddress;
          existing.displayAddress = norm.displayAddress;
        }
        if (norm.neighbourhood && !existing.neighbourhood) existing.neighbourhood = norm.neighbourhood;
        if (norm.llm) existing.llm = norm.llm;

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

  // --- Neighborhood Name Normalization & Per-Neighborhood Benchmark Prefetch (Phase 5F) ---
  function extractNeighborhoodCandidates(rawNb) {
    const clean = trimStr(rawNb);
    if (!clean) return [];
    const parts = clean.split(',').map(function (p) {
      return p.trim().replace(/['״׳]+$/g, '').trim();
    }).filter(Boolean);
    // Prefer more specific CBS-style tail tokens (e.g. "שכונת בן גוריון, מרכז העיר ג'" -> ["מרכז העיר ג", "שכונת בן גוריון"])
    return [...new Set(parts.slice().reverse())];
  }

  async function prefetchNeighborhoodBenchmarks(listings, deps) {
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
          }, { maxRows: 200, pageSize: 200 });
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

  function computeParcelSameRoomMedianSqm(rawDeals, targetRooms) {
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

  // --- Ground-Truth Government Enricher (over.org.il + MarketEngine, 1-shot City GIS Prefetch) ---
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
      ageClass: 'unknown', // 'verified_old' | 'mid_age' | 'already_new_or_renewed' | 'unknown'
      gisStatus: 'unknown', // 'approved' | 'declared_in_progress' | 'combination_signal' | 'outside' | 'gis_error' | 'unknown'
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
    const nowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
    const ttlMs = Number(deps.parcelCacheTtlMs) || PARCEL_CACHE_TTL_MS;
    const addrKey = listing.city + '|' + listing.street + '|' + listing.houseNumber;

    // Persistent cross-session Parcel Verification Cache check (30d TTL, LRU 800)
    if (!deps.bypassParcelCache && parcelCacheMap && parcelCacheMap[addrKey]) {
      const cached = parcelCacheMap[addrKey];
      if (cached && cached.dossier && cached.cachedAt && (nowMs - cached.cachedAt) <= ttlMs) {
        cached.lastAccessAt = nowMs;
        if (deps._stats) deps._stats.cacheHits++;
        if (deps._parcelCacheDirty) deps._parcelCacheDirty.dirty = true;
        const dossier = cached.dossier;
        const id = dossier.identity || {};
        const pt = id.point || {};
        const lon = Number(pt.lon);
        const lat = Number(pt.lat);
        const rawDeals = Array.isArray(cached.rawDeals) ? cached.rawDeals : [];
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

        return {
          ...listing,
          gov: {
            status: 'verified',
            fromParcelCache: true,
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
          }
        };
      }
    }

    let addrRes;
    if (addrCache && addrCache.has(addrKey)) {
      if (deps._stats) deps._stats.cacheHits++;
      addrRes = await addrCache.get(addrKey);
    } else {
      if (deps._stats) deps._stats.cacheMisses++;
      const p = overApi.lookupAddress({
        city: listing.city,
        street: listing.street,
        number: listing.houseNumber
      }, { runId: deps.runId || null });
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
    const pt = id.point || {};
    const lon = Number(pt.lon);
    const lat = Number(pt.lat);

    const parcelDealsCache = deps._parcelDealsCache || null;
    const parcelKey = gush && helka ? (gush + '/' + helka) : '';
    let dealsRes = { ok: false, data: [] };
    if (parcelKey) {
      if (parcelDealsCache && parcelDealsCache.has(parcelKey)) {
        dealsRes = await parcelDealsCache.get(parcelKey);
      } else {
        const dp = overApi.getParcelDeals(gush, helka, { limit: 150, runId: deps.runId || null });
        if (parcelDealsCache) parcelDealsCache.set(parcelKey, dp);
        dealsRes = await dp;
        if (dealsRes && dealsRes.retries && deps._stats) deps._stats.retries += dealsRes.retries;
        if (dealsRes && !dealsRes.ok) {
          emitLog(deps, 'warn', 'parcel_deals_fetch_error', { parcelKey, error: dealsRes.error }, { runId: deps.runId || null });
        }
      }
    }

    const rawDeals = dealsRes && dealsRes.ok ? dealsRes.data : [];

    // Save verified dossier + compact parcel deals into persistent Parcel Cache
    if (parcelCacheMap) {
      parcelCacheMap[addrKey] = {
        cachedAt: nowMs,
        lastAccessAt: nowMs,
        dossier,
        rawDeals: compactDealsForCache(rawDeals)
      };
      if (deps._parcelCacheDirty) deps._parcelCacheDirty.dirty = true;
    }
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

    return {
      ...listing,
      gov: {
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
      }
    };
  }

  async function enrichListingsWithGovData(listings, deps) {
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

    // Step 1: Prefetch per-neighborhood 2024-2026 benchmarks once per unique neighborhood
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

    // Step 2: Resolve exact addresses + parcel deals (deduplicated per address/parcel + 30d persistent cache)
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

    // Step 3: 1-Shot City-Wide GIS Urban Renewal Polygon Prefetch (replaces N per-listing GIS calls!)
    let gisCallMs = null;
    let gisFeatures = 0;
    let gisInside = 0;
    if (overApi && marketEngine) {
      const coords = results
        .filter(r => r && r.gov && r.gov.status === 'verified' && Number.isFinite(r.gov.lon) && Number.isFinite(r.gov.lat))
        .map(r => ({ lon: r.gov.lon, lat: r.gov.lat }));

      if (coords.length > 0) {
        let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
        for (let i = 0; i < coords.length; i++) {
          if (coords[i].lon < minLon) minLon = coords[i].lon;
          if (coords[i].lat < minLat) minLat = coords[i].lat;
          if (coords[i].lon > maxLon) maxLon = coords[i].lon;
          if (coords[i].lat > maxLat) maxLat = coords[i].lat;
        }
        const pad = 0.008;
        let gisRes = { ok: false, data: null };
        const tGis = Date.now();
        try {
          if (typeof overApi.getUrbanRenewalPolygonsInBbox === 'function') {
            gisRes = await overApi.getUrbanRenewalPolygonsInBbox(minLon - pad, minLat - pad, maxLon + pad, maxLat + pad, { runId });
          } else if (typeof overApi.getUrbanRenewalPolygons === 'function') {
            const centerLon = (minLon + maxLon) / 2;
            const centerLat = (minLat + maxLat) / 2;
            const delta = Math.max(0.008, (maxLon - minLon) / 2 + pad, (maxLat - minLat) / 2 + pad);
            gisRes = await overApi.getUrbanRenewalPolygons(centerLon, centerLat, { delta, runId });
          }
        } catch (gisErr) {
          emitLog(d, 'error', 'gis_prefetch_exception', { error: gisErr && gisErr.message ? gisErr.message : String(gisErr) }, { runId });
          gisRes = { ok: false, data: null, error: gisErr && gisErr.message ? gisErr.message : String(gisErr) };
        }
        gisCallMs = Date.now() - tGis;
        if (gisRes && gisRes.retries) runStats.retries += gisRes.retries;

        if (!gisRes || !gisRes.ok || !gisRes.data) {
          runStats.apiErrors++;
          emitLog(d, 'error', 'gis_prefetch_failed', { error: gisRes && gisRes.error ? gisRes.error : 'Empty GIS response', gisCallMs }, { runId, durationMs: gisCallMs });
        } else {
          gisFeatures = Array.isArray(gisRes.data.features) ? gisRes.data.features.length : 0;
          emitLog(d, 'info', 'gis_prefetch_ok', { features: gisFeatures, coordsChecked: coords.length, fromCache: Boolean(gisRes.fromCache) }, { runId, durationMs: gisCallMs });
        }

        // Apply instant local Point-in-Polygon across all verified listings
        for (let i = 0; i < results.length; i++) {
          const item = results[i];
          if (!item || !item.gov || item.gov.status !== 'verified') continue;
          if (!Number.isFinite(item.gov.lon) || !Number.isFinite(item.gov.lat)) continue;

          if (!gisRes || !gisRes.ok || !gisRes.data) {
            // Never silently report a failed GIS fetch as 'outside'!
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

    const verifiedCount = results.filter(r => r && r.gov && r.gov.status === 'verified').length;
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

  // --- Built-in Fallback Purchase Tax Helper (delegates to SimEngine when loaded) ---
  function defaultPurchaseTax(price, taxProfile) {
    if (globalRoot && globalRoot.SimEngine && typeof globalRoot.SimEngine.calcIsraeliPurchaseTax === 'function') {
      return globalRoot.SimEngine.calcIsraeliPurchaseTax(price, taxProfile);
    }
    const p = Math.max(0, Number(price) || 0);
    if (p <= 0) return 0;
    if (taxProfile === 'investor') {
      const b1 = 6055070;
      return p <= b1 ? p * 0.08 : b1 * 0.08 + (p - b1) * 0.10;
    }
    const brackets = [
      { limit: 1978745, rate: 0.00 },
      { limit: 2347040, rate: 0.035 },
      { limit: 6055070, rate: 0.05 },
      { limit: 20183565, rate: 0.08 },
      { limit: Infinity, rate: 0.10 }
    ];
    let tax = 0;
    let prev = 0;
    for (let i = 0; i < brackets.length; i++) {
      if (p <= prev) break;
      const slice = Math.min(p, brackets[i].limit) - prev;
      tax += slice * brackets[i].rate;
      prev = brackets[i].limit;
    }
    return tax;
  }

  // --- Conservative 0%-Appreciation Underwriting & Ranking Engine ---
  function scoreAndRankListings(enrichedListings, config) {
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
      calcIsraeliPurchaseTax: defaultPurchaseTax,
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

    // Detect likely broker duplicates sharing (city, neighbourhood, price, sqm, rooms)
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

    const scored = list.map(function (item, idx) {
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

      // Per-neighborhood new ₪/m² benchmark (prevents outer vs center neighborhood distortion!)
      const rawNewPpsqm = (gov.neighborhoodNewPpsqm && gov.neighborhoodNewPpsqm > 0)
        ? gov.neighborhoodNewPpsqm
        : (Number(cfg.neighborhoodNewPpsqm) || 0);
      const effectiveNewPpsqm = rawNewPpsqm * discountMult;
      const refOldPpsqm = (gov.neighborhoodOldPpsqm && gov.neighborhoodOldPpsqm > 0)
        ? gov.neighborhoodOldPpsqm
        : ((gov.parcelMedianPpsqm && gov.parcelMedianPpsqm > 0) ? gov.parcelMedianPpsqm : (fallbackNewPpsqm > 0 ? fallbackNewPpsqm * 0.78 : 28000));

      // Guard #1: Suspicious low price outlier (e.g. דייר מוגן / זכות מגורים / דמי מפתח / שותפות)
      let isSuspiciousPrice = false;
      if (!disqualified && item.askingPpsqm > 0 && refOldPpsqm > 0 && item.askingPpsqm < refOldPpsqm * 0.55) {
        isSuspiciousPrice = true;
        const pctBelow = Math.round(((item.askingPpsqm - refOldPpsqm) / refOldPpsqm) * 100);
        dataQualityWarnings.push('מחיר חריג (' + pctBelow + '% מול שוק) — בדוק דייר מוגן / זכות מגורים / שותפות');
      }

      // Guard #2: Broker duplicate detection
      const dupSig = item.price && item.sqm
        ? [trimStr(item.city), trimStr(item.neighbourhood), Math.round(item.price), Math.round(item.sqm), Number(item.rooms) || 0].join('|')
        : '';
      const isLikelyDuplicate = Boolean(dupSig && dupBestBySig.has(dupSig) && dupBestBySig.get(dupSig) !== idx);
      if (isLikelyDuplicate) {
        dataQualityWarnings.push('כפילות מתווך משוערת');
      }

      // Guard #3: Yad2 sqm inflation vs Tax Authority parcel median (and room-count sanity)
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

      // Use LLM-claimed extra sqm if verified positive, otherwise conservative Standard-21 default (+12m2)
      const llmExtra = item.llm && Number(item.llm.claimed_extra_sqm) > 0 && Number(item.llm.claimed_extra_sqm) <= 45
        ? Number(item.llm.claimed_extra_sqm)
        : null;
      const usedExtraSqm = llmExtra !== null ? llmExtra : (Number(cfg.extraInteriorSqm) || 12);

      // Infer conservative PB wait horizon (6 / 8 / 12 default)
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

      // Credibility cross-check if LLM description analysis exists
      let credibilityWarning = null;
      if (item.llm && item.llm.pb_stage_claimed === 'approved' && gov.gisStatus === 'outside') {
        credibilityWarning = 'סתירה: המודעה טוענת לפ"ב מאושר אך החלקה מחוץ לפוליגון GIS מוכרז';
        reasons.push(credibilityWarning);
      }

      if (item.hasPriceDrop) {
        reasons.push('ירידת מחיר: ' + Math.round(item.priceDeltaIls).toLocaleString('he-IL') + ' ₪');
      }

      let simMetrics = {
        inferredPbYear,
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

      // Transparent Deal Grade & Strict 4-Tier Ranking Priority
      // Tier 0: Verified Clean | Tier 1: Unverified Clean | Tier 2: Flagged Outlier/Duplicate | Tier 3: Disqualified
      const isVerified = gov.status === 'verified';
      let rankTier = 0;
      if (disqualified) rankTier = 3;
      else if (isSuspiciousPrice || isLikelyDuplicate) rankTier = 2;
      else if (!isVerified) rankTier = 1;

      let dealGrade = 'D';
      const isGisBacked = gov.gisStatus === 'approved' || gov.gisStatus === 'declared_in_progress' || gov.gisStatus === 'combination_signal';
      if (disqualified) {
        dealGrade = 'Disqualified';
      } else if (isSuspiciousPrice) {
        dealGrade = 'C'; // Demoted with warning flag rather than fake Grade A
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

      return {
        ...item,
        gov,
        disqualified,
        disqualifyReason,
        isSuspiciousPrice,
        isSqmInflated,
        isLikelyDuplicate,
        dataQualityWarnings,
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

    // Sort: Tier (Verified Clean -> Unverified Clean -> Flagged Outliers/Dups -> Disqualified) -> IRR spread -> GIS backed
    scored.sort(function (a, b) {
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

  return {
    DEFAULT_WAIT_HORIZONS,
    PARCEL_CACHE_STORAGE_KEY,
    PARCEL_CACHE_TTL_MS,
    PARCEL_CACHE_MAX_ENTRIES,
    clearParcelCache,
    getParcelCacheStats,
    parseIsraeliAddress,
    normalizeListing,
    mergeListingSnapshots,
    enrichListingsWithGovData,
    scoreAndRankListings
  };
});
