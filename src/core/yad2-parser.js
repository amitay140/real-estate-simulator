/**
 * src/core/yad2-parser.js
 * Canonical read-only extractor for Yad2 search pages (Pass 1),
 * individual ad detail pages (Pass 2), network JSON payloads, anomaly detection,
 * and Search URL Query Parameter Builder.
 *
 * Pure ES Module shared across Node Playwright collector, Vite client, and Vitest.
 */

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

export function extractItemIdFromUrl(url) {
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
    void e;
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

const COMMERCIAL_KEY_RE = /^(?:projects|yad1|banners|sponsored|leadForms|realEstateProjects|platinumProjects|newProjects)$/i;
const COMMERCIAL_TYPE_RE = /project|yad1|banner|sponsor|lead|contractor|developer/i;
const COMMERCIAL_TEXT_RE = /(?:החל\s*מ[\s\-–₪\d]|פרויקט\s*חדש|מבצע\s*קבלן|מימון\s*קבלן|הלוואת\s*קבלן|תנאי\s*מימון|פריסייל|pre[\s-]*sale|מכירה\s*מוקדמת|תוכן\s*שיווקי|מודעה\s*ממומנת|השאירו\s*פרטים|חדש\s*מקבלן|אכלוס\s*צפוי|דירות\s*\d\s*[-–]\s*\d\s*חד)/i;
const ROOM_RANGE_RE = /\b\d(?:\.\d)?\s*[-–]\s*\d(?:\.\d)?\s*חד(?:רים|׳|')/;

export function isCommercialCardText(text) {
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

export function isCommercialNextItem(item) {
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

  const condObj = item.additionalDetails && item.additionalDetails.propertyCondition;
  const condId = condObj && typeof condObj === 'object' ? Number(condObj.id) : Number(item.propertyCondition);
  if (condId === 1) return true;

  return false;
}

const FEED_BUCKET_KEY_RE = /^(?:private|agency|platinum|vip|top|boosted|promoted|featured)$/i;
const BOOSTED_BUCKET_RE = /^(?:platinum|vip|top|boosted|promoted|featured)$/i;

function normalizeNextItem(item, nowIso, origin, bucketKey = '') {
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
    item.info_text ||
    item.description ||
    (item.additionalDetails && item.additionalDetails.description) ||
    ''
  );

  const bKey = trimStr(bucketKey);
  const isBoosted = Boolean(
    item.isBoosted ||
    item.isTop ||
    item.isPlatinum ||
    item.isVip ||
    Number(item.priority) > 1 ||
    BOOSTED_BUCKET_RE.test(bKey)
  );
  let feedBucket = 'unknown';
  if (isBoosted) {
    feedBucket = 'boosted';
  } else if (/^private$/i.test(bKey) || item.adType === 'private') {
    feedBucket = 'private';
  } else if (/^agency$/i.test(bKey) || item.adType === 'agency') {
    feedBucket = 'agency';
  }
  const yad2UpdatedAt = trimStr(
    item.updatedAt ||
    item.date_updated ||
    item.date ||
    item.date_added ||
    meta.updatedAt ||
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
    neighbourhoodId: toPositiveIntOrNull(addr.neighborhood?.id ?? addr.neighbourhood?.id ?? item.neighborhoodId),
    cityCode: toPositiveIntOrNull(addr.city?.id),
    price,
    sqm,
    rooms,
    floor,
    description,
    feedBucket,
    isBoosted,
    yad2UpdatedAt,
    capturedAt: nowIso
  };
}

/**
 * @param {unknown} v
 * @returns {number|null}
 */
function toPositiveIntOrNull(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : null;
}

/**
 * Normalizes a neighbourhood name for tolerant comparison.
 * @param {unknown} s
 */
export function normalizeNeighbourhoodName(s) {
  return String(s ?? '')
    .trim()
    .replace(/^(?:שכונת|שכ['׳])\s+/, '')
    .replace(/["'״׳]/g, '')
    .replace(/[-–]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function namesMatch(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  const shorter = a.length <= b.length ? a : b;
  const longer = a.length <= b.length ? b : a;
  return shorter.length >= 3 && longer.includes(shorter);
}

/**
 * @param {unknown} listingName
 * @param {string[]} filterNames
 */
export function matchesNeighbourhoodFilter(listingName, filterNames) {
  const filters = (Array.isArray(filterNames) ? filterNames : []).map(normalizeNeighbourhoodName).filter(Boolean);
  if (filters.length === 0) return true;
  const parts = String(listingName ?? '').split(/[,/]/).map(normalizeNeighbourhoodName).filter(Boolean);
  if (parts.length === 0) return false;
  return parts.some((p) => filters.some((f) => namesMatch(p, f)));
}

/**
 * Extracts the regional path slug (e.g. `tel-aviv-area`) from a Yad2 `/realestate/forsale/<slug>` URL.
 * @param {unknown} pageUrl
 * @returns {string}
 */
export function extractPathSlugFromUrl(pageUrl) {
  const raw = trimStr(pageUrl);
  if (!raw) return '';
  const m = raw.match(/\/realestate\/forsale\/([a-z0-9-]+)(?:[/?#]|$)/i);
  if (!m || !m[1]) return '';
  const slug = m[1].toLowerCase();
  if (slug === 'item' || slug === 'map') return '';
  return slug;
}

/**
 * Builds a Yad2 for-sale search URL for a city (CBS code) OR specific Yad2 neighbourhood IDs, plus optional regional pathSlug.
 * Defaults to Yad2's native date order (omits `sort`); passes `sort` only when explicitly requested (e.g. `'price-asc'`).
 * Note: Yad2's multi-select search unions `multiCity` + `multiNeighborhood` (OR), so `multiCity` is omitted when `neighbourhoodIds` are present.
 * @param {{ cityCode?: number|string, neighbourhoodIds?: Array<number|string>, pathSlug?: string, sort?: string }} [opts]
 */
export function buildAreaSearchUrl(opts = {}) {
  const code = toPositiveIntOrNull(opts?.cityCode) || 8600;
  const ids = (Array.isArray(opts?.neighbourhoodIds) ? opts.neighbourhoodIds : [])
    .map(toPositiveIntOrNull)
    .filter((n) => n !== null);
  const rawSlug = trimStr(opts?.pathSlug).toLowerCase();
  const slug = (rawSlug && rawSlug !== 'item' && rawSlug !== 'map' && /^[a-z0-9-]+$/.test(rawSlug))
    ? `/${rawSlug}`
    : '';
  const locationParam = ids.length > 0
    ? `multiNeighborhood=${ids.join('%2C')}`
    : `multiCity=${code}`;
  const sortVal = trimStr(opts?.sort);
  const sortSuffix = (sortVal && sortVal !== 'date')
    ? `&sort=${encodeURIComponent(sortVal)}`
    : '';
  return `https://www.yad2.co.il/realestate/forsale${slug}?property=1&${locationParam}&priceOnly=1${sortSuffix}`;
}

/**
 * Resolves selected neighbourhood names to Yad2 IDs using a learned catalog; falls back to city-wide + local filter.
 * @param {{ cityCode?: number|string, selectedNames?: string[], catalog?: Record<string, Record<string, number>> }} [input]
 */
export function resolveAreaSearch(input = {}) {
  const selected = (Array.isArray(input?.selectedNames) ? input.selectedNames : []).map((n) => String(n ?? '').trim()).filter(Boolean);
  if (selected.length === 0) return { neighbourhoodIds: [], unresolvedNames: [], neighbourhoodFilter: [] };
  const cityEntries = (input?.catalog && input.catalog[String(input.cityCode)]) || {};
  const entries = Object.entries(cityEntries).map(([name, id]) => ({ key: normalizeNeighbourhoodName(name), id: toPositiveIntOrNull(id) }));
  /** @type {number[]} */
  const ids = [];
  /** @type {string[]} */
  const unresolved = [];
  for (const name of selected) {
    const key = normalizeNeighbourhoodName(name);
    const hit = entries.find((e) => e.id !== null && e.key === key);
    if (hit && hit.id !== null) {
      if (!ids.includes(hit.id)) ids.push(hit.id);
    } else {
      unresolved.push(name);
    }
  }
  if (unresolved.length > 0) {
    return { neighbourhoodIds: [], unresolvedNames: unresolved, neighbourhoodFilter: selected };
  }
  return { neighbourhoodIds: ids, unresolvedNames: [], neighbourhoodFilter: [] };
}

/**
 * Learns Yad2 neighbourhood IDs from captured listings.
 * @param {any[]} listings
 * @param {{ fallbackCityCode?: number|null, searchUrl?: string }} [opts]
 * @returns {Array<{ cityCode: number, name: string, yad2Id: number }>}
 */
export function extractNeighbourhoodIdPairs(listings, opts = {}) {
  const list = Array.isArray(listings) ? listings : [];
  const fallback = toPositiveIntOrNull(opts?.fallbackCityCode);
  /** @type {Map<string, { cityCode: number, name: string, yad2Id: number }>} */
  const out = new Map();
  const add = (cityCode, name, yad2Id) => {
    if (!cityCode || !name || !yad2Id) return;
    out.set(`${cityCode}|${name}`, { cityCode, name, yad2Id });
  };

  for (const l of list) {
    const id = toPositiveIntOrNull(l?.neighbourhoodId);
    const name = String(l?.neighbourhood ?? '').trim();
    const code = toPositiveIntOrNull(l?.cityCode) || fallback;
    if (id && name && code) add(code, name, id);
  }

  const info = opts?.searchUrl ? parseSearchUrlParams(opts.searchUrl) : null;
  const nbIds = String(info?.params?.multiNeighborhood ?? info?.params?.neighborhood ?? '').split(/,|%2C/i).map((s) => s.trim()).filter(Boolean);
  const cities = String(info?.params?.multiCity ?? info?.params?.city ?? '').split(/,|%2C/i).map((s) => s.trim()).filter(Boolean);
  const inferredCode = cities.length === 1 ? toPositiveIntOrNull(cities[0]) : fallback;
  if (nbIds.length === 1 && inferredCode) {
    const id = toPositiveIntOrNull(nbIds[0]);
    const firsts = new Set();
    let firstRaw = '';
    for (const l of list) {
      const raw = String(l?.neighbourhood ?? '').trim();
      if (!raw) continue;
      const first = raw.split(',')[0].trim();
      firsts.add(normalizeNeighbourhoodName(first));
      if (!firstRaw) firstRaw = first;
    }
    if (inferredCode && id && firsts.size === 1 && firstRaw) add(inferredCode, firstRaw, id);
  }
  return Array.from(out.values());
}

function collectCandidateItemsFromNextData(nextData) {
  /** @type {Array<{ item: any, bucketKey: string }>} */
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

  function walk(node, depth, bucketKey) {
    if (!node || typeof node !== 'object' || depth > 12) return;
    if (seenObjs.has(node)) return;
    seenObjs.add(node);

    if (Array.isArray(node)) {
      for (let i = 0; i < node.length; i++) {
        walk(node[i], depth + 1, bucketKey);
      }
      return;
    }

    if (looksLikeListing(node)) {
      found.push({ item: node, bucketKey });
    }

    const keys = Object.keys(node);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (k === 'images' || k === 'breadcrumbs' || k === 'seo' || COMMERCIAL_KEY_RE.test(k)) continue;
      const nextBucket = FEED_BUCKET_KEY_RE.test(k) ? k : bucketKey;
      walk(node[k], depth + 1, nextBucket);
    }
  }

  walk(nextData, 0, '');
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
    .map((s) => s.trim())
    .filter(Boolean)
    .filter((l) => !/^(?:תיווך|מודעה|מקודם|חדש|עודכן|לחץ|שמור)$/.test(l));

  const specRe = /₪|חדרים|חד׳|מ["״']ר|קומה/;
  const textLines = lines.filter((l) => !specRe.test(l) && l.length >= 3 && l.length <= 90);
  const streetLine = textLines[0] || '';
  const subLine = textLines[1] || '';

  let neighbourhood = '';
  let city = '';
  if (subLine && subLine.includes(',')) {
    const subParts = subLine.split(',').map((s) => s.trim()).filter(Boolean);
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
    feedBucket: 'unknown',
    isBoosted: false,
    yad2UpdatedAt: '',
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
        neighbourhoodId: item.neighbourhoodId ?? prev.neighbourhoodId ?? null,
        cityCode: item.cityCode ?? prev.cityCode ?? null,
        address: item.address || prev.address,
        feedBucket: (item.feedBucket && item.feedBucket !== 'unknown') ? item.feedBucket : (prev.feedBucket || 'unknown'),
        isBoosted: Boolean(item.isBoosted || prev.isBoosted),
        yad2UpdatedAt: item.yad2UpdatedAt || prev.yad2UpdatedAt || '',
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

  if (best.listings.length < 3) {
    const links = doc.querySelectorAll('a[href*="/item/"]');
    if (links && links.length > 0) {
      const seenCards = new Set();
      const anchorNodes = [];
      Array.from(links).forEach((a) => {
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

export function extractSearchListingsFromDoc(doc, pageUrl, nowIso, options = {}) {
  const opts = options || {};
  const ts = trimStr(nowIso) || new Date().toISOString();
  const origin = getOrigin(pageUrl);

  const domResult = extractDomListings(doc, ts, origin);
  const domListings = domResult.listings;
  const domIds = new Set(domListings.map((l) => l.sourceId).filter(Boolean));

  let nextListings = [];
  let skippedNextCommercial = 0;
  const nextData = readNextData(doc);
  if (nextData) {
    const rawCandidates = collectCandidateItemsFromNextData(nextData);
    const filtered = [];
    for (let i = 0; i < rawCandidates.length; i++) {
      const entry = rawCandidates[i];
      if (isCommercialNextItem(entry.item)) {
        skippedNextCommercial++;
        continue;
      }
      const norm = normalizeNextItem(entry.item, ts, origin, entry.bucketKey);
      if (norm) filtered.push(norm);
    }
    nextListings = dedupeByKey(filtered);
  }

  let nextDataIsStale = Boolean(opts.preferDom);
  if (
    !nextDataIsStale &&
    domIds.size >= 2 &&
    nextListings.length > 0 &&
    domListings.length >= Math.min(3, nextListings.length)
  ) {
    const nextIds = new Set(nextListings.map((l) => l.sourceId).filter(Boolean));
    let overlap = 0;
    domIds.forEach((id) => {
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

export function extractAdDetailFromDoc(doc, pageUrl, nowIso) {
  const ts = trimStr(nowIso) || new Date().toISOString();
  const origin = getOrigin(pageUrl);
  const urlItemId = extractItemIdFromUrl(pageUrl);

  let best = null;
  let source = 'none';

  const nextData = readNextData(doc);
  if (nextData) {
    const candidates = collectCandidateItemsFromNextData(nextData)
      .map((entry) => normalizeNextItem(entry.item, ts, origin, entry.bucketKey))
      .filter(Boolean);

    if (candidates.length > 0) {
      best = candidates.find((c) => urlItemId && c.sourceId === urlItemId) ||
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

export function buildListingsSignature(listings) {
  const list = Array.isArray(listings) ? listings : [];
  if (list.length === 0) return '';
  return list
    .map((l) => (l && (l.sourceId || l.url || (l.address + '|' + l.price))) || '')
    .filter(Boolean)
    .sort()
    .join(',');
}

/**
 * Adapts a plain JSON snapshot captured via Playwright `page.evaluate()` into the
 * minimal DOM-like interface consumed by `extractSearchListingsFromDoc`,
 * `extractAdDetailFromDoc`, and `extractSearchPaginationMeta`.
 * @param {any} snapshot
 */
export function createDocFromSnapshot(snapshot) {
  const snap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const feedCards = Array.isArray(snap.feedCards) ? snap.feedCards : [];
  const itemAnchors = Array.isArray(snap.itemAnchors) ? snap.itemAnchors : [];
  const paginationItems = Array.isArray(snap.paginationItems) ? snap.paginationItems : [];

  function wrapCard(c) {
    const href = trimStr(c?.href);
    const text = String(c?.text || '');
    const anchorMock = href ? { getAttribute: (k) => (k === 'href' ? href : '') } : null;
    return {
      tagName: trimStr(c?.tagName || 'DIV').toUpperCase(),
      className: trimStr(c?.className),
      innerText: text,
      textContent: text,
      getAttribute(attr) {
        if (attr === 'data-testid') return trimStr(c?.dataTestId);
        if (attr === 'data-nagish') return trimStr(c?.dataNagish);
        if (attr === 'class') return trimStr(c?.className);
        if (attr === 'href') return href;
        return '';
      },
      querySelector(sel) {
        if (!anchorMock) return null;
        if (sel.includes('/item/') && !/\/(?:item|realestate\/item)\//.test(href)) return null;
        return anchorMock;
      },
      closest() {
        return null;
      }
    };
  }

  function wrapItemAnchor(a) {
    const href = trimStr(a?.href);
    const text = String(a?.text || '');
    const cardText = String(a?.cardText || text);
    const parentMock = cardText !== text
      ? {
          tagName: 'DIV',
          innerText: cardText,
          textContent: cardText,
          getAttribute: () => '',
          querySelector: (sel) => {
            if (!href) return null;
            if (sel.includes('/item/') && !/\/(?:item|realestate\/item)\//.test(href)) return null;
            return { getAttribute: (k) => (k === 'href' ? href : '') };
          },
          closest: () => null,
          parentElement: null
        }
      : null;

    return {
      tagName: 'A',
      innerText: text,
      textContent: text,
      getAttribute: (attr) => (attr === 'href' ? href : ''),
      querySelector: () => null,
      closest: () => null,
      parentElement: parentMock
    };
  }

  const descObj = snap.descriptionTexts && !Array.isArray(snap.descriptionTexts) && typeof snap.descriptionTexts === 'object'
    ? snap.descriptionTexts
    : null;
  const descArr = Array.isArray(snap.descriptionTexts) ? snap.descriptionTexts : [];
  const longestArrDesc = descArr.reduce((best, cur) => (trimStr(cur).length > best.length ? trimStr(cur) : best), '');

  const bodyStr = String(snap.bodyText || '');

  return {
    body: {
      innerText: bodyStr,
      textContent: bodyStr
    },
    getElementById(id) {
      if (id === '__NEXT_DATA__' && snap.nextDataText) {
        return { textContent: String(snap.nextDataText) };
      }
      return null;
    },
    querySelector(sel) {
      if (sel === 'h1' && snap.h1Text) {
        return { innerText: String(snap.h1Text), textContent: String(snap.h1Text) };
      }
      if (sel === 'meta[name="description"]') {
        const metaTxt = trimStr(snap.descriptionMetaContent || (descObj && descObj.metaDesc) || '');
        return metaTxt ? { tagName: 'META', getAttribute: (k) => (k === 'content' ? metaTxt : '') } : null;
      }
      if (sel.includes('description') || sel.includes('about')) {
        let candidate = '';
        if (descObj) {
          if (sel.includes('description') && sel.includes('data-testid')) candidate = trimStr(descObj.testIdDesc);
          else if (sel.includes('about')) candidate = trimStr(descObj.testIdAbout);
          else candidate = trimStr(descObj.classDesc);
        } else {
          candidate = longestArrDesc;
        }
        return candidate ? { tagName: 'DIV', innerText: candidate, textContent: candidate } : null;
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel.includes('feed-item') || sel.includes('item-layout')) {
        return feedCards.map(wrapCard);
      }
      if (sel.includes('/item/')) {
        return itemAnchors.map(wrapItemAnchor);
      }
      if (sel.includes('page=') || sel.includes('pagination')) {
        return paginationItems.map((p) => ({
          getAttribute: (k) => (k === 'href' ? trimStr(p?.href) : ''),
          innerText: String(p?.text || ''),
          textContent: String(p?.text || '')
        }));
      }
      return [];
    }
  };
}

/**
 * Extracts Pass 1 resale listings and pagination hints from captured Yad2 JSON network payloads.
 * @param {any[]} payloads
 * @param {string} pageUrl
 * @param {string} [nowIso]
 */
export function extractListingsFromJsonPayloads(payloads, pageUrl, nowIso) {
  const ts = trimStr(nowIso) || new Date().toISOString();
  const origin = getOrigin(pageUrl);
  const list = Array.isArray(payloads) ? payloads : (payloads ? [payloads] : []);
  const collected = [];
  let skippedCommercialCount = 0;
  let totalResults = 0;
  let totalPages = 0;
  let currentPage = 0;

  for (let i = 0; i < list.length; i++) {
    const payload = list[i];
    if (!payload || typeof payload !== 'object') continue;
    const rawCandidates = collectCandidateItemsFromNextData(payload);
    for (let j = 0; j < rawCandidates.length; j++) {
      const entry = rawCandidates[j];
      if (isCommercialNextItem(entry.item)) {
        skippedCommercialCount++;
        continue;
      }
      const norm = normalizeNextItem(entry.item, ts, origin, entry.bucketKey);
      if (norm) collected.push(norm);
    }
    const pag = extractPaginationFromNextData(payload);
    if (pag.totalResults > totalResults) totalResults = pag.totalResults;
    if (pag.totalPages > totalPages) totalPages = pag.totalPages;
    if (pag.currentPage > 0 && currentPage === 0) currentPage = pag.currentPage;
  }

  const listings = dedupeByKey(collected);
  if (totalPages === 0 && totalResults > 0) {
    totalPages = Math.max(1, Math.ceil(totalResults / 40));
  }

  return {
    ok: listings.length > 0,
    source: listings.length > 0 ? 'network_json' : 'none',
    count: listings.length,
    skippedCommercialCount,
    listings,
    pagination: {
      totalResults,
      totalPages,
      currentPage
    }
  };
}

/**
 * Extracts Pass 2 ad detail from captured Yad2 JSON network payloads.
 * @param {any[]} payloads
 * @param {string} pageUrl
 * @param {string} [nowIso]
 */
export function extractAdDetailFromJsonPayloads(payloads, pageUrl, nowIso) {
  const ts = trimStr(nowIso) || new Date().toISOString();
  const origin = getOrigin(pageUrl);
  const urlItemId = extractItemIdFromUrl(pageUrl);
  const list = Array.isArray(payloads) ? payloads : (payloads ? [payloads] : []);
  const candidates = [];

  for (let i = 0; i < list.length; i++) {
    const payload = list[i];
    if (!payload || typeof payload !== 'object') continue;
    const raw = collectCandidateItemsFromNextData(payload);
    for (let j = 0; j < raw.length; j++) {
      const entry = raw[j];
      if (isCommercialNextItem(entry.item)) continue;
      const norm = normalizeNextItem(entry.item, ts, origin, entry.bucketKey);
      if (norm) candidates.push(norm);
    }
  }

  if (candidates.length === 0) {
    return { ok: false, source: 'none', listing: null };
  }

  const matching = urlItemId ? candidates.filter((c) => c.sourceId === urlItemId) : [];
  const pool = matching.length > 0 ? matching : candidates;
  const best = pool.slice().sort((a, b) => b.description.length - a.description.length)[0];
  if (best && !best.url && pageUrl) best.url = pageUrl;
  if (best && !best.sourceId && urlItemId) best.sourceId = urlItemId;

  return {
    ok: Boolean(best),
    source: best ? 'network_json' : 'none',
    listing: best || null
  };
}

/**
 * Combines `__NEXT_DATA__`, captured JSON network responses, and DOM fallback for a search page,
 * guarding against stale SSR `__NEXT_DATA__` across client-side pagination.
 * @param {object} [params]
 */
export function extractSearchPageData(params = {}) {
  const p = params || {};
  const pageUrl = trimStr(p.pageUrl);
  const ts = trimStr(p.nowIso) || new Date().toISOString();
  const doc = p.doc || (p.snapshot ? createDocFromSnapshot(p.snapshot) : null);
  const prevSig = trimStr(p.prevPageSignature);

  const docRes = doc
    ? extractSearchListingsFromDoc(doc, pageUrl, ts, { preferDom: Boolean(p.preferDom) })
    : { ok: false, source: 'none', count: 0, nextCount: 0, domCount: 0, skippedCommercialCount: 0, listings: [] };
  const netRes = extractListingsFromJsonPayloads(p.networkPayloads || [], pageUrl, ts);

  const docPag = doc
    ? extractSearchPaginationMeta(doc, pageUrl)
    : { searchKey: normalizeSearchKey(pageUrl), currentPage: 1, totalResults: 0, totalPages: 0 };

  const netPag = netRes.pagination || { totalResults: 0, totalPages: 0, currentPage: 0 };
  const paginationMeta = {
    searchKey: docPag.searchKey || normalizeSearchKey(pageUrl),
    currentPage: docPag.currentPage || netPag.currentPage || 1,
    totalResults: Math.max(docPag.totalResults || 0, netPag.totalResults || 0),
    totalPages: Math.max(docPag.totalPages || 0, netPag.totalPages || 0, docPag.currentPage || 1)
  };
  if (paginationMeta.totalPages === 0 && paginationMeta.totalResults > 0) {
    paginationMeta.totalPages = Math.max(1, Math.ceil(paginationMeta.totalResults / 40));
  }

  let finalListings = [];
  let finalSource = 'none';
  let skippedCommercialCount = docRes.skippedCommercialCount || 0;

  const docSig = buildListingsSignature(docRes.listings);
  const netSig = buildListingsSignature(netRes.listings);
  const nextDataIsStaleAcrossNav = Boolean(prevSig && docRes.source === 'next_data' && docSig === prevSig);

  if (nextDataIsStaleAcrossNav) {
    if (netRes.ok && netSig !== prevSig) {
      finalListings = netRes.listings;
      finalSource = 'network_json';
      skippedCommercialCount = netRes.skippedCommercialCount;
    } else if (doc) {
      const domOnlyRes = extractSearchListingsFromDoc(doc, pageUrl, ts, { preferDom: true });
      const domSig = buildListingsSignature(domOnlyRes.listings);
      if (domOnlyRes.ok && domSig !== prevSig) {
        finalListings = domOnlyRes.listings;
        finalSource = domOnlyRes.source || 'dom_spa';
        skippedCommercialCount = domOnlyRes.skippedCommercialCount;
      } else {
        finalListings = docRes.listings;
        finalSource = docRes.source;
      }
    }
  } else if (docRes.source === 'next_data') {
    if (netRes.ok) {
      finalListings = dedupeByKey([...docRes.listings, ...netRes.listings]);
      finalSource = netSig !== docSig ? 'next_data+network_json' : 'next_data';
      skippedCommercialCount = Math.max(docRes.skippedCommercialCount || 0, netRes.skippedCommercialCount || 0);
    } else {
      finalListings = docRes.listings;
      finalSource = 'next_data';
    }
  } else if (netRes.ok) {
    finalListings = docRes.ok ? dedupeByKey([...docRes.listings, ...netRes.listings]) : netRes.listings;
    finalSource = 'network_json';
    skippedCommercialCount = Math.max(docRes.skippedCommercialCount || 0, netRes.skippedCommercialCount || 0);
  } else if (docRes.ok) {
    finalListings = docRes.listings;
    finalSource = docRes.source;
  }

  return {
    ok: finalListings.length > 0,
    source: finalSource,
    count: finalListings.length,
    nextCount: docRes.nextCount || 0,
    domCount: docRes.domCount || 0,
    networkCount: netRes.count || 0,
    skippedCommercialCount,
    listings: finalListings,
    paginationMeta,
    signature: buildListingsSignature(finalListings)
  };
}

/**
 * Combines `__NEXT_DATA__`, network JSON responses, and DOM fallback for a single Pass 2 ad page.
 * Never extracts phone numbers or seller contact records.
 * @param {object} [params]
 */
export function extractAdDetailData(params = {}) {
  const p = params || {};
  const pageUrl = trimStr(p.pageUrl);
  const ts = trimStr(p.nowIso) || new Date().toISOString();
  const doc = p.doc || (p.snapshot ? createDocFromSnapshot(p.snapshot) : null);

  const docRes = doc ? extractAdDetailFromDoc(doc, pageUrl, ts) : { ok: false, source: 'none', listing: null };
  const netRes = extractAdDetailFromJsonPayloads(p.networkPayloads || [], pageUrl, ts);

  if (docRes.ok && netRes.ok && docRes.listing && netRes.listing) {
    const a = docRes.listing;
    const b = netRes.listing;
    const bDescLonger = trimStr(b.description).length >= trimStr(a.description).length;
    const merged = {
      sourceId: b.sourceId || a.sourceId || extractItemIdFromUrl(pageUrl),
      url: b.url || a.url || pageUrl,
      address: b.address || a.address,
      street: b.street || a.street,
      houseNumber: b.houseNumber || a.houseNumber,
      city: b.city || a.city,
      neighbourhood: b.neighbourhood || a.neighbourhood,
      price: b.price || a.price,
      sqm: b.sqm || a.sqm,
      rooms: b.rooms || a.rooms,
      floor: b.floor !== null && b.floor !== undefined ? b.floor : a.floor,
      description: bDescLonger ? trimStr(b.description) : trimStr(a.description),
      capturedAt: b.capturedAt || a.capturedAt || ts
    };
    return {
      ok: true,
      source: bDescLonger && trimStr(b.description) ? 'network_json' : docRes.source,
      listing: merged
    };
  }
  if (netRes.ok && netRes.listing) {
    return netRes;
  }
  return docRes;
}

const CHALLENGE_URL_RE = /(?:captcha|challenge|shieldsquare|perfdrive|radware|\/cdn-cgi\/l\/chk|\/cdn-cgi\/challenge)/i;
const CHALLENGE_TITLE_RE = /(?:shieldsquare|radware|captcha|just a moment|attention required|access denied|verify you are|bot protection|human verification|אבטחת אתר|אימות גלישה|האם הינך אנושי|חסימת אבטחה)/i;
const CHALLENGE_BODY_RE = /(?:shieldsquare|radware|captcha|recaptcha|hcaptcha|turnstile|cf-challenge|verify you are human|unusual traffic|automated requests|bot detection|אימות אנושי|האם אתה רובוט|זוהתה פעילות חריגה)/i;
const LOGIN_URL_RE = /\/(?:login|signin|sign-in|auth\/login|account\/login)\b/i;
const LOGIN_BODY_RE = /(?:התחברות לחשבון|התחבר כדי להמשיך|יש להתחבר|כניסה למערכת|log in to continue|sign in to continue)/i;
const DELISTED_BODY_RE = /(?:המודעה\s*(?:הוסרה|אינה\s*קיימת|אינה\s*פעילה|לא\s*נמצאה|נמחקה)|מודעה\s*זו\s*(?:הוסרה|אינה)|לא\s*נמצאה\s*מודעה|אופס.*המודעה)/i;

/**
 * Classifies whether a loaded Yad2 page requires human intervention (or was removed/delisted) before scraping continues.
 * @param {object} [input]
 */
export function classifyYad2PageAnomaly(input = {}) {
  const inp = input || {};
  const httpStatus = Number(inp.httpStatus) || 0;
  const url = trimStr(inp.url);
  const targetUrl = trimStr(inp.targetUrl);
  const title = trimStr(inp.title);
  const bodyText = trimStr(inp.bodyText);
  const hasChallengeWidget = Boolean(inp.hasChallengeWidget);
  const hasLoginForm = Boolean(inp.hasLoginForm);
  const mode = inp.mode === 'detail' ? 'detail' : 'search';
  const extractedOk = Boolean(inp.extractedOk);
  const listingsCount = Number(inp.listingsCount) || 0;
  const detailListing = inp.detailListing || null;

  if (httpStatus === 403 || httpStatus === 429) {
    return {
      blocked: true,
      delisted: false,
      code: 'http_blocked',
      httpStatus,
      reasonHe: httpStatus === 429
        ? 'חסימת קצב בקשות (HTTP 429 Too Many Requests) מיד2.'
        : 'גישה נדחתה (HTTP 403 Forbidden) מיד2.'
    };
  }

  if (
    CHALLENGE_URL_RE.test(url) ||
    CHALLENGE_TITLE_RE.test(title) ||
    (!extractedOk && (hasChallengeWidget || CHALLENGE_BODY_RE.test(bodyText)))
  ) {
    return {
      blocked: true,
      delisted: false,
      code: 'captcha_or_challenge',
      httpStatus,
      reasonHe: 'זוהה אתגר אבטחה או CAPTCHA בעמוד יד2.'
    };
  }

  if (LOGIN_URL_RE.test(url) || (!extractedOk && (hasLoginForm || LOGIN_BODY_RE.test(bodyText)))) {
    return {
      blocked: true,
      delisted: false,
      code: 'login_wall',
      httpStatus,
      reasonHe: 'זוהתה חומת התחברות (Login Wall) בעמוד יד2.'
    };
  }

  if (mode === 'detail') {
    const redirectedToSearch = Boolean(
      targetUrl &&
      /\/item\//.test(targetUrl) &&
      url &&
      /\/realestate\/forsale/i.test(url) &&
      !/\/item\//.test(url)
    );
    const hasDelistedText = !extractedOk && DELISTED_BODY_RE.test(`${title} ${bodyText}`);
    if (httpStatus === 404 || httpStatus === 410 || redirectedToSearch || hasDelistedText) {
      return {
        blocked: false,
        delisted: true,
        code: 'listing_removed',
        httpStatus: httpStatus || 200,
        reasonHe: 'המודעה הוסרה או אינה פעילה עוד ביד2.'
      };
    }
  }

  if (httpStatus >= 400) {
    return {
      blocked: true,
      delisted: false,
      code: 'http_blocked',
      httpStatus,
      reasonHe: `שגיאת HTTP ${httpStatus} בטעינת עמוד יד2.`
    };
  }

  if (mode === 'search' && (!extractedOk || listingsCount === 0)) {
    return {
      blocked: true,
      delisted: false,
      code: 'empty_or_unexpected_structure',
      httpStatus,
      reasonHe: 'עמוד החיפוש ריק או חסר מבנה מודעות צפוי.'
    };
  }

  if (
    mode === 'detail' &&
    (!extractedOk || !detailListing || (!trimStr(detailListing.description) && !(Number(detailListing.price) > 0) && !trimStr(detailListing.address)))
  ) {
    return {
      blocked: true,
      delisted: false,
      code: 'empty_or_unexpected_structure',
      httpStatus,
      reasonHe: 'עמוד המודעה ריק או חסר פרטי מודעה צפויים.'
    };
  }

  return {
    blocked: false,
    delisted: false,
    code: null,
    httpStatus: httpStatus || 200,
    reasonHe: ''
  };
}

function parseQueryString(qs) {
  /** @type {Record<string, string>} */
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

export function parseSearchUrlParams(pageUrl) {
  const raw = trimStr(pageUrl);
  if (!raw) return null;
  const hashSplit = raw.split('#')[0];
  const qIdx = hashSplit.indexOf('?');
  const baseUrl = qIdx >= 0 ? hashSplit.slice(0, qIdx) : hashSplit;
  const queryStr = qIdx >= 0 ? hashSplit.slice(qIdx + 1) : '';
  const parsed = parseQueryString(queryStr);
  const p = parsed.params;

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

export function buildFilteredSearchUrl(templateUrl, overrides = {}) {
  const info = parseSearchUrlParams(templateUrl || 'https://www.yad2.co.il/realestate/forsale');
  const opts = overrides || {};
  /** @type {Record<string, string>} */
  const next = { ...info.params };
  const order = info.order.slice();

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

  if (opts.sort === '' || opts.sort === 'date') {
    delete next.sort;
  } else if (opts.sort !== undefined && opts.sort !== null) {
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

export function generateSearchSliceLinks(templateUrl, customSlices) {
  const slices = Array.isArray(customSlices) && customSlices.length > 0
    ? customSlices
    : [
        {
          label: 'דרוש שיפוץ בלבד · לפי תאריך · קומה ≤4 · עד ₪2.7M',
          property: '1',
          propertyCondition: '5',
          priceOnly: 1,
          sort: 'date',
          minRooms: 2.5,
          maxRooms: 4,
          maxFloor: 4,
          maxPrice: 2700000
        },
        {
          label: 'החדשות ביותר (כל התאמות) · 2.5–4 חד׳ · קומה ≤4',
          property: '1',
          propertyCondition: '2,3,5',
          priceOnly: 1,
          sort: 'date',
          minRooms: 2.5,
          maxRooms: 4,
          maxFloor: 4,
          maxPrice: 2700000
        },
        {
          label: '2.5–3 חד׳ · לפי תאריך · עד ₪2.3M',
          property: '1',
          propertyCondition: '2,3,5',
          priceOnly: 1,
          sort: 'date',
          minRooms: 2.5,
          maxRooms: 3,
          maxFloor: 4,
          maxPrice: 2300000
        },
        {
          label: '3–4 חד׳ · לפי תאריך · ₪2.0M–2.6M',
          property: '1',
          propertyCondition: '2,3,5',
          priceOnly: 1,
          sort: 'date',
          minRooms: 3,
          maxRooms: 4,
          maxFloor: 4,
          minPrice: 2000000,
          maxPrice: 2600000
        }
      ];

  return slices.map((s) => ({
    label: s.label,
    url: buildFilteredSearchUrl(templateUrl, s)
  }));
}

export function normalizeSearchKey(pageUrl) {
  const info = parseSearchUrlParams(pageUrl);
  if (!info) return '';
  /** @type {Record<string, string>} */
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

export function extractSearchPaginationMeta(doc, pageUrl) {
  const info = parseSearchUrlParams(pageUrl);
  const urlPage = info && info.params.page ? Math.max(1, Math.round(parseNumber(info.params.page))) : 1;
  const searchKey = normalizeSearchKey(pageUrl);

  let totalResults = 0;
  let totalPages = 0;
  const currentPage = urlPage;

  const nextData = readNextData(doc);
  if (nextData) {
    const fromNext = extractPaginationFromNextData(nextData);
    if (fromNext.totalResults > 0) totalResults = fromNext.totalResults;
    if (fromNext.totalPages > 0) totalPages = fromNext.totalPages;
  }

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
      Array.from(pageAnchors).forEach((el) => {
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

export function computeSearchBreakEvenCeiling(neighborhoodNewPpsqm, options = {}) {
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

export function hasReachedPriceThreshold(listings, thresholdPrice) {
  const list = Array.isArray(listings) ? listings : [];
  const nonBoosted = list.filter((l) => !l?.isBoosted);
  const source = nonBoosted.length > 0 ? nonBoosted : list;
  const prices = source
    .map((l) => Number(l && l.price) || 0)
    .filter((p) => p > 0);
  const limit = Number(thresholdPrice) || 0;
  if (prices.length === 0 || limit <= 0) {
    return { reached: false, referencePrice: 0, maxPrice: 0 };
  }
  const referencePrice = prices.length <= 3 ? prices[prices.length - 1] : Math.max(...prices.slice(-3));
  return {
    reached: referencePrice >= limit,
    referencePrice,
    maxPrice: Math.max(...prices)
  };
}

/**
 * Evaluates whether Pass 1 should stop after the current search page based on baseline status,
 * 40:1 small-search full-sweep economics, date-sorted seen watermark, or opt-in price threshold.
 * @param {object} [params]
 */
export function evaluatePass1PageStop(params = {}) {
  const p = params || {};
  const list = Array.isArray(p.listings) ? p.listings : [];
  const totalPages = Math.max(0, Math.round(Number(p.totalPages) || 0));
  const smallSearchMaxPages = Math.max(1, Math.round(Number(p.smallSearchMaxPages) || 6));
  const watermarkConsecutivePages = Math.max(1, Math.round(Number(p.watermarkConsecutivePages) || 2));
  const consecutiveSeenPagesSoFar = Math.max(0, Math.round(Number(p.consecutiveSeenPagesSoFar) || 0));
  const thresholdPrice = Math.max(0, Number(p.thresholdPrice) || 0);
  const baselineCompleted = Boolean(p.baselineCompleted);
  const isDateSorted = Boolean(p.isDateSorted);
  const forceFullSweep = Boolean(p.forceFullSweep);
  const preRunKnownIds = p.preRunKnownIds instanceof Set
    ? p.preRunKnownIds
    : new Set(Array.isArray(p.preRunKnownIds) ? p.preRunKnownIds : []);

  const nonBoostedRaw = list.filter((l) => !l?.isBoosted);
  const nonBoosted = nonBoostedRaw.length > 0 ? nonBoostedRaw : list;
  let newNonBoostedCount = 0;
  for (let i = 0; i < nonBoosted.length; i++) {
    const l = nonBoosted[i];
    if (!l) continue;
    const cid = trimStr(l.canonicalId) || (trimStr(l.sourceId) ? `yad2:${trimStr(l.sourceId)}` : '');
    if (!cid || !preRunKnownIds.has(cid)) {
      newNonBoostedCount++;
    }
  }

  if (thresholdPrice > 0 && !isDateSorted) {
    const threshCheck = hasReachedPriceThreshold(list, thresholdPrice);
    if (threshCheck.reached) {
      return {
        stop: true,
        reason: 'price_threshold',
        mode: 'price_threshold',
        referencePrice: threshCheck.referencePrice,
        nextConsecutiveSeenPages: 0,
        newNonBoostedCount
      };
    }
  }

  if (!baselineCompleted) {
    return {
      stop: false,
      reason: null,
      mode: 'baseline_full',
      referencePrice: 0,
      nextConsecutiveSeenPages: 0,
      newNonBoostedCount
    };
  }

  if (forceFullSweep) {
    return {
      stop: false,
      reason: null,
      mode: 'forced_full',
      referencePrice: 0,
      nextConsecutiveSeenPages: 0,
      newNonBoostedCount
    };
  }

  if (totalPages > 0 && totalPages <= smallSearchMaxPages) {
    return {
      stop: false,
      reason: null,
      mode: 'small_full',
      referencePrice: 0,
      nextConsecutiveSeenPages: 0,
      newNonBoostedCount
    };
  }

  if (isDateSorted) {
    const nextConsecutiveSeenPages = (nonBoosted.length > 0 && newNonBoostedCount === 0)
      ? (consecutiveSeenPagesSoFar + 1)
      : 0;
    if (nextConsecutiveSeenPages >= watermarkConsecutivePages) {
      return {
        stop: true,
        reason: 'seen_watermark',
        mode: 'incremental_watermark',
        referencePrice: 0,
        nextConsecutiveSeenPages,
        newNonBoostedCount
      };
    }
    return {
      stop: false,
      reason: null,
      mode: 'incremental_watermark',
      referencePrice: 0,
      nextConsecutiveSeenPages,
      newNonBoostedCount
    };
  }

  return {
    stop: false,
    reason: null,
    mode: 'full',
    referencePrice: 0,
    nextConsecutiveSeenPages: 0,
    newNonBoostedCount
  };
}

export function pickNextPagesToOpen(totalPages, capturedPages, maxBatch = 5) {
  const cap = Math.max(1, Math.min(5, Number(maxBatch) || 5));
  const captured = new Set(Array.isArray(capturedPages) ? capturedPages.map(Number) : []);
  const knownTotal = Number(totalPages) > 0 ? Math.round(Number(totalPages)) : 0;

  if (knownTotal <= 0) {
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
  if (next.length === 0) {
    for (let p = targetLimit + 1; p <= knownTotal && next.length < cap; p++) {
      if (!captured.has(p)) next.push(p);
    }
  }
  return next;
}

const Yad2PassiveParser = {
  normalizeNeighbourhoodName,
  matchesNeighbourhoodFilter,
  extractPathSlugFromUrl,
  buildAreaSearchUrl,
  resolveAreaSearch,
  extractNeighbourhoodIdPairs,
  extractItemIdFromUrl,
  isCommercialCardText,
  isCommercialNextItem,
  buildListingsSignature,
  createDocFromSnapshot,
  extractSearchListingsFromDoc,
  extractAdDetailFromDoc,
  extractListingsFromJsonPayloads,
  extractAdDetailFromJsonPayloads,
  extractSearchPageData,
  extractAdDetailData,
  classifyYad2PageAnomaly,
  parseSearchUrlParams,
  normalizeSearchKey,
  extractSearchPaginationMeta,
  computeSearchBreakEvenCeiling,
  hasReachedPriceThreshold,
  evaluatePass1PageStop,
  pickNextPagesToOpen,
  buildFilteredSearchUrl,
  generateSearchSliceLinks
};

export const Yad2Parser = Yad2PassiveParser;

export default Yad2PassiveParser;
