/**
 * js/market-ui.js
 * Connects MarketEngine + OverAPI to the Quant Terminal "מחקר שוק ו-GIS" workspace.
 * Zero emojis, tabular-nums, clean institutional monochrome + semantic accents.
 *
 * Compatible with browser <script> (window.MarketUI) and Node/JSC (module.exports).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
  }
  root.MarketUI = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (globalRoot) {
  'use strict';

  const POPULAR_CITIES = [
    'רמת גן',
    'תל אביב -יפו',
    'גבעתיים',
    'חולון',
    'בת ים',
    'פתח תקווה',
    'ראשון לציון',
    'הרצליה',
    'ירושלים',
    'חיפה',
    'נתניה',
    'רעננה',
    'כפר סבא',
    'רחובות',
    'אשדוד',
    'באר שבע'
  ];

  const uiState = {
    open: true,
    sourceMode: 'live', // 'live' | 'csv' | 'inspector'
    settlementsLoaded: false,
    lastCityLoadedAreas: '',
    rawDeals: null,
    seriesData: null,
    csvFileName: '',
    lastAnalysis: null,
    lastCleanResult: null,
    lastSeriesCagr: null,
    lastContextLabel: '',
    lastParcelSummary: null,
    lastGisMatches: null
  };

  function getEl(id) {
    return typeof document !== 'undefined' ? document.getElementById(id) : null;
  }

  function fmtILSLocal(val) {
    if (val === null || val === undefined || !Number.isFinite(val)) return '—';
    return '₪' + Math.round(val).toLocaleString('he-IL');
  }

  function fmtNum(val) {
    if (val === null || val === undefined || !Number.isFinite(val)) return '—';
    return Math.round(val).toLocaleString('he-IL');
  }

  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function setStatus(msg, tone) {
    const el = getEl('me-status-banner');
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
    const dotColor = {
      info: 'bg-indigo-400',
      success: 'bg-emerald-400',
      warn: 'bg-amber-400',
      error: 'bg-rose-400'
    }[tone || 'info'] || 'bg-indigo-400';

    el.className = 'px-3.5 py-2.5 rounded-xl border text-xs flex flex-wrap items-center justify-between gap-2 ' + (tones[tone] || tones.info);
    el.innerHTML = '<div class="flex items-center gap-2"><span class="w-1.5 h-1.5 rounded-full shrink-0 ' + dotColor + '"></span><div>' + msg + '</div></div>';
    el.classList.remove('hidden');
  }

  function togglePanel(forceOpen) {
    if (typeof globalRoot.switchWorkspace === 'function') {
      globalRoot.switchWorkspace(forceOpen === false ? 'simulator' : 'market');
    }
    uiState.open = forceOpen !== false;
    if (uiState.open) ensureLiveBootstrapped();
  }

  function setSourceMode(mode) {
    uiState.sourceMode = mode === 'csv' ? 'csv' : (mode === 'inspector' ? 'inspector' : 'live');
    const btnLive = getEl('me-btn-mode-live');
    const btnCsv = getEl('me-btn-mode-csv');
    const btnInsp = getEl('me-btn-mode-inspector');
    const liveRow = getEl('me-live-controls');
    const csvRow = getEl('me-csv-controls');
    const inspRow = getEl('me-inspector-controls');
    const sharedFilters = getEl('me-shared-filters');
    const marketResults = getEl('me-results-area');
    const inspResults = getEl('me-inspector-results');
    const qualityToggles = getEl('me-quality-toggles');

    const activeCls = 'px-3 py-1.5 rounded-md text-xs font-semibold transition bg-[#232735] text-white shadow-sm';
    const inactiveCls = 'px-3 py-1.5 rounded-md text-xs font-medium transition text-slate-400 hover:text-slate-200';
    if (btnLive) btnLive.className = uiState.sourceMode === 'live' ? activeCls : inactiveCls;
    if (btnCsv) btnCsv.className = uiState.sourceMode === 'csv' ? activeCls : inactiveCls;
    if (btnInsp) btnInsp.className = uiState.sourceMode === 'inspector' ? activeCls : inactiveCls;

    if (liveRow) liveRow.classList.toggle('hidden', uiState.sourceMode !== 'live');
    if (csvRow) csvRow.classList.toggle('hidden', uiState.sourceMode !== 'csv');
    if (inspRow) inspRow.classList.toggle('hidden', uiState.sourceMode !== 'inspector');
    if (sharedFilters) sharedFilters.classList.toggle('hidden', uiState.sourceMode === 'inspector');
    if (qualityToggles) qualityToggles.classList.toggle('hidden', uiState.sourceMode === 'inspector');

    if (uiState.sourceMode === 'inspector') {
      if (marketResults) marketResults.classList.add('hidden');
      if (inspResults && uiState.lastParcelSummary) inspResults.classList.remove('hidden');
      ensureLiveBootstrapped();
    } else {
      if (inspResults) inspResults.classList.add('hidden');
      if (marketResults && uiState.lastAnalysis) marketResults.classList.remove('hidden');
      if (uiState.sourceMode === 'live') ensureLiveBootstrapped();
    }
  }

  function openInspector() {
    togglePanel(true);
    setSourceMode('inspector');
  }

  function populateCitiesDatalist(cities) {
    const dl = getEl('me-cities-datalist');
    if (!dl) return;
    dl.innerHTML = '';
    const seen = new Set();
    for (let i = 0; i < cities.length; i++) {
      const name = typeof cities[i] === 'string' ? cities[i] : cities[i].settlement;
      if (!name || seen.has(name)) continue;
      seen.add(name);
      const opt = document.createElement('option');
      opt.value = name;
      dl.appendChild(opt);
    }
  }

  async function ensureLiveBootstrapped() {
    if (!globalRoot.OverAPI) return;
    if (!uiState.settlementsLoaded) {
      populateCitiesDatalist(POPULAR_CITIES);
      const res = await globalRoot.OverAPI.getSettlements();
      if (res.ok && res.data.length > 0) {
        uiState.settlementsLoaded = true;
        populateCitiesDatalist(POPULAR_CITIES.concat(res.data.slice(0, 200)));
      }
    }
    const cityInput = getEl('me-city');
    const city = cityInput ? cityInput.value.trim() : 'רמת גן';
    if (city && city !== uiState.lastCityLoadedAreas) {
      await loadAreasForCity(city);
    }
  }

  function clearNeighbourhood() {
    const inp = getEl('me-neighbourhood');
    if (inp) {
      inp.value = '';
      inp.focus();
    }
  }

  async function loadAreasForCity(cityName) {
    const inp = getEl('me-neighbourhood');
    const dl = getEl('me-neighbourhoods-datalist');
    if (!inp || !globalRoot.OverAPI) return;
    const city = String(cityName || '').trim();
    if (!city) return;

    const isInitialLoad = uiState.lastCityLoadedAreas === '';
    uiState.lastCityLoadedAreas = city;
    inp.placeholder = 'טוען שכונות...';
    inp.disabled = true;
    if (dl) dl.innerHTML = '';

    const res = await globalRoot.OverAPI.getAreas(city);
    inp.disabled = false;

    if (!res.ok) {
      inp.placeholder = 'כל העיר (לא ניתן לטעון שכונות)';
      showOfflineFallback(res.error);
      return;
    }

    const neighbourhoods = (res.data.neighbourhoods || [])
      .slice()
      .sort((a, b) => (b.parcels || 0) - (a.parcels || 0));

    inp.placeholder = 'כל העיר (' + neighbourhoods.length + ' שכונות — הקלד או בחר)';
    let hasHillel = false;
    if (dl) {
      dl.innerHTML = '';
      for (let i = 0; i < neighbourhoods.length; i++) {
        const n = neighbourhoods[i];
        if (!n || !n.name) continue;
        if (n.name === 'הלל') hasHillel = true;
        const opt = document.createElement('option');
        opt.value = n.name;
        if (n.parcels) opt.textContent = n.parcels + ' חלקות';
        dl.appendChild(opt);
      }
    }

    if (isInitialLoad && city === 'רמת גן' && hasHillel && !inp.value) {
      inp.value = 'הלל';
    } else if (!isInitialLoad) {
      inp.value = '';
    }
  }

  function showOfflineFallback(reason) {
    setStatus(
      'לא ניתן להתחבר לשרת <strong>over.org.il</strong> (' +
      escapeHtml(reason || 'אין חיבור') +
      '). ניתן לעבוד באופליין עם קובץ CSV (כגון <code>8600.csv</code>) ' +
      '<button type="button" onclick="MarketUI.openCsvPicker()" class="mr-2 px-2.5 py-1 rounded-md bg-white text-slate-950 font-semibold hover:bg-slate-200 transition">טען CSV מקומי</button>',
      'warn'
    );
  }

  function getFilterOptionsFromUI() {
    const yearsVal = getEl('me-years') ? getEl('me-years').value : '3';
    const currentYear = new Date().getFullYear();
    const minYear = yearsVal === 'all' ? null : (currentYear - Number(yearsVal));

    const includeResidentialLegacy = !!(getEl('me-chk-legacy') && getEl('me-chk-legacy').checked);
    const excludePartial = getEl('me-chk-exclude-partial') ? getEl('me-chk-exclude-partial').checked : true;
    const oldRooms = getEl('me-old-rooms') ? getEl('me-old-rooms').value : '3';
    const newRooms = getEl('me-new-rooms') ? getEl('me-new-rooms').value : '4';
    const extraInteriorSqm = getEl('me-pb-extra-sqm') ? Number(getEl('me-pb-extra-sqm').value) : 12;
    const offPlanDiscountPct = getEl('me-pb-offplan-discount') ? Number(getEl('me-pb-offplan-discount').value) : 0;
    const injectPercentile = getEl('me-pb-inject-percentile') ? getEl('me-pb-inject-percentile').value : 'p50';

    return {
      yearsVal,
      minYear,
      dateFrom: minYear ? (minYear + '-01-01') : '',
      includeResidentialLegacy,
      excludePartial,
      oldRooms,
      newRooms,
      extraInteriorSqm: Number.isFinite(extraInteriorSqm) ? Math.max(0, extraInteriorSqm) : 12,
      offPlanDiscountPct: Number.isFinite(offPlanDiscountPct) ? Math.max(0, offPlanDiscountPct) : 0,
      injectPercentile
    };
  }

  function setExtraSqm(sqm) {
    const inp = getEl('me-pb-extra-sqm');
    if (inp) inp.value = String(sqm);
    [12, 20, 25].forEach(function (v) {
      const b = getEl('me-btn-sqm-' + v);
      if (!b) return;
      if (v === sqm) {
        b.className = 'px-2 py-0.5 rounded text-[11px] font-semibold bg-indigo-500 text-white transition tnum';
      } else {
        b.className = 'px-2 py-0.5 rounded text-[11px] font-medium text-slate-400 hover:text-white transition tnum';
      }
    });
    if (uiState.rawDeals) reanalyzeLoadedData();
  }

  function selectPercentile(pctKey) {
    const sel = getEl('me-pb-inject-percentile');
    if (sel) sel.value = pctKey === 'p25' ? 'p25' : 'p50';
    if (uiState.lastAnalysis) renderResults();
  }

  async function runLiveAnalysis() {
    if (!globalRoot.OverAPI || !globalRoot.MarketEngine) return;
    const city = getEl('me-city') ? getEl('me-city').value.trim() : 'רמת גן';
    const neighbourhood = getEl('me-neighbourhood') ? getEl('me-neighbourhood').value.trim() : '';
    if (!city) {
      setStatus('יש לבחור עיר לפני הניתוח.', 'warn');
      return;
    }

    const opts = getFilterOptionsFromUI();
    const btn = getEl('me-btn-analyze');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'שולף נתונים...';
    }
    setStatus('שולף עסקאות מאומתות מ-over.org.il עבור <strong>' + escapeHtml(city + (neighbourhood ? ' · ' + neighbourhood : '')) + '</strong>...', 'info');

    const searchParams = {
      settlement: city,
      neighbourhood: neighbourhood || undefined,
      date_from: opts.dateFrom || undefined,
      sort: 'date_desc'
    };

    const seriesParams = {
      settlement: city,
      neighbourhood: neighbourhood || undefined,
      nature: globalRoot.MarketEngine.PRIMARY_APT_NATURE
    };

    const [dealsRes, seriesRes] = await Promise.all([
      globalRoot.OverAPI.searchDeals(searchParams, {
        maxRows: 600,
        pageSize: 200,
        onProgress: function (p) {
          setStatus('נשלפו ' + p.fetched + ' מתוך ' + p.total + ' עסקאות (עמוד ' + p.page + ')...', 'info');
        }
      }),
      globalRoot.OverAPI.getSeries(seriesParams)
    ]);

    if (btn) {
      btn.disabled = false;
      btn.textContent = 'נתח עסקאות';
    }

    if (!dealsRes.ok) {
      showOfflineFallback(dealsRes.error);
      return;
    }

    uiState.rawDeals = dealsRes.data;
    uiState.seriesData = seriesRes.ok ? seriesRes.data : null;
    uiState.lastContextLabel = city + (neighbourhood ? ' · ' + neighbourhood : ' · כלל העיר') + (dealsRes.fromCache ? ' (מטמון)' : '');

    reanalyzeLoadedData();
  }

  function openCsvPicker() {
    togglePanel(true);
    setSourceMode('csv');
    const inp = getEl('me-csv-input');
    if (inp) inp.click();
  }

  function handleCsvFile(file) {
    if (!file || !globalRoot.MarketEngine) return;
    uiState.csvFileName = file.name;
    setStatus('קורא ומנקה את הקובץ <strong>' + escapeHtml(file.name) + '</strong> מקומית בדפדפן...', 'info');

    const reader = new FileReader();
    reader.onload = function (ev) {
      try {
        const text = String(ev.target.result || '');
        const t0 = Date.now();
        const rows = globalRoot.MarketEngine.parseCSV(text);
        const elapsed = Date.now() - t0;
        uiState.rawDeals = rows;
        uiState.seriesData = null;
        uiState.lastContextLabel = 'קובץ מקומי: ' + file.name + ' (' + rows.length.toLocaleString('he-IL') + ' שורות · ' + elapsed + 'ms)';
        const lbl = getEl('me-csv-filename');
        if (lbl) lbl.textContent = file.name + ' (' + rows.length.toLocaleString('he-IL') + ' שורות)';
        reanalyzeLoadedData();
      } catch (err) {
        if (globalRoot.AppLogger && typeof globalRoot.AppLogger.error === 'function') {
          globalRoot.AppLogger.error('market-ui', 'csv_parse_failed', { fileName: file.name, error: err && err.message ? err.message : String(err) });
        }
        setStatus('שגיאה בפענוח קובץ ה-CSV: ' + escapeHtml(err && err.message ? err.message : err), 'error');
      }
    };
    reader.onerror = function () {
      setStatus('לא ניתן לקרוא את קובץ ה-CSV.', 'error');
    };
    reader.readAsText(file, 'utf-8');
  }

  function reanalyzeLoadedData() {
    if (!uiState.rawDeals || !globalRoot.MarketEngine) return;
    const opts = getFilterOptionsFromUI();

    const cleanResult = globalRoot.MarketEngine.cleanDeals(uiState.rawDeals, {
      includeResidentialLegacy: opts.includeResidentialLegacy,
      excludePartial: opts.excludePartial,
      minYear: opts.minYear
    });

    const analysis = globalRoot.MarketEngine.analyzeMarket(cleanResult.deals, {
      oldRooms: opts.oldRooms,
      newRooms: opts.newRooms,
      tableRooms: 'all',
      extraInteriorSqm: opts.extraInteriorSqm,
      offPlanDiscountPct: opts.offPlanDiscountPct
    });

    const seriesCagr = uiState.seriesData
      ? globalRoot.MarketEngine.computeSeriesCagr(uiState.seriesData)
      : null;

    uiState.lastCleanResult = cleanResult;
    uiState.lastAnalysis = analysis;
    uiState.lastSeriesCagr = seriesCagr;

    renderResults();
    setStatus(
      'הושלם ניתוח עבור <strong>' + escapeHtml(uiState.lastContextLabel) + '</strong> — ' +
      cleanResult.stats.clean.toLocaleString('he-IL') + ' עסקאות נקיות מתוך ' +
      cleanResult.stats.raw.toLocaleString('he-IL') + ' גולמיות.',
      'success'
    );
  }

  function renderResults() {
    const area = getEl('me-results-area');
    if (!area || !uiState.lastCleanResult || !uiState.lastAnalysis) return;
    area.classList.remove('hidden');

    const s = uiState.lastCleanResult.stats;
    const transEl = getEl('me-transparency-bar');
    if (transEl) {
      transEl.innerHTML = [
        '<div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg p-2.5"><div class="text-[10px] text-slate-500">גולמי ← נקי</div><div class="font-bold text-white tnum mt-0.5">' + fmtNum(s.raw) + ' ← ' + fmtNum(s.clean) + '</div></div>',
        '<div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg p-2.5"><div class="text-[10px] text-slate-500">קומבינציה (אות פ"ב)</div><div class="font-bold text-indigo-300 tnum mt-0.5">' + fmtNum(s.combinationDeals) + '</div></div>',
        '<div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg p-2.5"><div class="text-[10px] text-slate-500">פיצולים שמוזגו</div><div class="font-bold text-slate-200 tnum mt-0.5">' + fmtNum(s.mergedSplits) + '</div></div>',
        '<div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg p-2.5"><div class="text-[10px] text-slate-500">חלקיות / לא-מגורים / IQR</div><div class="font-bold text-slate-300 tnum mt-0.5">' + fmtNum(s.droppedPartial) + ' / ' + fmtNum(s.droppedNonApt) + ' / ' + fmtNum(s.droppedOutliers) + '</div></div>'
      ].join('');
    }

    const pb = uiState.lastAnalysis.pbComparison;
    const real = pb.realistic || {};
    const opts = getFilterOptionsFromUI();
    const oldRoomLabel = pb.oldRooms === 'all' ? 'כל החדרים' : pb.oldRooms + ' חד׳';
    const newRoomLabel = pb.newRooms === 'all' ? 'כל החדרים' : pb.newRooms + ' חד׳';
    const fmtSignPct = (v) => (v !== null && v !== undefined && Number.isFinite(v))
      ? ((v >= 0 ? '+' : '') + v.toFixed(1) + '%')
      : '—';

    const elOldPrice = getEl('me-pb-old-price');
    const elOldMeta = getEl('me-pb-old-meta');
    const elNewPrice = getEl('me-pb-new-price');
    const elNewMeta = getEl('me-pb-new-meta');
    const elUplift = getEl('me-pb-uplift');
    const elUpliftMeta = getEl('me-pb-uplift-meta');
    const elPercentiles = getEl('me-pb-percentiles');
    const elWarnings = getEl('me-pb-warnings');
    const elSeries = getEl('me-series-cagr');
    const btnInject = getEl('me-btn-inject');

    if (elOldPrice) elOldPrice.textContent = fmtILSLocal(real.matchedOldPrice || pb.old.medianPrice);
    if (elOldMeta) {
      const oldAreaShow = real.matchedOldArea || pb.old.medianArea;
      elOldMeta.textContent = 'ישן (≤1980, ' + oldRoomLabel + ') · ' +
        (oldAreaShow ? Math.round(oldAreaShow) + ' מ"ר · ' : '') +
        'n=' + pb.old.count;
    }

    if (elNewPrice) elNewPrice.textContent = fmtILSLocal(real.expectedNewValueP50 || pb.new.medianPrice);
    if (elNewMeta) {
      const targetAreaShow = real.matchedOldArea ? Math.round(real.matchedOldArea + real.extraInteriorSqm) : null;
      const ppsqmShow = real.effectiveNewPpsqm ? fmtILSLocal(real.effectiveNewPpsqm) + '/מ"ר' : '';
      elNewMeta.textContent = targetAreaShow
        ? 'דירת תמורה (' + targetAreaShow + ' מ"ר · ' + ppsqmShow + ') · n=' + pb.new.count
        : 'חדש (2015+, ' + newRoomLabel + ') · n=' + pb.new.count;
    }

    const confLabels = {
      high: 'מובהקות גבוהה',
      medium: 'מובהקות בינונית',
      low: 'מדגם קטן',
      none: 'אין מספיק עסקאות'
    };

    const selectedUplift = opts.injectPercentile === 'p25' && Number.isFinite(real.p25)
      ? real.p25
      : (Number.isFinite(real.p50) ? real.p50 : pb.upliftPct);

    if (elUplift) elUplift.textContent = fmtSignPct(selectedUplift);
    if (elUpliftMeta) {
      const yearsBadge = real.sameYearMatched && real.matchedYears && real.matchedYears.length > 0
        ? 'מותאם שנים: ' + real.matchedYears.slice().reverse().join(', ')
        : 'חישוב כולל (ללא חפיפת שנה)';
      elUpliftMeta.textContent = 'תקן 21 (+' + (real.extraInteriorSqm || 12) + ' מ"ר) · ' + yearsBadge + ' · ' + (confLabels[pb.confidence] || '');
    }

    // Interactive P25 / P50 / P75 Distribution Cards (Mock C style)
    if (elPercentiles) {
      if (real.p50 !== null && real.p50 !== undefined) {
        const isP25 = opts.injectPercentile === 'p25';
        const selCard = 'bg-[#0a0b0f] border border-indigo-500/70 ring-1 ring-indigo-500/30 rounded-lg p-3 cursor-pointer transition text-right';
        const idleCard = 'bg-[#0a0b0f] border border-[#262a36] hover:border-slate-500 rounded-lg p-3 cursor-pointer transition text-right';
        elPercentiles.innerHTML = [
          '<button type="button" onclick="MarketUI.selectPercentile(\'p25\')" class="' + (isP25 ? selCard : idleCard) + '">' +
            '<div class="flex items-center justify-between text-[11px]"><span class="' + (isP25 ? 'text-indigo-300 font-semibold' : 'text-slate-400') + '">P25 · שמרני (פ"ב מאושר)</span>' + (isP25 ? '<span class="text-[10px] text-indigo-400 font-semibold">נבחר</span>' : '') + '</div>' +
            '<div class="text-xl font-bold text-white tnum mt-1">' + fmtSignPct(real.p25) + '</div>' +
            '<div class="text-[11px] text-slate-500 mt-0.5">בניינים שבהם פ"ב כבר מגולם במחיר</div>' +
          '</button>',
          '<button type="button" onclick="MarketUI.selectPercentile(\'p50\')" class="' + (!isP25 ? selCard : idleCard) + '">' +
            '<div class="flex items-center justify-between text-[11px]"><span class="' + (!isP25 ? 'text-indigo-300 font-semibold' : 'text-slate-400') + '">P50 · חציון השכונה</span>' + (!isP25 ? '<span class="text-[10px] text-indigo-400 font-semibold">נבחר</span>' : '') + '</div>' +
            '<div class="text-xl font-bold text-white tnum mt-1">' + fmtSignPct(real.p50) + '</div>' +
            '<div class="text-[11px] text-slate-500 tnum mt-0.5">תמורה: ' + fmtILSLocal(real.expectedNewValueP50) + '</div>' +
          '</button>',
          '<div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg p-3 text-right">' +
            '<div class="flex items-center justify-between text-[11px]"><span class="text-slate-400">P75 · שלב מוקדם</span><span class="text-[10px] text-slate-500 tnum">גולמי: ' + fmtSignPct(pb.upliftPct) + '</span></div>' +
            '<div class="text-xl font-bold text-slate-200 tnum mt-1">' + fmtSignPct(real.p75) + '</div>' +
            '<div class="text-[11px] text-slate-500 mt-0.5">שיכונים זולים · סיכון ואופק גבוה</div>' +
          '</div>'
        ].join('');
        elPercentiles.classList.remove('hidden');
      } else {
        elPercentiles.innerHTML = '';
        elPercentiles.classList.add('hidden');
      }
    }

    // Quiet Dot-Indicator Underwriting Notes
    if (elWarnings) {
      const warns = Array.isArray(pb.warnings) ? pb.warnings : [];
      if (warns.length > 0) {
        const warnHtml = warns.map(function (w) {
          let txt = '';
          if (w.code === 'area_gap_inflation') {
            txt = 'פער שטח גולמי (+' + w.rawAreaDiff + ' מ"ר) נוטרל לחישוב +' + w.extraSqm + ' מ"ר';
          } else if (w.code === 'high_offplan_share') {
            txt = w.offPlanPct + '% מהעסקאות החדשות הן על הנייר (ייתכן מימון 20/80)';
          } else if (w.code === 'year_skew') {
            txt = 'אין חפיפת שנים מלאה בין ישן לחדש';
          } else if (w.code === 'hope_value_spread') {
            txt = 'פיזור מחיר רחב בישנות (' + fmtILSLocal(w.q1Ppsqm) + '–' + fmtILSLocal(w.q3Ppsqm) + '/מ"ר) — בדוק P25';
          }
          return txt
            ? '<span class="inline-flex items-center gap-1.5 text-amber-300/90"><span class="w-1.5 h-1.5 rounded-full bg-amber-400 shrink-0"></span>' + txt + '</span>'
            : '';
        }).filter(Boolean).join('');
        elWarnings.innerHTML = warnHtml;
        elWarnings.classList.remove('hidden');
      } else {
        elWarnings.innerHTML = '';
        elWarnings.classList.add('hidden');
      }
    }

    if (elSeries) {
      const sc = uiState.lastSeriesCagr;
      if (sc) {
        elSeries.textContent = sc.cagrPct.toFixed(2) + '% לשנה (' + sc.fromYear + '–' + sc.toYear + ')';
      } else {
        elSeries.textContent = 'לא זמין במצב CSV / מדגם קטן';
      }
    }

    if (btnInject) {
      const canInject = pb.old.medianPrice !== null || uiState.lastAnalysis.buckets.all.medianPrice !== null;
      btnInject.disabled = !canInject;
      const targetPricePreview = real.matchedOldPrice || pb.old.medianPrice || uiState.lastAnalysis.buckets.all.medianPrice;
      if (canInject && targetPricePreview) {
        btnInject.textContent = 'העבר לסימולטור (' + fmtILSLocal(Math.round(targetPricePreview / 10000) * 10000) + ' · ' + fmtSignPct(selectedUplift) + ')';
      } else {
        btnInject.textContent = 'העבר לסימולטור (תקן 21)';
      }
    }

    // Comparison Table
    const tbody = getEl('me-comparison-tbody');
    if (tbody) {
      const b = uiState.lastAnalysis.buckets;
      const rows = [
        { label: 'ישן (≤ 1980 · פוטנציאל פ"ב)', data: b.old, cls: 'text-slate-200' },
        { label: 'ביניים (1981–2014)', data: b.mid, cls: 'text-slate-300' },
        { label: 'חדש יד 2 (2015+)', data: b.new_yad2, cls: 'text-slate-200' },
        { label: 'על הנייר / קבלן', data: b.off_plan, cls: 'text-indigo-300' },
        { label: 'סה"כ עסקאות נקיות', data: b.all, cls: 'text-white font-semibold' }
      ];
      tbody.innerHTML = rows.map(r => (
        '<tr class="hover:bg-white/[0.02] tnum">' +
          '<td class="py-2 px-3 font-medium ' + r.cls + '">' + r.label + '</td>' +
          '<td class="py-2 px-3 text-slate-400">' + fmtNum(r.data.count) + '</td>' +
          '<td class="py-2 px-3 font-semibold text-white">' + fmtILSLocal(r.data.medianPrice) + '</td>' +
          '<td class="py-2 px-3 text-slate-400">' + (r.data.medianArea ? Math.round(r.data.medianArea) + ' מ"ר' : '—') + '</td>' +
          '<td class="py-2 px-3 text-emerald-400 font-medium">' + (r.data.medianPricePerSqm ? fmtILSLocal(r.data.medianPricePerSqm) : '—') + '</td>' +
        '</tr>'
      )).join('');
    }
  }

  /**
   * Pure-friendly simulator injection helper (testable without a full browser DOM).
   */
  function injectIntoSimulator(payload, simApi) {
    const bridge = globalRoot.SimulatorBridge || null;
    const api = simApi || {
      state: bridge && typeof bridge.getState === 'function' ? bridge.getState() : globalRoot.state,
      syncDefaultEquityToRequired: (bridge && bridge.syncDefaultEquityToRequired) || globalRoot.syncDefaultEquityToRequired,
      syncInputsFromState: (bridge && bridge.syncInputsFromState) || globalRoot.syncInputsFromState,
      recalculateAndRender: (bridge && bridge.recalculateAndRender) || globalRoot.recalculateAndRender
    };
    if (!api || !api.state || !payload) return { injected: false };

    const applied = {};
    if (Number.isFinite(payload.propertyPrice) && payload.propertyPrice >= 500000) {
      const roundedPrice = Math.round(payload.propertyPrice / 10000) * 10000;
      api.state.propertyPrice = roundedPrice;
      applied.propertyPrice = roundedPrice;
    }
    if (Number.isFinite(payload.pbUplift)) {
      const clampedUplift = Math.max(0, Math.min(150, Math.round(payload.pbUplift * 10) / 10));
      api.state.advanced.pbUplift = clampedUplift;
      applied.pbUplift = clampedUplift;
    }
    if (payload.injectAppreciation && Number.isFinite(payload.appreciation)) {
      const clampedApp = Math.max(-2, Math.min(10, Math.round(payload.appreciation * 4) / 4));
      api.state.advanced.appreciation = clampedApp;
      applied.appreciation = clampedApp;
    }

    if (typeof api.syncDefaultEquityToRequired === 'function') api.syncDefaultEquityToRequired();
    if (typeof api.syncInputsFromState === 'function') api.syncInputsFromState();
    if (typeof api.recalculateAndRender === 'function') api.recalculateAndRender();

    return { injected: true, applied };
  }

  function injectCurrentResults() {
    if (!uiState.lastAnalysis) return;
    const pb = uiState.lastAnalysis.pbComparison;
    const real = pb.realistic || {};
    const opts = getFilterOptionsFromUI();
    const targetPrice = real.matchedOldPrice || pb.old.medianPrice || uiState.lastAnalysis.buckets.all.medianPrice;
    const chosenUplift = opts.injectPercentile === 'p25' && Number.isFinite(real.p25)
      ? real.p25
      : (Number.isFinite(real.p50) ? real.p50 : pb.upliftPct);
    const injectApp = !!(getEl('me-chk-inject-appreciation') && getEl('me-chk-inject-appreciation').checked);
    const seriesCagr = uiState.lastSeriesCagr ? uiState.lastSeriesCagr.cagrPct : null;

    const result = injectIntoSimulator({
      propertyPrice: targetPrice,
      pbUplift: chosenUplift,
      injectAppreciation: injectApp,
      appreciation: seriesCagr
    });

    if (result.injected) {
      const parts = [];
      const pctLabel = opts.injectPercentile === 'p25' ? 'P25 שמרני' : 'P50 ריאלי';
      if (result.applied.propertyPrice !== undefined) parts.push('שווי נכס: ' + fmtILSLocal(result.applied.propertyPrice));
      if (result.applied.pbUplift !== undefined) parts.push('קפיצת פ"ב (' + pctLabel + '): ' + result.applied.pbUplift + '%');
      if (result.applied.appreciation !== undefined) parts.push('עליית ערך: ' + result.applied.appreciation + '%');
      const msg = 'נתוני השוק הוזרקו לסימולטור (' + parts.join(' · ') + ')';
      setStatus(msg, 'success');
      if (typeof globalRoot.switchWorkspace === 'function') {
        globalRoot.switchWorkspace('simulator');
      }
      if (typeof globalRoot.showSimToast === 'function') {
        globalRoot.showSimToast(msg);
      }
    }
  }

  // --- Phase 3: Building / Address Inspector & Pinui-Binui GIS Detector ---
  async function inspectParcelDossier(dossier) {
    if (!dossier || !dossier.identity || !globalRoot.OverAPI || !globalRoot.MarketEngine) {
      setStatus('לא נמצא תיק חלקה עבור החיפוש שהוזן.', 'warn');
      return;
    }

    const gush = dossier.identity.gush;
    const helka = dossier.identity.helka;
    const pt = dossier.identity.point || {};

    setStatus('שולף היסטוריית עסקאות ופוליגוני התחדשות עירונית (GIS) עבור גוש ' + gush + ' חלקה ' + helka + '...', 'info');

    const [dealsRes, gisRes] = await Promise.all([
      globalRoot.OverAPI.getParcelDeals(gush, helka, { limit: 200 }),
      Number.isFinite(Number(pt.lon)) && Number.isFinite(Number(pt.lat))
        ? globalRoot.OverAPI.getUrbanRenewalPolygons(Number(pt.lon), Number(pt.lat), { delta: 0.005 })
        : Promise.resolve({ ok: false, error: 'Missing parcel coordinates' })
    ]);

    const rawDeals = dealsRes.ok ? dealsRes.data : [];
    const summary = globalRoot.MarketEngine.buildParcelSummary(dossier, rawDeals);
    const gisMatches = gisRes.ok && summary.identity.lon !== null && summary.identity.lat !== null
      ? globalRoot.MarketEngine.findUrbanRenewalMatches(summary.identity.lon, summary.identity.lat, gisRes.data)
      : { inside: [], nearby: [], totalChecked: 0, error: gisRes.ok ? null : gisRes.error };

    uiState.lastParcelSummary = summary;
    uiState.lastGisMatches = gisMatches;

    const gushInp = getEl('me-insp-gush');
    const helkaInp = getEl('me-insp-helka');
    if (gushInp && summary.identity.gush) gushInp.value = summary.identity.gush;
    if (helkaInp && summary.identity.helka) helkaInp.value = summary.identity.helka;

    renderParcelInspector();

    const pbTag = gisMatches.inside.length > 0 ? ' · בתוך מתחם פינוי-בינוי מוכרז' : '';
    setStatus(
      'הושלמה בדיקת חלקה <strong>' + escapeHtml(summary.identity.parcelKey) + '</strong> (' +
      escapeHtml(summary.identity.settlement) + ') · ' + summary.dealsStats.totalRaw + ' עסקאות היסטוריות' + pbTag,
      gisMatches.inside.length > 0 ? 'success' : 'info'
    );
  }

  async function inspectByAddress() {
    if (!globalRoot.OverAPI) return;
    const city = getEl('me-insp-city') ? getEl('me-insp-city').value.trim() : '';
    const street = getEl('me-insp-street') ? getEl('me-insp-street').value.trim() : '';
    const number = getEl('me-insp-number') ? getEl('me-insp-number').value.trim() : '';

    if (!city || !street) {
      setStatus('יש להזין עיר ורחוב לחיפוש כתובת.', 'warn');
      return;
    }

    const btn = getEl('me-insp-btn-address');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'מחפש...';
    }
    setStatus('מאתר חלקה לפי כתובת <strong>' + escapeHtml(street + (number ? ' ' + number : '') + ', ' + city) + '</strong>...', 'info');

    const res = await globalRoot.OverAPI.lookupAddress({ city, street, number });
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'חפש כתובת';
    }

    if (!res.ok) {
      showOfflineFallback(res.error);
      return;
    }
    if (!res.first) {
      setStatus('לא נמצאה התאמה לכתובת "' + escapeHtml(street + (number ? ' ' + number : '') + ', ' + city) + '". נסה לבדוק איות או לחפש לפי גוש/חלקה.', 'warn');
      return;
    }

    await inspectParcelDossier(res.first);
  }

  async function inspectByGushHelka(overrideGush, overrideHelka) {
    if (!globalRoot.OverAPI) return;
    const gushInp = getEl('me-insp-gush');
    const helkaInp = getEl('me-insp-helka');
    const gush = overrideGush !== undefined ? String(overrideGush).trim() : (gushInp ? gushInp.value.trim() : '');
    const helka = overrideHelka !== undefined ? String(overrideHelka).trim() : (helkaInp ? helkaInp.value.trim() : '');

    if (!gush || !helka) {
      setStatus('יש להזין גם גוש וגם חלקה.', 'warn');
      return;
    }
    if (gushInp) gushInp.value = gush;
    if (helkaInp) helkaInp.value = helka;

    const btn = getEl('me-insp-btn-parcel');
    if (btn) {
      btn.disabled = true;
      btn.textContent = 'שולף...';
    }
    setStatus('שולף תיק חלקה עבור <strong>גוש ' + escapeHtml(gush) + ' חלקה ' + escapeHtml(helka) + '</strong>...', 'info');

    const res = await globalRoot.OverAPI.getParcelDossier(gush, helka);
    if (btn) {
      btn.disabled = false;
      btn.textContent = 'בדוק חלקה';
    }

    if (!res.ok) {
      showOfflineFallback(res.error);
      return;
    }
    if (!res.data) {
      setStatus('לא נמצאה חלקה ' + escapeHtml(gush + '/' + helka) + '.', 'warn');
      return;
    }

    await inspectParcelDossier(res.data);
  }

  function runInspectorSample(kind) {
    openInspector();
    if (kind === 'pb') {
      inspectByGushHelka('6204', '410');
    } else if (kind === 'renewed') {
      inspectByGushHelka('6203', '138');
    } else if (kind === 'regular') {
      const c = getEl('me-insp-city');
      const s = getEl('me-insp-street');
      const n = getEl('me-insp-number');
      if (c) c.value = 'רמת גן';
      if (s) s.value = 'ביאליק';
      if (n) n.value = '10';
      inspectByAddress();
    }
  }

  function renderParcelInspector() {
    const container = getEl('me-inspector-results');
    const summary = uiState.lastParcelSummary;
    const gis = uiState.lastGisMatches;
    if (!container || !summary) return;
    container.classList.remove('hidden');

    // 1. Pinui-Binui GIS Verdict Banner
    const gisEl = getEl('me-insp-gis-banner');
    if (gisEl) {
      if (gis && gis.inside && gis.inside.length > 0) {
        const cards = gis.inside.map(m => {
          const mult = m.unitMultiplier ? '×' + m.unitMultiplier.toFixed(2) : '—';
          const unitsTxt = m.existingUnits && m.proposedUnits
            ? (fmtNum(m.existingUnits) + ' ← ' + fmtNum(m.proposedUnits) + ' יח"ד (+' + fmtNum(m.addedUnits) + ', מכפיל ' + mult + ')')
            : 'נתוני יח"ד לא דווחו';
          const mavatBtn = m.mavatUrl
            ? '<a href="' + escapeHtml(m.mavatUrl) + '" target="_blank" rel="noopener noreferrer" class="px-2.5 py-1 rounded-md bg-white text-slate-950 hover:bg-slate-200 font-semibold transition">תכנית במבא"ת ↗</a>'
            : '';
          const govBtn = summary.identity.govMapUrl
            ? '<a href="' + escapeHtml(summary.identity.govMapUrl) + '" target="_blank" rel="noopener noreferrer" class="px-2.5 py-1 rounded-md bg-[#1a1d27] hover:bg-[#242836] text-slate-200 border border-[#2e3344] font-medium transition">GovMap ↗</a>'
            : '';
          return (
            '<div class="p-4 rounded-xl bg-emerald-500/[0.07] border border-emerald-500/40 space-y-2">' +
              '<div class="flex flex-wrap items-center justify-between gap-2">' +
                '<div class="flex flex-wrap items-center gap-2">' +
                  '<span class="w-2 h-2 rounded-full bg-emerald-400"></span>' +
                  '<span class="text-sm font-bold text-white">מתחם התחדשות עירונית מוכרז (GIS): ' + escapeHtml(m.name) + '</span>' +
                  '<span class="text-[11px] px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30 font-medium">' + escapeHtml(m.track) + (m.subTrack ? ' · ' + escapeHtml(m.subTrack) : '') + '</span>' +
                '</div>' +
                '<div class="flex items-center gap-2 text-xs">' + mavatBtn + govBtn + '</div>' +
              '</div>' +
              '<div class="flex flex-wrap gap-x-5 gap-y-1 text-xs text-slate-300 tnum">' +
                '<span><strong class="text-slate-100">יח"ד:</strong> ' + unitsTxt + '</span>' +
                (m.planName ? '<span><strong class="text-slate-100">תכנית:</strong> ' + escapeHtml(m.planName) + '</span>' : '') +
                (m.approvalDate ? '<span><strong class="text-slate-100">תאריך תוקף:</strong> ' + escapeHtml(m.approvalDate) + '</span>' : '') +
              '</div>' +
            '</div>'
          );
        }).join('');
        gisEl.innerHTML = cards;
      } else {
        const nearbyHtml = gis && gis.nearby && gis.nearby.length > 0
          ? '<div class="mt-2 pt-2 border-t border-[#22252f] text-[11px] text-slate-400 flex flex-wrap items-center gap-2"><span>מתחמי פ"ב מוכרזים בטווח 500 מ׳:</span>' +
            gis.nearby.map(n => {
              const mult = n.unitMultiplier ? ' (×' + n.unitMultiplier.toFixed(1) + ')' : '';
              return '<span class="px-2 py-0.5 rounded bg-[#0a0b0f] border border-[#262a36] text-slate-300 tnum">' +
                escapeHtml(n.name) + mult + ' · ~' + n.distanceMeters + ' מ׳' +
                (n.mavatUrl ? ' <a href="' + escapeHtml(n.mavatUrl) + '" target="_blank" rel="noopener noreferrer" class="text-indigo-400 hover:underline mr-1">מבא"ת ↗</a>' : '') +
              '</span>';
            }).join('') + '</div>'
          : '';
        gisEl.innerHTML =
          '<div class="p-3.5 rounded-xl bg-[#13151c] border border-[#22252f] text-xs text-slate-300">' +
            '<div class="flex flex-wrap items-center justify-between gap-2">' +
              '<div class="flex items-center gap-2"><span class="w-1.5 h-1.5 rounded-full bg-slate-500"></span><span>החלקה אינה נמצאת בתוך פוליגון פינוי-בינוי מוכרז (נבדקו ' + (gis ? gis.totalChecked : 0) + ' מתחמים ברדיוס ~500 מ׳).</span></div>' +
              (summary.identity.govMapUrl ? '<a href="' + escapeHtml(summary.identity.govMapUrl) + '" target="_blank" rel="noopener noreferrer" class="px-2.5 py-1 rounded-md bg-[#1a1d27] hover:bg-[#242836] text-slate-200 border border-[#2e3344] font-medium">GovMap ↗</a>' : '') +
            '</div>' +
            nearbyHtml +
          '</div>';
      }
    }

    // 2. Deal-based Renewal Signals
    const sigEl = getEl('me-insp-renewal-signals');
    if (sigEl) {
      const rs = summary.renewalSignals;
      const pills = [];
      if (rs.hasCombinationDeal) {
        pills.push(
          '<span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-amber-500/10 text-amber-300 border border-amber-500/30 font-medium"><span class="w-1.5 h-1.5 rounded-full bg-amber-400"></span>זוהו ' +
          rs.combinationCount + ' עסקאות קומבינציה בחלקה (אות התחדשות עירונית)</span>'
        );
      }
      if (rs.isMixedEra) {
        pills.push(
          '<span class="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-md bg-indigo-500/10 text-indigo-300 border border-indigo-500/30 font-medium tnum"><span class="w-1.5 h-1.5 rounded-full bg-indigo-400"></span>מעבר התחדשות עירונית היסטורי בבניין: ' +
          rs.minYearBuilt + ' ← ' + rs.maxYearBuilt + '</span>'
        );
      }
      if (pills.length > 0) {
        sigEl.innerHTML = pills.join(' ');
        sigEl.classList.remove('hidden');
      } else {
        sigEl.innerHTML = '';
        sigEl.classList.add('hidden');
      }
    }

    // 3. Dossier KPI Cards
    const id = summary.identity;
    const gaz = summary.gazetteer;
    const soc = summary.socioEconomic;
    const pr = summary.dealsStats.recentPricing;

    const elIdVal = getEl('me-insp-identity-val');
    const elIdMeta = getEl('me-insp-identity-meta');
    const elGovLink = getEl('me-insp-govmap-link');
    if (elIdVal) elIdVal.textContent = 'גוש ' + id.gush + ' / חלקה ' + id.helka;
    if (elIdMeta) {
      const addrTxt = id.addresses.length > 0 ? id.addresses.slice(0, 3).join(', ') : (id.streets.join(', ') || 'ללא כתובת רשומה');
      const areaTxt = id.legalArea ? ' · מגרש ' + fmtNum(id.legalArea) + ' מ"ר' : '';
      elIdMeta.textContent = (id.settlement ? id.settlement + ' · ' : '') + addrTxt + areaTxt;
    }
    if (elGovLink) {
      elGovLink.href = id.govMapUrl || '#';
      elGovLink.classList.toggle('hidden', !id.govMapUrl);
    }

    const elGazVal = getEl('me-insp-gaz-val');
    const elGazMeta = getEl('me-insp-gaz-meta');
    if (elGazVal) {
      elGazVal.textContent = (gaz.dwellings !== null ? fmtNum(gaz.dwellings) + ' יח"ד' : '—') +
        (gaz.floorsMax !== null ? ' · ' + gaz.floorsMax + ' קומות' : '');
    }
    if (elGazMeta) {
      const ybTxt = gaz.buildingYearMin
        ? (gaz.buildingYearMax && gaz.buildingYearMax !== gaz.buildingYearMin
          ? 'שנות בנייה: ' + gaz.buildingYearMin + '–' + gaz.buildingYearMax
          : 'שנת בנייה: ' + gaz.buildingYearMin)
        : 'שנת בנייה לא דווחה במרשם';
      elGazMeta.textContent = ybTxt;
    }

    const elSocVal = getEl('me-insp-socio-val');
    const elSocMeta = getEl('me-insp-socio-meta');
    if (elSocVal) elSocVal.textContent = soc.eshkol !== null ? 'אשכול ' + soc.eshkol + ' / 10' : '—';
    if (elSocMeta) {
      elSocMeta.textContent = soc.population !== null
        ? 'אוכלוסיית אזור סטטיסטי: ' + fmtNum(soc.population)
        : 'נתון למ"ס לא זמין';
    }

    const elPriceVal = getEl('me-insp-price-val');
    const elPriceMeta = getEl('me-insp-price-meta');
    const btnInjPrice = getEl('me-insp-btn-inject-price');
    if (elPriceVal) elPriceVal.textContent = pr && pr.medianPrice ? fmtILSLocal(pr.medianPrice) : '—';
    if (elPriceMeta) {
      elPriceMeta.textContent = pr && pr.count > 0
        ? (pr.medianPricePerSqm ? fmtILSLocal(pr.medianPricePerSqm) + '/מ"ר · ' : '') +
          pr.count + ' עסקאות אחרונות (מתוך ' + summary.dealsStats.totalRaw + ')'
        : 'אין עסקאות דירה נקיות (' + summary.dealsStats.totalRaw + ' שורות)';
    }
    if (btnInjPrice) {
      btnInjPrice.classList.toggle('hidden', !(pr && pr.medianPrice));
    }

    // 4. Deal Timeline Table
    const cntEl = getEl('me-insp-deals-count');
    if (cntEl) cntEl.textContent = '(' + summary.timeline.length + ' עסקאות)';

    const tbody = getEl('me-insp-deals-tbody');
    if (tbody) {
      if (summary.timeline.length === 0) {
        tbody.innerHTML = '<tr><td colspan="7" class="py-4 text-center text-slate-500">אין היסטוריית עסקאות רשומה לחלקה זו</td></tr>';
      } else {
        tbody.innerHTML = summary.timeline.slice(0, 40).map(d => {
          const isComb = d.nature === globalRoot.MarketEngine.COMBINATION_NATURE;
          const rowCls = isComb ? 'bg-amber-500/[0.06] tnum' : 'hover:bg-white/[0.02] tnum';
          const natureBadge = isComb
            ? '<span class="px-1.5 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30 font-medium">קומבינציה</span>'
            : escapeHtml(d.nature || '—');
          const partialTag = d.portion > 0 && d.portion < 0.95
            ? ' <span class="text-[10px] text-amber-400">(' + Math.round(d.portion * 100) + '%)</span>'
            : '';
          return (
            '<tr class="' + rowCls + '">' +
              '<td class="py-2 px-2.5 text-slate-400 whitespace-nowrap">' + escapeHtml(d.dateIso || '—') + '</td>' +
              '<td class="py-2 px-2.5 text-slate-200">' + natureBadge + partialTag + '</td>' +
              '<td class="py-2 px-2.5 text-slate-300">' + (d.rooms > 0 ? d.rooms : '—') + '</td>' +
              '<td class="py-2 px-2.5 text-slate-300">' + (d.areaSqm > 0 ? Math.round(d.areaSqm) + ' מ"ר' : '—') + '</td>' +
              '<td class="py-2 px-2.5 text-slate-400">' + (d.yearBuilt > 0 ? d.yearBuilt : '—') + '</td>' +
              '<td class="py-2 px-2.5 font-semibold text-white">' + fmtILSLocal(d.amount) + '</td>' +
              '<td class="py-2 px-2.5 text-emerald-400">' + (d.pricePerSqm > 0 ? fmtILSLocal(d.pricePerSqm) : '—') + '</td>' +
            '</tr>'
          );
        }).join('');
      }
    }
  }

  function injectParcelPrice() {
    const pr = uiState.lastParcelSummary && uiState.lastParcelSummary.dealsStats.recentPricing;
    if (!pr || !pr.medianPrice) return;
    const res = injectIntoSimulator({ propertyPrice: pr.medianPrice });
    if (res.injected) {
      const msg = 'שווי הנכס מהחלקה הוזרק לסימולטור: ' + fmtILSLocal(res.applied.propertyPrice);
      setStatus(msg, 'success');
      if (typeof globalRoot.switchWorkspace === 'function') globalRoot.switchWorkspace('simulator');
      if (typeof globalRoot.showSimToast === 'function') globalRoot.showSimToast(msg);
    }
  }

  function init() {
    const cityInp = getEl('me-city');
    if (cityInp) {
      cityInp.addEventListener('change', function () {
        loadAreasForCity(cityInp.value);
      });
    }

    const csvInp = getEl('me-csv-input');
    if (csvInp) {
      csvInp.addEventListener('change', function (e) {
        const file = e.target.files && e.target.files[0];
        if (file) handleCsvFile(file);
      });
    }

    ['me-old-rooms', 'me-new-rooms', 'me-chk-legacy', 'me-chk-exclude-partial', 'me-years', 'me-pb-extra-sqm', 'me-pb-offplan-discount', 'me-pb-inject-percentile'].forEach(function (id) {
      const el = getEl(id);
      if (!el) return;
      el.addEventListener('change', function () {
        if (uiState.rawDeals && (uiState.sourceMode === 'csv' || id !== 'me-years')) {
          reanalyzeLoadedData();
        }
      });
    });

    populateCitiesDatalist(POPULAR_CITIES);
  }

  if (typeof globalRoot.addEventListener === 'function') {
    globalRoot.addEventListener('DOMContentLoaded', init);
  }

  return {
    uiState,
    togglePanel,
    setSourceMode,
    setExtraSqm,
    selectPercentile,
    clearNeighbourhood,
    openInspector,
    loadAreasForCity,
    runLiveAnalysis,
    openCsvPicker,
    handleCsvFile,
    reanalyzeLoadedData,
    injectIntoSimulator,
    injectCurrentResults,
    inspectByAddress,
    inspectByGushHelka,
    runInspectorSample,
    injectParcelPrice,
    init
  };
});
