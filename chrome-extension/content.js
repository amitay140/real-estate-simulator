/**
 * chrome-extension/content.js
 * Strictly passive read-only listener & optional Auto-Record observer for Yad2 pages.
 * Zero automated clicking, zero page navigation, zero background network calls.
 * Handles Next.js SPA pagination cleanly (detects stale __NEXT_DATA__ and waits for
 * live DOM feed cards to update before saving) and writes a compact rolling event
 * log (`re_sim_ext_logs_v1`) forwarded to the Simulator's Debug Drawer.
 */
(function () {
  'use strict';

  if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.onMessage) {
    return;
  }

  const STORAGE_BATCH_KEY = 're_sim_yad2_passive_batch_v1';
  const STORAGE_RECORD_KEY = 're_sim_yad2_autorecord_v1';
  const STORAGE_SEARCHES_KEY = 're_sim_yad2_captured_searches_v1';
  const STORAGE_META_KEY = 're_sim_yad2_search_meta_v1';
  const STORAGE_EXT_LOGS_KEY = 're_sim_ext_logs_v1';
  const MAX_EXT_LOGS = 50;

  const initialSsrUrl = window.location.href;
  let autoRecordEnabled = false;
  let lastRecordedSignature = '';
  let settleTimer = null;
  let retryCount = 0;
  let extLogSeq = 0;
  let spaPollTimer = null;

  function isContextAlive() {
    try {
      return Boolean(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id && chrome.storage && chrome.storage.local);
    } catch (_e) {
      return false;
    }
  }

  function stopOnInvalidatedContext() {
    if (settleTimer) { clearTimeout(settleTimer); settleTimer = null; }
    if (spaPollTimer) { clearInterval(spaPollTimer); spaPollTimer = null; }
  }

  function appendExtLog(level, eventName, meta) {
    if (!isContextAlive()) {
      stopOnInvalidatedContext();
      return;
    }
    const entry = {
      id: 'ext_c_' + Date.now().toString(36) + '_' + (++extLogSeq),
      ts: new Date().toISOString(),
      level: level || 'info',
      module: 'ext-content',
      event: String(eventName || 'event'),
      meta: meta || null
    };
    try {
      chrome.storage.local.get([STORAGE_EXT_LOGS_KEY], function (data) {
        if (!isContextAlive() || (chrome.runtime && chrome.runtime.lastError)) return;
        const list = data && Array.isArray(data[STORAGE_EXT_LOGS_KEY]) ? data[STORAGE_EXT_LOGS_KEY].slice() : [];
        list.push(entry);
        const trimmed = list.length > MAX_EXT_LOGS ? list.slice(-MAX_EXT_LOGS) : list;
        const patch = {};
        patch[STORAGE_EXT_LOGS_KEY] = trimmed;
        chrome.storage.local.set(patch, function () {
          void (chrome.runtime && chrome.runtime.lastError);
        });
      });
    } catch (_err) {
      stopOnInvalidatedContext();
    }
  }

  function isItemPagePath(path) {
    return /\/(?:item|realestate\/item)\//.test(path || '');
  }

  function isSearchPagePath(path) {
    return /\/realestate\/(?:forsale|rent)/.test(path || '');
  }

  function getPageNumberLabel(url) {
    const m = String(url || '').match(/[?&]page=(\d+)/);
    return m ? 'עמוד ' + m[1] : 'עמוד 1';
  }

  function ensureHudPill() {
    let pill = document.getElementById('re-sim-passive-hud');
    if (pill) return pill;
    pill = document.createElement('div');
    pill.id = 're-sim-passive-hud';
    pill.dir = 'rtl';
    pill.style.cssText = [
      'position:fixed',
      'bottom:16px',
      'left:16px',
      'z-index:2147483647',
      'background:#0d0e12',
      'color:#e2e8f0',
      'border:1px solid #2a2f3d',
      'border-radius:9px',
      'padding:7px 12px',
      'font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Arial,sans-serif',
      'font-size:12px',
      'font-weight:600',
      'box-shadow:0 8px 24px rgba(0,0,0,0.45)',
      'display:none',
      'align-items:center',
      'gap:8px',
      'pointer-events:none'
    ].join(';');
    document.body && document.body.appendChild(pill);
    return pill;
  }

  function updateHud(text, active) {
    const pill = ensureHudPill();
    if (!pill) return;
    if (!active) {
      pill.style.display = 'none';
      return;
    }
    pill.style.display = 'flex';
    pill.style.borderColor = 'rgba(52,211,153,0.45)';
    pill.textContent = text;
  }

  function buildListingsSignature(listings) {
    return (Array.isArray(listings) ? listings : [])
      .map(function (l) { return l.sourceId || l.url || (l.address + '|' + l.price); })
      .sort()
      .join(',');
  }

  function writeListingsAtomically(parser, incomingListings, extraPayload, onDone) {
    if (!isContextAlive()) {
      stopOnInvalidatedContext();
      return;
    }
    const targetKeys = incomingListings
      .map(function (l) { return parser.getListingStorageKey(l); })
      .filter(Boolean);
    try {
      chrome.storage.local.get(targetKeys, function (existingSubset) {
        if (!isContextAlive()) return;
        if (chrome.runtime && chrome.runtime.lastError) {
          appendExtLog('error', 'storage_get_error', { error: chrome.runtime.lastError.message });
          return;
        }
        const res = parser.buildAtomicStoragePatch(existingSubset || {}, incomingListings);
        const payload = Object.assign({}, res.patch, extraPayload || {});
        chrome.storage.local.set(payload, function () {
          if (!isContextAlive()) return;
          if (chrome.runtime && chrome.runtime.lastError) {
            appendExtLog('error', 'storage_set_error', { error: chrome.runtime.lastError.message, keys: Object.keys(payload).length });
            return;
          }
          chrome.storage.local.get(null, function (allData) {
            if (!isContextAlive()) return;
            if (chrome.runtime && chrome.runtime.lastError) {
              appendExtLog('warn', 'storage_totals_read_error', { error: chrome.runtime.lastError.message });
              return;
            }
            const totals = parser.collectListingsFromStorageMap(allData || {}, STORAGE_BATCH_KEY);
            const mergedMeta = typeof parser.collectSearchMetaFromStorageMap === 'function'
              ? parser.collectSearchMetaFromStorageMap(allData || {}, STORAGE_META_KEY)
              : {};
            if (typeof onDone === 'function') {
              onDone({
                addedCount: res.addedCount,
                updatedCount: res.updatedCount,
                totalCount: totals.listings.length,
                totalWithDescription: totals.totalWithDescription,
                allMeta: mergedMeta
              });
            }
          });
        });
      });
    } catch (_err) {
      stopOnInvalidatedContext();
    }
  }

  function recordCurrentPagePassively(expectNewCards) {
    if (!autoRecordEnabled) {
      updateHud('', false);
      return;
    }
    const parser = window.Yad2PassiveParser;
    if (!parser) return;

    const curUrl = window.location.href;
    const path = window.location.pathname || '';
    const nowIso = new Date().toISOString();
    const isSpaNavigated = curUrl !== initialSsrUrl;

    if (isItemPagePath(path)) {
      const res = parser.extractAdDetailFromDoc(document, curUrl, nowIso);
      if (!res || !res.ok || !res.listing) {
        if (retryCount < 6) {
          retryCount++;
          settleTimer = setTimeout(function () { recordCurrentPagePassively(expectNewCards); }, 800);
        } else {
          appendExtLog('warn', 'item_detail_parse_empty', { path: path, retries: retryCount });
        }
        updateHud('הקלטה פעילה · ממתין לטעינת מודעה...', true);
        return;
      }
      writeListingsAtomically(parser, [res.listing], null, function (stats) {
        lastRecordedSignature = 'item:' + (res.listing.sourceId || curUrl);
        appendExtLog('info', 'item_detail_captured', {
          sourceId: res.listing.sourceId || null,
          hasDescription: Boolean(res.listing.description && res.listing.description.length >= 10),
          totalCount: stats.totalCount
        });
        updateHud('הקלטה פעילה · נשמר תיאור מלא (סה"כ ' + stats.totalCount + ' · ' + stats.totalWithDescription + ' עם תיאור)', true);
      });
      return;
    }

    if (isSearchPagePath(path)) {
      const res = parser.extractSearchListingsFromDoc(document, curUrl, nowIso, { preferDom: isSpaNavigated });
      const sig = buildListingsSignature(res && res.listings);

      // After SPA pagination, Next.js may take 0.5-2.5s to swap out old page cards
      if ((!res || !res.ok || !sig || (expectNewCards && sig === lastRecordedSignature)) && retryCount < 6) {
        retryCount++;
        updateHud('הקלטה פעילה · ' + getPageNumberLabel(curUrl) + ' נטען...', true);
        settleTimer = setTimeout(function () { recordCurrentPagePassively(expectNewCards); }, 750);
        return;
      }

      if (!res || !res.ok || !res.listings || res.listings.length === 0) {
        appendExtLog('warn', 'search_page_empty', {
          page: getPageNumberLabel(curUrl),
          isSpaNavigated: isSpaNavigated,
          skippedCommercial: res ? (res.skippedCommercialCount || 0) : 0
        });
        updateHud('הקלטה פעילה · לא זוהו כרטיסי מודעות בעמוד זה', true);
        return;
      }

      chrome.storage.local.get([STORAGE_SEARCHES_KEY], function (data) {
        if (!isContextAlive()) return;
        if (chrome.runtime && chrome.runtime.lastError) {
          appendExtLog('error', 'search_meta_read_error', { error: chrome.runtime.lastError.message });
          return;
        }
        const searches = data && Array.isArray(data[STORAGE_SEARCHES_KEY]) ? data[STORAGE_SEARCHES_KEY] : [];
        const parsedUrl = parser.parseSearchUrlParams(curUrl);
        const pageMeta = parser.extractSearchPaginationMeta(document, curUrl);
        const nextSearches = searches.slice();
        if (parsedUrl) {
          const idx = nextSearches.findIndex(function (s) { return s && s.url === curUrl; });
          if (idx >= 0) nextSearches.splice(idx, 1);
          nextSearches.unshift({
            url: parsedUrl.url,
            baseUrl: parsedUrl.baseUrl,
            params: parsedUrl.params,
            paramStyle: parsedUrl.paramStyle,
            capturedAt: nowIso
          });
        }

        const pagePrices = res.listings.map(function (l) { return Number(l.price) || 0; }).filter(function (p) { return p > 0; });
        const maxPriceOnPage = pagePrices.length > 0 ? Math.max.apply(null, pagePrices) : 0;

        const extra = {};
        extra[STORAGE_SEARCHES_KEY] = nextSearches.slice(0, 20);
        // Atomic per-page key (`yad2_page:<searchKey>#p<n>`) prevents parallel tabs from clobbering capturedPages!
        if (pageMeta && pageMeta.searchKey && typeof parser.getPageMetaStorageKey === 'function') {
          const pageKey = parser.getPageMetaStorageKey(pageMeta.searchKey, pageMeta.currentPage);
          if (pageKey) {
            extra[pageKey] = {
              searchKey: pageMeta.searchKey,
              page: pageMeta.currentPage,
              url: curUrl,
              totalResults: pageMeta.totalResults || 0,
              totalPages: Math.max(pageMeta.totalPages || 0, pageMeta.currentPage),
              maxPriceOnPage: maxPriceOnPage,
              listingsCount: res.listings.length,
              updatedAt: nowIso
            };
          }
        }

        writeListingsAtomically(parser, res.listings, extra, function (stats) {
          lastRecordedSignature = sig;
          appendExtLog('info', 'search_page_captured', {
            source: res.source || 'unknown',
            page: pageMeta ? pageMeta.currentPage : 1,
            count: res.listings.length,
            nextCount: res.nextCount || 0,
            domCount: res.domCount || 0,
            added: stats.addedCount,
            skippedCommercial: res.skippedCommercialCount || 0,
            totalCount: stats.totalCount
          });
          const m = pageMeta && stats.allMeta && stats.allMeta[pageMeta.searchKey];
          const pagesTxt = m && m.totalPages > 0
            ? ('עמוד ' + pageMeta.currentPage + ' מתוך ' + m.totalPages + (m.totalResults ? ' (' + m.totalResults + ' תוצאות)' : ''))
            : getPageNumberLabel(curUrl);
          const priceTxt = maxPriceOnPage > 0 ? (' · שיא בעמוד ₪' + (maxPriceOnPage / 1000000).toFixed(2) + 'M') : '';
          const skipTxt = res.skippedCommercialCount > 0 ? (' · סוננו ' + res.skippedCommercialCount + ' מסחריות') : '';
          updateHud(
            'הקלטה פעילה · ' + pagesTxt + ' · ' + stats.totalCount + ' מודעות (+' + stats.addedCount + ')' + priceTxt + skipTxt,
            true
          );
        });
      });
    }
  }

  function schedulePassiveRecord(expectNewCards) {
    if (!autoRecordEnabled) return;
    retryCount = 0;
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(function () {
      recordCurrentPagePassively(expectNewCards);
    }, 850);
  }

  // Passively detect client-side SPA URL changes (e.g. clicking Page 2 / 3 / changing sort)
  let observedHref = window.location.href;
  spaPollTimer = setInterval(function () {
    if (!isContextAlive()) {
      stopOnInvalidatedContext();
      return;
    }
    if (!autoRecordEnabled) return;
    if (window.location.href !== observedHref) {
      observedHref = window.location.href;
      appendExtLog('debug', 'spa_url_changed', { page: getPageNumberLabel(observedHref) });
      schedulePassiveRecord(true);
    }
  }, 600);

  // If a background tab was throttled before capturing, re-trigger immediately when focused
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible' && autoRecordEnabled && !lastRecordedSignature && isContextAlive()) {
      schedulePassiveRecord(false);
    }
  });

  chrome.storage.local.get([STORAGE_RECORD_KEY], function (data) {
    if (chrome.runtime && chrome.runtime.lastError) return;
    autoRecordEnabled = Boolean(data && data[STORAGE_RECORD_KEY]);
    if (autoRecordEnabled) {
      schedulePassiveRecord(false);
    }
  });

  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area !== 'local' || !changes[STORAGE_RECORD_KEY]) return;
      autoRecordEnabled = Boolean(changes[STORAGE_RECORD_KEY].newValue);
      if (autoRecordEnabled) {
        schedulePassiveRecord(false);
      } else {
        updateHud('', false);
      }
    });
  }

  chrome.runtime.onMessage.addListener(function (message, _sender, sendResponse) {
    if (!message || !message.type) return;

    const parser = window.Yad2PassiveParser;
    if (!parser) {
      sendResponse({ ok: false, error: 'Parser module not loaded' });
      return;
    }

    if (message.type === 'PING') {
      const path = window.location.pathname || '';
      sendResponse({
        ok: true,
        url: window.location.href,
        isItemPage: isItemPagePath(path),
        isSearchPage: isSearchPagePath(path),
        urlInfo: parser.parseSearchUrlParams(window.location.href)
      });
      return;
    }

    if (message.type === 'CAPTURE_SEARCH_PAGE') {
      const isSpaNavigated = window.location.href !== initialSsrUrl;
      const res = parser.extractSearchListingsFromDoc(document, window.location.href, new Date().toISOString(), { preferDom: isSpaNavigated });
      res.urlInfo = parser.parseSearchUrlParams(window.location.href);
      sendResponse(res);
      return;
    }

    if (message.type === 'CAPTURE_AD_DETAIL') {
      const res = parser.extractAdDetailFromDoc(document, window.location.href, new Date().toISOString());
      sendResponse(res);
      return;
    }
  });
})();
