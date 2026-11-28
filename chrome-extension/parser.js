/**
 * chrome-extension/parser.js
 * Pure, strictly passive read-only extractor for Yad2 search pages (Pass 1),
 * individual ad detail pages (Pass 2), and Search URL Query Parameter Builder.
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

  // --- Sponsored / Banner / New-Project (Yad1) Ad Filter ---
  // NOTE: On Yad2, broker/agency resale listings use `adType: "commercial"` and live under
  // `agency` / `commercial` / `platinum` buckets — NEVER block `commercial` blindly!
  const COMMERCIAL_KEY_RE = /^(?:projects|yad1|banners|sponsored|leadForms|realEstateProjects|platinumProjects|newProjects)$/i;
  const COMMERCIAL_TYPE_RE = /project|yad1|banner|sponsor|lead|contractor|developer/i;
  const COMMERCIAL_TEXT_RE = /(?:החל\s*מ[\s\-–₪\d]|פרויקט\s*חדש|מבצע\s*קבלן|מימון\s*קבלן|הלוואת\s*קבלן|תנאי\s*מימון|פריסייל|pre[\s-]*sale|מכירה\s*מוקדמת|תוכן\s*שיווקי|מודעה\s*ממומנת|השאירו\s*פרטים|חדש\s*מקבלן|אכלוס\s*צפוי|דירות\s*\d\s*[-–]\s*\d\s*חד)/i;
  const ROOM_RANGE_RE = /\b\d(?:\.\d)?\s*[-–]\s*\d(?:\.\d)?\s*חד(?:רים|׳|')/;

  function isCommercialCardText(text) {
    const clean = trimStr(text).replace(/\s+/g, ' ');
    if (!clean) return false;
    return COMMERCIAL_TEXT_RE.test(clean) || ROOM_RANGE_RE.test(clean);
  }

  function isCommercialUrl(href) {
    const u = trimStr(href);
    if (!u) return false;
    if (/\/(?:project|projects|yad1|campaign|promo)\b/i.test(u)) return true;
    if (/^https?:\/\//i.test(u) && !/^https?:\/\/(?:www\.)?yad2\.co\.il\//i.test(u)) return true;
    return false;
  }

  function isCommercialNextItem(item) {
    if (!item || typeof item !== 'object') return true;
    if (item.isProject || item.isYad1 || item.isSponsored || item.isBanner) return true;
    if (item.projectName || item.projectId || item.contractorName || item.developerId) return true;

    const typeFields = [item.adType, item.type, item.feed_type, item.feedType, item.category, item.subCategory, item.sourceType];
    for (let i = 0; i < typeFields.length; i++) {
      if (typeFields[i] && COMMERCIAL_TYPE_RE.test(String(typeFields[i]))) return true;
    }

    const link = trimStr(item.url || item.link || item.href);
    if (link && isCommercialUrl(link)) return true;

    const textBlob = [item.priceText, item.title_1, item.title, item.subTitle, item.row_1, item.Rooms_text, item.infoText]
      .filter(Boolean)
      .join(' ');
    if (isCommercialCardText(textBlob)) return true;

    // Exclude brand-new-from-contractor condition (1) if explicitly tagged
    const condObj = item.additionalDetails && item.additionalDetails.propertyCondition;
    const condId = condObj && typeof condObj === 'object' ? Number(condObj.id) : Number(item.propertyCondition);
    if (condId === 1) return true;

    return false;
  }

  function normalizeNextItem(item, nowIso, origin) {
    if (!item || typeof item !== 'object') return null;
    if (isCommercialNextItem(item)) return null;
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

    // Prefer built interior area (`squareMeterBuild`) over gross/total lot area (`squareMeter`)
    const builtSqm = parseNumber(details.squareMeterBuild ?? item.squareMeterBuild);
    const totalSqm = parseNumber(details.squareMeter ?? item.squareMeter ?? item.square_meters ?? item.sqm ?? item.area);
    const sqm = builtSqm >= 20 ? builtSqm : totalSqm;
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

    const streetWithNum = [street, houseNumber].filter(Boolean).join(' ').trim();
    const rawAddrText = trimStr(item.title_1 || item.row_1 || item.addressText || '');
    const address = [streetWithNum || rawAddrText, city].filter(Boolean).join(', ');

    if (!token && !address && price <= 0) return null;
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
        if (k === 'images' || k === 'breadcrumbs' || k === 'seo' || COMMERCIAL_KEY_RE.test(k)) continue;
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

    const lines = String(text || '')
      .split(/\n+/)
      .map(s => s.trim())
      .filter(Boolean)
      .filter(l => !/^(?:תיווך|מודעה|מקודם|חדש|עודכן|לחץ|שמור)$/.test(l));

    const specRe = /₪|חדרים|חד׳|מ["״']ר|קומה/;
    const textLines = lines.filter(l => !specRe.test(l) && l.length >= 3 && l.length <= 90);
    const streetLine = textLines[0] || '';
    const subLine = textLines[1] || '';

    // Parse subLine like "דירה, מרכז העיר א, רמת גן"
    let neighbourhood = '';
    let city = '';
    if (subLine && subLine.includes(',')) {
      const subParts = subLine.split(',').map(s => s.trim()).filter(Boolean);
      if (subParts.length >= 2) {
        city = subParts[subParts.length - 1];
        if (subParts.length >= 3) neighbourhood = subParts[subParts.length - 2];
      }
    }

    const address = [streetLine, city].filter(Boolean).join(', ') || streetLine;

    if (price <= 0 && !sourceId) return null;

    return {
      sourceId,
      url,
      address,
      street: '',
      houseNumber: '',
      city,
      neighbourhood,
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
          description: (item.description || '').length >= (prev.description || '').length ? item.description : prev.description
        });
      }
    }
    return Array.from(map.values());
  }

  function getOrigin(pageUrl) {
    const m = trimStr(pageUrl).match(/^(https?:\/\/[^/]+)/i);
    return m ? m[1] : 'https://www.yad2.co.il';
  }

  function isCommercialDomNode(el, href, text) {
    if (isCommercialUrl(href)) return true;
    if (isCommercialCardText(text)) return true;
    if (el && typeof el.getAttribute === 'function') {
      const attrs = [
        el.getAttribute('data-testid'),
        el.getAttribute('data-nagish'),
        el.getAttribute('class') || el.className
      ].filter(Boolean).join(' ');
      if (COMMERCIAL_TYPE_RE.test(attrs)) return true;
    }
    return false;
  }

  function extractDomListings(doc, ts, origin) {
    if (!doc || typeof doc.querySelectorAll !== 'function') return { listings: [], skippedCommercialCount: 0 };

    function extractFromNodes(nodesList) {
      const out = [];
      let skipped = 0;
      for (let i = 0; i < nodesList.length; i++) {
        const el = nodesList[i];
        // Prefer /item/ link on self, descendant, OR ancestor before falling back to generic a[href]
        let linkEl = null;
        if (el.tagName === 'A' && typeof el.getAttribute === 'function' && /\/(?:item|realestate\/item)\//.test(el.getAttribute('href') || '')) {
          linkEl = el;
        }
        if (!linkEl && typeof el.querySelector === 'function') {
          linkEl = el.querySelector('a[href*="/item/"]');
        }
        if (!linkEl && typeof el.closest === 'function') {
          linkEl = el.closest('a[href*="/item/"]');
        }
        if (!linkEl) {
          linkEl = el.tagName === 'A'
            ? el
            : (typeof el.querySelector === 'function' ? el.querySelector('a[href]') : null);
        }

        const href = linkEl && typeof linkEl.getAttribute === 'function' ? (linkEl.getAttribute('href') || '') : '';
        const text = el.innerText || el.textContent || '';

        if (isCommercialDomNode(el, href, text)) {
          skipped++;
          continue;
        }
        // Organic Yad2 resale cards link to /item/ or /realestate/item/
        if (href && !/\/(?:item|realestate\/item)\//.test(href)) {
          skipped++;
          continue;
        }

        const rec = parseCardTextFallback(text, href, ts, origin);
        if (rec) out.push(rec);
      }
      return { listings: dedupeByKey(out), skippedCommercialCount: skipped };
    }

    const selectors = [
      '[data-testid*="feed-item"]',
      '[data-nagish*="feed-item"]',
      '[class*="item-layout"]',
      '[class*="feed-item"]'
    ];
    let best = { listings: [], skippedCommercialCount: 0 };
    for (let i = 0; i < selectors.length; i++) {
      const matched = doc.querySelectorAll(selectors[i]);
      if (matched && matched.length > 0) {
        const res = extractFromNodes(Array.from(matched));
        if (res.listings.length > best.listings.length || (best.listings.length === 0 && res.skippedCommercialCount > best.skippedCommercialCount)) {
          best = res;
        }
        if (best.listings.length >= 3) break;
      }
    }

    // Fallback: locate all rendered /item/ anchors and walk up to their card container
    if (best.listings.length < 3) {
      const links = doc.querySelectorAll('a[href*="/item/"]');
      if (links && links.length > 0) {
        const seenCards = new Set();
        const anchorNodes = [];
        Array.from(links).forEach(function (a) {
          let card = a;
          for (let step = 0; step < 4 && card && card.parentElement; step++) {
            const txt = card.innerText || card.textContent || '';
            if (/₪/.test(txt) && txt.length < 900) break;
            card = card.parentElement;
          }
          if (card && !seenCards.has(card)) {
            seenCards.add(card);
            anchorNodes.push(card);
          }
        });
        const anchorRes = extractFromNodes(anchorNodes);
        if (anchorRes.listings.length > best.listings.length) {
          best = anchorRes;
        }
      }
    }

    return best;
  }

  // --- Pass 1: Extract all listings currently rendered on search page ---
  // Handles Next.js SPA pagination where <script id="__NEXT_DATA__"> stays stale from Page 1!
  function extractSearchListingsFromDoc(doc, pageUrl, nowIso, options) {
    const opts = options || {};
    const ts = trimStr(nowIso) || new Date().toISOString();
    const origin = getOrigin(pageUrl);

    const domResult = extractDomListings(doc, ts, origin);
    const domListings = domResult.listings;
    const domIds = new Set(domListings.map(l => l.sourceId).filter(Boolean));

    let nextListings = [];
    let skippedNextCommercial = 0;
    const nextData = readNextData(doc);
    if (nextData) {
      const rawCandidates = collectCandidateItemsFromNextData(nextData);
      const filtered = [];
      for (let i = 0; i < rawCandidates.length; i++) {
        if (isCommercialNextItem(rawCandidates[i])) {
          skippedNextCommercial++;
          continue;
        }
        const norm = normalizeNextItem(rawCandidates[i], ts, origin);
        if (norm) filtered.push(norm);
      }
      nextListings = dedupeByKey(filtered);
    }

    // Detect stale __NEXT_DATA__ ONLY after SPA nav (opts.preferDom) OR when DOM has a genuine
    // multi-card feed (>= 2 cards and at least half as many as nextListings) with low ID overlap.
    // Prevents a single stray/recommended DOM card from discarding a full SSR __NEXT_DATA__ feed!
    let nextDataIsStale = Boolean(opts.preferDom);
    if (
      !nextDataIsStale &&
      domIds.size >= 2 &&
      nextListings.length > 0 &&
      domListings.length >= Math.min(3, nextListings.length)
    ) {
      const nextIds = new Set(nextListings.map(l => l.sourceId).filter(Boolean));
      let overlap = 0;
      domIds.forEach(function (id) {
        if (nextIds.has(id)) overlap++;
      });
      if (overlap / domIds.size < 0.5) {
        nextDataIsStale = true;
      }
    }

    if (nextDataIsStale && domListings.length > 0) {
      return {
        ok: true,
        source: 'dom_spa',
        count: domListings.length,
        nextCount: nextListings.length,
        domCount: domListings.length,
        skippedCommercialCount: domResult.skippedCommercialCount,
        listings: domListings
      };
    }

    if (nextListings.length > 0) {
      return {
        ok: true,
        source: 'next_data',
        count: nextListings.length,
        nextCount: nextListings.length,
        domCount: domListings.length,
        skippedCommercialCount: skippedNextCommercial,
        listings: nextListings
      };
    }

    if (domListings.length > 0) {
      return {
        ok: true,
        source: 'dom',
        count: domListings.length,
        nextCount: 0,
        domCount: domListings.length,
        skippedCommercialCount: domResult.skippedCommercialCount,
        listings: domListings
      };
    }

    return {
      ok: false,
      source: 'none',
      count: 0,
      nextCount: 0,
      domCount: 0,
      skippedCommercialCount: domResult.skippedCommercialCount + skippedNextCommercial,
      listings: []
    };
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
        best = candidates.find(c => urlItemId && c.sourceId === urlItemId) ||
          candidates.slice().sort((a, b) => b.description.length - a.description.length)[0];
        source = 'next_data';
      }
    }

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

  const ITEM_KEY_PREFIX = 'yad2_item:';
  const PAGE_META_KEY_PREFIX = 'yad2_page:';

  function getPageMetaStorageKey(searchKey, pageNum) {
    const sk = trimStr(searchKey);
    const p = Math.max(1, Math.round(Number(pageNum) || 1));
    return sk ? (PAGE_META_KEY_PREFIX + sk + '#p' + p) : '';
  }

  // Race-free aggregator for atomic per-page metadata keys (`yad2_page:<searchKey>#p<n>`)
  function collectSearchMetaFromStorageMap(storageAll, legacyMetaKey) {
    const result = {};
    if (!storageAll || typeof storageAll !== 'object') return result;

    function mergeEntry(searchKey, entry) {
      if (!searchKey || !entry || typeof entry !== 'object') return;
      const cur = result[searchKey] || {
        searchKey: searchKey,
        url: entry.url || '',
        totalResults: 0,
        totalPages: 0,
        capturedPages: [],
        highestCapturedPrice: 0,
        lastPageMaxPrice: 0,
        updatedAt: ''
      };
      const pagesSet = new Set(Array.isArray(cur.capturedPages) ? cur.capturedPages : []);
      if (Array.isArray(entry.capturedPages)) {
        for (let i = 0; i < entry.capturedPages.length; i++) {
          const p = Number(entry.capturedPages[i]);
          if (p >= 1) pagesSet.add(p);
        }
      }
      if (Number(entry.page) >= 1) {
        pagesSet.add(Number(entry.page));
      }
      const nextMax = Number(entry.maxPriceOnPage || entry.highestCapturedPrice || 0);
      cur.totalResults = Math.max(cur.totalResults, Number(entry.totalResults) || 0);
      cur.totalPages = Math.max(cur.totalPages, Number(entry.totalPages) || 0, Number(entry.page) || 0);
      cur.capturedPages = Array.from(pagesSet).sort(function (a, b) { return a - b; });
      cur.highestCapturedPrice = Math.max(cur.highestCapturedPrice, nextMax);
      if ((entry.updatedAt || '') >= (cur.updatedAt || '')) {
        if (entry.url) cur.url = entry.url;
        if (nextMax > 0) cur.lastPageMaxPrice = nextMax;
        if (entry.updatedAt) cur.updatedAt = entry.updatedAt;
      }
      result[searchKey] = cur;
    }

    const legacy = legacyMetaKey && storageAll[legacyMetaKey] && typeof storageAll[legacyMetaKey] === 'object'
      ? storageAll[legacyMetaKey]
      : null;
    if (legacy) {
      const legacyKeys = Object.keys(legacy);
      for (let i = 0; i < legacyKeys.length; i++) {
        mergeEntry(legacyKeys[i], legacy[legacyKeys[i]]);
      }
    }

    const keys = Object.keys(storageAll);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (!k.startsWith(PAGE_META_KEY_PREFIX)) continue;
      const val = storageAll[k];
      if (!val || typeof val !== 'object') continue;
      const sk = val.searchKey || k.slice(PAGE_META_KEY_PREFIX.length).replace(/#p\d+$/, '');
      mergeEntry(sk, val);
    }

    return result;
  }

  function getListingStorageKey(item) {
    if (!item || typeof item !== 'object') return '';
    const raw = item.sourceId || item.url || (item.address + '|' + item.price);
    return raw ? (ITEM_KEY_PREFIX + raw) : '';
  }

  function mergeSingleItem(prev, next) {
    if (!prev) return { ...next };
    if (!next) return { ...prev };
    return {
      ...prev,
      ...next,
      price: next.price || prev.price,
      sqm: next.sqm || prev.sqm,
      rooms: next.rooms || prev.rooms,
      floor: next.floor !== null && next.floor !== undefined ? next.floor : prev.floor,
      street: next.street || prev.street,
      houseNumber: next.houseNumber || prev.houseNumber,
      city: next.city || prev.city,
      neighbourhood: next.neighbourhood || prev.neighbourhood,
      address: next.address || prev.address,
      description: trimStr(next.description).length >= trimStr(prev.description).length
        ? trimStr(next.description)
        : trimStr(prev.description),
      capturedAt: next.capturedAt || prev.capturedAt
    };
  }

  // Atomic per-key storage patch builder: safe for parallel tabs recording simultaneously!
  function buildAtomicStoragePatch(existingMap, incomingListings) {
    const patch = {};
    let addedCount = 0;
    let updatedCount = 0;
    const incoming = Array.isArray(incomingListings) ? incomingListings : [];
    for (let i = 0; i < incoming.length; i++) {
      const item = incoming[i];
      const key = getListingStorageKey(item);
      if (!key) continue;
      const cur = (existingMap && existingMap[key]) || patch[key] || null;
      if (!cur) {
        patch[key] = { ...item };
        addedCount++;
      } else {
        patch[key] = mergeSingleItem(cur, item);
        updatedCount++;
      }
    }
    return { patch, addedCount, updatedCount };
  }

  function collectListingsFromStorageMap(storageAll, legacyArrayKey) {
    const map = new Map();
    if (storageAll && typeof storageAll === 'object') {
      // Backwards-compatible read of any legacy array items first
      const legacy = legacyArrayKey && Array.isArray(storageAll[legacyArrayKey]) ? storageAll[legacyArrayKey] : [];
      for (let i = 0; i < legacy.length; i++) {
        const k = getListingStorageKey(legacy[i]);
        if (k) map.set(k, legacy[i]);
      }
      // Atomic per-item keys take precedence and merge cleanly
      const keys = Object.keys(storageAll);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (!k.startsWith(ITEM_KEY_PREFIX)) continue;
        const val = storageAll[k];
        if (!val || typeof val !== 'object') continue;
        map.set(k, mergeSingleItem(map.get(k), val));
      }
    }
    const listings = Array.from(map.values());
    const totalWithDescription = listings.filter(l => trimStr(l.description).length >= 10).length;
    return { listings, totalWithDescription };
  }

  // --- Batch Deduplication & Pass-1 + Pass-2 Merge ---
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

  // --- Search URL Parameter Recorder & Filtered URL Builder (pure, no URL class required in jsc) ---
  function parseQueryString(qs) {
    const params = {};
    const order = [];
    const raw = trimStr(qs).replace(/^\?/, '');
    if (!raw) return { params, order };
    const pairs = raw.split('&');
    for (let i = 0; i < pairs.length; i++) {
      if (!pairs[i]) continue;
      const idx = pairs[i].indexOf('=');
      const k = decodeURIComponent(idx >= 0 ? pairs[i].slice(0, idx) : pairs[i]).trim();
      const v = decodeURIComponent(idx >= 0 ? pairs[i].slice(idx + 1) : '').trim();
      if (!k) continue;
      if (!(k in params)) order.push(k);
      params[k] = v;
    }
    return { params, order };
  }

  function serializeQueryString(params, preferredOrder) {
    const seen = new Set();
    const parts = [];
    const keys = (Array.isArray(preferredOrder) ? preferredOrder : []).concat(Object.keys(params || {}));
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (seen.has(k)) continue;
      seen.add(k);
      const v = params[k];
      if (v === undefined || v === null || v === '') continue;
      parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
    }
    return parts.join('&');
  }

  function parseSearchUrlParams(pageUrl) {
    const raw = trimStr(pageUrl);
    if (!raw) return null;
    const hashSplit = raw.split('#')[0];
    const qIdx = hashSplit.indexOf('?');
    const baseUrl = qIdx >= 0 ? hashSplit.slice(0, qIdx) : hashSplit;
    const queryStr = qIdx >= 0 ? hashSplit.slice(qIdx + 1) : '';
    const parsed = parseQueryString(queryStr);
    const p = parsed.params;

    // Detect observed Yad2 parameter conventions so generated URLs match live site syntax
    const priceStyle = ('price' in p) ? 'range' : 'minmax';
    const roomsStyle = ('rooms' in p) ? 'range' : 'minmax';
    const sqmStyle = ('squaremeter' in p || 'squareMeter' in p) ? 'range' : 'minmax';

    return {
      url: raw,
      baseUrl: baseUrl || 'https://www.yad2.co.il/realestate/forsale',
      params: p,
      order: parsed.order,
      paramCount: parsed.order.length,
      paramStyle: {
        price: priceStyle,
        rooms: roomsStyle,
        sqm: sqmStyle
      }
    };
  }

  function buildFilteredSearchUrl(templateUrl, overrides) {
    const info = parseSearchUrlParams(templateUrl || 'https://www.yad2.co.il/realestate/forsale');
    const opts = overrides || {};
    const next = { ...info.params };
    const order = info.order.slice();

    // Always drop pagination so a new filter slice starts cleanly at page 1
    delete next.page;

    const minPrice = opts.minPrice !== undefined && opts.minPrice !== null && opts.minPrice !== '' ? Math.round(Number(opts.minPrice)) : null;
    const maxPrice = opts.maxPrice !== undefined && opts.maxPrice !== null && opts.maxPrice !== '' ? Math.round(Number(opts.maxPrice)) : null;
    if (minPrice !== null || maxPrice !== null) {
      if (info.paramStyle.price === 'range') {
        delete next.minPrice;
        delete next.maxPrice;
        next.price = (minPrice !== null ? minPrice : -1) + '-' + (maxPrice !== null ? maxPrice : -1);
      } else {
        delete next.price;
        if (minPrice !== null) next.minPrice = String(minPrice); else delete next.minPrice;
        if (maxPrice !== null) next.maxPrice = String(maxPrice); else delete next.maxPrice;
      }
    }

    const minRooms = opts.minRooms !== undefined && opts.minRooms !== null && opts.minRooms !== '' ? Number(opts.minRooms) : null;
    const maxRooms = opts.maxRooms !== undefined && opts.maxRooms !== null && opts.maxRooms !== '' ? Number(opts.maxRooms) : null;
    if (minRooms !== null || maxRooms !== null) {
      if (info.paramStyle.rooms === 'range') {
        delete next.minRooms;
        delete next.maxRooms;
        next.rooms = (minRooms !== null ? minRooms : -1) + '-' + (maxRooms !== null ? maxRooms : -1);
      } else {
        delete next.rooms;
        if (minRooms !== null) next.minRooms = String(minRooms); else delete next.minRooms;
        if (maxRooms !== null) next.maxRooms = String(maxRooms); else delete next.maxRooms;
      }
    }

    const minSqm = opts.minSqm !== undefined && opts.minSqm !== null && opts.minSqm !== '' ? Math.round(Number(opts.minSqm)) : null;
    const maxSqm = opts.maxSqm !== undefined && opts.maxSqm !== null && opts.maxSqm !== '' ? Math.round(Number(opts.maxSqm)) : null;
    if (minSqm !== null || maxSqm !== null) {
      if (info.paramStyle.sqm === 'range') {
        const key = 'squareMeter' in info.params ? 'squareMeter' : 'squaremeter';
        delete next.minSquaremeter;
        delete next.maxSquaremeter;
        next[key] = (minSqm !== null ? minSqm : -1) + '-' + (maxSqm !== null ? maxSqm : -1);
      } else {
        delete next.squaremeter;
        delete next.squareMeter;
        if (minSqm !== null) next.minSquaremeter = String(minSqm); else delete next.minSquaremeter;
        if (maxSqm !== null) next.maxSquaremeter = String(maxSqm); else delete next.maxSquaremeter;
      }
    }

    const minFloor = opts.minFloor !== undefined && opts.minFloor !== null && opts.minFloor !== '' ? Math.round(Number(opts.minFloor)) : null;
    const maxFloor = opts.maxFloor !== undefined && opts.maxFloor !== null && opts.maxFloor !== '' ? Math.round(Number(opts.maxFloor)) : null;
    if (minFloor !== null || maxFloor !== null) {
      delete next.floor;
      if (minFloor !== null) next.minFloor = String(minFloor); else delete next.minFloor;
      if (maxFloor !== null) next.maxFloor = String(maxFloor); else delete next.maxFloor;
    }

    if (opts.property !== undefined && opts.property !== null && opts.property !== '') {
      next.property = String(opts.property);
    }

    if (opts.propertyCondition !== undefined && opts.propertyCondition !== null && opts.propertyCondition !== '') {
      next.propertyCondition = Array.isArray(opts.propertyCondition)
        ? opts.propertyCondition.join(',')
        : String(opts.propertyCondition);
    }

    if (opts.priceOnly !== undefined && opts.priceOnly !== null && opts.priceOnly !== '') {
      if (opts.priceOnly === false || opts.priceOnly === 0 || opts.priceOnly === '0') {
        delete next.priceOnly;
      } else {
        next.priceOnly = '1';
      }
    }

    if (opts.sort !== undefined && opts.sort !== null && opts.sort !== '') {
      next.sort = String(opts.sort);
    }

    if (opts.extraParams && typeof opts.extraParams === 'object') {
      const extraKeys = Object.keys(opts.extraParams);
      for (let i = 0; i < extraKeys.length; i++) {
        const k = extraKeys[i];
        const v = opts.extraParams[k];
        if (v === null || v === undefined || v === '') delete next[k];
        else next[k] = String(v);
      }
    }

    const qs = serializeQueryString(next, order);
    return qs ? (info.baseUrl + '?' + qs) : info.baseUrl;
  }

  function generateSearchSliceLinks(templateUrl, customSlices) {
    const slices = Array.isArray(customSlices) && customSlices.length > 0
      ? customSlices
      : [
          {
            label: 'דרוש שיפוץ בלבד · זול ליקר · קומה ≤4 · עד ₪2.7M',
            property: '1',
            propertyCondition: '5',
            priceOnly: 1,
            sort: 'price-asc',
            minRooms: 2.5,
            maxRooms: 4,
            maxFloor: 4,
            maxPrice: 2700000
          },
          {
            label: 'הזולות ביותר (עמודים 1–3) · 2.5–4 חד׳ · קומה ≤4',
            property: '1',
            propertyCondition: '2,3,5',
            priceOnly: 1,
            sort: 'price-asc',
            minRooms: 2.5,
            maxRooms: 4,
            maxFloor: 4,
            maxPrice: 2700000
          },
          {
            label: '2.5–3 חד׳ · זול ליקר · עד ₪2.3M',
            property: '1',
            propertyCondition: '2,3,5',
            priceOnly: 1,
            sort: 'price-asc',
            minRooms: 2.5,
            maxRooms: 3,
            maxFloor: 4,
            maxPrice: 2300000
          },
          {
            label: '3–4 חד׳ · זול ליקר · ₪2.0M–2.6M',
            property: '1',
            propertyCondition: '2,3,5',
            priceOnly: 1,
            sort: 'price-asc',
            minRooms: 3,
            maxRooms: 4,
            maxFloor: 4,
            minPrice: 2000000,
            maxPrice: 2600000
          }
        ];

    return slices.map(function (s) {
      return {
        label: s.label,
        url: buildFilteredSearchUrl(templateUrl, s)
      };
    });
  }

  function normalizeSearchKey(pageUrl) {
    const info = parseSearchUrlParams(pageUrl);
    if (!info) return '';
    const cleanParams = { ...info.params };
    delete cleanParams.page;
    const keys = Object.keys(cleanParams).sort();
    const qs = serializeQueryString(cleanParams, keys);
    return qs ? (info.baseUrl + '?' + qs) : info.baseUrl;
  }

  function extractPaginationFromNextData(nextData) {
    let totalResults = 0;
    let totalPages = 0;
    let currentPage = 0;
    const seen = new Set();

    function walk(node, depth) {
      if (!node || typeof node !== 'object' || depth > 10 || seen.has(node)) return;
      seen.add(node);
      if (Array.isArray(node)) {
        for (let i = 0; i < node.length; i++) walk(node[i], depth + 1);
        return;
      }

      const candTotal = parseNumber(node.totalItems ?? node.totalCount ?? node.total_items ?? node.total);
      const candPages = parseNumber(node.totalPages ?? node.lastPage ?? node.last_page ?? node.pages);
      const candCurr = parseNumber(node.currentPage ?? node.current_page ?? node.page);

      if (candPages > 0 && candPages <= 500 && candPages > totalPages) totalPages = Math.round(candPages);
      if (candTotal > 0 && candTotal <= 500000 && candTotal > totalResults) totalResults = Math.round(candTotal);
      if (candCurr > 0 && candCurr <= 500 && currentPage === 0) currentPage = Math.round(candCurr);

      const keys = Object.keys(node);
      for (let i = 0; i < keys.length; i++) {
        const k = keys[i];
        if (k === 'images' || k === 'breadcrumbs' || k === 'seo' || COMMERCIAL_KEY_RE.test(k)) continue;
        walk(node[k], depth + 1);
      }
    }

    walk(nextData, 0);
    return { totalResults, totalPages, currentPage };
  }

  // Passively read real totalResults / totalPages from current Yad2 search page
  function extractSearchPaginationMeta(doc, pageUrl) {
    const info = parseSearchUrlParams(pageUrl);
    const urlPage = info && info.params.page ? Math.max(1, Math.round(parseNumber(info.params.page))) : 1;
    const searchKey = normalizeSearchKey(pageUrl);

    let totalResults = 0;
    let totalPages = 0;
    let currentPage = urlPage;

    const nextData = readNextData(doc);
    if (nextData) {
      const fromNext = extractPaginationFromNextData(nextData);
      if (fromNext.totalResults > 0) totalResults = fromNext.totalResults;
      if (fromNext.totalPages > 0) totalPages = fromNext.totalPages;
    }

    // DOM fallback: match Hebrew result counter ("נמצאו 348 תוצאות" / "348 מודעות") & pagination links
    if (doc && typeof doc.querySelectorAll === 'function') {
      const bodyTxt = doc.body ? (doc.body.innerText || doc.body.textContent || '') : '';
      if (bodyTxt) {
        const mRes = bodyTxt.match(/(?:נמצאו|מציג|סה["״']כ)\s*([\d,]{1,7})\s*(?:תוצאות|מודעות|נכסים)|([\d,]{1,7})\s*(?:תוצאות|מודעות)/);
        if (mRes) {
          const n = parseNumber(mRes[1] || mRes[2]);
          if (n > 0 && (totalResults === 0 || n < 500000)) {
            totalResults = Math.max(totalResults, Math.round(n));
          }
        }
      }

      const pageAnchors = doc.querySelectorAll('a[href*="page="], [data-testid*="pagination"] button, [data-testid*="pagination"] a');
      if (pageAnchors && pageAnchors.length > 0) {
        let maxFoundPage = 0;
        Array.from(pageAnchors).forEach(function (el) {
          const href = typeof el.getAttribute === 'function' ? (el.getAttribute('href') || '') : '';
          const mHref = href.match(/[?&]page=(\d+)/);
          if (mHref) maxFoundPage = Math.max(maxFoundPage, Number(mHref[1]));
          const txt = trimStr(el.innerText || el.textContent || '');
          if (/^\d{1,3}$/.test(txt)) maxFoundPage = Math.max(maxFoundPage, Number(txt));
        });
        if (maxFoundPage > totalPages) totalPages = maxFoundPage;
      }
    }

    if (totalPages === 0 && totalResults > 0) {
      totalPages = Math.max(1, Math.ceil(totalResults / 40));
    }

    return {
      searchKey,
      currentPage,
      totalResults,
      totalPages
    };
  }

  // Math-driven stopping ceiling: max asking price that can still achieve minimum PB uplift at 0% appreciation
  function computeSearchBreakEvenCeiling(neighborhoodNewPpsqm, options) {
    const ppsqm = Number(neighborhoodNewPpsqm) || 0;
    if (ppsqm <= 0) return null;
    const opts = options || {};
    const refSqm = Number(opts.refSqm) > 0 ? Number(opts.refSqm) : 68;
    const extraSqm = Number(opts.extraInteriorSqm) >= 0 ? Number(opts.extraInteriorSqm) : 12;
    const minUpliftPct = Number(opts.minUpliftPct) > 0 ? Number(opts.minUpliftPct) : 25;

    const expectedNewVal = (refSqm + extraSqm) * ppsqm;
    const maxAskingPrice = Math.round((expectedNewVal / (1 + minUpliftPct / 100)) / 10000) * 10000;
    return {
      expectedNewVal: Math.round(expectedNewVal),
      maxAskingPrice,
      refSqm,
      extraSqm,
      minUpliftPct
    };
  }

  // Pick the next small batch of uncaptured pages (up to 50% of totalPages, capped at maxBatch=5)
  function pickNextPagesToOpen(totalPages, capturedPages, maxBatch) {
    const cap = Math.max(1, Math.min(5, Number(maxBatch) || 5));
    const captured = new Set(Array.isArray(capturedPages) ? capturedPages.map(Number) : []);
    const knownTotal = Number(totalPages) > 0 ? Math.round(Number(totalPages)) : 0;

    if (knownTotal <= 0) {
      // Before Page 1 is visited, open a small starter batch (1..3)
      const starter = [];
      for (let p = 1; p <= Math.min(3, cap); p++) {
        if (!captured.has(p)) starter.push(p);
      }
      return starter;
    }

    const targetLimit = Math.min(knownTotal, Math.max(cap, Math.ceil(knownTotal * 0.5)));
    const next = [];
    for (let p = 1; p <= targetLimit && next.length < cap; p++) {
      if (!captured.has(p)) next.push(p);
    }
    // If first half is all captured, pick remaining uncaptured pages up to cap
    if (next.length === 0) {
      for (let p = targetLimit + 1; p <= knownTotal && next.length < cap; p++) {
        if (!captured.has(p)) next.push(p);
      }
    }
    return next;
  }

  return {
    ITEM_KEY_PREFIX,
    PAGE_META_KEY_PREFIX,
    extractItemIdFromUrl,
    isCommercialCardText,
    isCommercialNextItem,
    extractSearchListingsFromDoc,
    extractAdDetailFromDoc,
    getListingStorageKey,
    getPageMetaStorageKey,
    buildAtomicStoragePatch,
    collectListingsFromStorageMap,
    collectSearchMetaFromStorageMap,
    mergeIntoExtensionBatch,
    parseSearchUrlParams,
    normalizeSearchKey,
    extractSearchPaginationMeta,
    computeSearchBreakEvenCeiling,
    pickNextPagesToOpen,
    buildFilteredSearchUrl,
    generateSearchSliceLinks
  };
});
