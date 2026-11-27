/**
 * js/deal-ranker-ui.js
 * Quant Terminal Workspace 3 ("סורק עסקאות") UI controller.
 * Connects DealRanker + OverAPI + MarketEngine + SimulatorBridge.
 * Zero emojis, tabular-nums, localStorage snapshot persistence.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
  }
  root.DealRankerUI = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (globalRoot) {
  'use strict';

  const RANKER_STORAGE_KEY = 're_sim_deal_ranker_store_v1';

  const POC_SAMPLE_RAMAT_GAN = [
    {
      sourceId: 'poc_rg_1',
      address: 'המבדיל 22, רמת גן',
      neighbourhood: 'רמת גן',
      price: 1950000,
      sqm: 64,
      rooms: 3,
      floor: 2,
      description: 'דירת 3 חדרים מוארת בבניין ותיק במתחם התחדשות עירונית מתקדם.',
      url: 'https://www.yad2.co.il/item/poc_rg_1'
    },
    {
      sourceId: 'poc_rg_2',
      address: 'החשמונאים 10, רמת גן',
      neighbourhood: 'מרכז העיר א',
      price: 2150000,
      sqm: 70,
      rooms: 3,
      floor: 3,
      description: 'דירת 3 חדרים במרכז העיר א, פוטנציאל פינוי בינוי.',
      url: 'https://www.yad2.co.il/item/poc_rg_2'
    },
    {
      sourceId: 'poc_rg_3',
      address: 'החשמונאים 25, רמת גן',
      neighbourhood: 'מרכז העיר א',
      price: 2450000,
      sqm: 74,
      rooms: 3.5,
      floor: 2,
      description: 'בניין שמור ברחוב החשמונאים, מושכרת כיום.',
      url: 'https://www.yad2.co.il/item/poc_rg_3'
    },
    {
      sourceId: 'poc_rg_4',
      address: 'סמדר 3, רמת גן',
      neighbourhood: 'הגפן',
      price: 3850000,
      sqm: 105,
      rooms: 4,
      floor: 5,
      description: 'דירת 4 חדרים מרווחת בבניין משופץ.',
      url: 'https://www.yad2.co.il/item/poc_rg_4'
    },
    {
      sourceId: 'poc_rg_5',
      address: 'ביאליק 10, רמת גן',
      neighbourhood: 'מרכז העיר א',
      price: 2290000,
      sqm: 68,
      rooms: 3,
      floor: 1,
      description: 'מיקום מרכזי בביאליק, קרוב לרכבת הקלה.',
      url: 'https://www.yad2.co.il/item/poc_rg_5'
    }
  ];

  const rankerState = {
    listings: [],
    ranked: [],
    filter: 'all', // 'all' | 'old' | 'gis' | 'winners' | 'drops'
    neighborhoodNewPpsqm: 36000,
    neighborhoodOldMedianPpsqm: 31000,
    templateSearchUrl: ''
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

  function saveStore() {
    try {
      localStorage.setItem(RANKER_STORAGE_KEY, JSON.stringify({
        listings: rankerState.listings,
        neighborhoodNewPpsqm: rankerState.neighborhoodNewPpsqm,
        neighborhoodOldMedianPpsqm: rankerState.neighborhoodOldMedianPpsqm,
        templateSearchUrl: rankerState.templateSearchUrl
      }));
    } catch (e) {}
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
      if (parsed && typeof parsed.templateSearchUrl === 'string' && parsed.templateSearchUrl) {
        rankerState.templateSearchUrl = parsed.templateSearchUrl;
        const ubInp = getEl('dr-ub-template-url');
        if (ubInp) ubInp.value = rankerState.templateSearchUrl;
      }
    } catch (e) {}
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
      setStatus('לא ניתן לשלוף נתוני שכונה מ-over.org.il (' + escapeHtml(res.error) + '). ניתן להזין ₪/מ"ר חדש ידנית.', 'warn');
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
      'יובאו מודעות (' + escapeHtml(sourceLabel) + '): נוספו ' + outcome.addedCount +
      ' · עודכנו ' + outcome.updatedCount + ' · סה"כ במאגר ' + rankerState.listings.length + dropMsg +
      '. לחץ "אמת מול רשות המסים ו-GIS" לאימות מלא.',
      'success'
    );
  }

  function captureTemplateFromPayload(parsed) {
    if (parsed && Array.isArray(parsed.capturedSearches) && parsed.capturedSearches[0] && parsed.capturedSearches[0].url) {
      rankerState.templateSearchUrl = parsed.capturedSearches[0].url;
      const ubInp = getEl('dr-ub-template-url');
      if (ubInp) ubInp.value = rankerState.templateSearchUrl;
      saveStore();
      rebuildSearchUrls();
    }
  }

  function importFromTextarea() {
    const ta = getEl('dr-import-json');
    if (!ta) return;
    const text = ta.value.trim();
    if (!text) {
      setStatus('הדבק מערך JSON של מודעות לפני הייבוא.', 'warn');
      return;
    }
    try {
      const parsed = JSON.parse(text);
      captureTemplateFromPayload(parsed);
      const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.listings) ? parsed.listings : [parsed]);
      importRawListings(list, 'הדבקת JSON');
      ta.value = '';
      toggleImportDrawer(false);
    } catch (err) {
      setStatus('שגיאה בפענוח JSON: ' + escapeHtml(err.message), 'error');
    }
  }

  function handleFileUpload(file) {
    if (!file) return;
    const reader = new FileReader();
    reader.onload = function (ev) {
      try {
        const parsed = JSON.parse(String(ev.target.result || ''));
        captureTemplateFromPayload(parsed);
        const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed.listings) ? parsed.listings : [parsed]);
        importRawListings(list, file.name);
      } catch (err) {
        setStatus('קובץ JSON לא תקין: ' + escapeHtml(err.message), 'error');
      }
    };
    reader.readAsText(file, 'utf-8');
  }

  function loadPocSample() {
    const cityInp = getEl('dr-city');
    const nbInp = getEl('dr-neighbourhood');
    if (cityInp) cityInp.value = 'רמת גן';
    if (nbInp) nbInp.value = 'מרכז העיר א';
    importRawListings(POC_SAMPLE_RAMAT_GAN, 'דוגמת POC — רמת גן');
  }

  function clearAllListings() {
    rankerState.listings = [];
    rankerState.ranked = [];
    saveStore();
    renderTable();
    setStatus('מאגר המודעות המקומי נוקה.', 'info');
  }

  function toggleImportDrawer(forceOpen) {
    const box = getEl('dr-import-drawer');
    if (!box) return;
    if (typeof forceOpen === 'boolean') {
      box.classList.toggle('hidden', !forceOpen);
    } else {
      box.classList.toggle('hidden');
    }
  }

  function toggleLlmDrawer(forceOpen) {
    const box = getEl('dr-llm-drawer');
    if (!box) return;
    if (typeof forceOpen === 'boolean') {
      box.classList.toggle('hidden', !forceOpen);
    } else {
      box.classList.toggle('hidden');
    }
  }

  function toggleUrlBuilderDrawer(forceOpen) {
    const box = getEl('dr-url-builder-drawer');
    if (!box) return;
    if (typeof forceOpen === 'boolean') {
      box.classList.toggle('hidden', !forceOpen);
    } else {
      box.classList.toggle('hidden');
    }
    if (!box.classList.contains('hidden')) {
      rebuildSearchUrls();
    }
  }

  function rebuildSearchUrls() {
    const parser = globalRoot.Yad2PassiveParser;
    const urlInp = getEl('dr-ub-template-url');
    const previewEl = getEl('dr-ub-params-preview');
    const linksEl = getEl('dr-ub-links');
    if (!parser || !linksEl) return;

    const templateUrl = (urlInp ? urlInp.value.trim() : '') || rankerState.templateSearchUrl;
    if (!templateUrl) {
      if (previewEl) previewEl.classList.add('hidden');
      linksEl.innerHTML = '<div class="md:col-span-2 lg:col-span-3 text-slate-500 text-[11px]">הדבק URL מעמוד חיפוש ביד2 (למשל רמת גן — מרכז העיר א) כדי לשמור את מזהי השכונה ולייצר קישורי סינון ממוקדים.</div>';
      return;
    }

    rankerState.templateSearchUrl = templateUrl;
    saveStore();

    const info = parser.parseSearchUrlParams(templateUrl);
    if (previewEl && info) {
      const pairs = Object.keys(info.params).map(k => k + '=' + info.params[k]);
      previewEl.textContent = 'Detected params (' + info.paramStyle.price + '): ' + (pairs.join(' & ') || 'none');
      previewEl.classList.remove('hidden');
    }

    const maxPrice = Number(getEl('dr-ub-max-price') ? getEl('dr-ub-max-price').value : 2700000) || 2700000;
    const minRooms = Number(getEl('dr-ub-min-rooms') ? getEl('dr-ub-min-rooms').value : 2.5) || 2.5;
    const maxRooms = Number(getEl('dr-ub-max-rooms') ? getEl('dr-ub-max-rooms').value : 4) || 4;
    const maxFloorVal = getEl('dr-ub-max-floor') ? getEl('dr-ub-max-floor').value : '4';
    const maxFloor = maxFloorVal !== '' ? Number(maxFloorVal) : null;

    const customUrl = parser.buildFilteredSearchUrl(templateUrl, {
      property: '1',
      propertyCondition: '2,3,5',
      priceOnly: 1,
      sort: 'price-asc',
      maxPrice,
      minRooms,
      maxRooms,
      maxFloor
    });
    const presets = parser.generateSearchSliceLinks(templateUrl);
    const allLinks = [
      {
        label: 'סינון מותאם: ' + minRooms + '–' + maxRooms + ' חד׳ · קומה ≤' + (maxFloor !== null ? maxFloor : 'הכל') + ' · עד ' + fmtILS(maxPrice),
        url: customUrl,
        highlight: true
      }
    ].concat(presets);

    const pageLinksHtml = [1, 2, 3, 4, 5].map(function (p) {
      const pUrl = p === 1 ? customUrl : parser.buildFilteredSearchUrl(customUrl, { extraParams: { page: p } });
      return '<a href="' + escapeHtml(pUrl) + '" target="_blank" rel="noopener noreferrer" class="px-2.5 py-1 rounded-md bg-[#13151c] hover:bg-indigo-500/20 border border-[#262a36] hover:border-indigo-500/40 text-slate-200 text-[11px] font-semibold transition tnum">עמוד ' + p + ' ↗</a>';
    }).join('');

    const pagesStrip =
      '<div class="md:col-span-2 lg:col-span-3 flex flex-wrap items-center gap-1.5 pt-1">' +
        '<span class="text-[11px] text-slate-400 ml-1">פתיחה מהירה לפי עמודים (Cmd+Click במקביל — ההקלטה תומכת בטאבים מקביליים):</span>' +
        pageLinksHtml +
      '</div>';

    linksEl.innerHTML = pagesStrip + allLinks.map(function (item) {
      const cls = item.highlight
        ? 'block p-2.5 rounded-lg bg-indigo-500/15 hover:bg-indigo-500/25 border border-indigo-500/40 text-indigo-200 font-semibold transition'
        : 'block p-2.5 rounded-lg bg-[#0a0b0f] hover:bg-[#171a24] border border-[#22252f] text-slate-200 font-medium transition';
      return '<a href="' + escapeHtml(item.url) + '" target="_blank" rel="noopener noreferrer" class="' + cls + '">' +
        '<div>' + escapeHtml(item.label) + ' ↗</div>' +
        '<div class="text-[10px] text-slate-500 truncate mt-0.5 font-mono" dir="ltr">' + escapeHtml(item.url) + '</div>' +
        '</a>';
    }).join('');
  }

  async function copyAgyCliCommand() {
    const codeEl = getEl('dr-agy-cmd');
    const cmdText = codeEl ? codeEl.textContent.trim() : '';
    if (!cmdText) return;
    try {
      await navigator.clipboard.writeText(cmdText);
      setStatus('פקודת agy CLI הועתקה ללוח. הרץ אותה בטרמינל וטען חזרה את shortlist-enriched.json.', 'success');
    } catch (err) {
      setStatus('לא ניתן להעתיק אוטומטית — סמן והעתק את הפקודה מהתיבה.', 'warn');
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
      setStatus('אין מודעות פעילות עם טקסט תיאור (Pass 2) לניתוח. אסוף תיאורים או טען דוגמת POC.', 'warn');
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

  async function enrichAndRankAll() {
    if (!globalRoot.DealRanker || !globalRoot.OverAPI || !globalRoot.MarketEngine) return;
    if (rankerState.listings.length === 0) {
      setStatus('אין מודעות לדירוג. טען דוגמת POC או ייבא JSON מתוסף הכרום.', 'warn');
      return;
    }

    const btn = getEl('dr-btn-enrich');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'מאמת מול over.org.il...';
    }

    const total = rankerState.listings.length;
    setStatus('מתחיל אימות גיל בניין ופוליגוני GIS עבור ' + total + ' מודעות...', 'info');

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
    setStatus('הושלם אימות ודירוג שמרני (6/8/12 שנים) עבור ' + enriched.length + ' מודעות.', 'success');
  }

  function rescoreAndRender() {
    if (!globalRoot.DealRanker) return;
    const cfg = getControlsConfig();
    rankerState.neighborhoodNewPpsqm = cfg.neighborhoodNewPpsqm;
    rankerState.ranked = globalRoot.DealRanker.scoreAndRankListings(rankerState.listings, cfg);
    renderTable();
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
    setStatus('יוצאו ' + shortlist.length + ' המודעות המובילות לקובץ shortlist-for-llm.json (מוכן ל-scripts/analyze_ads_agy.py).', 'success');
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
      tbody.innerHTML = '<tr><td colspan="8" class="py-8 text-center text-slate-500">אין מודעות להצגה במסנן זה. לחץ "טען דוגמת POC" או ייבא JSON מתוסף הכרום.</td></tr>';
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
        } else {
          gisBadge = '<div class="text-slate-300">' + yrTxt + '</div><div class="text-[10px] text-slate-500">מחוץ לפוליגון GIS</div>';
        }
      } else if (g.status === 'unverified_address') {
        gisBadge = '<span class="text-amber-300/80">כתובת חלקית (ללא מס׳ בית)</span>';
      }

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
          '<div class="text-[10px] text-slate-500 tnum">' + fmtILS(sc.expectedNewValue) + ' (+' + sc.usedExtraSqm + ' מ"ר)</div>';

      const irrCell = r.disqualified || sc.pbIrrPct === null
        ? '<span class="text-slate-600">—</span>'
        : '<div class="font-bold tnum ' + (sc.irrSpreadPct >= 0 ? 'text-emerald-400' : 'text-rose-400') + '">' + sc.pbIrrPct.toFixed(1) + '% <span class="text-[10px] font-normal text-slate-400">מול ' + sc.stockIrrPct.toFixed(1) + '%</span></div>' +
          '<div class="text-[10px] text-slate-500 tnum">אופק ' + (sc.evalYear || '—') + ' ש׳ · ללא פ"ב: ' + (sc.noPbIrrPct !== null ? sc.noPbIrrPct.toFixed(1) + '%' : '—') + '</div>';

      return (
        '<tr class="hover:bg-white/[0.02] tnum ' + (r.disqualified ? 'opacity-55' : '') + '">' +
          '<td class="py-2.5 px-2.5"><span class="inline-block px-2 py-0.5 rounded border text-[11px] font-bold ' + gCls + '">' + gradeLabel + '</span></td>' +
          '<td class="py-2.5 px-2.5"><div class="font-semibold text-white">' + escapeHtml(r.displayAddress) + adLink + '</div><div class="text-[10px]">' + parcelMeta + '</div>' + snapInfo + '</td>' +
          '<td class="py-2.5 px-2.5"><div class="font-semibold text-white">' + fmtILS(r.price) + '</div>' + priceDropHtml + compsHtml + '</td>' +
          '<td class="py-2.5 px-2.5 text-slate-300">' + (r.sqm ? r.sqm + ' מ"ר' : '—') + '<div class="text-[10px] text-slate-500">' + (r.rooms ? r.rooms + ' חד׳' : '') + (r.floor !== null ? ' · קומה ' + r.floor : '') + '</div></td>' +
          '<td class="py-2.5 px-2.5 text-xs">' + gisBadge + credWarn + llmTag + '</td>' +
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

  function handleExtensionSyncMessage(ev) {
    if (!ev || !ev.data || ev.data.type !== 'RE_SIM_EXTENSION_SYNC') return;
    const payload = ev.data;
    const badge = getEl('dr-ext-sync-badge');
    if (badge) {
      badge.className = 'inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md text-[11px] font-semibold bg-emerald-500/15 border border-emerald-500/35 text-emerald-300';
      badge.textContent = payload.recording
        ? 'מחובר לתוסף (הקלטה חיה · סנכרון אוטומטי)'
        : 'מחובר לתוסף (סנכרון אוטומטי פעיל)';
    }

    if (Array.isArray(payload.capturedSearches) && payload.capturedSearches.length > 0) {
      captureTemplateFromPayload({ capturedSearches: payload.capturedSearches });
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
        saveStore();
        rescoreAndRender();
        setStatus(
          'סונכרנו אוטומטית מהתוסף: ' + rankerState.listings.length + ' מודעות (+' + outcome.addedCount +
          ' חדשות, ' + outcome.updatedCount + ' עודכנו) — ללא העתקה והדבקה.',
          'success'
        );
      }
    }
  }

  function init() {
    loadStore();
    if (typeof globalRoot.addEventListener === 'function') {
      globalRoot.addEventListener('message', handleExtensionSyncMessage);
    }
    if (typeof globalRoot.postMessage === 'function') {
      try { globalRoot.postMessage({ type: 'RE_SIM_REQUEST_SYNC' }, '*'); } catch (e) {}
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
      if (el) el.addEventListener('change', rescoreAndRender);
    });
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
    POC_SAMPLE_RAMAT_GAN,
    setExtraSqm,
    setFilter,
    fetchNeighborhoodBenchmark,
    importRawListings,
    importFromTextarea,
    loadPocSample,
    clearAllListings,
    toggleImportDrawer,
    toggleLlmDrawer,
    toggleUrlBuilderDrawer,
    rebuildSearchUrls,
    copyAgyCliCommand,
    runBrowserGeminiAnalysis,
    enrichAndRankAll,
    rescoreAndRender,
    exportShortlistJson,
    loadListingIntoSimulator,
    init
  };
});
