/**
 * js/deal-ranker-ui.js
 * Streamlined Quant Terminal Workspace 3 ("סורק עסקאות") UI controller (Phase 5E).
 * Zero copy-paste boilerplate, zero POC noise: live 0-click sync from Chrome extension,
 * dynamic Page 1 totalPages + Break-Even IRR cutoff guidance, OverAPI + GIS verification,
 * LLM drawer, and 1-click load into main simulator.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
  }
  root.DealRankerUI = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (globalRoot) {
  'use strict';

  const RANKER_STORAGE_KEY = 're_sim_deal_ranker_store_v1';

  const SEARCH_PRESETS = {
    rg_center_plus: 'https://www.yad2.co.il/realestate/forsale/tel-aviv-area?property=1&multiCity=8600&multiNeighborhood=1477%2C235&priceOnly=1&sort=price-asc',
    rg_center_only: 'https://www.yad2.co.il/realestate/forsale/tel-aviv-area?property=1&multiCity=8600&multiNeighborhood=1477&priceOnly=1&sort=price-asc',
    rg_all: 'https://www.yad2.co.il/realestate/forsale/tel-aviv-area?property=1&multiCity=8600&priceOnly=1&sort=price-asc'
  };

  const rankerState = {
    listings: [],
    ranked: [],
    filter: 'all', // 'all' | 'old' | 'gis' | 'winners' | 'drops'
    neighborhoodNewPpsqm: 42000,
    neighborhoodOldMedianPpsqm: 34000,
    searchPreset: 'rg_center_only',
    templateSearchUrl: SEARCH_PRESETS.rg_center_only,
    searchMeta: {} // { [searchKey]: { totalResults, totalPages, capturedPages, highestCapturedPrice, lastPageMaxPrice } }
  };

  function getEl(id) {
    return typeof document !== 'undefined' ? document.getElementById(id) : null;
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function fmtILS(val) {
    if (val === null || val === undefined || !Number.isFinite(val)) return '—';
    const sign = val < 0 ? '-' : '';
    return sign + '₪' + Math.round(Math.abs(val)).toLocaleString('he-IL');
  }

  function fmtM(val) {
    if (!Number.isFinite(val) || val <= 0) return '—';
    return '₪' + (val / 1000000).toFixed(2) + 'M';
  }

  function fmtSignPct(val) {
    if (val === null || val === undefined || !Number.isFinite(val)) return '—';
    return (val >= 0 ? '+' : '') + val.toFixed(1) + '%';
  }

  function setStatus(msg, tone) {
    const el = getEl('dr-status-banner');
    if (!el) return;
    if (!msg) {
      el.classList.add('hidden');
      el.innerHTML = '';
      return;
    }
    const tones = {
      info: 'bg-[#13151c] border-[#2d3242] text-slate-200',
      success: 'bg-emerald-500/[0.08] border-emerald-500/30 text-emerald-200',
      warn: 'bg-amber-500/[0.08] border-amber-500/30 text-amber-200',
      error: 'bg-rose-500/[0.08] border-rose-500/30 text-rose-200'
    };
    const dot = { info: 'bg-indigo-400', success: 'bg-emerald-400', warn: 'bg-amber-400', error: 'bg-rose-400' }[tone || 'info'] || 'bg-indigo-400';
    el.className = 'px-3.5 py-2.5 rounded-xl border text-xs flex items-center gap-2 ' + (tones[tone] || tones.info);
    el.innerHTML = '<span class="w-1.5 h-1.5 rounded-full shrink-0 ' + dot + '"></span><span>' + msg + '</span>';
    el.classList.remove('hidden');
  }

  function logUi(level, event, meta) {
    if (globalRoot.AppLogger && typeof globalRoot.AppLogger.log === 'function') {
      globalRoot.AppLogger.log(level, 'deal-ranker-ui', event, meta);
    }
  }

  function saveStore() {
    try {
      localStorage.setItem(RANKER_STORAGE_KEY, JSON.stringify({
        listings: rankerState.listings,
        neighborhoodNewPpsqm: rankerState.neighborhoodNewPpsqm,
        neighborhoodOldMedianPpsqm: rankerState.neighborhoodOldMedianPpsqm,
        searchPreset: rankerState.searchPreset,
        templateSearchUrl: rankerState.templateSearchUrl,
        searchMeta: rankerState.searchMeta
      }));
    } catch (err) {
      logUi('warn', 'ranker_store_save_failed', { error: err && err.message ? err.message : String(err) });
    }
  }

  function loadStore() {
    try {
      const raw = localStorage.getItem(RANKER_STORAGE_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw);
      if (parsed && Array.isArray(parsed.listings)) {
        rankerState.listings = parsed.listings;
      }
      if (parsed && Number(parsed.neighborhoodNewPpsqm) > 0) {
        rankerState.neighborhoodNewPpsqm = Number(parsed.neighborhoodNewPpsqm);
        const inp = getEl('dr-new-ppsqm');
        if (inp) inp.value = String(Math.round(rankerState.neighborhoodNewPpsqm));
      }
      if (parsed && Number(parsed.neighborhoodOldMedianPpsqm) > 0) {
        rankerState.neighborhoodOldMedianPpsqm = Number(parsed.neighborhoodOldMedianPpsqm);
      }
      if (parsed && typeof parsed.searchPreset === 'string' && parsed.searchPreset) {
        rankerState.searchPreset = parsed.searchPreset;
        const pSel = getEl('dr-search-preset');
        if (pSel) pSel.value = rankerState.searchPreset;
      }
      if (parsed && typeof parsed.templateSearchUrl === 'string' && parsed.templateSearchUrl) {
        rankerState.templateSearchUrl = parsed.templateSearchUrl;
      }
      if (parsed && parsed.searchMeta && typeof parsed.searchMeta === 'object') {
        rankerState.searchMeta = parsed.searchMeta;
      }
    } catch (err) {
      logUi('warn', 'ranker_store_load_failed', { error: err && err.message ? err.message : String(err) });
    }
  }

  function getControlsConfig() {
    const bridge = globalRoot.SimulatorBridge || {};
    const simState = typeof bridge.getState === 'function' ? bridge.getState() : null;

    const newPpsqm = Number(getEl('dr-new-ppsqm') ? getEl('dr-new-ppsqm').value : rankerState.neighborhoodNewPpsqm) || 0;
    const extraSqm = Number(getEl('dr-extra-sqm') ? getEl('dr-extra-sqm').value : 12);
    const conservativeZero = getEl('dr-conservative-zero') ? getEl('dr-conservative-zero').checked : true;

    return {
      runSimulation: bridge.runSimulation || globalRoot.runSimulation,
      calcIsraeliPurchaseTax: bridge.calcIsraeliPurchaseTax || globalRoot.calcIsraeliPurchaseTax,
      neighborhoodNewPpsqm: newPpsqm,
      extraInteriorSqm: Number.isFinite(extraSqm) ? Math.max(0, extraSqm) : 12,
      conservativeAppreciation: conservativeZero ? 0 : (simState ? simState.advanced.appreciation : 2.0),
      equityPct: simState ? simState.equityPct : 25,
      mortgageRate: simState ? simState.mortgageRate : 3.75,
      stockReturn: simState ? simState.stockReturn : 10.0,
      taxProfile: simState ? (simState.advanced.taxProfile || 'single') : 'single',
      sellingCostPct: simState ? (simState.advanced.sellingCostPct ?? 2.0) : 2.0,
      exitFee: simState ? simState.advanced.exitFee : 18000,
      stockTax: simState ? simState.advanced.stockTax : 25,
      cashflowDca: simState ? simState.advanced.cashflowDca !== false : true
    };
  }

  function setExtraSqm(sqm) {
    const inp = getEl('dr-extra-sqm');
    if (inp) inp.value = String(sqm);
    [12, 20, 25].forEach(function (v) {
      const b = getEl('dr-btn-sqm-' + v);
      if (!b) return;
      b.className = v === sqm
        ? 'px-2 py-0.5 rounded text-[11px] font-semibold bg-indigo-500 text-white transition tnum'
        : 'px-2 py-0.5 rounded text-[11px] font-medium text-slate-400 hover:text-white transition tnum';
    });
    rescoreAndRender();
    renderSearchProgress();
  }

  function setFilter(filterKey) {
    rankerState.filter = filterKey || 'all';
    ['all', 'old', 'gis', 'winners', 'drops'].forEach(function (k) {
      const btn = getEl('dr-flt-' + k);
      if (!btn) return;
      btn.className = k === rankerState.filter
        ? 'px-2.5 py-1 rounded-md text-xs font-semibold bg-[#232735] text-white transition'
        : 'px-2.5 py-1 rounded-md text-xs font-medium text-slate-400 hover:text-white transition';
    });
    renderTable();
  }

  function toggleUnderwritingDrawer(forceOpen) {
    const box = getEl('dr-underwriting-drawer');
    if (!box) return;
    box.classList.toggle('hidden', typeof forceOpen === 'boolean' ? !forceOpen : undefined);
  }

  function toggleLlmDrawer(forceOpen) {
    const box = getEl('dr-llm-drawer');
    if (!box) return;
    box.classList.toggle('hidden', typeof forceOpen === 'boolean' ? !forceOpen : undefined);
  }

  function getActiveYad2SearchUrl() {
    const parser = globalRoot.Yad2PassiveParser;
    const presetSel = getEl('dr-search-preset');
    const presetKey = presetSel ? presetSel.value : rankerState.searchPreset;
    const baseTemplate = presetKey === 'last_captured'
      ? (rankerState.templateSearchUrl || SEARCH_PRESETS.rg_center_plus)
      : (SEARCH_PRESETS[presetKey] || SEARCH_PRESETS.rg_center_plus);
    if (!baseTemplate || !parser) return baseTemplate;

    const condSel = getEl('dr-ub-condition');
    const propertyCondition = condSel ? condSel.value : '2,3,5';
    const maxPrice = Number(getEl('dr-ub-max-price') ? getEl('dr-ub-max-price').value : 2700000) || 2700000;
    const minRooms = Number(getEl('dr-ub-min-rooms') ? getEl('dr-ub-min-rooms').value : 2.5) || 2.5;
    const maxRooms = Number(getEl('dr-ub-max-rooms') ? getEl('dr-ub-max-rooms').value : 4) || 4;
    const maxFloorVal = getEl('dr-ub-max-floor') ? getEl('dr-ub-max-floor').value : '4';
    const maxFloor = maxFloorVal !== '' ? Number(maxFloorVal) : null;

    return parser.buildFilteredSearchUrl(baseTemplate, {
      property: '1',
      propertyCondition,
      priceOnly: 1,
      sort: 'price-asc',
      maxPrice,
      minRooms,
      maxRooms,
      maxFloor
    });
  }

  function renderSearchProgress() {
    const parser = globalRoot.Yad2PassiveParser;
    const openBtn = getEl('dr-btn-open-yad2');
    const progressEl = getEl('dr-search-progress');
    if (!parser) return;

    const activeUrl = getActiveYad2SearchUrl();
    if (openBtn && activeUrl) {
      openBtn.href = activeUrl;
    }
    if (!progressEl) return;

    const cfg = getControlsConfig();
    const ceiling = parser.computeSearchBreakEvenCeiling(cfg.neighborhoodNewPpsqm, {
      refSqm: 68,
      extraInteriorSqm: cfg.extraInteriorSqm,
      minUpliftPct: 25
    });

    const activeKey = activeUrl ? parser.normalizeSearchKey(activeUrl) : '';
    const metaMap = rankerState.searchMeta || {};
    // Match exact searchKey first, or fall back to most recently updated recorded search
    let meta = activeKey && metaMap[activeKey] ? metaMap[activeKey] : null;
    if (!meta) {
      const entries = Object.values(metaMap).filter(Boolean);
      if (entries.length > 0) {
        entries.sort(function (a, b) {
          return (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0);
        });
        meta = entries[0];
      }
    }

    const ceilingHtml = ceiling
      ? '<span class="text-slate-400 tnum">תקרת כדאיות (0% עליית ערך, ~68 מ"ר): <strong class="text-slate-200">' + fmtM(ceiling.maxAskingPrice) + '</strong></span>'
      : '';

    if (!meta || !meta.totalPages) {
      const starterPages = parser.pickNextPagesToOpen(0, [], 3);
      const starterLabel = starterPages.length > 1
        ? 'פתח עמודים ' + starterPages[0] + '–' + starterPages[starterPages.length - 1] + ' במקביל'
        : 'פתח עמוד 1';
      progressEl.innerHTML =
        '<div class="flex flex-wrap items-center gap-2 text-slate-400">' +
          '<button type="button" onclick="DealRankerUI.openNextPagesBatch()" class="px-2.5 py-1 rounded-md bg-indigo-500/20 hover:bg-indigo-500/35 border border-indigo-500/40 text-indigo-200 font-semibold transition">' + starterLabel + ' ↗</button>' +
          '<span>פתח עם Play פעיל בתוסף — מספר הדפים והתוצאות ייקלטו אוטומטית.</span>' +
        '</div>' +
        '<div>' + ceilingHtml + '</div>';
      return;
    }

    const capturedSet = new Set(Array.isArray(meta.capturedPages) ? meta.capturedPages : []);
    const nextPages = parser.pickNextPagesToOpen(meta.totalPages, Array.from(capturedSet), 5);
    const nextBatchBtn = nextPages.length > 0
      ? '<button type="button" onclick="DealRankerUI.openNextPagesBatch()" class="px-2.5 py-0.5 rounded bg-indigo-500 hover:bg-indigo-400 text-white font-semibold transition tnum">פתח ' + nextPages.length + ' עמודים הבאים (' + nextPages.join(', ') + ') ↗</button>'
      : '<span class="text-emerald-400 font-semibold">כל העמודים הוקלטו</span>';

    const visiblePages = Math.min(Math.max(meta.totalPages, 1), 10);
    const pageChips = [];
    for (let p = 1; p <= visiblePages; p++) {
      const pUrl = p === 1 ? activeUrl : parser.buildFilteredSearchUrl(activeUrl, { extraParams: { page: p } });
      const done = capturedSet.has(p);
      const cls = done
        ? 'px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 font-semibold tnum'
        : 'px-2 py-0.5 rounded bg-[#13151c] hover:bg-indigo-500/20 border border-[#262a36] hover:border-indigo-500/40 text-slate-300 font-medium tnum';
      pageChips.push(
        '<a href="' + escapeHtml(pUrl) + '" target="_blank" rel="noopener noreferrer" class="' + cls + '">עמ׳ ' + p + (done ? ' (הוקלט)' : '') + '</a>'
      );
    }

    let stopBadge = '';
    if (ceiling && meta.highestCapturedPrice > 0) {
      if (meta.highestCapturedPrice >= ceiling.maxAskingPrice) {
        stopBadge = '<span class="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/40 text-emerald-300 font-semibold tnum">חצית תקרת כדאיות (' + fmtM(meta.highestCapturedPrice) + ' ≥ ' + fmtM(ceiling.maxAskingPrice) + ') — אפשר לעצור</span>';
      } else {
        stopBadge = '<span class="px-2 py-0.5 rounded bg-amber-500/10 border border-amber-500/35 text-amber-200 font-medium tnum">שיא שנקלט ' + fmtM(meta.highestCapturedPrice) + ' (מתחת לתקרה ' + fmtM(ceiling.maxAskingPrice) + ' — כדאי להמשיך)</span>';
      }
    }

    progressEl.innerHTML =
      '<div class="flex flex-wrap items-center gap-1.5">' +
        nextBatchBtn +
        '<span class="text-slate-300 font-semibold tnum mr-1">' +
          (meta.totalResults ? meta.totalResults + ' תוצאות · ' : '') +
          capturedSet.size + ' / ' + meta.totalPages + ' עמודים:' +
        '</span>' +
        pageChips.join('') +
        (meta.totalPages > 10 ? '<span class="text-slate-500 tnum">... (' + meta.totalPages + ')</span>' : '') +
      '</div>' +
      '<div class="flex flex-wrap items-center gap-2">' + (stopBadge || ceilingHtml) + '</div>';
  }

  function openNextPagesBatch() {
    const parser = globalRoot.Yad2PassiveParser;
    if (!parser) return;
    const activeUrl = getActiveYad2SearchUrl();
    if (!activeUrl) return;

    const activeKey = parser.normalizeSearchKey(activeUrl);
    const metaMap = rankerState.searchMeta || {};
    let meta = activeKey && metaMap[activeKey] ? metaMap[activeKey] : null;
    if (!meta) {
      const entries = Object.values(metaMap).filter(Boolean);
      if (entries.length > 0) {
        entries.sort(function (a, b) {
          return (Date.parse(b.updatedAt || '') || 0) - (Date.parse(a.updatedAt || '') || 0);
        });
        meta = entries[0];
      }
    }

    const totalPages = meta && meta.totalPages ? meta.totalPages : 0;
    const capturedPages = meta && Array.isArray(meta.capturedPages) ? meta.capturedPages : [];
    const pages = parser.pickNextPagesToOpen(totalPages, capturedPages, totalPages > 0 ? 5 : 3);
    if (pages.length === 0) {
      setStatus('כל העמודים בחיפוש זה כבר הוקלטו.', 'info');
      return;
    }

    let blocked = 0;
    pages.forEach(function (p) {
      const pUrl = p === 1 ? activeUrl : parser.buildFilteredSearchUrl(activeUrl, { extraParams: { page: p } });
      const win = globalRoot.open(pUrl, '_blank', 'noopener');
      if (!win) blocked++;
    });

    if (blocked > 0) {
      setStatus(
        'כרום חסם ' + blocked + ' חלונות קופצים — לחץ פעם אחת על אייקון החסימה בשורת הכתובת ובחר "אפשר תמיד חלונות קופצים", ואז לחץ שוב.',
        'warn'
      );
    } else {
      setStatus('נפתחו ' + pages.length + ' עמודים (' + pages.join(', ') + ') — ההקלטה הפסיבית תקלוט אותם במקביל ותסנכרן אוטומטית לטבלה.', 'info');
    }
  }

  async function fetchNeighborhoodBenchmark() {
    if (!globalRoot.OverAPI || !globalRoot.MarketEngine) return;
    const city = getEl('dr-city') ? getEl('dr-city').value.trim() : 'רמת גן';
    const neighbourhood = getEl('dr-neighbourhood') ? getEl('dr-neighbourhood').value.trim() : '';
    if (!city) {
      setStatus('יש להזין עיר לשליפת מחיר מ"ר שכונתי.', 'warn');
      return;
    }
    setStatus('שולף חציון ₪/מ"ר חדש וישן עבור <strong>' + escapeHtml(city + (neighbourhood ? ' · ' + neighbourhood : '')) + '</strong>...', 'info');
    const yearFrom = (new Date().getFullYear() - 3) + '-01-01';
    const res = await globalRoot.OverAPI.searchDeals({
      settlement: city,
      neighbourhood: neighbourhood || undefined,
      date_from: yearFrom,
      sort: 'date_desc'
    }, { maxRows: 400, pageSize: 200 });

    if (!res.ok) {
      setStatus('לא ניתן לשלוף נתוני שכונה מ-over.org.il (' + escapeHtml(res.error) + ').', 'warn');
      return;
    }

    const cleaned = globalRoot.MarketEngine.cleanDeals(res.data);
    const analysis = globalRoot.MarketEngine.analyzeMarket(cleaned.deals, { oldRooms: 'all', newRooms: 'all', extraInteriorSqm: 12 });
    const newPpsqm = analysis.buckets.new_all.medianPricePerSqm || analysis.buckets.all.medianPricePerSqm;
    const oldPpsqm = analysis.buckets.old.medianPricePerSqm || analysis.buckets.all.medianPricePerSqm;

    if (newPpsqm) {
      rankerState.neighborhoodNewPpsqm = Math.round(newPpsqm);
      const inp = getEl('dr-new-ppsqm');
      if (inp) inp.value = String(rankerState.neighborhoodNewPpsqm);
    }
    if (oldPpsqm) {
      rankerState.neighborhoodOldMedianPpsqm = Math.round(oldPpsqm);
    }
    saveStore();
    rescoreAndRender();
    renderSearchProgress();
    setStatus(
      'עודכן בסיס השכונה (' + escapeHtml(city + (neighbourhood ? ' · ' + neighbourhood : '')) + '): חדש ' +
      fmtILS(rankerState.neighborhoodNewPpsqm) + '/מ"ר · ישן ' + fmtILS(rankerState.neighborhoodOldMedianPpsqm) + '/מ"ר.',
      'success'
    );
  }

  function importRawListings(rawArray, sourceLabel) {
    if (!globalRoot.DealRanker) return;
    const defaultCity = getEl('dr-city') ? getEl('dr-city').value.trim() : 'רמת גן';
    const defaultNb = getEl('dr-neighbourhood') ? getEl('dr-neighbourhood').value.trim() : '';

    const outcome = globalRoot.DealRanker.mergeListingSnapshots(rankerState.listings, rawArray, {
      defaultCity,
      defaultNeighbourhood: defaultNb
    });

    rankerState.listings = outcome.listings;
    saveStore();
    rescoreAndRender();

    const dropMsg = outcome.priceDropsCount > 0 ? ' · זוהו ' + outcome.priceDropsCount + ' ירידות מחיר' : '';
    setStatus(
      'יובאו נתונים (' + escapeHtml(sourceLabel) + '): נוספו ' + outcome.addedCount +
      ' · עודכנו ' + outcome.updatedCount + ' · סה"כ ' + rankerState.listings.length + dropMsg + '.',
      'success'
    );
  }

  function handleFileUpload(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = function (ev) {
      try {
        const parsed = JSON.parse(String(ev.target.result || ''));
        const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.listings) ? parsed.listings : [parsed]);
        importRawListings(list, file.name);
      } catch (err) {
        setStatus('קובץ JSON לא תקין: ' + escapeHtml(err.message), 'error');
      }
    };
    reader.readAsText(file, 'utf-8');
  }

  function clearAllListings() {
    rankerState.listings = [];
    rankerState.ranked = [];
    rankerState.searchMeta = {};
    saveStore();
    renderTable();
    renderSearchProgress();
    if (typeof globalRoot.postMessage === 'function') {
      try {
        globalRoot.postMessage({
          type: 'RE_SIM_CLEAR_EXTENSION_BATCH',
          protocolVersion: 2,
          requestId: 'clr_' + Date.now().toString(36) + '_' + (++clearReqSeq)
        }, '*');
      } catch (err) {
        logUi('warn', 'post_message_clear_failed', { error: err && err.message ? err.message : String(err) });
      }
    }
    setStatus('רשימת המודעות נוקתה (כולל אצוות התוסף).', 'info');
  }

  async function copyAgyCliCommand() {
    const codeEl = getEl('dr-agy-cmd');
    const cmdText = codeEl ? codeEl.textContent.trim() : '';
    if (!cmdText) return;
    try {
      await navigator.clipboard.writeText(cmdText);
      setStatus('פקודת agy CLI הועתקה ללוח. הרץ אותה בטרמינל וטען חזרה את shortlist-enriched.json.', 'success');
    } catch (err) {
      setStatus('סמן והעתק את הפקודה מהתיבה.', 'warn');
    }
  }

  async function runBrowserGeminiAnalysis() {
    const parser = globalRoot.LlmAdParser;
    if (!parser) {
      setStatus('מודול LlmAdParser לא נטען.', 'error');
      return;
    }

    const keyInp = getEl('dr-gemini-key');
    const modelSel = getEl('dr-gemini-model');
    const apiKey = keyInp ? keyInp.value.trim() : '';
    const model = modelSel ? modelSel.value : 'gemini-2.5-flash';

    if (!apiKey) {
      setStatus('יש להזין מפתח Gemini API (או להשתמש במסלול agy CLI המקומי ללא מפתח).', 'warn');
      return;
    }
    parser.setSessionApiKey(apiKey);

    const targets = rankerState.ranked
      .filter(r => !r.disqualified && r.description && r.description.trim().length >= 5)
      .slice(0, 10);

    if (targets.length === 0) {
      setStatus('אין מודעות פעילות עם טקסט תיאור (Pass 2) לניתוח. פתח את 5–10 המודעות המובילות ביד2 בזמן שהקלטה פעילה.', 'warn');
      return;
    }

    const btn = getEl('dr-btn-run-gemini');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'מנתח תיאורים...';
    }
    setStatus('שולח ' + targets.length + ' תיאורי מודעות לניתוח מובנה (' + escapeHtml(model) + ')...', 'info');

    const res = await parser.analyzeListingsWithGeminiApi(targets, { apiKey, model });

    if (btn) {
      btn.disabled = false;
      btn.textContent = 'נתח תיאורים עכשיו';
    }

    if (!res.ok) {
      setStatus(escapeHtml(res.error || 'הניתוח נכשל.'), 'error');
      return;
    }

    let updated = 0;
    rankerState.listings = rankerState.listings.map(function (item) {
      const llm = res.enrichedByCanonicalId[item.canonicalId];
      if (!llm) return item;
      updated++;
      return { ...item, llm };
    });

    saveStore();
    rescoreAndRender();
    setStatus('הושלם ניתוח LLM עבור ' + updated + ' מודעות והצלבה מול נתוני GIS.', 'success');
  }

  function getFailedEnrichmentListings() {
    return rankerState.listings.filter(function (l) {
      return l && l.gov && (l.gov.status === 'api_error' || l.gov.gisStatus === 'gis_error');
    });
  }

  function updateRetryFailedButton() {
    const btn = getEl('dr-btn-retry-failed');
    if (!btn) return;
    const failedCount = getFailedEnrichmentListings().length;
    if (failedCount > 0) {
      btn.textContent = 'נסה שוב כתובות שנכשלו (' + failedCount + ')';
      btn.classList.remove('hidden');
    } else {
      btn.classList.add('hidden');
    }
  }

  async function enrichAndRankAll() {
    if (!globalRoot.DealRanker || !globalRoot.OverAPI || !globalRoot.MarketEngine) return;
    if (rankerState.listings.length === 0) {
      setStatus('אין עדיין מודעות בטבלה. לחץ "פתח חיפוש ביד2" עם הקלטה פעילה בתוסף.', 'warn');
      return;
    }

    const btn = getEl('dr-btn-enrich');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'מאמת מול over.org.il...';
    }

    const total = rankerState.listings.length;
    setStatus('מאמת גיל בניין ופוליגוני GIS עבור ' + total + ' מודעות...', 'info');

    const enriched = await globalRoot.DealRanker.enrichListingsWithGovData(rankerState.listings, {
      overApi: globalRoot.OverAPI,
      marketEngine: globalRoot.MarketEngine,
      neighborhoodOldMedianPpsqm: rankerState.neighborhoodOldMedianPpsqm,
      concurrency: 3,
      onProgress: function (p) {
        setStatus('מאמת מול רשות המסים ו-GIS: ' + p.completed + ' / ' + p.total + ' מודעות...', 'info');
      }
    });

    rankerState.listings = enriched;
    saveStore();
    rescoreAndRender();

    if (btn) {
      btn.disabled = false;
      btn.textContent = 'אמת מול רשות המסים ו-GIS ודרג';
    }

    const sc = enriched.scorecard || null;
    const failedCount = getFailedEnrichmentListings().length;
    if (sc && (sc.apiErrors > 0 || failedCount > 0)) {
      setStatus(
        'אימות הושלם חלקית: אומתו ' + sc.verified + '/' + sc.total + ' (Cache ' + sc.cacheHitRate + '%) · ' +
        failedCount + ' כתובות נכשלו — ניתן ללחוץ "נסה שוב כתובות שנכשלו".',
        'warn'
      );
    } else if (sc) {
      setStatus(
        'הושלם אימות ודירוג שמרני: ' + sc.verified + '/' + sc.total + ' מאומתות · GIS: ' + sc.gisInside +
        ' · Cache ' + sc.cacheHitRate + '% (' + sc.elapsedMs + 'ms).',
        'success'
      );
    } else {
      setStatus('הושלם אימות ודירוג שמרני (6/8/12 שנים) עבור ' + enriched.length + ' מודעות.', 'success');
    }
  }

  async function retryFailedEnrichment() {
    if (!globalRoot.DealRanker || !globalRoot.OverAPI || !globalRoot.MarketEngine) return;
    const failedItems = getFailedEnrichmentListings();
    if (failedItems.length === 0) {
      updateRetryFailedButton();
      return;
    }

    const btn = getEl('dr-btn-retry-failed');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'מנסה שוב (' + failedItems.length + ')...';
    }
    setStatus('מבצע ניסיון חוזר מול over.org.il עבור ' + failedItems.length + ' מודעות שנכשלו...', 'info');

    const retried = await globalRoot.DealRanker.enrichListingsWithGovData(failedItems, {
      overApi: globalRoot.OverAPI,
      marketEngine: globalRoot.MarketEngine,
      neighborhoodOldMedianPpsqm: rankerState.neighborhoodOldMedianPpsqm,
      bypassParcelCache: true,
      concurrency: 2
    });

    const byId = new Map();
    for (let i = 0; i < retried.length; i++) {
      byId.set(retried[i].canonicalId, retried[i]);
    }
    rankerState.listings = rankerState.listings.map(function (item) {
      return byId.has(item.canonicalId) ? byId.get(item.canonicalId) : item;
    });

    saveStore();
    rescoreAndRender();
    if (btn) btn.disabled = false;

    const remainingFailed = getFailedEnrichmentListings().length;
    setStatus(
      remainingFailed === 0
        ? 'כל הכתובות שנכשלו אומתו בהצלחה!'
        : 'ניסיון חוזר הושלם — נותרו ' + remainingFailed + ' כתובות עם שגיאת API (ראה פירוט ביומן המערכת).',
      remainingFailed === 0 ? 'success' : 'warn'
    );
  }

  function getTopShortlistMissingPass2(topN) {
    const cap = Math.max(1, Number(topN) || 10);
    const topActive = rankerState.ranked
      .filter(function (r) { return r && !r.disqualified && r.url; })
      .slice(0, cap);
    const missing = topActive.filter(function (r) {
      return !r.description || String(r.description).trim().length < 10;
    });
    return { topActive, missing };
  }

  function updateOpenTopPass2Button() {
    const btn = getEl('dr-btn-open-top-pass2');
    if (!btn) return;
    const info = getTopShortlistMissingPass2(10);
    if (info.topActive.length === 0) {
      btn.classList.add('hidden');
      return;
    }
    btn.classList.remove('hidden');
    if (info.missing.length === 0) {
      btn.textContent = info.topActive.length + '/' + info.topActive.length + ' מובילות עם תיאור';
      btn.className = 'px-3 py-2 rounded-lg bg-emerald-500/10 border border-emerald-500/35 text-emerald-300 font-semibold transition tnum';
    } else {
      const nextCount = Math.min(5, info.missing.length);
      btn.textContent = 'פתח ' + nextCount + ' מובילות ללא תיאור (' + (info.topActive.length - info.missing.length) + '/' + info.topActive.length + ') ↗';
      btn.className = 'px-3 py-2 rounded-lg bg-[#181b24] hover:bg-[#222633] border border-indigo-500/40 text-indigo-200 font-semibold transition tnum';
    }
  }

  function openTopAdsForPass2(batchLimit) {
    const cap = Math.max(1, Math.min(5, Number(batchLimit) || 5));
    const info = getTopShortlistMissingPass2(10);
    if (info.topActive.length === 0) {
      setStatus('אין מודעות פעילות לפתיחה.', 'warn');
      return { opened: 0, blocked: 0 };
    }
    if (info.missing.length === 0) {
      setStatus('לכל ' + info.topActive.length + ' המודעות המובילות כבר יש תיאור (Pass 2) — ניתן לייצא ל-LLM.', 'success');
      return { opened: 0, blocked: 0 };
    }
    const targets = info.missing.slice(0, cap);
    let opened = 0;
    let blocked = 0;
    targets.forEach(function (item) {
      const win = typeof globalRoot.open === 'function' ? globalRoot.open(item.url, '_blank', 'noopener') : null;
      if (win) opened++;
      else blocked++;
    });
    logUi('info', 'open_top_pass2_batch', { requested: targets.length, opened, blocked });
    if (blocked > 0) {
      setStatus(
        'כרום חסם ' + blocked + ' חלונות קופצים — אשר "אפשר תמיד חלונות קופצים" בשורת הכתובת ולחץ שוב.',
        'warn'
      );
    } else {
      setStatus(
        'נפתחו ' + opened + ' המודעות המובילות ללא תיאור — ההקלטה הפסיבית תקלוט את התיאורים ותסנכרן אוטומטית.',
        'info'
      );
    }
    return { opened, blocked };
  }

  function rescoreAndRender() {
    if (!globalRoot.DealRanker) return;
    const cfg = getControlsConfig();
    rankerState.neighborhoodNewPpsqm = cfg.neighborhoodNewPpsqm;
    rankerState.ranked = globalRoot.DealRanker.scoreAndRankListings(rankerState.listings, cfg);
    renderTable();
    updateRetryFailedButton();
    updateOpenTopPass2Button();
  }

  function exportShortlistJson() {
    const shortlist = rankerState.ranked
      .filter(r => !r.disqualified)
      .slice(0, 10)
      .map(r => ({
        canonicalId: r.canonicalId,
        sourceId: r.sourceId,
        address: r.displayAddress,
        city: r.city,
        street: r.street,
        houseNumber: r.houseNumber,
        price: r.price,
        sqm: r.sqm,
        rooms: r.rooms,
        url: r.url,
        description: r.description,
        govGisStatus: r.gov ? r.gov.gisStatus : 'unknown',
        govBuildingYear: r.gov ? r.gov.buildingYearMin : null
      }));

    if (shortlist.length === 0) {
      setStatus('אין מודעות פעילות לייצוא.', 'warn');
      return;
    }

    const blob = new Blob([JSON.stringify({ exportedAt: new Date().toISOString(), listings: shortlist }, null, 2)], { type: 'application/json' });
    const a = document.createElement('a');
    a.href = URL.createObjectURL(blob);
    a.download = 'shortlist-for-llm.json';
    a.click();
    setStatus('יוצאו ' + shortlist.length + ' מובילות לקובץ shortlist-for-llm.json (מוכן ל-scripts/analyze_ads_agy.py).', 'success');
  }

  function loadListingIntoSimulator(canonicalId) {
    const item = rankerState.ranked.find(r => r.canonicalId === canonicalId);
    const bridge = globalRoot.SimulatorBridge || {};
    const simState = typeof bridge.getState === 'function' ? bridge.getState() : null;
    if (!item || !simState) return;

    simState.mode = 'yad2';
    simState.propertyPrice = Math.round(item.price / 10000) * 10000;
    simState.noPb = Boolean(item.score.noPb);
    if (item.score.inferredPbYear) {
      simState.pbYear = item.score.inferredPbYear;
      simState.horizon = item.score.inferredPbYear;
    }
    if (Number.isFinite(item.score.impliedPbUpliftPct)) {
      simState.advanced.pbUplift = Math.max(0, Math.min(150, Math.round(item.score.impliedPbUpliftPct * 10) / 10));
    }
    if (item.score.estimatedMonthlyRent) {
      simState.advanced.monthlyRent = item.score.estimatedMonthlyRent;
    }
    if (item.score.estimatedBuyCosts) {
      simState.advanced.buyCosts = item.score.estimatedBuyCosts;
    }
    const conservativeZero = getEl('dr-conservative-zero') ? getEl('dr-conservative-zero').checked : true;
    if (conservativeZero) simState.advanced.appreciation = 0;

    if (typeof bridge.syncDefaultEquityToRequired === 'function') bridge.syncDefaultEquityToRequired();
    if (typeof bridge.syncInputsFromState === 'function') bridge.syncInputsFromState();
    if (typeof bridge.recalculateAndRender === 'function') bridge.recalculateAndRender();
    if (typeof bridge.switchWorkspace === 'function') bridge.switchWorkspace('simulator');
    if (typeof bridge.showSimToast === 'function') {
      bridge.showSimToast('נטענה עסקה לסימולטור: ' + item.displayAddress + ' (' + fmtILS(item.price) + ')');
    }
  }

  function renderTable() {
    const ranked = rankerState.ranked;
    const active = ranked.filter(r => !r.disqualified);
    const gisCount = active.filter(r => r.score && r.score.isGisBacked).length;
    const winnersCount = active.filter(r => r.score && r.score.irrSpreadPct !== null && r.score.irrSpreadPct >= 0).length;

    const kTot = getEl('dr-kpi-total');
    const kAct = getEl('dr-kpi-active');
    const kGis = getEl('dr-kpi-gis');
    const kWin = getEl('dr-kpi-winners');
    if (kTot) kTot.textContent = String(ranked.length);
    if (kAct) kAct.textContent = String(active.length);
    if (kGis) kGis.textContent = String(gisCount);
    if (kWin) kWin.textContent = String(winnersCount);

    const tbody = getEl('dr-table-body');
    if (!tbody) return;

    const filtered = ranked.filter(function (r) {
      if (rankerState.filter === 'old') return !r.disqualified && r.gov && r.gov.ageClass === 'verified_old';
      if (rankerState.filter === 'gis') return !r.disqualified && r.score && r.score.isGisBacked;
      if (rankerState.filter === 'winners') return !r.disqualified && r.score && r.score.irrSpreadPct !== null && r.score.irrSpreadPct >= 0;
      if (rankerState.filter === 'drops') return Boolean(r.hasPriceDrop);
      return true;
    });

    if (filtered.length === 0) {
      tbody.innerHTML = '<tr><td colspan="8" class="py-8 text-center text-slate-500">אין עדיין מודעות להצגה. לחץ "פתח חיפוש ביד2 ↗" והפעל Play בתוסף הכרום — המודעות יופיעו כאן אוטומטית.</td></tr>';
      return;
    }

    const gradeStyles = {
      A: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/40',
      B: 'bg-indigo-500/20 text-indigo-300 border-indigo-500/40',
      C: 'bg-amber-500/15 text-amber-300 border-amber-500/30',
      D: 'bg-rose-500/15 text-rose-300 border-rose-500/30',
      Disqualified: 'bg-[#1a1d27] text-slate-500 border-[#272b38]'
    };

    tbody.innerHTML = filtered.map(function (r) {
      const g = r.gov || {};
      const sc = r.score || {};
      const gradeLabel = sc.dealGrade === 'Disqualified' ? 'פסול' : (sc.dealGrade || '—');
      const gCls = gradeStyles[sc.dealGrade] || gradeStyles.D;

      const parcelMeta = g.parcelKey
        ? '<span class="text-slate-500 tnum">גוש/חלקה ' + escapeHtml(g.parcelKey) + '</span>' +
          (g.govMapUrl ? ' · <a href="' + escapeHtml(g.govMapUrl) + '" target="_blank" rel="noopener noreferrer" class="text-indigo-400 hover:underline">GovMap</a>' : '')
        : '<span class="text-slate-500">טרם אומת</span>';

      const adLink = r.url
        ? ' <a href="' + escapeHtml(r.url) + '" target="_blank" rel="noopener noreferrer" class="text-slate-400 hover:text-white underline text-[10px] mr-1">יד2 ↗</a>'
        : '';

      const snapInfo = (r.snapshots && r.snapshots.length > 1)
        ? '<div class="text-[10px] text-slate-500 tnum">' + r.snapshots.length + ' צילומים · ' + r.daysOnMarket + ' ימים בלוח</div>'
        : '';

      const priceDropHtml = r.hasPriceDrop
        ? '<div class="text-[10px] text-emerald-400 font-semibold tnum">ירד ' + fmtILS(Math.abs(r.priceDeltaIls)) + ' (' + r.priceDeltaPct.toFixed(1) + '%)</div>'
        : '';

      const compsHtml = g.askingVsCompsPct !== null && g.askingVsCompsPct !== undefined
        ? '<div class="text-[10px] tnum ' + (g.askingVsCompsPct <= 0 ? 'text-emerald-400' : 'text-amber-300') + '">' + fmtSignPct(g.askingVsCompsPct) + ' מול עסקאות</div>'
        : '';

      let gisBadge = '<span class="text-slate-500">ממתין לאימות</span>';
      if (g.status === 'verified') {
        const yrTxt = g.buildingYearMin ? 'בנייה ' + g.buildingYearMin : 'שנה לא ידועה';
        if (g.ageClass === 'already_new_or_renewed') {
          gisBadge = '<span class="text-rose-400 font-medium">' + escapeHtml(r.disqualifyReason) + '</span>';
        } else if (g.gisStatus === 'approved') {
          gisBadge = '<div class="text-emerald-400 font-semibold">GIS מאושר: ' + escapeHtml(g.gisComplex ? g.gisComplex.name : '') + '</div><div class="text-[10px] text-slate-400 tnum">' + yrTxt + '</div>';
        } else if (g.gisStatus === 'declared_in_progress') {
          gisBadge = '<div class="text-indigo-300 font-semibold">GIS בהליך: ' + escapeHtml(g.gisComplex ? g.gisComplex.name : '') + '</div><div class="text-[10px] text-slate-400 tnum">' + yrTxt + '</div>';
        } else if (g.gisStatus === 'combination_signal') {
          gisBadge = '<div class="text-amber-300 font-semibold">אות קומבינציה (' + g.combinationCount + ')</div><div class="text-[10px] text-slate-400 tnum">' + yrTxt + '</div>';
        } else if (g.gisStatus === 'gis_error') {
          gisBadge = '<div class="text-amber-300">' + yrTxt + '</div><div class="text-[10px] text-amber-300/80">שגיאת GIS — לחץ אמת שוב</div>';
        } else {
          gisBadge = '<div class="text-slate-300">' + yrTxt + '</div><div class="text-[10px] text-slate-500">מחוץ לפוליגון GIS</div>';
        }
      } else if (g.status === 'unverified_address') {
        gisBadge = '<span class="text-amber-300/80">כתובת חלקית (ללא מס׳ בית)</span>';
      }

      const dqWarns = Array.isArray(r.dataQualityWarnings) && r.dataQualityWarnings.length > 0
        ? r.dataQualityWarnings.map(function (w) {
            return '<div class="text-[10px] text-amber-300 mt-0.5">' + escapeHtml(w) + '</div>';
          }).join('')
        : '';

      const parser = globalRoot.LlmAdParser;
      const credEval = parser ? parser.evaluateCredibility(r) : null;
      const effectiveCredWarn = r.credibilityWarning || (credEval && credEval.warning) || null;
      const credWarn = effectiveCredWarn
        ? '<div class="text-[10px] text-rose-400 mt-0.5">' + escapeHtml(effectiveCredWarn) + '</div>'
        : '';

      let llmTag = '';
      if (r.llm) {
        const stageLbl = (parser && parser.STAGE_LABELS_HE && parser.STAGE_LABELS_HE[r.llm.pb_stage_claimed]) || r.llm.pb_stage_claimed || '';
        const condLbl = (parser && parser.CONDITION_LABELS_HE && r.llm.condition && r.llm.condition !== 'unknown' && parser.CONDITION_LABELS_HE[r.llm.condition]) || '';
        const metaBits = [];
        if (r.llm.pb_stage_claimed && r.llm.pb_stage_claimed !== 'none') metaBits.push(stageLbl);
        if (r.llm.claimed_extra_sqm) metaBits.push('+' + r.llm.claimed_extra_sqm + ' מ"ר');
        if (r.llm.claimed_developer) metaBits.push(r.llm.claimed_developer);
        if (condLbl) metaBits.push(condLbl);
        const flagsHtml = Array.isArray(r.llm.red_flags) && r.llm.red_flags.length > 0
          ? '<div class="text-[10px] text-amber-300/90 mt-0.5">דגלים: ' + escapeHtml(r.llm.red_flags.join(' · ')) + '</div>'
          : '';
        const summaryHtml = r.llm.summary_he
          ? '<div class="text-[10px] text-slate-400 mt-0.5">' + escapeHtml(r.llm.summary_he) + '</div>'
          : '';
        if (metaBits.length > 0 || flagsHtml || summaryHtml) {
          llmTag =
            (metaBits.length > 0 ? '<div class="text-[10px] text-indigo-300 mt-0.5">LLM: ' + escapeHtml(metaBits.join(' · ')) + '</div>' : '') +
            flagsHtml +
            summaryHtml;
        }
      }

      const upliftCell = r.disqualified
        ? '<span class="text-slate-600">—</span>'
        : '<div class="font-semibold text-white tnum">' + fmtSignPct(sc.impliedPbUpliftPct) + '</div>' +
          '<div class="text-[10px] text-slate-500 tnum">' + fmtILS(sc.expectedNewValue) + ' (' + (sc.effectiveSqm || r.sqm) + '+' + sc.usedExtraSqm + ' מ"ר @ ' + (sc.usedNewPpsqm ? '₪' + (sc.usedNewPpsqm / 1000).toFixed(1) + 'k' : '—') + ')</div>';

      const irrCell = r.disqualified || sc.pbIrrPct === null
        ? '<span class="text-slate-600">—</span>'
        : '<div class="font-bold tnum ' + (sc.irrSpreadPct >= 0 ? 'text-emerald-400' : 'text-rose-400') + '">' + sc.pbIrrPct.toFixed(1) + '% <span class="text-[10px] font-normal text-slate-400">מול ' + sc.stockIrrPct.toFixed(1) + '%</span></div>' +
          '<div class="text-[10px] text-slate-500 tnum">אופק ' + (sc.evalYear || '—') + ' ש׳ · ללא פ"ב: ' + (sc.noPbIrrPct !== null ? sc.noPbIrrPct.toFixed(1) + '%' : '—') + '</div>';

      return (
        '<tr class="hover:bg-white/[0.02] tnum ' + (r.disqualified ? 'opacity-55' : (r.isSuspiciousPrice || r.isLikelyDuplicate ? 'opacity-75' : '')) + '">' +
          '<td class="py-2.5 px-2.5"><span class="inline-block px-2 py-0.5 rounded border text-[11px] font-bold ' + gCls + '">' + gradeLabel + '</span></td>' +
          '<td class="py-2.5 px-2.5"><div class="font-semibold text-white">' + escapeHtml(r.displayAddress) + adLink + '</div><div class="text-[10px]">' + parcelMeta + '</div>' + snapInfo + '</td>' +
          '<td class="py-2.5 px-2.5"><div class="font-semibold text-white">' + fmtILS(r.price) + '</div>' + priceDropHtml + compsHtml + '</td>' +
          '<td class="py-2.5 px-2.5 text-slate-300">' + (r.sqm ? r.sqm + ' מ"ר' : '—') + '<div class="text-[10px] text-slate-500">' + (r.rooms ? r.rooms + ' חד׳' : '') + (r.floor !== null ? ' · קומה ' + r.floor : '') + '</div></td>' +
          '<td class="py-2.5 px-2.5 text-xs">' + gisBadge + dqWarns + credWarn + llmTag + '</td>' +
          '<td class="py-2.5 px-2.5">' + upliftCell + '</td>' +
          '<td class="py-2.5 px-2.5">' + irrCell + '</td>' +
          '<td class="py-2.5 px-2.5">' +
            (r.disqualified
              ? '<span class="text-[10px] text-slate-500">לא מועמד</span>'
              : '<button type="button" onclick="DealRankerUI.loadListingIntoSimulator(\'' + escapeHtml(r.canonicalId) + '\')" class="px-2.5 py-1 rounded-md bg-indigo-500/20 hover:bg-indigo-500/35 text-indigo-200 border border-indigo-500/40 text-[11px] font-semibold transition whitespace-nowrap">טען לסימולטור</button>') +
          '</td>' +
        '</tr>'
      );
    }).join('');
  }

  let extensionSyncConnected = false;
  let clearReqSeq = 0;

  function handleExtensionSyncMessage(ev) {
    if (!ev || !ev.data) return;

    if (ev.data.type === 'RE_SIM_CLEAR_ACK') {
      logUi('info', 'extension_clear_acked', {
        protocolVersion: ev.data.protocolVersion || 2,
        requestId: ev.data.requestId || null,
        removedCount: ev.data.removedCount || 0
      });
      return;
    }

    if (ev.data.type !== 'RE_SIM_EXTENSION_SYNC') return;
    extensionSyncConnected = true;
    const payload = ev.data;
    const protocolVersion = Number(payload.protocolVersion) || 1;
    const extVersion = payload.extVersion || null;

    // Forward extension logs into AppLogger & update Sync Health telemetry
    if (globalRoot.AppLogger) {
      if (Array.isArray(payload.extLogs) && payload.extLogs.length > 0 && typeof globalRoot.AppLogger.ingestExtensionLogs === 'function') {
        globalRoot.AppLogger.ingestExtensionLogs(payload.extLogs);
      }
      if (typeof globalRoot.AppLogger.updateSyncHealth === 'function') {
        globalRoot.AppLogger.updateSyncHealth({
          connected: true,
          protocolVersion,
          extVersion,
          recording: Boolean(payload.recording),
          lastSyncAt: payload.ts || new Date().toISOString(),
          lastAckMsgId: payload.msgId || null,
          totalSynced: Array.isArray(payload.listings) ? payload.listings.length : 0,
          lastReason: payload.reason || 'sync',
          lastError: null
        });
      }
    }

    // Send explicit RE_SIM_PROTOCOL_V2 ACK back to simulator-bridge.js to stop redundant retries
    if (payload.msgId && typeof globalRoot.postMessage === 'function') {
      try {
        globalRoot.postMessage({
          type: 'RE_SIM_SYNC_ACK',
          protocolVersion: 2,
          ackMsgId: payload.msgId,
          ts: new Date().toISOString()
        }, '*');
      } catch (ackErr) {
        logUi('warn', 'sync_ack_post_failed', { error: ackErr && ackErr.message ? ackErr.message : String(ackErr) });
      }
    }

    const badge = getEl('dr-ext-sync-badge');
    if (badge) {
      badge.className = 'inline-flex items-center gap-1.5 px-2.5 py-0.5 rounded-md text-[11px] font-semibold bg-emerald-500/15 border border-emerald-500/35 text-emerald-300';
      const verTag = extVersion ? (' v' + extVersion) : '';
      badge.textContent = payload.recording
        ? ('מחובר לתוסף' + verTag + ' (הקלטה חיה · סנכרון אוטומטי)')
        : ('מחובר לתוסף' + verTag + ' (סנכרון אוטומטי פעיל)');
    }

    if (Array.isArray(payload.capturedSearches) && payload.capturedSearches[0] && payload.capturedSearches[0].url) {
      rankerState.templateSearchUrl = payload.capturedSearches[0].url;
    }

    if (payload.searchMeta && typeof payload.searchMeta === 'object') {
      rankerState.searchMeta = payload.searchMeta;
    }

    if (Array.isArray(payload.listings) && payload.listings.length > 0 && globalRoot.DealRanker) {
      const defaultCity = getEl('dr-city') ? getEl('dr-city').value.trim() : 'רמת גן';
      const defaultNb = getEl('dr-neighbourhood') ? getEl('dr-neighbourhood').value.trim() : '';
      const outcome = globalRoot.DealRanker.mergeListingSnapshots(rankerState.listings, payload.listings, {
        defaultCity,
        defaultNeighbourhood: defaultNb
      });
      if (outcome.addedCount > 0 || outcome.updatedCount > 0 || rankerState.listings.length === 0) {
        rankerState.listings = outcome.listings;
        rescoreAndRender();
        setStatus(
          'סונכרנו מהתוסף: ' + rankerState.listings.length + ' מודעות (+' + outcome.addedCount +
          ' חדשות, ' + outcome.updatedCount + ' עודכנו).',
          'success'
        );
      }
    }

    if (globalRoot.AppStore && typeof globalRoot.AppStore.emit === 'function') {
      globalRoot.AppStore.emit('extension:synced', {
        protocolVersion,
        extVersion,
        count: rankerState.listings.length,
        recording: Boolean(payload.recording)
      });
    }

    saveStore();
    renderSearchProgress();
  }

  function requestExtensionSync() {
    if (typeof globalRoot.postMessage === 'function') {
      try {
        globalRoot.postMessage({ type: 'RE_SIM_REQUEST_SYNC', protocolVersion: 2 }, '*');
      } catch (err) {
        logUi('warn', 'post_message_sync_request_failed', { error: err && err.message ? err.message : String(err) });
      }
    }
  }

  // Register listener immediately (before DOMContentLoaded) so no init sync message is ever missed
  if (typeof globalRoot.addEventListener === 'function') {
    globalRoot.addEventListener('message', handleExtensionSyncMessage);
  }

  function init() {
    loadStore();
    requestExtensionSync();
    setTimeout(requestExtensionSync, 500);
    if (typeof globalRoot.addEventListener === 'function') {
      globalRoot.addEventListener('focus', requestExtensionSync);
    }

    const keyInp = getEl('dr-gemini-key');
    if (keyInp && globalRoot.LlmAdParser) {
      const savedSessionKey = globalRoot.LlmAdParser.getSessionApiKey();
      if (savedSessionKey) keyInp.value = savedSessionKey;
    }

    const fileInp = getEl('dr-file-input');
    if (fileInp) {
      fileInp.addEventListener('change', function (e) {
        const f = e.target.files && e.target.files[0];
        if (f) handleFileUpload(f);
        fileInp.value = '';
      });
    }

    ['dr-new-ppsqm', 'dr-extra-sqm', 'dr-conservative-zero'].forEach(function (id) {
      const el = getEl(id);
      if (el) el.addEventListener('change', function () {
        rescoreAndRender();
        renderSearchProgress();
      });
    });

    ['dr-search-preset', 'dr-ub-condition', 'dr-ub-max-price', 'dr-ub-min-rooms', 'dr-ub-max-rooms', 'dr-ub-max-floor'].forEach(function (id) {
      const el = getEl(id);
      if (!el) return;
      const evt = el.tagName === 'SELECT' ? 'change' : 'input';
      el.addEventListener(evt, function () {
        if (id === 'dr-search-preset') {
          rankerState.searchPreset = el.value;
          saveStore();
        }
        renderSearchProgress();
      });
    });

    renderSearchProgress();
    if (rankerState.listings.length > 0) {
      rescoreAndRender();
    } else {
      renderTable();
    }
  }

  if (typeof globalRoot.addEventListener === 'function') {
    globalRoot.addEventListener('DOMContentLoaded', init);
  }

  return {
    rankerState,
    setExtraSqm,
    setFilter,
    toggleUnderwritingDrawer,
    toggleLlmDrawer,
    renderSearchProgress,
    openNextPagesBatch,
    openTopAdsForPass2,
    fetchNeighborhoodBenchmark,
    importRawListings,
    clearAllListings,
    copyAgyCliCommand,
    runBrowserGeminiAnalysis,
    enrichAndRankAll,
    retryFailedEnrichment,
    rescoreAndRender,
    exportShortlistJson,
    loadListingIntoSimulator,
    handleExtensionSyncMessage,
    init
  };
});
