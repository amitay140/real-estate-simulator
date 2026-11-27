/**
 * chrome-extension/popup.js
 * Controls Passive Auto-Record (Play/Pause), manual Pass 1/2 capture,
 * Search URL Param Inspector + Slice Link Generator, and JSON export.
 * Zero emojis, zero background crawling.
 */
(function () {
  'use strict';

  const STORAGE_BATCH_KEY = 're_sim_yad2_passive_batch_v1';
  const STORAGE_RECORD_KEY = 're_sim_yad2_autorecord_v1';
  const STORAGE_SEARCHES_KEY = 're_sim_yad2_captured_searches_v1';

  const els = {
    badge: document.getElementById('ext-page-badge'),
    statTotal: document.getElementById('ext-stat-total'),
    statDesc: document.getElementById('ext-stat-desc'),
    statSearches: document.getElementById('ext-stat-searches'),
    status: document.getElementById('ext-status'),
    btnRecord: document.getElementById('btn-toggle-record'),
    btnSearch: document.getElementById('btn-capture-search'),
    btnDetail: document.getElementById('btn-capture-detail'),
    btnCopy: document.getElementById('btn-copy-json'),
    btnDownload: document.getElementById('btn-download-json'),
    btnClear: document.getElementById('btn-clear-batch'),
    paramStyle: document.getElementById('ext-param-style'),
    paramsBox: document.getElementById('ext-params-box'),
    sliceLinks: document.getElementById('ext-slice-links')
  };

  let isRecording = false;

  function setStatus(text, tone) {
    if (!els.status) return;
    els.status.textContent = text;
    els.status.className = 'status' + (tone ? ' ' + tone : '');
  }

  function loadStore() {
    return new Promise(function (resolve) {
      chrome.storage.local.get(null, function (data) {
        const all = data || {};
        const collected = window.Yad2PassiveParser
          ? window.Yad2PassiveParser.collectListingsFromStorageMap(all, STORAGE_BATCH_KEY)
          : { listings: Array.isArray(all[STORAGE_BATCH_KEY]) ? all[STORAGE_BATCH_KEY] : [] };
        resolve({
          listings: collected.listings,
          recording: Boolean(all[STORAGE_RECORD_KEY]),
          searches: Array.isArray(all[STORAGE_SEARCHES_KEY]) ? all[STORAGE_SEARCHES_KEY] : [],
          rawAll: all
        });
      });
    });
  }

  function saveStore(partial) {
    return new Promise(function (resolve) {
      chrome.storage.local.set(partial, resolve);
    });
  }

  function saveListingsAtomically(incomingListings, extraPayload) {
    return new Promise(function (resolve) {
      const parser = window.Yad2PassiveParser;
      const targetKeys = incomingListings.map(function (l) { return parser.getListingStorageKey(l); }).filter(Boolean);
      chrome.storage.local.get(targetKeys, function (existingSubset) {
        const res = parser.buildAtomicStoragePatch(existingSubset || {}, incomingListings);
        const payload = Object.assign({}, res.patch, extraPayload || {});
        chrome.storage.local.set(payload, function () {
          loadStore().then(function (updatedStore) {
            resolve({
              addedCount: res.addedCount,
              updatedCount: res.updatedCount,
              store: updatedStore
            });
          });
        });
      });
    });
  }

  function renderRecordButton(active) {
    isRecording = Boolean(active);
    if (!els.btnRecord) return;
    if (isRecording) {
      els.btnRecord.className = 'record-on';
      els.btnRecord.textContent = 'הקלטה פסיבית פעילה — לחץ להשהיה (Pause)';
    } else {
      els.btnRecord.className = 'record-off';
      els.btnRecord.textContent = 'התחל הקלטה אוטומטית (Play)';
    }
  }

  function renderStats(listings, searches) {
    const arr = Array.isArray(listings) ? listings : [];
    const srch = Array.isArray(searches) ? searches : [];
    const withDesc = arr.filter(function (l) {
      return l && typeof l.description === 'string' && l.description.trim().length >= 10;
    }).length;
    if (els.statTotal) els.statTotal.textContent = String(arr.length);
    if (els.statDesc) els.statDesc.textContent = String(withDesc);
    if (els.statSearches) els.statSearches.textContent = String(srch.length);
  }

  function renderUrlBuilder(latestSearchUrl) {
    if (!els.paramsBox || !els.sliceLinks || !window.Yad2PassiveParser) return;
    if (!latestSearchUrl) {
      els.paramsBox.textContent = 'פתח עמוד חיפוש ביד2 כדי לקלוט את פרמטרי השכונה והעיר (city / neighborhood).';
      els.sliceLinks.innerHTML = '';
      if (els.paramStyle) els.paramStyle.textContent = '—';
      return;
    }

    const info = window.Yad2PassiveParser.parseSearchUrlParams(latestSearchUrl);
    if (!info) return;

    if (els.paramStyle) {
      els.paramStyle.textContent = info.paramCount + ' פרמטרים (' + info.paramStyle.price + ')';
    }
    const paramLines = Object.keys(info.params).map(function (k) {
      return k + '=' + info.params[k];
    });
    els.paramsBox.textContent = paramLines.length > 0 ? paramLines.join(' & ') : info.baseUrl;

    const slices = window.Yad2PassiveParser.generateSearchSliceLinks(latestSearchUrl);
    els.sliceLinks.innerHTML = '';
    slices.forEach(function (s) {
      const a = document.createElement('a');
      a.className = 'slice-link';
      a.href = s.url;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = s.label + ' ↗';
      els.sliceLinks.appendChild(a);
    });
  }

  function queryActiveTab() {
    return new Promise(function (resolve) {
      chrome.tabs.query({ active: true, currentWindow: true }, function (tabs) {
        resolve(tabs && tabs[0] ? tabs[0] : null);
      });
    });
  }

  function sendToActiveTab(message) {
    return queryActiveTab().then(function (tab) {
      if (!tab || !tab.id) {
        return { ok: false, error: 'לא נמצאה לשונית פעילה.' };
      }
      if (!tab.url || !/https?:\/\/(?:www\.)?yad2\.co\.il\//i.test(tab.url)) {
        return { ok: false, error: 'הלשונית הפעילה אינה בעמוד של yad2.co.il.' };
      }
      return new Promise(function (resolve) {
        chrome.tabs.sendMessage(tab.id, message, function (resp) {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: 'רענן את עמוד יד2 ונסה שוב (' + chrome.runtime.lastError.message + ').' });
            return;
          }
          resolve(resp || { ok: false, error: 'לא התקבלה תשובה מהעמוד.' });
        });
      });
    });
  }

  function buildExportPayload(store) {
    return {
      exportedAt: new Date().toISOString(),
      source: 'yad2-passive-extension',
      capturedSearches: store.searches,
      listings: store.listings
    };
  }

  async function onToggleRecord() {
    const next = !isRecording;
    const payload = {};
    payload[STORAGE_RECORD_KEY] = next;
    await saveStore(payload);
    renderRecordButton(next);
    setStatus(
      next
        ? 'הקלטה פסיבית מופעלת: דפדף ביד2 כרגיל וכל עמוד/מודעה שתפתח יישמרו אוטומטית.'
        : 'ההקלטה הושהתה. ניתן להעתיק JSON לסימולטור או להמשיך מאוחר יותר.',
      next ? 'ok' : ''
    );
  }

  async function onCaptureSearch() {
    setStatus('קורא מודעות מהעמוד הפתוח...', '');
    const res = await sendToActiveTab({ type: 'CAPTURE_SEARCH_PAGE' });
    if (!res || !res.ok || !Array.isArray(res.listings) || res.listings.length === 0) {
      setStatus((res && res.error) || 'לא זוהו מודעות בעמוד זה. ודא שהתוצאות סיימו להיטען.', 'warn');
      return;
    }

    const store = await loadStore();
    const searches = store.searches.slice();
    if (res.urlInfo && res.urlInfo.url) {
      const idx = searches.findIndex(function (s) { return s && s.url === res.urlInfo.url; });
      if (idx >= 0) searches.splice(idx, 1);
      searches.unshift({
        url: res.urlInfo.url,
        baseUrl: res.urlInfo.baseUrl,
        params: res.urlInfo.params,
        paramStyle: res.urlInfo.paramStyle,
        capturedAt: new Date().toISOString()
      });
    }
    const extra = {};
    extra[STORAGE_SEARCHES_KEY] = searches.slice(0, 20);
    const saved = await saveListingsAtomically(res.listings, extra);
    renderStats(saved.store.listings, saved.store.searches);
    if (saved.store.searches[0]) renderUrlBuilder(saved.store.searches[0].url);
    setStatus(
      'נאספו ' + res.listings.length + ' מודעות (' + res.source + '): נוספו ' + saved.addedCount + ', עודכנו ' + saved.updatedCount + '.',
      'ok'
    );
  }

  async function onCaptureDetail() {
    setStatus('שומר תיאור מלא מהמודעה הפתוחה...', '');
    const res = await sendToActiveTab({ type: 'CAPTURE_AD_DETAIL' });
    if (!res || !res.ok || !res.listing) {
      setStatus((res && res.error) || 'לא זוהו פרטי מודעה בעמוד זה. פתח מודעה בודדת (/item/) ונסה שוב.', 'warn');
      return;
    }

    const saved = await saveListingsAtomically([res.listing], null);
    renderStats(saved.store.listings, saved.store.searches);
    const hasDesc = res.listing.description && res.listing.description.trim().length >= 10;
    setStatus(
      'נשמרה מודעה (' + (res.listing.address || res.listing.sourceId || 'ללא כתובת') + ')' +
      (hasDesc ? ' כולל תיאור מלא.' : ' (לא נמצא טקסט תיאור).'),
      hasDesc ? 'ok' : 'warn'
    );
  }

  async function onCopyJson() {
    const store = await loadStore();
    if (store.listings.length === 0) {
      setStatus('האצווה ריקה. הפעל הקלטה או אסוף עמוד חיפוש.', 'warn');
      return;
    }
    const text = JSON.stringify(buildExportPayload(store), null, 2);
    try {
      await navigator.clipboard.writeText(text);
      setStatus('הועתקו ' + store.listings.length + ' מודעות + פרמטרי חיפוש ללוח. הדבק בטאב 3 בסימולטור.', 'ok');
    } catch (err) {
      setStatus('לא ניתן להעתיק ללוח (' + err.message + '). השתמש בכפתור "הורד קובץ JSON".', 'err');
    }
  }

  async function onDownloadJson() {
    const store = await loadStore();
    if (store.listings.length === 0) {
      setStatus('האצווה ריקה. הפעל הקלטה או אסוף עמוד חיפוש.', 'warn');
      return;
    }
    const blob = new Blob([JSON.stringify(buildExportPayload(store), null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'yad2-batch-' + new Date().toISOString().slice(0, 10) + '.json';
    a.click();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    setStatus('הורד קובץ JSON עם ' + store.listings.length + ' מודעות.', 'ok');
  }

  async function onClearBatch() {
    const store = await loadStore();
    const keysToRemove = Object.keys(store.rawAll || {}).filter(function (k) {
      return k.startsWith('yad2_item:') || k === STORAGE_BATCH_KEY || k === STORAGE_SEARCHES_KEY;
    });
    await new Promise(function (resolve) {
      if (keysToRemove.length === 0) return resolve();
      chrome.storage.local.remove(keysToRemove, resolve);
    });
    renderStats([], []);
    renderUrlBuilder(null);
    setStatus('האצווה המקומית נוקתה.', '');
  }

  async function init() {
    const store = await loadStore();
    renderRecordButton(store.recording);
    renderStats(store.listings, store.searches);

    const ping = await sendToActiveTab({ type: 'PING' });
    let activeSearchUrl = store.searches[0] ? store.searches[0].url : null;
    if (els.badge) {
      if (ping && ping.ok) {
        els.badge.textContent = ping.isItemPage ? 'עמוד מודעה (Pass 2)' : 'עמוד חיפוש (Pass 1)';
        if (ping.isSearchPage && ping.url) {
          activeSearchUrl = ping.url;
        }
      } else {
        els.badge.textContent = 'לא ביד2';
      }
    }
    renderUrlBuilder(activeSearchUrl);

    if (els.btnRecord) els.btnRecord.addEventListener('click', onToggleRecord);
    if (els.btnSearch) els.btnSearch.addEventListener('click', onCaptureSearch);
    if (els.btnDetail) els.btnDetail.addEventListener('click', onCaptureDetail);
    if (els.btnCopy) els.btnCopy.addEventListener('click', onCopyJson);
    if (els.btnDownload) els.btnDownload.addEventListener('click', onDownloadJson);
    if (els.btnClear) els.btnClear.addEventListener('click', onClearBatch);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
