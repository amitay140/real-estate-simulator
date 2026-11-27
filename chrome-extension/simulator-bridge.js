/**
 * chrome-extension/simulator-bridge.js
 * Zero-click two-way live sync bridge between atomic chrome.storage.local (`yad2_item:*`)
 * and the local Real Estate vs. Stock Simulator HTML page.
 * Race-free: pushes on load, retries after DOM settle, pushes on tab focus/visibility,
 * and listens for live storage changes + two-way Clear Batch.
 */
(function () {
  'use strict';

  // Run ONLY on the Real Estate vs. Stock Simulator HTML file
  if (!/real_estate_vs_stock_simulator/i.test(window.location.pathname || '')) {
    return;
  }

  if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
    return;
  }

  const STORAGE_BATCH_KEY = 're_sim_yad2_passive_batch_v1';
  const STORAGE_SEARCHES_KEY = 're_sim_yad2_captured_searches_v1';
  const STORAGE_META_KEY = 're_sim_yad2_search_meta_v1';
  const STORAGE_RECORD_KEY = 're_sim_yad2_autorecord_v1';
  const ITEM_KEY_PREFIX = 'yad2_item:';

  let pushTimer = null;

  function collectListings(all) {
    const map = new Map();
    const legacy = Array.isArray(all[STORAGE_BATCH_KEY]) ? all[STORAGE_BATCH_KEY] : [];
    for (let i = 0; i < legacy.length; i++) {
      const l = legacy[i];
      if (!l) continue;
      const k = l.sourceId || l.url || (l.address + '|' + l.price);
      if (k) map.set(k, l);
    }
    const keys = Object.keys(all);
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (!k.startsWith(ITEM_KEY_PREFIX)) continue;
      const val = all[k];
      if (!val || typeof val !== 'object') continue;
      map.set(k.slice(ITEM_KEY_PREFIX.length), val);
    }
    return Array.from(map.values());
  }

  function pushBatchToSimulator(reason) {
    chrome.storage.local.get(null, function (data) {
      const all = data || {};
      const listings = collectListings(all);
      const capturedSearches = Array.isArray(all[STORAGE_SEARCHES_KEY]) ? all[STORAGE_SEARCHES_KEY] : [];
      const searchMeta = all[STORAGE_META_KEY] && typeof all[STORAGE_META_KEY] === 'object' ? all[STORAGE_META_KEY] : {};
      const recording = Boolean(all[STORAGE_RECORD_KEY]);

      window.postMessage({
        type: 'RE_SIM_EXTENSION_SYNC',
        reason: reason || 'sync',
        recording: recording,
        capturedSearches: capturedSearches,
        searchMeta: searchMeta,
        listings: listings
      }, '*');
    });
  }

  function clearExtensionBatch() {
    chrome.storage.local.get(null, function (data) {
      const all = data || {};
      const keysToRemove = Object.keys(all).filter(function (k) {
        return k.startsWith(ITEM_KEY_PREFIX) || k === STORAGE_BATCH_KEY || k === STORAGE_META_KEY;
      });
      if (keysToRemove.length === 0) {
        pushBatchToSimulator('cleared');
        return;
      }
      chrome.storage.local.remove(keysToRemove, function () {
        pushBatchToSimulator('cleared');
      });
    });
  }

  function schedulePush(reason) {
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(function () {
      pushBatchToSimulator(reason);
    }, 200);
  }

  // Push immediately + staggered retries so DOMContentLoaded timing never drops initial sync
  pushBatchToSimulator('init');
  setTimeout(function () { pushBatchToSimulator('init_retry_1'); }, 400);
  setTimeout(function () { pushBatchToSimulator('init_retry_2'); }, 1200);

  // Re-sync instantly whenever the user switches back to the Simulator tab
  window.addEventListener('focus', function () {
    pushBatchToSimulator('focus');
  });
  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') {
      pushBatchToSimulator('visible');
    }
  });

  if (chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area !== 'local') return;
      const keys = Object.keys(changes || {});
      const relevant = keys.some(function (k) {
        return (
          k.startsWith(ITEM_KEY_PREFIX) ||
          k === STORAGE_BATCH_KEY ||
          k === STORAGE_SEARCHES_KEY ||
          k === STORAGE_META_KEY ||
          k === STORAGE_RECORD_KEY
        );
      });
      if (relevant) {
        schedulePush('live_update');
      }
    });
  }

  window.addEventListener('message', function (ev) {
    if (!ev || !ev.data) return;
    if (ev.data.type === 'RE_SIM_REQUEST_SYNC') {
      pushBatchToSimulator('requested');
    } else if (ev.data.type === 'RE_SIM_CLEAR_EXTENSION_BATCH') {
      clearExtensionBatch();
    }
  });
})();
