/**
 * chrome-extension/content.js
 * Strictly passive message handler for Yad2 pages.
 * Runs ONLY when the user explicitly clicks a capture action in popup.html.
 * Zero automated clicking, zero page navigation, zero background network calls.
 */
(function () {
  'use strict';

  if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.onMessage) {
    return;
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
        isItemPage: /\/(?:item|realestate\/item)\//.test(path)
      });
      return;
    }

    if (message.type === 'CAPTURE_SEARCH_PAGE') {
      const res = parser.extractSearchListingsFromDoc(document, window.location.href, new Date().toISOString());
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
