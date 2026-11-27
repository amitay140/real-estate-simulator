/**
 * chrome-extension/popup.js
 * Controls the passive popup UI and local batch storage (chrome.storage.local).
 * Zero emojis, zero background crawling.
 */
(function () {
  'use strict';

  const STORAGE_KEY = 're_sim_yad2_passive_batch_v1';

  const els = {
    badge: document.getElementById('ext-page-badge'),
    statTotal: document.getElementById('ext-stat-total'),
    statDesc: document.getElementById('ext-stat-desc'),
    status: document.getElementById('ext-status'),
    btnSearch: document.getElementById('btn-capture-search'),
    btnDetail: document.getElementById('btn-capture-detail'),
    btnCopy: document.getElementById('btn-copy-json'),
    btnDownload: document.getElementById('btn-download-json'),
    btnClear: document.getElementById('btn-clear-batch')
  };

  function setStatus(text, tone) {
    if (!els.status) return;
    els.status.textContent = text;
    els.status.className = 'status' + (tone ? ' ' + tone : '');
  }

  function loadBatch() {
    return new Promise(function (resolve) {
      chrome.storage.local.get([STORAGE_KEY], function (data) {
        const list = data && Array.isArray(data[STORAGE_KEY]) ? data[STORAGE_KEY] : [];
        resolve(list);
      });
    });
  }

  function saveBatch(listings) {
    return new Promise(function (resolve) {
      const payload = {};
      payload[STORAGE_KEY] = listings;
      chrome.storage.local.set(payload, resolve);
    });
  }

  function renderStats(listings) {
    const arr = Array.isArray(listings) ? listings : [];
    const withDesc = arr.filter(function (l) {
      return l && typeof l.description === 'string' && l.description.trim().length >= 10;
    }).length;
    if (els.statTotal) els.statTotal.textContent = String(arr.length);
    if (els.statDesc) els.statDesc.textContent = String(withDesc);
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

  function buildExportPayload(listings) {
    return {
      exportedAt: new Date().toISOString(),
      source: 'yad2-passive-extension',
      listings: listings
    };
  }

  async function onCaptureSearch() {
    setStatus('קורא מודעות מהעמוד הפתוח...', '');
    const res = await sendToActiveTab({ type: 'CAPTURE_SEARCH_PAGE' });
    if (!res || !res.ok || !Array.isArray(res.listings) || res.listings.length === 0) {
      setStatus((res && res.error) || 'לא זוהו מודעות בעמוד זה. ודא שהתוצאות סיימו להיטען.', 'warn');
      return;
    }

    const existing = await loadBatch();
    const merged = window.Yad2PassiveParser.mergeIntoExtensionBatch(existing, res.listings);
    await saveBatch(merged.listings);
    renderStats(merged.listings);
    setStatus(
      'נאספו ' + res.listings.length + ' מודעות (' + res.source + '): נוספו ' + merged.addedCount +
      ', עודכנו ' + merged.updatedCount + '. עבור לעמוד הבא ולחץ שוב אם תרצה.',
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

    const existing = await loadBatch();
    const merged = window.Yad2PassiveParser.mergeIntoExtensionBatch(existing, [res.listing]);
    await saveBatch(merged.listings);
    renderStats(merged.listings);
    const hasDesc = res.listing.description && res.listing.description.trim().length >= 10;
    setStatus(
      'נשמרה מודעה (' + (res.listing.address || res.listing.sourceId || 'ללא כתובת') + ')' +
      (hasDesc ? ' כולל תיאור מלא.' : ' (לא נמצא טקסט תיאור).'),
      hasDesc ? 'ok' : 'warn'
    );
  }

  async function onCopyJson() {
    const listings = await loadBatch();
    if (listings.length === 0) {
      setStatus('האצווה ריקה. אסוף קודם מודעות מעמוד חיפוש.', 'warn');
      return;
    }
    const text = JSON.stringify(buildExportPayload(listings), null, 2);
    try {
      await navigator.clipboard.writeText(text);
      setStatus('הועתקו ' + listings.length + ' מודעות ללוח. הדבק בסימולטור -> סורק עסקאות -> ייבוא JSON.', 'ok');
    } catch (err) {
      setStatus('לא ניתן להעתיק ללוח (' + err.message + '). השתמש בכפתור "הורד קובץ JSON".', 'err');
    }
  }

  async function onDownloadJson() {
    const listings = await loadBatch();
    if (listings.length === 0) {
      setStatus('האצווה ריקה. אסוף קודם מודעות מעמוד חיפוש.', 'warn');
      return;
    }
    const blob = new Blob([JSON.stringify(buildExportPayload(listings), null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'yad2-batch-' + new Date().toISOString().slice(0, 10) + '.json';
    a.click();
    setTimeout(function () { URL.revokeObjectURL(url); }, 1000);
    setStatus('הורד קובץ JSON עם ' + listings.length + ' מודעות. טען אותו בטאב "סורק עסקאות".', 'ok');
  }

  async function onClearBatch() {
    await saveBatch([]);
    renderStats([]);
    setStatus('האצווה המקומית נוקתה.', '');
  }

  async function init() {
    const existing = await loadBatch();
    renderStats(existing);

    const ping = await sendToActiveTab({ type: 'PING' });
    if (els.badge) {
      if (ping && ping.ok) {
        els.badge.textContent = ping.isItemPage ? 'עמוד מודעה (Pass 2)' : 'עמוד חיפוש (Pass 1)';
      } else {
        els.badge.textContent = 'לא ביד2';
      }
    }

    if (els.btnSearch) els.btnSearch.addEventListener('click', onCaptureSearch);
    if (els.btnDetail) els.btnDetail.addEventListener('click', onCaptureDetail);
    if (els.btnCopy) els.btnCopy.addEventListener('click', onCopyJson);
    if (els.btnDownload) els.btnDownload.addEventListener('click', onDownloadJson);
    if (els.btnClear) els.btnClear.addEventListener('click', onClearBatch);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
