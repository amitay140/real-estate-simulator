/**
 * chrome-extension/simulator-bridge.js
 * Zero-click live sync bridge between chrome.storage.local and the local
 * Real Estate vs. Stock Simulator HTML page (file:///*real_estate_vs_stock_simulator*.html).
 *
 * Requires "Allow access to file URLs" toggled ON once in chrome://extensions/ -> Details.
 */
(function () {
  'use strict';

  if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
    return;
  }

  const STORAGE_BATCH_KEY = 're_sim_yad2_passive_batch_v1';
  const STORAGE_SEARCHES_KEY = 're_sim_yad2_captured_searches_v1';
  const STORAGE_RECORD_KEY = 're_sim_yad2_autorecord_v1';

  function pushBatchToSimulator(reason) {
    chrome.storage.local.get([STORAGE_BATCH_KEY, STORAGE_SEARCHES_KEY, STORAGE_RECORD_KEY], function (data) {
      const listings = data && Array.isArray(data[STORAGE_BATCH_KEY]) ? data[STORAGE_BATCH_KEY] : [];
      const capturedSearches = data && Array.isArray(data[STORAGE_SEARCHES_KEY]) ? data[STORAGE_SEARCHES_KEY] : [];
      const recording = Boolean(data && data[STORAGE_RECORD_KEY]);

      window.postMessage({
        type: 'RE_SIM_EXTENSION_SYNC',
        reason: reason || 'sync',
        recording: recording,
        capturedSearches: capturedSearches,
        listings: listings
      }, '*');
    });
  }

  // Initial sync once page finishes loading
  pushBatchToSimulator('init');

  // Live push every time Auto-Record captures a new Yad2 page or Pass-2 description
  if (chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (area !== 'local') return;
      if (changes[STORAGE_BATCH_KEY] || changes[STORAGE_SEARCHES_KEY] || changes[STORAGE_RECORD_KEY]) {
        pushBatchToSimulator('live_update');
      }
    });
  }

  // Allow simulator page to request an on-demand pull
  window.addEventListener('message', function (ev) {
    if (!ev || !ev.data || ev.data.type !== 'RE_SIM_REQUEST_SYNC') return;
    pushBatchToSimulator('requested');
  });
})();
