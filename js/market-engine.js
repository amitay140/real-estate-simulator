/**
 * js/market-engine.js
 * Pure Israeli Real Estate Market Data Engine (Zero DOM / Zero Network deps)
 *
 * Implements the 4-layer government data cleaning pipeline, Old-vs-New median
 * analytics, empirical Pinui-Binui uplift calculation, Parcel Renewal detection,
 * historical series CAGR, and GeoJSON Point-in-Polygon.
 *
 * Compatible with browser <script> (file://) via window.MarketEngine and
 * Node.js / JavaScriptCore via module.exports / globalThis.MarketEngine.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  }
  root.MarketEngine = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  const PRIMARY_APT_NATURE = 'דירה בבית קומות';
  const LEGACY_APT_NATURE = 'ד. מגורים';
  const COMBINATION_NATURE = 'קומבינציה';
  const SEVEN_DAYS_MS = 7 * 24 * 60 * 60 * 1000;

  // --- Date & Number Helpers ---
  function parseDealDate(rawDate) {
    if (!rawDate) return { dateIso: '', timestamp: NaN, year: 0 };
    const str = String(rawDate).trim();

    // Format 1: YYYY-MM-DD (over.org.il API)
    let m = str.match(/^(\d{4})-(\d{1,2})-(\d{1,2})/);
    if (m) {
      const y = Number(m[1]);
      const mo = Number(m[2]);
      const d = Number(m[3]);
      if (y >= 1950 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
        const ts = Date.UTC(y, mo - 1, d);
        const iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        return { dateIso: iso, timestamp: ts, year: y };
      }
    }

    // Format 2: DD/MM/YYYY (8600.csv local export)
    m = str.match(/^(\d{1,2})[\/.](\d{1,2})[\/.](\d{4})/);
    if (m) {
      const d = Number(m[1]);
      const mo = Number(m[2]);
      const y = Number(m[3]);
      if (y >= 1950 && y <= 2100 && mo >= 1 && mo <= 12 && d >= 1 && d <= 31) {
        const ts = Date.UTC(y, mo - 1, d);
        const iso = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
        return { dateIso: iso, timestamp: ts, year: y };
      }
    }

    return { dateIso: '', timestamp: NaN, year: 0 };
  }

  function toNum(v) {
    if (v === null || v === undefined || v === '') return 0;
    const n = typeof v === 'number' ? v : Number(String(v).replace(/,/g, '').trim());
    return Number.isFinite(n) ? n : 0;
  }

  function trimStr(v) {
    return v === null || v === undefined ? '' : String(v).trim();
  }

  // --- Fast RFC-4180 CSV Parser ---
  function parseCSV(csvText) {
    if (!csvText || typeof csvText !== 'string') return [];
    let text = csvText;
    if (text.charCodeAt(0) === 0xfeff) {
      text = text.slice(1);
    }

    const len = text.length;
    const rows = [];
    let headers = null;
    let field = '';
    let row = [];
    let inQuotes = false;

    for (let i = 0; i < len; i++) {
      const ch = text[i];
      if (inQuotes) {
        if (ch === '"') {
          if (i + 1 < len && text[i + 1] === '"') {
            field += '"';
            i++;
          } else {
            inQuotes = false;
          }
        } else {
          field += ch;
        }
      } else if (ch === '"') {
        inQuotes = true;
      } else if (ch === ',') {
        row.push(field);
        field = '';
      } else if (ch === '\n' || ch === '\r') {
        if (ch === '\r' && i + 1 < len && text[i + 1] === '\n') {
          i++;
        }
        row.push(field);
        field = '';
        if (row.length > 1 || (row.length === 1 && row[0] !== '')) {
          if (!headers) {
            headers = row.map(h => h.trim());
          } else {
            const obj = {};
            for (let c = 0; c < headers.length; c++) {
              obj[headers[c]] = c < row.length ? row[c] : '';
            }
            rows.push(obj);
          }
        }
        row = [];
      } else {
        field += ch;
      }
    }

    if (field !== '' || row.length > 0) {
      row.push(field);
      if (headers && (row.length > 1 || row[0] !== '')) {
        const obj = {};
        for (let c = 0; c < headers.length; c++) {
          obj[headers[c]] = c < row.length ? row[c] : '';
        }
        rows.push(obj);
      }
    }

    return rows;
  }

  // --- Unified Deal Normalizer (CSV + over.org.il JSON) ---
  function normalizeDeal(raw) {
    if (!raw || typeof raw !== 'object') return null;

    // Already normalized fast-path
    if (raw.__normalized === true) return { ...raw };

    const parsedDate = parseDealDate(raw.date !== undefined ? raw.date : raw.deal_date);
    const amount = toNum(raw.amount !== undefined ? raw.amount : raw.deal_amount);
    const declaredAmount = toNum(raw.declared_amount !== undefined ? raw.declared_amount : amount);
    const areaSqm = toNum(raw.area_sqm !== undefined ? raw.area_sqm : raw.asset_area);
    const rooms = toNum(raw.rooms !== undefined ? raw.rooms : raw.room_num);
    const yearBuilt = Math.round(toNum(raw.year_built));

    let portion = 0;
    if (raw.portion_fraction !== undefined && raw.portion_fraction !== null && raw.portion_fraction !== '') {
      portion = toNum(raw.portion_fraction);
    } else if (raw.portion !== undefined && raw.portion !== null && raw.portion !== '') {
      portion = toNum(raw.portion);
    }

    const gush = trimStr(raw.gush);
    const helka = trimStr(raw.helka !== undefined ? raw.helka : raw.chelka);
    const subParcel = trimStr(raw.sub_parcel !== undefined ? raw.sub_parcel : raw.sub_chelka);
    const nature = trimStr(raw.nature !== undefined ? raw.nature : raw.deal_nature);
    const settlement = trimStr(raw.settlement);
    const settlementCode = trimStr(raw.settlement_code);
    const addresses = Array.isArray(raw.addresses) ? raw.addresses : [];

    const pricePerSqm = areaSqm > 0 && amount > 0 ? amount / areaSqm : 0;

    return {
      __normalized: true,
      settlement,
      settlementCode,
      gush,
      helka,
      subParcel,
      parcelKey: gush && helka ? `${gush}/${helka}` : '',
      dateIso: parsedDate.dateIso,
      dealTimestamp: parsedDate.timestamp,
      dealYear: parsedDate.year,
      amount,
      declaredAmount,
      nature,
      portion,
      yearBuilt,
      yearBuiltInferred: false,
      areaSqm,
      rooms,
      pricePerSqm,
      addresses,
      isMergedSplit: false,
      mergedFromCount: 1,
      isNormalizedPartial: false,
      ageBucket: 'unknown'
    };
  }

  // --- Statistical Helpers (Always Medians) ---
  function quantileSorted(sorted, q) {
    const n = sorted.length;
    if (n === 0) return null;
    if (n === 1) return sorted[0];
    const pos = (n - 1) * q;
    const base = Math.floor(pos);
    const rest = pos - base;
    if (base + 1 < n) {
      return sorted[base] + rest * (sorted[base + 1] - sorted[base]);
    }
    return sorted[base];
  }

  function median(values) {
    if (!values || values.length === 0) return null;
    const valid = values.filter(v => typeof v === 'number' && Number.isFinite(v));
    if (valid.length === 0) return null;
    valid.sort((a, b) => a - b);
    return quantileSorted(valid, 0.5);
  }

  function quantile(values, q) {
    if (!values || values.length === 0) return null;
    const valid = values.filter(v => typeof v === 'number' && Number.isFinite(v));
    if (valid.length === 0) return null;
    valid.sort((a, b) => a - b);
    return quantileSorted(valid, q);
  }

  // --- Parcel Renewal Detector & Safe year_built Map ---
  function analyzeParcels(normalizedDeals) {
    const parcels = new Map();

    for (let i = 0; i < normalizedDeals.length; i++) {
      const d = normalizedDeals[i];
      if (!d || !d.parcelKey) continue;

      let info = parcels.get(d.parcelKey);
      if (!info) {
        info = {
          parcelKey: d.parcelKey,
          gush: d.gush,
          helka: d.helka,
          totalDeals: 0,
          hasCombinationDeal: false,
          combinationCount: 0,
          combinationYears: [],
          knownYears: [],
          minYearBuilt: Infinity,
          maxYearBuilt: -Infinity,
          isMixedEra: false,
          safeInferredYearBuilt: null
        };
        parcels.set(d.parcelKey, info);
      }

      info.totalDeals++;
      if (d.nature === COMBINATION_NATURE) {
        info.hasCombinationDeal = true;
        info.combinationCount++;
        if (d.dealYear > 0) info.combinationYears.push(d.dealYear);
      }
      if (d.yearBuilt >= 1900 && d.yearBuilt <= 2035) {
        info.knownYears.push(d.yearBuilt);
        if (d.yearBuilt < info.minYearBuilt) info.minYearBuilt = d.yearBuilt;
        if (d.yearBuilt > info.maxYearBuilt) info.maxYearBuilt = d.yearBuilt;
      }
    }

    for (const info of parcels.values()) {
      if (info.knownYears.length === 0) {
        info.minYearBuilt = null;
        info.maxYearBuilt = null;
        info.isMixedEra = false;
        info.safeInferredYearBuilt = null;
      } else {
        info.isMixedEra = info.minYearBuilt <= 1980 && info.maxYearBuilt >= 2015;
        // Only infer year_built = 0 when parcel has NOT undergone renewal and known years are tight
        if (!info.isMixedEra && (info.maxYearBuilt - info.minYearBuilt) <= 10) {
          info.safeInferredYearBuilt = Math.round(median(info.knownYears));
        } else {
          info.safeInferredYearBuilt = null;
        }
      }
    }

    return parcels;
  }

  // --- Layer 2: Split-Deal Merger (same gush/helka/sub_parcel within <= 7 days, sum portion 0.98..1.02) ---
  function mergeSplitDeals(deals) {
    const result = [];
    const partialGroups = new Map();
    let mergedSplits = 0;
    let mergedRowsConsumed = 0;

    for (let i = 0; i < deals.length; i++) {
      const d = deals[i];
      const canParticipateInSplit =
        d.gush !== '' &&
        d.helka !== '' &&
        d.subParcel !== '' &&
        d.portion > 0.0001 &&
        d.portion < 0.98 &&
        Number.isFinite(d.dealTimestamp);

      if (!canParticipateInSplit) {
        result.push(d);
        continue;
      }

      const key = `${d.gush}/${d.helka}/${d.subParcel}`;
      let list = partialGroups.get(key);
      if (!list) {
        list = [];
        partialGroups.set(key, list);
      }
      list.push(d);
    }

    for (const group of partialGroups.values()) {
      if (group.length === 1) {
        result.push(group[0]);
        continue;
      }

      group.sort((a, b) => a.dealTimestamp - b.dealTimestamp);
      const used = new Array(group.length).fill(false);

      for (let i = 0; i < group.length; i++) {
        if (used[i]) continue;

        // Collect all unused candidates within <= 7 days of group[i]
        const windowIdxs = [i];
        for (let j = i + 1; j < group.length; j++) {
          if (used[j]) continue;
          if (group[j].dealTimestamp - group[i].dealTimestamp <= SEVEN_DAYS_MS) {
            windowIdxs.push(j);
          } else {
            break;
          }
        }

        if (windowIdxs.length < 2) {
          result.push(group[i]);
          used[i] = true;
          continue;
        }

        // First try exact pair match (most common: 2 rows summing to 1.00 ± 0.02)
        let matched = null;
        for (let a = 1; a < windowIdxs.length; a++) {
          const sum2 = group[i].portion + group[windowIdxs[a]].portion;
          if (sum2 >= 0.98 && sum2 <= 1.02) {
            matched = [i, windowIdxs[a]];
            break;
          }
        }

        // Otherwise try greedy accumulation up to 1.00 ± 0.02 (e.g., 3-way split: 0.33 + 0.33 + 0.34)
        if (!matched && windowIdxs.length >= 3) {
          let sum = group[i].portion;
          const acc = [i];
          for (let a = 1; a < windowIdxs.length; a++) {
            const nextP = group[windowIdxs[a]].portion;
            if (sum + nextP <= 1.02) {
              sum += nextP;
              acc.push(windowIdxs[a]);
              if (sum >= 0.98 && sum <= 1.02) {
                matched = acc;
                break;
              }
            }
          }
        }

        if (matched) {
          let totalAmt = 0;
          let totalDecl = 0;
          let maxTs = -Infinity;
          let latest = group[matched[0]];
          let bestArea = 0;
          let bestRooms = 0;
          let bestYearBuilt = 0;
          let addresses = [];

          for (let k = 0; k < matched.length; k++) {
            const idx = matched[k];
            used[idx] = true;
            const item = group[idx];
            totalAmt += item.amount;
            totalDecl += item.declaredAmount;
            if (item.dealTimestamp >= maxTs) {
              maxTs = item.dealTimestamp;
              latest = item;
            }
            if (item.areaSqm > bestArea) bestArea = item.areaSqm;
            if (item.rooms > bestRooms) bestRooms = item.rooms;
            if (item.yearBuilt > bestYearBuilt) bestYearBuilt = item.yearBuilt;
            if (addresses.length === 0 && item.addresses && item.addresses.length > 0) {
              addresses = item.addresses;
            }
          }

          result.push({
            ...latest,
            amount: totalAmt,
            declaredAmount: totalDecl,
            portion: 1.0,
            areaSqm: bestArea || latest.areaSqm,
            rooms: bestRooms || latest.rooms,
            yearBuilt: bestYearBuilt || latest.yearBuilt,
            pricePerSqm: bestArea > 0 ? totalAmt / bestArea : 0,
            addresses,
            isMergedSplit: true,
            mergedFromCount: matched.length
          });
          mergedSplits++;
          mergedRowsConsumed += (matched.length - 1);
        } else {
          used[i] = true;
          result.push(group[i]);
        }
      }
    }

    return { deals: result, mergedSplits, mergedRowsConsumed };
  }

  // --- Layer 3: Age Bucket Classification ---
  function classifyAgeBucket(yearBuilt, dealYear) {
    if (!yearBuilt || yearBuilt <= 0) return 'unknown';
    if (yearBuilt <= 1980) return 'old';
    if (yearBuilt <= 2014) return 'mid';
    if (dealYear > 0 && yearBuilt > dealYear) return 'off_plan';
    return 'new_yad2';
  }

  // --- Full 4-Layer Cleaning Pipeline ---
  function cleanDeals(rawDeals, options) {
    const opts = {
      includeResidentialLegacy: false,
      excludePartial: true,
      includeNormalizedPartials: false,
      minYear: null,
      maxYear: null,
      minArea: 25,
      maxArea: 300,
      minPpsqm: 10000,
      maxPpsqm: 120000,
      allowedNatures: null,
      applyIqrFilter: true,
      ...(options || {})
    };

    const rawList = Array.isArray(rawDeals) ? rawDeals : [];
    const normalized = [];
    for (let i = 0; i < rawList.length; i++) {
      const nd = normalizeDeal(rawList[i]);
      if (nd) normalized.push(nd);
    }

    // Build parcel-level renewal & year_built metadata across ALL raw deals first
    const parcels = analyzeParcels(normalized);

    const stats = {
      raw: normalized.length,
      clean: 0,
      mergedSplits: 0,
      mergedRowsConsumed: 0,
      droppedNonApt: 0,
      combinationDeals: 0,
      droppedOutOfDateRange: 0,
      droppedPartial: 0,
      droppedInvalidGeometry: 0,
      droppedOutliers: 0,
      inferredYearBuilt: 0
    };

    const allowedSet = opts.allowedNatures
      ? new Set(opts.allowedNatures)
      : new Set(opts.includeResidentialLegacy ? [PRIMARY_APT_NATURE, LEGACY_APT_NATURE] : [PRIMARY_APT_NATURE]);

    // Layer 1: Nature & Date Range Filter
    const afterLayer1 = [];
    for (let i = 0; i < normalized.length; i++) {
      const d = normalized[i];
      if (d.nature === COMBINATION_NATURE) {
        stats.combinationDeals++;
        stats.droppedNonApt++;
        continue;
      }
      if (!allowedSet.has(d.nature)) {
        stats.droppedNonApt++;
        continue;
      }
      if ((opts.minYear && d.dealYear < opts.minYear) || (opts.maxYear && d.dealYear > opts.maxYear)) {
        stats.droppedOutOfDateRange++;
        continue;
      }
      afterLayer1.push(d);
    }

    // Layer 2: Split-Deal Merge + Partial Resolution
    const mergeOutcome = mergeSplitDeals(afterLayer1);
    stats.mergedSplits = mergeOutcome.mergedSplits;
    stats.mergedRowsConsumed = mergeOutcome.mergedRowsConsumed;

    const afterLayer2 = [];
    for (let i = 0; i < mergeOutcome.deals.length; i++) {
      const d = mergeOutcome.deals[i];
      if (d.portion < 0.95) {
        if (opts.excludePartial) {
          stats.droppedPartial++;
          continue;
        }
        if (opts.includeNormalizedPartials && d.portion > 0.05) {
          const normAmount = d.amount / d.portion;
          afterLayer2.push({
            ...d,
            amount: normAmount,
            pricePerSqm: d.areaSqm > 0 ? normAmount / d.areaSqm : 0,
            isNormalizedPartial: true
          });
          continue;
        }
        stats.droppedPartial++;
        continue;
      }
      afterLayer2.push(d);
    }

    // Layer 3 & Layer 4a: Safe year_built inference, age bucket, area & sanity bounds
    const preIqr = [];
    for (let i = 0; i < afterLayer2.length; i++) {
      const d = afterLayer2[i];

      if (d.amount <= 0 || d.areaSqm < opts.minArea || d.areaSqm > opts.maxArea) {
        stats.droppedInvalidGeometry++;
        continue;
      }

      const ppsqm = d.amount / d.areaSqm;
      if (!Number.isFinite(ppsqm) || ppsqm < opts.minPpsqm || ppsqm > opts.maxPpsqm) {
        stats.droppedOutliers++;
        continue;
      }

      let yearBuilt = d.yearBuilt;
      let yearBuiltInferred = false;
      if (yearBuilt <= 0 && d.parcelKey) {
        const pInfo = parcels.get(d.parcelKey);
        if (pInfo && pInfo.safeInferredYearBuilt) {
          yearBuilt = pInfo.safeInferredYearBuilt;
          yearBuiltInferred = true;
          stats.inferredYearBuilt++;
        }
      }

      preIqr.push({
        ...d,
        yearBuilt,
        yearBuiltInferred,
        pricePerSqm: ppsqm,
        ageBucket: classifyAgeBucket(yearBuilt, d.dealYear)
      });
    }

    // Layer 4b: IQR Outlier Filtering on pricePerSqm
    let clean = preIqr;
    let iqrBounds = null;
    if (opts.applyIqrFilter && preIqr.length >= 4) {
      const sortedPpsqm = preIqr.map(d => d.pricePerSqm).sort((a, b) => a - b);
      const q1 = quantileSorted(sortedPpsqm, 0.25);
      const q3 = quantileSorted(sortedPpsqm, 0.75);
      const iqr = q3 - q1;
      const lower = q1 - 1.5 * iqr;
      const upper = q3 + 1.5 * iqr;
      iqrBounds = { q1, q3, iqr, lower, upper };

      clean = [];
      for (let i = 0; i < preIqr.length; i++) {
        const p = preIqr[i].pricePerSqm;
        if (p >= lower && p <= upper) {
          clean.push(preIqr[i]);
        } else {
          stats.droppedOutliers++;
        }
      }
    }

    stats.clean = clean.length;

    return {
      deals: clean,
      stats,
      parcels,
      iqrBounds
    };
  }

  // --- Room Matching & Bucket Summarization ---
  function matchesRoomFilter(dealRooms, roomFilter) {
    if (roomFilter === null || roomFilter === undefined || roomFilter === '' || roomFilter === 'all') {
      return true;
    }
    if (!Number.isFinite(dealRooms) || dealRooms <= 0) return false;
    if (roomFilter === '5+' || roomFilter === 5) {
      return roomFilter === '5+' ? dealRooms >= 4.75 : Math.abs(dealRooms - 5) <= 0.26;
    }
    const target = Number(roomFilter);
    if (!Number.isFinite(target)) return true;
    return Math.abs(dealRooms - target) <= 0.26;
  }

  function summarizeBucket(deals) {
    const list = Array.isArray(deals) ? deals : [];
    if (list.length === 0) {
      return {
        count: 0,
        medianPrice: null,
        medianArea: null,
        medianPricePerSqm: null,
        medianRooms: null
      };
    }

    const prices = [];
    const areas = [];
    const ppsqms = [];
    const rooms = [];

    for (let i = 0; i < list.length; i++) {
      const d = list[i];
      if (d.amount > 0) prices.push(d.amount);
      if (d.areaSqm > 0) areas.push(d.areaSqm);
      if (d.pricePerSqm > 0) ppsqms.push(d.pricePerSqm);
      if (d.rooms > 0) rooms.push(d.rooms);
    }

    return {
      count: list.length,
      medianPrice: median(prices),
      medianArea: median(areas),
      medianPricePerSqm: median(ppsqms),
      medianRooms: median(rooms)
    };
  }

  function analyzeMarket(cleanedDeals, options) {
    const opts = {
      oldRooms: 3,
      newRooms: 4,
      tableRooms: 'all',
      extraInteriorSqm: 12,
      offPlanDiscountPct: 0,
      minDealsPerMatchedYear: 2,
      ...(options || {})
    };

    const deals = Array.isArray(cleanedDeals) ? cleanedDeals : [];

    // Table buckets (filtered by tableRooms if set)
    const tableDeals = deals.filter(d => matchesRoomFilter(d.rooms, opts.tableRooms));
    const groups = {
      old: [],
      mid: [],
      new_yad2: [],
      off_plan: [],
      new_all: [],
      unknown: []
    };

    for (let i = 0; i < tableDeals.length; i++) {
      const d = tableDeals[i];
      if (groups[d.ageBucket]) {
        groups[d.ageBucket].push(d);
      } else {
        groups.unknown.push(d);
      }
      if (d.ageBucket === 'new_yad2' || d.ageBucket === 'off_plan') {
        groups.new_all.push(d);
      }
    }

    const buckets = {
      old: summarizeBucket(groups.old),
      mid: summarizeBucket(groups.mid),
      new_yad2: summarizeBucket(groups.new_yad2),
      off_plan: summarizeBucket(groups.off_plan),
      new_all: summarizeBucket(groups.new_all),
      unknown: summarizeBucket(groups.unknown),
      all: summarizeBucket(tableDeals)
    };

    // Empirical Pinui-Binui Uplift (e.g., Old 3-room vs New 4-room)
    const pbOldDeals = deals.filter(d => d.ageBucket === 'old' && matchesRoomFilter(d.rooms, opts.oldRooms));
    const pbNewDeals = deals.filter(
      d => (d.ageBucket === 'new_yad2' || d.ageBucket === 'off_plan') && matchesRoomFilter(d.rooms, opts.newRooms)
    );

    const pbOldStats = summarizeBucket(pbOldDeals);
    const pbNewStats = summarizeBucket(pbNewDeals);

    let upliftPct = null;
    let pricePerSqmUpliftPct = null;
    let areaBonusSqm = null;
    let confidence = 'none';

    if (pbOldStats.medianPrice && pbNewStats.medianPrice && pbOldStats.medianPrice > 0) {
      upliftPct = ((pbNewStats.medianPrice - pbOldStats.medianPrice) / pbOldStats.medianPrice) * 100;
      if (pbOldStats.medianPricePerSqm && pbNewStats.medianPricePerSqm) {
        pricePerSqmUpliftPct =
          ((pbNewStats.medianPricePerSqm - pbOldStats.medianPricePerSqm) / pbOldStats.medianPricePerSqm) * 100;
      }
      if (pbOldStats.medianArea && pbNewStats.medianArea) {
        areaBonusSqm = pbNewStats.medianArea - pbOldStats.medianArea;
      }
      const minN = Math.min(pbOldStats.count, pbNewStats.count);
      confidence = minN >= 8 ? 'high' : (minN >= 3 ? 'medium' : 'low');
    }

    // --- Phase 4A: Same-Year Deal-by-Deal Standard-21 (תקן 21) Realistic PB Model ---
    const extraSqm = Math.max(0, Number(opts.extraInteriorSqm) || 0);
    const offPlanDisc = Math.max(0, Math.min(25, Number(opts.offPlanDiscountPct) || 0));
    const minPerYear = Math.max(1, Number(opts.minDealsPerMatchedYear) || 2);

    const oldByYear = new Map();
    const newByYear = new Map();
    for (let i = 0; i < pbOldDeals.length; i++) {
      const y = pbOldDeals[i].dealYear;
      if (y > 0) {
        if (!oldByYear.has(y)) oldByYear.set(y, []);
        oldByYear.get(y).push(pbOldDeals[i]);
      }
    }
    for (let i = 0; i < pbNewDeals.length; i++) {
      const y = pbNewDeals[i].dealYear;
      if (y > 0) {
        if (!newByYear.has(y)) newByYear.set(y, []);
        newByYear.get(y).push(pbNewDeals[i]);
      }
    }

    const perYear = [];
    const dealUplifts = [];
    const dealExpectedValues = [];
    const matchedOldDealsUsed = [];

    const allYearsDesc = [...oldByYear.keys()].filter(y => newByYear.has(y)).sort((a, b) => b - a);
    for (let i = 0; i < allYearsDesc.length; i++) {
      const y = allYearsDesc[i];
      const oList = oldByYear.get(y);
      const nList = newByYear.get(y);
      if (oList.length < minPerYear || nList.length < minPerYear) continue;

      const oSum = summarizeBucket(oList);
      const nSum = summarizeBucket(nList);
      if (!oSum.medianPrice || !nSum.medianPricePerSqm) continue;

      const offPlanCount = nList.filter(d => d.ageBucket === 'off_plan').length;
      const offPlanShareY = offPlanCount / nList.length;
      const effectiveNewPpsqmY = nSum.medianPricePerSqm * (1 - offPlanShareY * (offPlanDisc / 100));
      const rawUpliftY = ((nSum.medianPrice - oSum.medianPrice) / oSum.medianPrice) * 100;
      const weight = Math.min(oList.length, nList.length);

      const yearDealUplifts = [];
      for (let k = 0; k < oList.length; k++) {
        const d = oList[k];
        if (d.amount > 0 && d.areaSqm > 0) {
          const expectedVal = (d.areaSqm + extraSqm) * effectiveNewPpsqmY;
          const uPct = ((expectedVal - d.amount) / d.amount) * 100;
          dealUplifts.push(uPct);
          yearDealUplifts.push(uPct);
          dealExpectedValues.push(expectedVal);
          matchedOldDealsUsed.push(d);
        }
      }

      perYear.push({
        year: y,
        oldCount: oList.length,
        newCount: nList.length,
        weight,
        oldMedianPrice: oSum.medianPrice,
        oldMedianArea: oSum.medianArea,
        oldMedianPpsqm: oSum.medianPricePerSqm,
        newMedianPrice: nSum.medianPrice,
        newMedianArea: nSum.medianArea,
        newMedianPpsqm: nSum.medianPricePerSqm,
        offPlanShare: offPlanShareY,
        effectiveNewPpsqm: effectiveNewPpsqmY,
        rawUpliftPct: rawUpliftY,
        realisticP50: median(yearDealUplifts)
      });
    }

    const sameYearMatched = perYear.length > 0;
    let matchedOldPrice = pbOldStats.medianPrice;
    let matchedOldArea = pbOldStats.medianArea;
    let matchedNewArea = pbNewStats.medianArea;
    let matchedNewPpsqm = pbNewStats.medianPricePerSqm;
    let effectiveNewPpsqm = null;
    let offPlanShare = pbNewDeals.length > 0
      ? pbNewDeals.filter(d => d.ageBucket === 'off_plan').length / pbNewDeals.length
      : 0;
    let matchedRawUpliftPct = upliftPct;

    if (sameYearMatched) {
      let totalW = 0;
      let wOldPrice = 0;
      let wOldArea = 0;
      let wNewArea = 0;
      let wNewPpsqm = 0;
      let wEffPpsqm = 0;
      let wOffShare = 0;
      let wRawUplift = 0;
      for (let i = 0; i < perYear.length; i++) {
        const py = perYear[i];
        totalW += py.weight;
        wOldPrice += py.oldMedianPrice * py.weight;
        wOldArea += (py.oldMedianArea || 0) * py.weight;
        wNewArea += (py.newMedianArea || 0) * py.weight;
        wNewPpsqm += py.newMedianPpsqm * py.weight;
        wEffPpsqm += py.effectiveNewPpsqm * py.weight;
        wOffShare += py.offPlanShare * py.weight;
        wRawUplift += py.rawUpliftPct * py.weight;
      }
      matchedOldPrice = wOldPrice / totalW;
      matchedOldArea = wOldArea / totalW;
      matchedNewArea = wNewArea / totalW;
      matchedNewPpsqm = wNewPpsqm / totalW;
      effectiveNewPpsqm = wEffPpsqm / totalW;
      offPlanShare = wOffShare / totalW;
      matchedRawUpliftPct = wRawUplift / totalW;
    } else if (pbOldDeals.length > 0 && pbNewStats.medianPricePerSqm) {
      // Pooled fallback when no single year has >= minPerYear in both buckets
      effectiveNewPpsqm = pbNewStats.medianPricePerSqm * (1 - offPlanShare * (offPlanDisc / 100));
      for (let k = 0; k < pbOldDeals.length; k++) {
        const d = pbOldDeals[k];
        if (d.amount > 0 && d.areaSqm > 0) {
          const expectedVal = (d.areaSqm + extraSqm) * effectiveNewPpsqm;
          const uPct = ((expectedVal - d.amount) / d.amount) * 100;
          dealUplifts.push(uPct);
          dealExpectedValues.push(expectedVal);
          matchedOldDealsUsed.push(d);
        }
      }
    }

    const realistic = {
      extraInteriorSqm: extraSqm,
      offPlanDiscountPct: offPlanDisc,
      dealCount: dealUplifts.length,
      p25: quantile(dealUplifts, 0.25),
      p50: quantile(dealUplifts, 0.5),
      p75: quantile(dealUplifts, 0.75),
      expectedNewValueP25: quantile(dealExpectedValues, 0.25),
      expectedNewValueP50: quantile(dealExpectedValues, 0.5),
      expectedNewValueP75: quantile(dealExpectedValues, 0.75),
      matchedOldPrice,
      matchedOldArea,
      matchedNewArea,
      matchedNewPpsqm,
      effectiveNewPpsqm,
      offPlanShare,
      sameYearMatched,
      matchedYears: perYear.map(py => py.year),
      matchedRawUpliftPct,
      perYear
    };

    // --- Automated Underwriting Guardrails ---
    const warnings = [];
    if (matchedOldArea && matchedNewArea && (matchedNewArea - matchedOldArea) > extraSqm + 8) {
      warnings.push({
        code: 'area_gap_inflation',
        rawAreaDiff: Math.round(matchedNewArea - matchedOldArea),
        extraSqm
      });
    }
    if (pbNewDeals.length > 0 && offPlanShare >= 0.6) {
      warnings.push({
        code: 'high_offplan_share',
        offPlanPct: Math.round(offPlanShare * 100)
      });
    }
    const oldMedYear = median(pbOldDeals.map(d => d.dealYear).filter(y => y > 0));
    const newMedYear = median(pbNewDeals.map(d => d.dealYear).filter(y => y > 0));
    if (pbOldDeals.length > 0 && pbNewDeals.length > 0 && (!sameYearMatched || (oldMedYear && newMedYear && Math.abs(oldMedYear - newMedYear) >= 1))) {
      warnings.push({
        code: 'year_skew',
        sameYearMatched,
        oldMedYear,
        newMedYear
      });
    }
    if (pbOldDeals.length >= 6) {
      const oldPpsqms = pbOldDeals.map(d => d.pricePerSqm).filter(v => v > 0);
      const oq1 = quantile(oldPpsqms, 0.25);
      const oq3 = quantile(oldPpsqms, 0.75);
      if (oq1 && oq3 && oq3 / oq1 >= 1.25) {
        warnings.push({
          code: 'hope_value_spread',
          q1Ppsqm: Math.round(oq1),
          q3Ppsqm: Math.round(oq3),
          ratio: Number((oq3 / oq1).toFixed(2))
        });
      }
    }

    return {
      buckets,
      pbComparison: {
        oldRooms: opts.oldRooms,
        newRooms: opts.newRooms,
        old: pbOldStats,
        new: pbNewStats,
        upliftPct,
        pricePerSqmUpliftPct,
        areaBonusSqm,
        confidence,
        realistic,
        warnings
      }
    };
  }

  // --- Historical Annual Appreciation CAGR from /api/deals/series ---
  function computeSeriesCagr(seriesRows, options) {
    const opts = {
      minDealsPerYear: 5,
      preferredSpanYears: 10,
      ...(options || {})
    };

    const rows = Array.isArray(seriesRows) ? seriesRows : [];

    // Prefer median_ppsqm_normalized; fallback to median_amount
    function pickSeries(metricKey) {
      return rows
        .filter(r => r && Number(r.year) > 0 && Number(r.deals) >= opts.minDealsPerYear && Number(r[metricKey]) > 0)
        .map(r => ({ year: Number(r.year), value: Number(r[metricKey]), deals: Number(r.deals) }))
        .sort((a, b) => a.year - b.year);
    }

    let metric = 'median_ppsqm_normalized';
    let valid = pickSeries(metric);
    if (valid.length < 2) {
      metric = 'median_amount';
      valid = pickSeries(metric);
    }
    if (valid.length < 2) return null;

    const latest = valid[valid.length - 1];
    // Pick the point closest to (latest.year - preferredSpanYears) that is at least 3 years earlier
    let start = valid[0];
    const targetStartYear = latest.year - opts.preferredSpanYears;
    let bestDist = Infinity;
    for (let i = 0; i < valid.length - 1; i++) {
      const span = latest.year - valid[i].year;
      if (span < 3) continue;
      const dist = Math.abs(valid[i].year - targetStartYear);
      if (dist < bestDist) {
        bestDist = dist;
        start = valid[i];
      }
    }

    const spanYears = latest.year - start.year;
    if (spanYears <= 0 || start.value <= 0) return null;

    const cagrPct = (Math.pow(latest.value / start.value, 1 / spanYears) - 1) * 100;
    return {
      cagrPct,
      fromYear: start.year,
      toYear: latest.year,
      spanYears,
      fromValue: start.value,
      toValue: latest.value,
      metric
    };
  }

  // --- GeoJSON Point-in-Polygon (Ray Casting, Polygon + Holes + MultiPolygon) ---
  function pointInRing(lon, lat, ring) {
    if (!Array.isArray(ring) || ring.length < 3) return false;
    let inside = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0];
      const yi = ring[i][1];
      const xj = ring[j][0];
      const yj = ring[j][1];

      const intersect =
        ((yi > lat) !== (yj > lat)) &&
        (lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi);
      if (intersect) inside = !inside;
    }
    return inside;
  }

  function pointInPolygonRings(lon, lat, rings) {
    if (!Array.isArray(rings) || rings.length === 0) return false;
    // Outer ring
    if (!pointInRing(lon, lat, rings[0])) return false;
    // Subtract interior holes
    for (let h = 1; h < rings.length; h++) {
      if (pointInRing(lon, lat, rings[h])) return false;
    }
    return true;
  }

  function pointInPolygon(lon, lat, geometry) {
    if (!geometry || !Number.isFinite(lon) || !Number.isFinite(lat)) return false;
    const geom = geometry.type === 'Feature' ? geometry.geometry : geometry;
    if (!geom || !geom.type || !Array.isArray(geom.coordinates)) return false;

    if (geom.type === 'Polygon') {
      return pointInPolygonRings(lon, lat, geom.coordinates);
    }
    if (geom.type === 'MultiPolygon') {
      for (let i = 0; i < geom.coordinates.length; i++) {
        if (pointInPolygonRings(lon, lat, geom.coordinates[i])) return true;
      }
      return false;
    }
    return false;
  }

  // --- Urban Renewal GIS Matching & Distance Helpers (Phase 3) ---
  function haversineMeters(lon1, lat1, lon2, lat2) {
    const R = 6371000;
    const toRad = Math.PI / 180;
    const dLat = (lat2 - lat1) * toRad;
    const dLon = (lon2 - lon1) * toRad;
    const a =
      Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(lat1 * toRad) * Math.cos(lat2 * toRad) *
      Math.sin(dLon / 2) * Math.sin(dLon / 2);
    return 2 * R * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  }

  function getGeometryCentroid(geometry) {
    const geom = geometry && geometry.type === 'Feature' ? geometry.geometry : geometry;
    if (!geom || !Array.isArray(geom.coordinates)) return null;
    let ring = null;
    if (geom.type === 'Polygon' && Array.isArray(geom.coordinates[0])) {
      ring = geom.coordinates[0];
    } else if (geom.type === 'MultiPolygon' && Array.isArray(geom.coordinates[0]) && Array.isArray(geom.coordinates[0][0])) {
      ring = geom.coordinates[0][0];
    }
    if (!ring || ring.length === 0) return null;
    let sumLon = 0;
    let sumLat = 0;
    let count = 0;
    for (let i = 0; i < ring.length; i++) {
      const pt = ring[i];
      if (Array.isArray(pt) && Number.isFinite(pt[0]) && Number.isFinite(pt[1])) {
        sumLon += pt[0];
        sumLat += pt[1];
        count++;
      }
    }
    return count > 0 ? { lon: sumLon / count, lat: sumLat / count } : null;
  }

  function normalizeUrbanRenewalFeature(feature) {
    const p = (feature && feature.properties) || {};
    const existingUnits = toNum(p.yachadKaya || p.YachadKayam);
    const proposedUnits = toNum(p.yachadMutz || p.YachadMutza);
    const addedUnits = toNum(p.YachadTosa || p.YachadTosafti) || Math.max(0, proposedUnits - existingUnits);
    const unitMultiplier = existingUnits > 0 && proposedUnits > 0 ? proposedUnits / existingUnits : null;

    return {
      projectId: trimStr(p.MisparProj || p.MisparMitham),
      name: trimStr(p.ShemMitcha || p.ShemMitcham) || 'מתחם ללא שם',
      city: trimStr(p.Yeshuv),
      planName: trimStr(p.plan_name || p.MisparTochnit),
      track: trimStr(p.TeurMaslul || p.Maslul) || 'פינוי בינוי',
      subTrack: trimStr(p.TeurSugMas),
      approvalDate: trimStr(p.taarichTok || p.TaarichHachraza),
      existingUnits: existingUnits > 0 ? existingUnits : null,
      proposedUnits: proposedUnits > 0 ? proposedUnits : null,
      addedUnits: addedUnits > 0 ? addedUnits : null,
      unitMultiplier,
      mavatUrl: trimStr(p.Kishur || p.KishurLatar),
      source: trimStr(p.Source)
    };
  }

  function findUrbanRenewalMatches(lon, lat, featureCollection, options) {
    const opts = { maxNearby: 3, maxNearbyMeters: 500, ...(options || {}) };
    const features =
      featureCollection && Array.isArray(featureCollection.features)
        ? featureCollection.features
        : (Array.isArray(featureCollection) ? featureCollection : []);

    const inside = [];
    const nearby = [];

    if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
      return { inside, nearby, totalChecked: features.length };
    }

    for (let i = 0; i < features.length; i++) {
      const feat = features[i];
      if (!feat) continue;
      const meta = normalizeUrbanRenewalFeature(feat);
      if (pointInPolygon(lon, lat, feat)) {
        inside.push({ ...meta, distanceMeters: 0 });
      } else {
        const c = getGeometryCentroid(feat);
        if (c) {
          const dist = Math.round(haversineMeters(lon, lat, c.lon, c.lat));
          if (dist <= opts.maxNearbyMeters) {
            nearby.push({ ...meta, distanceMeters: dist });
          }
        }
      }
    }

    nearby.sort((a, b) => a.distanceMeters - b.distanceMeters);
    return {
      inside,
      nearby: nearby.slice(0, opts.maxNearby),
      totalChecked: features.length
    };
  }

  function getGeometryBbox(geom) {
    const g = geom && geom.type === 'Feature' ? geom.geometry : geom;
    if (!g || !g.coordinates) return null;
    let minLon = Infinity, minLat = Infinity, maxLon = -Infinity, maxLat = -Infinity;
    function visitRing(ring) {
      if (!Array.isArray(ring)) return;
      for (let i = 0; i < ring.length; i++) {
        const pt = ring[i];
        if (!Array.isArray(pt) || pt.length < 2) continue;
        const lon = Number(pt[0]);
        const lat = Number(pt[1]);
        if (!Number.isFinite(lon) || !Number.isFinite(lat)) continue;
        if (lon < minLon) minLon = lon;
        if (lon > maxLon) maxLon = lon;
        if (lat < minLat) minLat = lat;
        if (lat > maxLat) maxLat = lat;
      }
    }
    if (g.type === 'Polygon') {
      for (let r = 0; r < g.coordinates.length; r++) visitRing(g.coordinates[r]);
    } else if (g.type === 'MultiPolygon') {
      for (let p = 0; p < g.coordinates.length; p++) {
        const rings = g.coordinates[p];
        if (!Array.isArray(rings)) continue;
        for (let r = 0; r < rings.length; r++) visitRing(rings[r]);
      }
    }
    if (!Number.isFinite(minLon)) return null;
    return { minLon, minLat, maxLon, maxLat };
  }

  // --- Phase 6 Seam: GIS-First Urban Renewal Complex Explorer Summary & Ranking ---
  function summarizeUrbanRenewalComplexes(featureCollection, options) {
    const opts = {
      city: '',
      approvedOnly: false,
      minExistingUnits: 0,
      ...(options || {})
    };
    const features =
      featureCollection && Array.isArray(featureCollection.features)
        ? featureCollection.features
        : (Array.isArray(featureCollection) ? featureCollection : []);

    const cityFilter = trimStr(opts.city);
    const complexes = [];
    const seenKeys = new Set();

    for (let i = 0; i < features.length; i++) {
      const feat = features[i];
      if (!feat) continue;
      const meta = normalizeUrbanRenewalFeature(feat);
      if (cityFilter && meta.city && meta.city !== cityFilter) continue;

      const status = meta.approvalDate ? 'approved' : 'declared_in_progress';
      if (opts.approvedOnly && status !== 'approved') continue;
      if (opts.minExistingUnits > 0 && (!meta.existingUnits || meta.existingUnits < opts.minExistingUnits)) continue;

      const dedupKey = meta.projectId || (meta.city + '|' + meta.name + '|' + meta.planName);
      if (dedupKey && seenKeys.has(dedupKey)) continue;
      if (dedupKey) seenKeys.add(dedupKey);

      complexes.push({
        ...meta,
        status,
        centroid: getGeometryCentroid(feat),
        bbox: getGeometryBbox(feat)
      });
    }

    complexes.sort(function (a, b) {
      if (a.status !== b.status) return a.status === 'approved' ? -1 : 1;
      const ma = Number.isFinite(a.unitMultiplier) ? a.unitMultiplier : -1;
      const mb = Number.isFinite(b.unitMultiplier) ? b.unitMultiplier : -1;
      if (Math.abs(mb - ma) > 0.01) return mb - ma;
      return (b.addedUnits || 0) - (a.addedUnits || 0);
    });

    return {
      total: complexes.length,
      approvedCount: complexes.filter(c => c.status === 'approved').length,
      inProgressCount: complexes.filter(c => c.status !== 'approved').length,
      complexes
    };
  }

  // --- Parcel Dossier + Deal History Summary Builder (Phase 3) ---
  function buildParcelSummary(dossier, rawDeals) {
    const id = (dossier && dossier.identity) || {};
    const sources = (dossier && dossier.sources) || {};
    const gaz = (sources.gazetteer && sources.gazetteer.fields) || {};
    const parcelMeta = (sources.parcels && sources.parcels.fields) || {};
    const statArea = (dossier && dossier.stat_area) || {};
    const socio = statArea.socio || {};

    const gush = trimStr(id.gush);
    const helka = trimStr(id.helka);
    const settlement = trimStr(id.settlement && id.settlement.name ? id.settlement.name : id.settlement);
    const pt = id.point || {};
    const lat = Number.isFinite(Number(pt.lat)) ? Number(pt.lat) : null;
    const lon = Number.isFinite(Number(pt.lon)) ? Number(pt.lon) : null;

    const rawAddresses = Array.isArray(id.addresses) ? id.addresses : [];
    const formattedAddresses = rawAddresses
      .map(a => {
        if (typeof a === 'string') return a;
        if (!a || !a.street) return '';
        return (a.street + (a.house ? ' ' + a.house : '') + (a.suffix ? a.suffix : '')).trim();
      })
      .filter(Boolean);
    const uniqueAddresses = [...new Set(formattedAddresses)];

    // Normalize parcel deals (inject gush/helka if endpoint omitted them on deal rows)
    const rawList = Array.isArray(rawDeals) ? rawDeals : [];
    const enrichedRaw = rawList.map(r => ({
      gush: r.gush || gush,
      helka: r.helka || r.chelka || helka,
      ...r
    }));
    const normalized = enrichedRaw.map(normalizeDeal).filter(Boolean);
    const parcelMap = analyzeParcels(normalized);
    const parcelSignals = parcelMap.get(`${gush}/${helka}`) || {
      hasCombinationDeal: false,
      combinationCount: 0,
      combinationYears: [],
      isMixedEra: false,
      minYearBuilt: null,
      maxYearBuilt: null
    };

    // Clean apartment deals (include legacy residential for full historical parcel visibility)
    const cleaned = cleanDeals(normalized, {
      includeResidentialLegacy: true,
      applyIqrFilter: false
    });

    // Recent clean apartment summary (last 5 years of parcel's clean deals, or all clean if older)
    const cleanSorted = cleaned.deals.slice().sort((a, b) => (b.dealTimestamp || 0) - (a.dealTimestamp || 0));
    const latestYear = cleanSorted.length > 0 ? cleanSorted[0].dealYear : 0;
    const recentClean = latestYear > 0 ? cleanSorted.filter(d => d.dealYear >= latestYear - 4) : cleanSorted;
    const pricingSummary = summarizeBucket(recentClean.length > 0 ? recentClean : cleanSorted);

    // Full deal timeline sorted newest-first (includes combination deals for transparency)
    const timeline = normalized
      .slice()
      .sort((a, b) => (b.dealTimestamp || 0) - (a.dealTimestamp || 0));

    return {
      identity: {
        gush,
        helka,
        parcelKey: gush && helka ? `${gush}/${helka}` : '',
        settlement,
        lat,
        lon,
        streets: Array.isArray(id.streets) ? id.streets : [],
        addresses: uniqueAddresses,
        legalArea: parcelMeta.legal_area ? Number(parcelMeta.legal_area) : null,
        govMapUrl: gush && helka ? `https://www.govmap.gov.il/?q=${encodeURIComponent(gush + '/' + helka)}` : ''
      },
      gazetteer: {
        dwellings: gaz.n_dwellings !== undefined && gaz.n_dwellings !== null ? Number(gaz.n_dwellings) : null,
        floorsMax: gaz.floors_max !== undefined && gaz.floors_max !== null ? Number(gaz.floors_max) : null,
        buildingYearMin: gaz.building_year_min ? Number(gaz.building_year_min) : null,
        buildingYearMax: gaz.building_year_max ? Number(gaz.building_year_max) : null
      },
      socioEconomic: {
        eshkol: socio.eshkol !== undefined && socio.eshkol !== null ? Number(socio.eshkol) : null,
        population: statArea.population !== undefined && statArea.population !== null ? Number(statArea.population) : null,
        statAreaCode: statArea.code || null
      },
      renewalSignals: {
        hasCombinationDeal: !!parcelSignals.hasCombinationDeal,
        combinationCount: parcelSignals.combinationCount || 0,
        combinationYears: parcelSignals.combinationYears || [],
        isMixedEra: !!parcelSignals.isMixedEra,
        minYearBuilt: parcelSignals.minYearBuilt,
        maxYearBuilt: parcelSignals.maxYearBuilt
      },
      dealsStats: {
        totalRaw: normalized.length,
        totalCleanApt: cleaned.deals.length,
        recentPricing: pricingSummary,
        latestDealYear: latestYear || null
      },
      timeline
    };
  }

  return {
    PRIMARY_APT_NATURE,
    LEGACY_APT_NATURE,
    COMBINATION_NATURE,
    parseDealDate,
    parseCSV,
    normalizeDeal,
    median,
    quantile,
    analyzeParcels,
    mergeSplitDeals,
    classifyAgeBucket,
    cleanDeals,
    matchesRoomFilter,
    summarizeBucket,
    analyzeMarket,
    computeSeriesCagr,
    pointInPolygon,
    haversineMeters,
    findUrbanRenewalMatches,
    summarizeUrbanRenewalComplexes,
    buildParcelSummary
  };
});
