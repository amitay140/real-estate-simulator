/**
 * chrome-extension/content.js
 * Strictly passive read-only listener & optional Auto-Record observer for Yad2 pages.
 * Zero automated clicking, zero page navigation, zero background network calls.
 * When Auto-Record is toggled ON by the user, passively saves listings & search URL params
 * as the user manually navigates across pages.
 */
(function () {
  'use strict';

  if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.onMessage) {
    return;
  }

  const STORAGE_BATCH_KEY = 're_sim_yad2_passive_batch_v1';
  const STORAGE_RECORD_KEY = 're_sim_yad2_autorecord_v1';
  const STORAGE_SEARCHES_KEY = 're_sim_yad2_captured_searches_v1';

  let autoRecordEnabled = false;
  let lastRecordedUrl = '';
  let settleTimer = null;

  function isItemPagePath(path) {
    return /\/(?:item|realestate\/item)\//.test(path || '');
  }

  function isSearchPagePath(path) {
    return /\/realestate\/(?:forsale|rent)/.test(path || '');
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

  function recordCurrentPagePassively(force) {
    if (!autoRecordEnabled) {
      updateHud('', false);
      return;
    }
    const parser = window.Yad2PassiveParser;
    if (!parser) return;

    const curUrl = window.location.href;
    if (!force && curUrl === lastRecordedUrl) return;

    const path = window.location.pathname || '';
    const nowIso = new Date().toISOString();

    chrome.storage.local.get([STORAGE_BATCH_KEY, STORAGE_SEARCHES_KEY], function (data) {
      const existing = data && Array.isArray(data[STORAGE_BATCH_KEY]) ? data[STORAGE_BATCH_KEY] : [];
      const searches = data && Array.isArray(data[STORAGE_SEARCHES_KEY]) ? data[STORAGE_SEARCHES_KEY] : [];

      if (isItemPagePath(path)) {
        const res = parser.extractAdDetailFromDoc(document, curUrl, nowIso);
        if (!res || !res.ok || !res.listing) {
          updateHud('הקלטה פעילה · ממתין לטעינת מודעה...', true);
          return;
        }
        const merged = parser.mergeIntoExtensionBatch(existing, [res.listing]);
        const payload = {};
        payload[STORAGE_BATCH_KEY] = merged.listings;
        chrome.storage.local.set(payload, function () {
          lastRecordedUrl = curUrl;
          updateHud('הקלטה פעילה · נשמר תיאור מלא (סה"כ ' + merged.listings.length + ' · ' + merged.totalWithDescription + ' עם תיאור)', true);
        });
        return;
      }

      if (isSearchPagePath(path)) {
        const res = parser.extractSearchListingsFromDoc(document, curUrl, nowIso);
        const parsedUrl = parser.parseSearchUrlParams(curUrl);
        if (parsedUrl) {
          const filtered = searches.filter(function (s) { return s && s.url !== curUrl; });
          filtered.unshift({
            url: parsedUrl.url,
            baseUrl: parsedUrl.baseUrl,
            params: parsedUrl.params,
            paramStyle: parsedUrl.paramStyle,
            capturedAt: nowIso
          });
          const trimmedSearches = filtered.slice(0, 20);
          if (!res || !res.ok || !res.listings || res.listings.length === 0) {
            const sp = {};
            sp[STORAGE_SEARCHES_KEY] = trimmedSearches;
            chrome.storage.local.set(sp);
            updateHud('הקלטה פעילה · ממתין לטעינת מודעות...', true);
            return;
          }
          const merged = parser.mergeIntoExtensionBatch(existing, res.listings);
          const payload = {};
          payload[STORAGE_BATCH_KEY] = merged.listings;
          payload[STORAGE_SEARCHES_KEY] = trimmedSearches;
          chrome.storage.local.set(payload, function () {
            lastRecordedUrl = curUrl;
            updateHud(
              'הקלטה פעילה · ' + merged.listings.length + ' מודעות (+' + merged.addedCount + ' חדשות בעמוד זה)',
              true
            );
          });
        }
      }
    });
  }

  function schedulePassiveRecord(force) {
    if (!autoRecordEnabled) return;
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(function () {
      recordCurrentPagePassively(force);
    }, 1100);
  }

  // Passively detect client-side SPA URL changes (e.g. clicking Next Page in Yad2)
  let observedHref = window.location.href;
  setInterval(function () {
    if (!autoRecordEnabled) return;
    if (window.location.href !== observedHref) {
      observedHref = window.location.href;
      lastRecordedUrl = '';
      schedulePassiveRecord(true);
    }
  }, 800);

  // Sync Auto-Record flag from chrome.storage.local
  chrome.storage.local.get([STORAGE_RECORD_KEY], function (data) {
    autoRecordEnabled = Boolean(data && data[STORAGE_RECORD_KEY]);
    if (autoRecordEnabled) {
      schedulePassiveRecord(true);
    }
  });

  if (chrome.storage && chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area !== 'local' || !changes[STORAGE_RECORD_KEY]) return;
      autoRecordEnabled = Boolean(changes[STORAGE_RECORD_KEY].newValue);
      if (autoRecordEnabled) {
        lastRecordedUrl = '';
        schedulePassiveRecord(true);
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
      const res = parser.extractSearchListingsFromDoc(document, window.location.href, new Date().toISOString());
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
