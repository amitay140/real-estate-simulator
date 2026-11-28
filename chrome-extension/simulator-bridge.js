/**
 * chrome-extension/simulator-bridge.js
 * Versioned RE_SIM_PROTOCOL_V2 live sync bridge between atomic chrome.storage.local (`yad2_item:*`)
 * and the local Real Estate vs. Stock Simulator app (`data-re-simulator="v2"` on 127.0.0.1/localhost).
 *
 * Features:
 *  - Guarded by `<html data-re-simulator="v2">` (zero URL-path fragility)
 *  - Versioned handshake (`protocolVersion: 2`, `msgId`) with explicit `RE_SIM_SYNC_ACK`
 *  - Persists `re_sim_bridge_status_v1` (`{ connected, origin, ackedAt, totalStored, extVersion }`) on ACK
 *  - Deduplicates `focus`/`visibilitychange` pushes when the exact same payload digest was already ACKed
 *    (always pushes immediately on `RE_SIM_REQUEST_SYNC` or `chrome.storage.onChanged`)
 *  - Extension event log forwarding (`extLogs[]` from `re_sim_ext_logs_v1` + bridge events)
 *  - Acknowledged two-way Clear Batch (`RE_SIM_CLEAR_EXTENSION_BATCH` -> `RE_SIM_CLEAR_ACK`)
 *  - Explicit `chrome.runtime.lastError` capture (zero silent storage failures)
 */
