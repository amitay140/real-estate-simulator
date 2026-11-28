/**
 * chrome-extension/popup.js
 * Ultra-clean passive popup controller: Play/Pause Auto-Record, live counters,
 * live bridge status (`re_sim_bridge_status_v1`), Open Simulator shortcut,
 * manual Pass 1/2 capture, and Clear Batch. Zero Copy/Paste JSON boilerplate.
 */
(function () {
  'use strict';

  const STORAGE_BATCH_KEY = 're_sim_yad2_passive_batch_v1';
  const STORAGE_RECORD_KEY = 're_sim_yad2_autorecord_v1';
  const STORAGE_SEARCHES_KEY = 're_sim_yad2_captured_searches_v1';
  const STORAGE_META_KEY = 're_sim_yad2_search_meta_v1';
  const STORAGE_BRIDGE_STATUS_KEY = 're_sim_bridge_status_v1';

  const els = {
    badge: document.getElementById('ext-page-badge'),
    statTotal: document.getElementById('ext-stat-total'),
    statDesc: document.getElementById('ext-stat-desc'),
    statPages: document.getElementById('ext-stat-pages'),
    status: document.getElementById('ext-status'),
    btnOpenSim: document.getElementById('btn-open-simulator'),
    btnRecord: document.getElementById('btn-toggle-record'),
    btnSearch: document.getElementById('btn-capture-search'),
    btnDetail: document.getElementById('btn-capture-detail'),
    btnClear: document.getElementById('btn-clear-batch'),
    syncPill: document.getElementById('ext-sync-pill'),
    syncDot: document.getElementById('ext-sync-dot'),
    syncText: document.getElementById('ext-sync-text')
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
        if (chrome.runtime && chrome.runtime.lastError) {
          setStatus('שגיאת קריאה מ-storage: ' + chrome.runtime.lastError.message, 'warn');
        }
        const all = data || {};
        const collected = window.Yad2PassiveParser
          ? window.Yad2PassiveParser.collectListingsFromStorageMap(all, STORAGE_BATCH_KEY)
          : { listings: Array.isArray(all[STORAGE_BATCH_KEY]) ? all[STORAGE_BATCH_KEY] : [] };
        const meta = window.Yad2PassiveParser && typeof window.Yad2PassiveParser.collectSearchMetaFromStorageMap === 'function'
          ? window.Yad2PassiveParser.collectSearchMetaFromStorageMap(all, STORAGE_META_KEY)
          : (all[STORAGE_META_KEY] && typeof all[STORAGE_META_KEY] === 'object' ? all[STORAGE_META_KEY] : {});
        resolve({
          listings: collected.listings,
          recording: Boolean(all[STORAGE_RECORD_KEY]),
          searches: Array.isArray(all[STORAGE_SEARCHES_KEY]) ? all[STORAGE_SEARCHES_KEY] : [],
          meta: meta,
          bridgeStatus: all[STORAGE_BRIDGE_STATUS_KEY] && typeof all[STORAGE_BRIDGE_STATUS_KEY] === 'object'
            ? all[STORAGE_BRIDGE_STATUS_KEY]
            : null,
          rawAll: all
        });
      });
    });
  }

  function saveStore(partial) {
    return new Promise(function (resolve) {
      chrome.storage.local.set(partial, function () {
        if (chrome.runtime && chrome.runtime.lastError) {
          setStatus('שגיאת שמירה ב-storage: ' + chrome.runtime.lastError.message, 'warn');
        }
        resolve();
      });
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

  function renderStats(store) {
    const arr = Array.isArray(store.listings) ? store.listings : [];
    const withDesc = arr.filter(function (l) {
      return l && typeof l.description === 'string' && l.description.trim().length >= 10;
    }).length;
    let capturedPagesCount = 0;
    const meta = store.meta || {};
    Object.keys(meta).forEach(function (k) {
      const m = meta[k];
      if (m && Array.isArray(m.capturedPages)) capturedPagesCount += m.capturedPages.length;
    });
    if (els.statTotal) els.statTotal.textContent = String(arr.length);
    if (els.statDesc) els.statDesc.textContent = String(withDesc);
    if (els.statPages) els.statPages.textContent = String(capturedPagesCount);
  }

  function renderBridgeStatus(bridgeStatus) {
    if (!els.syncPill || !els.syncDot || !els.syncText) return;
    if (bridgeStatus && bridgeStatus.connected) {
      els.syncPill.className = 'sync-pill';
      els.syncDot.className = 'dot';
      const originLabel = bridgeStatus.origin || 'http://127.0.0.1:8787';
      const total = Number(bridgeStatus.totalStored) || 0;
      els.syncText.textContent = 'מסונכרן חי ל-' + originLabel + ' (' + total + ' מודעות)';
    } else {
      els.syncPill.className = 'sync-pill idle';
      els.syncDot.className = 'dot idle';
      els.syncText.textContent = 'ממתין לחיבור לסימולטור המקומי (127.0.0.1:8787)';
    }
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

  async function onToggleRecord() {
    const next = !isRecording;
    const payload = {};
    payload[STORAGE_RECORD_KEY] = next;
    await saveStore(payload);
    renderRecordButton(next);
    setStatus(
      next
        ? 'הקלטה פסיבית מופעלת: דפדף ביד2 והמודעות יזרמו ישירות לטאב 3 בסימולטור.'
        : 'ההקלטה הושהתה. כל המודעות כבר מסונכרנות לסימולטור.',
      next ? 'ok' : ''
    );
  }

  async function onCaptureSearch() {
    setStatus('קורא מודעות מהעמוד הפתוח...', '');
    const res = await sendToActiveTab({ type: 'CAPTURE_SEARCH_PAGE' });
    if (!res || !res.ok || !Array.isArray(res.listings) || res.listings.length === 0) {
      setStatus((res && res.error) || 'לא זוהו מודעות בעמוד זה.', 'warn');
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
    renderStats(saved.store);
    renderBridgeStatus(saved.store.bridgeStatus);
    setStatus(
      'נאספו וסונכרנו ' + res.listings.length + ' מודעות (+' + saved.addedCount + ' חדשות).',
      'ok'
    );
  }

  async function onCaptureDetail() {
    setStatus('שומר תיאור מלא מהמודעה הפתוחה...', '');
    const res = await sendToActiveTab({ type: 'CAPTURE_AD_DETAIL' });
    if (!res || !res.ok || !res.listing) {
      setStatus((res && res.error) || 'לא זוהו פרטי מודעה בעמוד זה.', 'warn');
      return;
    }

    const saved = await saveListingsAtomically([res.listing], null);
    renderStats(saved.store);
    renderBridgeStatus(saved.store.bridgeStatus);
    const hasDesc = res.listing.description && res.listing.description.trim().length >= 10;
    setStatus(
      'נשמרה מודעה (' + (res.listing.address || res.listing.sourceId || 'ללא כתובת') + ')' +
      (hasDesc ? ' כולל תיאור מלא — סונכרן לסימולטור.' : ' (לא נמצא טקסט תיאור).'),
      hasDesc ? 'ok' : 'warn'
    );
  }

  async function onClearBatch() {
    const store = await loadStore();
    const keysToRemove = Object.keys(store.rawAll || {}).filter(function (k) {
      return k.startsWith('yad2_item:') || k.startsWith('yad2_page:') || k === STORAGE_BATCH_KEY || k === STORAGE_SEARCHES_KEY || k === STORAGE_META_KEY;
    });
    await new Promise(function (resolve) {
      if (keysToRemove.length === 0) return resolve();
      chrome.storage.local.remove(keysToRemove, resolve);
    });
    if (store.bridgeStatus && store.bridgeStatus.connected) {
      const nextStatus = Object.assign({}, store.bridgeStatus, {
        totalStored: 0,
        ackedAt: new Date().toISOString()
      });
      const patch = {};
      patch[STORAGE_BRIDGE_STATUS_KEY] = nextStatus;
      await saveStore(patch);
      renderBridgeStatus(nextStatus);
    }
    renderStats({ listings: [], meta: {} });
    setStatus('האצווה המקומית נוקתה.', '');
  }

  async function init() {
    const store = await loadStore();
    renderRecordButton(store.recording);
    renderStats(store);
    renderBridgeStatus(store.bridgeStatus);

    if (els.btnOpenSim) {
      els.btnOpenSim.addEventListener('click', function () {
        chrome.tabs.create({ url: 'http://127.0.0.1:8787/' });
      });
    }

    if (chrome.storage && chrome.storage.onChanged) {
      chrome.storage.onChanged.addListener(function (changes, area) {
        if (area === 'local' && changes[STORAGE_BRIDGE_STATUS_KEY]) {
          renderBridgeStatus(changes[STORAGE_BRIDGE_STATUS_KEY].newValue || null);
        }
      });
    }

    const ping = await sendToActiveTab({ type: 'PING' });
    if (els.badge) {
      if (ping && ping.ok) {
        els.badge.textContent = ping.isItemPage ? 'עמוד מודעה (Pass 2)' : 'עמוד חיפוש (Pass 1)';
      } else {
        els.badge.textContent = 'לא ביד2';
      }
    }

    if (els.btnRecord) els.btnRecord.addEventListener('click', onToggleRecord);
    if (els.btnSearch) els.btnSearch.addEventListener('click', onCaptureSearch);
    if (els.btnDetail) els.btnDetail.addEventListener('click', onCaptureDetail);
    if (els.btnClear) els.btnClear.addEventListener('click', onClearBatch);
  }

  document.addEventListener('DOMContentLoaded', init);
})();
