/**
 * chrome-extension/parser.js
 * Pure, strictly passive read-only extractor for Yad2 search pages (Pass 1)
 * and individual ad detail pages (Pass 2).
 *
 * Zero network requests, zero DOM clicks, zero background navigation.
 * UMD/global (window.Yad2PassiveParser / module.exports) for unit testing under jsc/node.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory();
  }
  root.Yad2PassiveParser = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  function trimStr(v) {
    return v === null || v === undefined ? '' : String(v).trim();
  }

  function parseNumber(val) {
    if (val === null || val === undefined || val === '') return 0;
    if (typeof val === 'number') return Number.isFinite(val) ? val : 0;
    const cleaned = String(val).replace(/[^\d.]/g, '');
    if (!cleaned) return 0;
    const n = Number(cleaned);
    return Number.isFinite(n) ? n : 0;
  }

  function extractItemIdFromUrl(url) {
    const u = trimStr(url);
    if (!u) return '';
    const m = u.match(/\/(?:item|realestate\/item)\/([a-zA-Z0-9_-]+)/);
    return m ? m[1] : '';
  }

  function buildItemUrl(tokenOrUrl, baseOrigin) {
    const raw = trimStr(tokenOrUrl);
    if (!raw) return '';
    if (/^https?:\/\//i.test(raw)) return raw;
    const origin = trimStr(baseOrigin) || 'https://www.yad2.co.il';
    if (raw.startsWith('/')) return origin + raw;
    return origin + '/realestate/item/' + raw;
  }

  function safeJsonParse(text) {
    try {
      return JSON.parse(text);
    } catch (e) {
      return null;
    }
  }

  function readNextData(doc) {
    if (!doc || typeof doc.getElementById !== 'function') return null;
    const el = doc.getElementById('__NEXT_DATA__');
    if (!el) return null;
    const raw = el.textContent || el.innerText || '';
    return raw ? safeJsonParse(raw) : null;
  }

  function extractTextField(obj, keys) {
    if (!obj || typeof obj !== 'object') return '';
    for (let i = 0; i < keys.length; i++) {
      const val = obj[keys[i]];
      if (typeof val === 'string' && val.trim()) return val.trim();
      if (val && typeof val === 'object') {
        const nested = val.text || val.name || val.label || val.title;
        if (typeof nested === 'string' && nested.trim()) return nested.trim();
      }
    }
    return '';
  }

  function normalizeNextItem(item, nowIso, origin) {
    if (!item || typeof item !== 'object') return null;
    const token = trimStr(item.token || item.orderId || item.link_token || item.adNumber || item.id);
    const price = parseNumber(item.price !== undefined ? item.price : (item.priceText || item.askingPrice));

    const addr = item.address && typeof item.address === 'object' ? item.address : {};
    const details = item.additionalDetails && typeof item.additionalDetails === 'object' ? item.additionalDetails : {};
    const meta = item.metaData && typeof item.metaData === 'object' ? item.metaData : {};

    const city = extractTextField(addr, ['city', 'settlement']) || extractTextField(item, ['city']);
    const neighbourhood = extractTextField(addr, ['neighborhood', 'neighbourhood', 'area']) || extractTextField(item, ['neighborhood', 'neighbourhood']);
    const street = extractTextField(addr, ['street']) || extractTextField(item, ['street']);
    const houseObj = addr.house && typeof addr.house === 'object' ? addr.house : null;
    const houseNumber = trimStr(
      (houseObj && (houseObj.number !== undefined ? houseObj.number : houseObj.houseNumber)) ||
      addr.houseNumber ||
      item.houseNumber ||
      ''
    );

    const floorRaw =
      (houseObj && houseObj.floor !== undefined ? houseObj.floor : undefined) ??
      addr.floor ??
      details.floor ??
      item.floor;
    const floor = floorRaw !== undefined && floorRaw !== null && floorRaw !== ''
      ? parseNumber(floorRaw)
      : null;

    const sqm = parseNumber(
      details.squareMeter ??
      details.squareMeterBuild ??
      item.squareMeter ??
      item.square_meters ??
      item.sqm ??
      item.area
    );
    const rooms = parseNumber(
      details.roomsCount ??
      item.roomsCount ??
      item.rooms ??
      item.Rooms_text
    );

    const description = trimStr(
      meta.description ||
      item.infoText ||
      item.description ||
      (item.additionalDetails && item.additionalDetails.description) ||
      ''
    );

    // Build clean address string
    const streetWithNum = [street, houseNumber].filter(Boolean).join(' ').trim();
    const rawAddrText = trimStr(item.title_1 || item.row_1 || item.addressText || '');
    const address = [streetWithNum || rawAddrText, city].filter(Boolean).join(', ');

    if (!token && !address && price <= 0) return null;
    // Skip obvious non-listing feed widgets/banners without price & without rooms/sqm
    if (price <= 0 && sqm <= 0 && rooms <= 0) return null;

    return {
      sourceId: token,
      url: token ? buildItemUrl(token, origin) : '',
      address: address || rawAddrText || '',
      street,
      houseNumber,
      city,
      neighbourhood,
      price,
      sqm,
      rooms,
      floor,
      description,
      capturedAt: nowIso
    };
  }

  function collectCandidateItemsFromNextData(nextData) {
    const found = [];
    const seenObjs = new Set();

    function looksLikeListing(obj) {
      if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
      const hasId = Boolean(obj.token || obj.link_token || obj.orderId || obj.adNumber);
      const hasRealEstateData = Boolean(
        obj.price !== undefined ||
        (obj.address && typeof obj.address === 'object') ||
        (obj.additionalDetails && typeof obj.additionalDetails === 'object')
      );
      return hasId && hasRealEstateData;
    }

    function walk(node, depth) {
      if (!node || typeof node !== 'object' || depth > 12) return;
      if (seenObjs.has(node)) return;
      seenObjs.add(node);

      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) {
          walk(node[i], depth + 1);
        }
        return;
      }

      if (looksLikeListing(node)) {
        found.push(node);
      }

      const keys = Object.keys(node);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (k === 'images' || k === 'breadcrumbs' || k === 'seo') continue;
        walk(node[k], depth + 1);
      }
    }

    walk(nextData, 0);
    return found;
  }

  function parseCardTextFallback(text, href, nowIso, origin) {
    const clean = trimStr(text).replace(/\s+/g, ' ');
    if (!clean) return null;

    const priceMatch = clean.match(/([\d,]{6,11})\s*₪|₪\s*([\d,]{6,11})/);
    const price = priceMatch ? parseNumber(priceMatch[1] || priceMatch[2]) : 0;

    const roomsMatch = clean.match(/(\d(?:\.\d)?)\s*חד(?:רים|׳|')/);
    const rooms = roomsMatch ? parseNumber(roomsMatch[1]) : 0;

    const sqmMatch = clean.match(/(\d{2,4})\s*מ["״']ר/);
    const sqm = sqmMatch ? parseNumber(sqmMatch[1]) : 0;

    const floorMatch = clean.match(/קומה\s*(\d{1,2})/);
    const floor = floorMatch ? parseNumber(floorMatch[1]) : null;

    const sourceId = extractItemIdFromUrl(href);
    const url = buildItemUrl(href || sourceId, origin);

    // Heuristic first segment before price/rooms/floor
    const lines = String(text || '').split(/\n+/).map(s => s.trim()).filter(Boolean);
    const addressLine = lines.find(l => !/₪|חדרים|מ"ר|קומה|תיווך|מודעה/.test(l) && l.length >= 4 && l.length <= 80) || '';

    if (price <= 0 && !sourceId) return null;

    return {
      sourceId,
      url,
      address: addressLine,
      street: '',
      houseNumber: '',
      city: '',
      neighbourhood: '',
      price,
      sqm,
      rooms,
      floor,
      description: '',
      capturedAt: nowIso
    };
  }

  function dedupeByKey(listings) {
    const map = new Map();
    for (let i = 0; i < listings.length; i++) {
      const item = listings[i];
      if (!item) continue;
      const key = item.sourceId || item.url || (item.address + '|' + item.price + '|' + item.sqm);
      if (!key) continue;
      const prev = map.get(key);
      if (!prev) {
        map.set(key, item);
      } else {
        // Keep richer entry (prefer non-empty description, exact houseNumber, non-zero sqm)
        map.set(key, {
          ...prev,
          ...item,
          price: item.price || prev.price,
          sqm: item.sqm || prev.sqm,
          rooms: item.rooms || prev.rooms,
          floor: item.floor !== null ? item.floor : prev.floor,
          street: item.street || prev.street,
          houseNumber: item.houseNumber || prev.houseNumber,
          city: item.city || prev.city,
          neighbourhood: item.neighbourhood || prev.neighbourhood,
          address: item.address || prev.address,
          description: item.description.length >= prev.description.length ? item.description : prev.description
        });
      }
    }
    return Array.from(map.values());
  }

  function getOrigin(pageUrl) {
    const m = trimStr(pageUrl).match(/^(https?:\/\/[^/]+)/i);
    return m ? m[1] : 'https://www.yad2.co.il';
  }

  // --- Pass 1: Extract all listings already rendered on current search page ---
  function extractSearchListingsFromDoc(doc, pageUrl, nowIso) {
    const ts = trimStr(nowIso) || new Date().toISOString();
    const origin = getOrigin(pageUrl);

    // Strategy A: Next.js __NEXT_DATA__
    const nextData = readNextData(doc);
    if (nextData) {
      const rawCandidates = collectCandidateItemsFromNextData(nextData);
      const parsed = rawCandidates
        .map(item => normalizeNextItem(item, ts, origin))
        .filter(Boolean);
      const deduped = dedupeByKey(parsed);
      if (deduped.length > 0) {
        return { ok: true, source: 'next_data', count: deduped.length, listings: deduped };
      }
    }

    // Strategy B: DOM fallback on visible listing cards / item links
    if (doc && typeof doc.querySelectorAll === 'function') {
      const selectors = [
        '[data-testid*="feed-item"]',
        '[data-nagish*="feed-item"]',
        'a[href*="/item/"]'
      ];
      let nodes = [];
      for (let i = 0; i < selectors.length; i++) {
        const matched = doc.querySelectorAll(selectors[i]);
        if (matched && matched.length > 0) {
          nodes = Array.from(matched);
          break;
        }
      }

      const domListings = [];
      for (let i = 0; i < nodes.length; i++) {
        const el = nodes[i];
        const linkEl = el.tagName === 'A' ? el : (typeof el.querySelector === 'function' ? el.querySelector('a[href*="/item/"]') : null);
        const href = linkEl && typeof linkEl.getAttribute === 'function' ? (linkEl.getAttribute('href') || '') : '';
        const text = el.innerText || el.textContent || '';
        const rec = parseCardTextFallback(text, href, ts, origin);
        if (rec) domListings.push(rec);
      }

      const deduped = dedupeByKey(domListings);
      if (deduped.length > 0) {
        return { ok: true, source: 'dom', count: deduped.length, listings: deduped };
      }
    }

    return { ok: false, source: 'none', count: 0, listings: [] };
  }

  // --- Pass 2: Extract full ad detail & description from currently open /item/ page ---
  function extractAdDetailFromDoc(doc, pageUrl, nowIso) {
    const ts = trimStr(nowIso) || new Date().toISOString();
    const origin = getOrigin(pageUrl);
    const urlItemId = extractItemIdFromUrl(pageUrl);

    let best = null;
    let source = 'none';

    const nextData = readNextData(doc);
    if (nextData) {
      const candidates = collectCandidateItemsFromNextData(nextData)
        .map(item => normalizeNextItem(item, ts, origin))
        .filter(Boolean);

      if (candidates.length > 0) {
        // Prefer exact match on current URL item token, otherwise pick candidate with longest description
        best = candidates.find(c => urlItemId && c.sourceId === urlItemId) ||
          candidates.slice().sort((a, b) => b.description.length - a.description.length)[0];
        source = 'next_data';
      }
    }

    // Read DOM description as primary fallback or supplement if __NEXT_DATA__ description was empty
    if (doc && typeof doc.querySelector === 'function') {
      const descSelectors = [
        '[data-testid*="description"]',
        '[data-testid*="about"]',
        '[class*="description"]',
        'meta[name="description"]'
      ];
      let domDesc = '';
      for (let i = 0; i < descSelectors.length; i++) {
        const el = doc.querySelector(descSelectors[i]);
        if (!el) continue;
        const txt = el.tagName === 'META' && typeof el.getAttribute === 'function'
          ? trimStr(el.getAttribute('content'))
          : trimStr(el.innerText || el.textContent || '');
        if (txt.length > domDesc.length) domDesc = txt;
      }

      if (best) {
        if (!best.description && domDesc) best.description = domDesc;
        if (!best.url && pageUrl) best.url = pageUrl;
        if (!best.sourceId && urlItemId) best.sourceId = urlItemId;
      } else {
        const bodyText = doc.body ? (doc.body.innerText || doc.body.textContent || '') : '';
        const h1 = doc.querySelector('h1');
        const h1Text = h1 ? trimStr(h1.innerText || h1.textContent || '') : '';
        const fallback = parseCardTextFallback(bodyText, pageUrl, ts, origin);
        if (fallback || domDesc) {
          best = {
            sourceId: (fallback && fallback.sourceId) || urlItemId,
            url: pageUrl || (fallback && fallback.url) || '',
            address: h1Text || (fallback && fallback.address) || '',
            street: '',
            houseNumber: '',
            city: '',
            neighbourhood: '',
            price: fallback ? fallback.price : 0,
            sqm: fallback ? fallback.sqm : 0,
            rooms: fallback ? fallback.rooms : 0,
            floor: fallback ? fallback.floor : null,
            description: domDesc,
            capturedAt: ts
          };
          source = 'dom';
        }
      }
    }

    if (!best) {
      return { ok: false, source: 'none', listing: null };
    }
    return { ok: true, source, listing: best };
  }

  // --- Batch Deduplication & Pass-1 + Pass-2 Merge for Extension Local Store ---
  function mergeIntoExtensionBatch(existingListings, incomingListings) {
    const map = new Map();
    const prev = Array.isArray(existingListings) ? existingListings : [];
    for (let i = 0; i < prev.length; i++) {
      const item = prev[i];
      if (!item) continue;
      const k = item.sourceId || item.url || (item.address + '|' + item.price);
      if (k) map.set(k, { ...item });
    }

    let addedCount = 0;
    let updatedCount = 0;
    const incoming = Array.isArray(incomingListings) ? incomingListings : [];
    for (let i = 0; i < incoming.length; i++) {
      const item = incoming[i];
      if (!item) continue;
      const k = item.sourceId || item.url || (item.address + '|' + item.price);
      if (!k) continue;

      const cur = map.get(k);
      if (!cur) {
        map.set(k, { ...item });
        addedCount++;
      } else {
        map.set(k, {
          ...cur,
          ...item,
          price: item.price || cur.price,
          sqm: item.sqm || cur.sqm,
          rooms: item.rooms || cur.rooms,
          floor: item.floor !== null && item.floor !== undefined ? item.floor : cur.floor,
          street: item.street || cur.street,
          houseNumber: item.houseNumber || cur.houseNumber,
          city: item.city || cur.city,
          neighbourhood: item.neighbourhood || cur.neighbourhood,
          address: item.address || cur.address,
          description: trimStr(item.description) || trimStr(cur.description),
          capturedAt: item.capturedAt || cur.capturedAt
        });
        updatedCount++;
      }
    }

    const listings = Array.from(map.values());
    const totalWithDescription = listings.filter(l => trimStr(l.description).length >= 10).length;

    return {
      listings,
      addedCount,
      updatedCount,
      totalWithDescription
    };
  }

  return {
    extractItemIdFromUrl,
    extractSearchListingsFromDoc,
    extractAdDetailFromDoc,
    mergeIntoExtensionBatch
  };
});