(function () {
  'use strict';

  // Run ONLY on the Real Estate vs. Stock Simulator app root (`<html data-re-simulator="v2">`)
  if (!document.documentElement || document.documentElement.getAttribute('data-re-simulator') !== 'v2') {
    return;
  }

  if (typeof chrome === 'undefined' || !chrome.storage || !chrome.storage.local) {
    return;
  }

  const PROTOCOL_VERSION = 2;
  const EXT_VERSION = (chrome.runtime && typeof chrome.runtime.getManifest === 'function' && chrome.runtime.getManifest().version) || '1.4.0';

  const STORAGE_BATCH_KEY = 're_sim_yad2_passive_batch_v1';
  const STORAGE_SEARCHES_KEY = 're_sim_yad2_captured_searches_v1';
  const STORAGE_META_KEY = 're_sim_yad2_search_meta_v1';
  const STORAGE_RECORD_KEY = 're_sim_yad2_autorecord_v1';
  const STORAGE_EXT_LOGS_KEY = 're_sim_ext_logs_v1';
  const STORAGE_BRIDGE_STATUS_KEY = 're_sim_bridge_status_v1';
  const ITEM_KEY_PREFIX = 'yad2_item:';
  const PAGE_META_KEY_PREFIX = 'yad2_page:';

  let pushTimer = null;
  let msgSeq = 0;
  let bridgeLogSeq = 0;
  let handshakeAcked = false;
  let contextInvalidated = false;
  let lastAckedDigest = null;
  const pendingDigestByMsgId = new Map();
  const initRetryTimers = [];
  const bridgeLogs = [];

  function isContextAlive() {
    if (contextInvalidated) return false;
    try {
      return Boolean(typeof chrome !== 'undefined' && chrome.runtime && chrome.runtime.id && chrome.storage && chrome.storage.local);
    } catch (_e) {
      return false;
    }
  }

  function handleContextInvalidated() {
    if (contextInvalidated) return;
    contextInvalidated = true;
    clearInitRetryTimers();
    if (pushTimer) {
      clearTimeout(pushTimer);
      pushTimer = null;
    }
    window.removeEventListener('focus', onWindowFocus);
    document.removeEventListener('visibilitychange', onVisibilityChange);
    window.removeEventListener('message', onWindowMessage);
  }

  function recordBridgeLog(level, eventName, meta) {
    bridgeLogs.push({
      id: 'ext_b_' + Date.now().toString(36) + '_' + (++bridgeLogSeq),
      ts: new Date().toISOString(),
      level: level || 'info',
      module: 'ext-bridge',
      event: String(eventName || 'bridge_event'),
      meta: meta || null
    });
    if (bridgeLogs.length > 30) {
      bridgeLogs.splice(0, bridgeLogs.length - 30);
    }
  }

  function clearInitRetryTimers() {
    while (initRetryTimers.length > 0) {
      clearTimeout(initRetryTimers.pop());
    }
  }

  function computePayloadDigest(payloadObj) {
    const str = JSON.stringify(payloadObj);
    let h1 = 0x811c9dc5;
    let h2 = 0x01000193;
    for (let i = 0; i < str.length; i++) {
      const c = str.charCodeAt(i);
      h1 ^= c;
      h1 = Math.imul(h1, 0x01000193);
      h2 ^= (c + i) & 0xffff;
      h2 = Math.imul(h2, 0x85ebca6b);
    }
    return ((h1 >>> 0).toString(16).padStart(8, '0')) + ((h2 >>> 0).toString(16).padStart(8, '0')) + ':' + str.length;
  }

  function collectListings(all) {
    const map = new Map();
    const legacy = Array.isArray(all[STORAGE_BATCH_KEY]) ? all[STORAGE_BATCH_KEY] : [];
    for (let i = 0; i < legacy.length; i++) {
      const l = legacy[i];
      if (!l) continue;
      const k = l.sourceId || l.url || (l.address + '|' + l.price);
      if (k) map.set(k, l);
    }
    const keys = Object.keys(all).sort();
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (!k.startsWith(ITEM_KEY_PREFIX)) continue;
      const val = all[k];
      if (!val || typeof val !== 'object') continue;
      map.set(k.slice(ITEM_KEY_PREFIX.length), val);
    }
    return Array.from(map.values());
  }

  function collectSearchMeta(all) {
    const result = {};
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
      if (Number(entry.page) >= 1) pagesSet.add(Number(entry.page));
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

    const legacy = all[STORAGE_META_KEY] && typeof all[STORAGE_META_KEY] === 'object' ? all[STORAGE_META_KEY] : null;
    if (legacy) {
      Object.keys(legacy).sort().forEach(function (sk) { mergeEntry(sk, legacy[sk]); });
    }
    const keys = Object.keys(all).sort();
    for (let i = 0; i < keys.length; i++) {
      const k = keys[i];
      if (!k.startsWith(PAGE_META_KEY_PREFIX)) continue;
      const val = all[k];
      if (!val || typeof val !== 'object') continue;
      const sk = val.searchKey || k.slice(PAGE_META_KEY_PREFIX.length).replace(/#p\d+$/, '');
      mergeEntry(sk, val);
    }
    return result;
  }

  function persistBridgeStatus(totalStored) {
    if (!isContextAlive()) return;
    try {
      const patch = {};
      patch[STORAGE_BRIDGE_STATUS_KEY] = {
        connected: true,
        origin: window.location.origin,
        ackedAt: new Date().toISOString(),
        totalStored: Number(totalStored) || 0,
        extVersion: EXT_VERSION
      };
      chrome.storage.local.set(patch, function () {
        if (chrome.runtime && chrome.runtime.lastError) {
          recordBridgeLog('warn', 'bridge_status_write_error', { error: chrome.runtime.lastError.message });
        }
      });
    } catch (_err) {
      handleContextInvalidated();
    }
  }

  function pushBatchToSimulator(reason) {
    if (!isContextAlive()) {
      handleContextInvalidated();
      return;
    }
    try {
      chrome.storage.local.get(null, function (data) {
        if (!isContextAlive()) {
          handleContextInvalidated();
          return;
        }
        if (chrome.runtime && chrome.runtime.lastError) {
          recordBridgeLog('error', 'bridge_storage_read_error', { reason: reason, error: chrome.runtime.lastError.message });
        }
        const all = data || {};
        const listings = collectListings(all);
        const capturedSearches = Array.isArray(all[STORAGE_SEARCHES_KEY]) ? all[STORAGE_SEARCHES_KEY] : [];
        const searchMeta = collectSearchMeta(all);
        const recording = Boolean(all[STORAGE_RECORD_KEY]);
        const storedExtLogs = Array.isArray(all[STORAGE_EXT_LOGS_KEY]) ? all[STORAGE_EXT_LOGS_KEY] : [];
        const combinedLogs = storedExtLogs.concat(bridgeLogs);

        const digest = computePayloadDigest({
          recording: recording,
          capturedSearches: capturedSearches,
          searchMeta: searchMeta,
          listings: listings
        });

        if ((reason === 'focus' || reason === 'visible') && lastAckedDigest && digest === lastAckedDigest) {
          return;
        }

        const msgId = 'sync_' + Date.now().toString(36) + '_' + (++msgSeq);
        pendingDigestByMsgId.set(msgId, digest);
        if (pendingDigestByMsgId.size > 20) {
          const firstKey = pendingDigestByMsgId.keys().next().value;
          pendingDigestByMsgId.delete(firstKey);
        }

        window.postMessage({
          type: 'RE_SIM_EXTENSION_SYNC',
          protocolVersion: PROTOCOL_VERSION,
          extVersion: EXT_VERSION,
          msgId: msgId,
          ts: new Date().toISOString(),
          reason: reason || 'sync',
          recording: recording,
          capturedSearches: capturedSearches,
          searchMeta: searchMeta,
          listings: listings,
          extLogs: combinedLogs
        }, '*');
      });
    } catch (_err) {
      handleContextInvalidated();
    }
  }

  function clearExtensionBatch(requestId) {
    if (!isContextAlive()) {
      handleContextInvalidated();
      return;
    }
    try {
      chrome.storage.local.get(null, function (data) {
        if (!isContextAlive()) {
          handleContextInvalidated();
          return;
        }
        if (chrome.runtime && chrome.runtime.lastError) {
          recordBridgeLog('error', 'bridge_clear_read_error', { error: chrome.runtime.lastError.message });
          return;
        }
        const all = data || {};
        const keysToRemove = Object.keys(all).filter(function (k) {
          return (
            k.startsWith(ITEM_KEY_PREFIX) ||
            k.startsWith(PAGE_META_KEY_PREFIX) ||
            k === STORAGE_BATCH_KEY ||
            k === STORAGE_SEARCHES_KEY ||
            k === STORAGE_META_KEY
          );
        });
        const finish = function (removedCount) {
          lastAckedDigest = null;
          pendingDigestByMsgId.clear();
          persistBridgeStatus(0);
          recordBridgeLog('info', 'bridge_batch_cleared', { removedCount: removedCount });
          window.postMessage({
            type: 'RE_SIM_CLEAR_ACK',
            protocolVersion: PROTOCOL_VERSION,
            requestId: requestId || null,
            removedCount: removedCount,
            ts: new Date().toISOString()
          }, '*');
          pushBatchToSimulator('cleared');
        };
        if (keysToRemove.length === 0) {
          finish(0);
          return;
        }
        chrome.storage.local.remove(keysToRemove, function () {
          if (chrome.runtime && chrome.runtime.lastError) {
            recordBridgeLog('error', 'bridge_clear_remove_error', { error: chrome.runtime.lastError.message });
          }
          finish(keysToRemove.length);
        });
      });
    } catch (_err) {
      handleContextInvalidated();
    }
  }

  function schedulePush(reason) {
    if (!isContextAlive()) {
      handleContextInvalidated();
      return;
    }
    if (pushTimer) clearTimeout(pushTimer);
    pushTimer = setTimeout(function () {
      pushBatchToSimulator(reason);
    }, 200);
  }

  function onWindowFocus() {
    pushBatchToSimulator('focus');
  }

  function onVisibilityChange() {
    if (document.visibilityState === 'visible') {
      pushBatchToSimulator('visible');
    }
  }

  function onWindowMessage(ev) {
    if (!ev || !ev.data) return;
    if (ev.data.type === 'RE_SIM_SYNC_ACK') {
      handshakeAcked = true;
      clearInitRetryTimers();
      const ackMsgId = ev.data.ackMsgId || null;
      if (ackMsgId && pendingDigestByMsgId.has(ackMsgId)) {
        lastAckedDigest = pendingDigestByMsgId.get(ackMsgId);
        pendingDigestByMsgId.delete(ackMsgId);
      }
      persistBridgeStatus(ev.data.totalStored);
      recordBridgeLog('debug', 'handshake_acked', {
        ackMsgId: ackMsgId,
        totalStored: Number(ev.data.totalStored) || 0
      });
    } else if (ev.data.type === 'RE_SIM_REQUEST_SYNC') {
      pushBatchToSimulator('requested');
    } else if (ev.data.type === 'RE_SIM_CLEAR_EXTENSION_BATCH') {
      clearExtensionBatch(ev.data.requestId || null);
    }
  }

  recordBridgeLog('info', 'bridge_loaded', { protocolVersion: PROTOCOL_VERSION, extVersion: EXT_VERSION });

  // Push immediately + staggered retries cancelled immediately upon RE_SIM_SYNC_ACK
  pushBatchToSimulator('init');
  initRetryTimers.push(setTimeout(function () {
    if (!handshakeAcked) pushBatchToSimulator('init_retry_1');
  }, 400));
  initRetryTimers.push(setTimeout(function () {
    if (!handshakeAcked) pushBatchToSimulator('init_retry_2');
  }, 1200));

  // Re-sync when the user switches back to the Simulator tab (skipped if digest already ACKed)
  window.addEventListener('focus', onWindowFocus);
  document.addEventListener('visibilitychange', onVisibilityChange);

  if (chrome.storage.onChanged) {
    chrome.storage.onChanged.addListener(function (changes, area) {
      if (!isContextAlive()) {
        handleContextInvalidated();
        return;
      }
      if (area !== 'local') return;
      const keys = Object.keys(changes || {});
      const relevant = keys.some(function (k) {
        return (
          k.startsWith(ITEM_KEY_PREFIX) ||
          k.startsWith(PAGE_META_KEY_PREFIX) ||
          k === STORAGE_BATCH_KEY ||
          k === STORAGE_SEARCHES_KEY ||
          k === STORAGE_META_KEY ||
          k === STORAGE_RECORD_KEY ||
          k === STORAGE_EXT_LOGS_KEY
        );
      });
      if (relevant) {
        schedulePush('live_update');
      }
    });
  }

  window.addEventListener('message', onWindowMessage);
})();
