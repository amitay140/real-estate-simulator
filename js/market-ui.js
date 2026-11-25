/**
 * js/market-ui.js
 * Connects MarketEngine + OverAPI to the simulator's "חוקר שוק אמת" panel.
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
    open: false,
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

  function setStatus(msg, tone) {
    const el = getEl('me-status-banner');
    if (!el) return;
    if (!msg) {
      el.classList.add('hidden');
      el.innerHTML = '';
      return;
    }
    const tones = {
      info: 'bg-blue-950/70 border-blue-500/40 text-blue-200',
      success: 'bg-emerald-950/70 border-emerald-500/40 text-emerald-200',
      warn: 'bg-amber-950/70 border-amber-500/40 text-amber-200',
      error: 'bg-rose-950/70 border-rose-500/40 text-rose-200'
    };
    el.className = 'p-2.5 rounded-xl border text-xs flex flex-wrap items-center justify-between gap-2 ' + (tones[tone] || tones.info);
    el.innerHTML = msg;
    el.classList.remove('hidden');
  }

  function togglePanel(forceOpen) {
    const body = getEl('market-explorer-body');
    const icn = getEl('icn-toggle-market');
    const lbl = getEl('lbl-toggle-market');
    if (!body) return;

    uiState.open = typeof forceOpen === 'boolean' ? forceOpen : !uiState.open;
    if (uiState.open) {
      body.classList.remove('hidden');
      if (icn) icn.textContent = '▲';
      if (lbl) lbl.textContent = 'סגור חוקר שוק';
      ensureLiveBootstrapped();
    } else {
      body.classList.add('hidden');
      if (icn) icn.textContent = '▼';
      if (lbl) lbl.textContent = 'פתח חוקר שוק אמת';
    }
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

    const inactiveCls = 'px-3 py-1 rounded-lg text-xs font-bold transition text-slate-400 hover:text-white';
    if (btnLive) btnLive.className = uiState.sourceMode === 'live' ? 'px-3 py-1 rounded-lg text-xs font-bold transition bg-emerald-600 text-white shadow' : inactiveCls;
    if (btnCsv) btnCsv.className = uiState.sourceMode === 'csv' ? 'px-3 py-1 rounded-lg text-xs font-bold transition bg-amber-600 text-white shadow' : inactiveCls;
    if (btnInsp) btnInsp.className = uiState.sourceMode === 'inspector' ? 'px-3 py-1 rounded-lg text-xs font-bold transition bg-blue-600 text-white shadow' : inactiveCls;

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

  async function loadAreasForCity(cityName) {
    const sel = getEl('me-neighbourhood');
    if (!sel || !globalRoot.OverAPI) return;
    const city = String(cityName || '').trim();
    if (!city) return;

    uiState.lastCityLoadedAreas = city;
    sel.innerHTML = '<option value="">טוען שכונות...</option>';
    sel.disabled = true;

    const res = await globalRoot.OverAPI.getAreas(city);
    sel.disabled = false;

    if (!res.ok) {
      sel.innerHTML = '<option value="">כל העיר (לא ניתן לטעון שכונות)</option>';
      showOfflineFallback(res.error);
      return;
    }

    const neighbourhoods = (res.data.neighbourhoods || [])
      .slice()
      .sort((a, b) => (b.parcels || 0) - (a.parcels || 0));

    sel.innerHTML = '<option value="">כל העיר (ללא סינון שכונה)</option>';
    let hasHillel = false;
    for (let i = 0; i < neighbourhoods.length; i++) {
      const n = neighbourhoods[i];
      if (!n || !n.name) continue;
      if (n.name === 'הלל') hasHillel = true;
      const opt = document.createElement('option');
      opt.value = n.name;
      opt.textContent = n.name + (n.parcels ? ' (' + n.parcels + ' חלקות)' : '');
      sel.appendChild(opt);
    }

    if (city === 'רמת גן' && hasHillel) {
      sel.value = 'הלל';
    }
  }

  function showOfflineFallback(reason) {
    setStatus(
      '<span>⚠️ לא ניתן להתחבר לשרת <strong>over.org.il</strong> (' +
      String(reason || 'אין חיבור') +
      '). ניתן לעבוד באופן מלא באופליין עם קובץ CSV (כגון <code>8600.csv</code>):</span>' +
      '<button type="button" onclick="MarketUI.openCsvPicker()" class="px-2.5 py-1 rounded-lg bg-amber-600 hover:bg-amber-500 text-white font-bold transition">📂 טען CSV מקומי</button>',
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
        b.className = 'px-2 py-0.5 rounded text-[11px] font-bold bg-blue-600 text-white border border-blue-400';
      } else {
        b.className = 'px-2 py-0.5 rounded text-[11px] font-bold bg-slate-800 text-slate-300 border border-slate-700 hover:bg-slate-700';
      }
    });
    if (uiState.rawDeals) reanalyzeLoadedData();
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
      btn.textContent = '⏳ שולף עסקאות...';
    }
    setStatus('⏳ שולף עסקאות אמיתיות מ-over.org.il עבור <strong>' + city + (neighbourhood ? ' — ' + neighbourhood : '') + '</strong>...', 'info');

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
          setStatus('⏳ נשלפו ' + p.fetched + ' מתוך ' + p.total + ' עסקאות (עמוד ' + p.page + ')...', 'info');
        }
      }),
      globalRoot.OverAPI.getSeries(seriesParams)
    ]);

    if (btn) {
      btn.disabled = false;
      btn.textContent = '🔍 שלוף ונתח שוק';
    }

    if (!dealsRes.ok) {
      showOfflineFallback(dealsRes.error);
      return;
    }

    uiState.rawDeals = dealsRes.data;
    uiState.seriesData = seriesRes.ok ? seriesRes.data : null;
    uiState.lastContextLabel = city + (neighbourhood ? ' · שכונת ' + neighbourhood : ' · כלל העיר') + (dealsRes.fromCache ? ' (מטמון)' : '');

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
    setStatus('⏳ קורא ומנקה את הקובץ <strong>' + file.name + '</strong> מקומית בדפדפן...', 'info');

    const reader = new FileReader();
    reader.onload = function (ev) {
      try {
        const text = String(ev.target.result || '');
        const t0 = Date.now();
        const rows = globalRoot.MarketEngine.parseCSV(text);
        const elapsed = Date.now() - t0;
        uiState.rawDeals = rows;
        uiState.seriesData = null;
        uiState.lastContextLabel = 'קובץ מקומי: ' + file.name + ' (' + rows.length.toLocaleString('he-IL') + ' שורות, ' + elapsed + 'ms)';
        const lbl = getEl('me-csv-filename');
        if (lbl) lbl.textContent = file.name + ' (' + rows.length.toLocaleString('he-IL') + ' שורות)';
        reanalyzeLoadedData();
      } catch (err) {
        setStatus('❌ שגיאה בפענוח קובץ ה-CSV: ' + (err && err.message ? err.message : err), 'error');
      }
    };
    reader.onerror = function () {
      setStatus('❌ לא ניתן לקרוא את קובץ ה-CSV.', 'error');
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
      '✅ הושלם ניתוח עבור <strong>' + uiState.lastContextLabel + '</strong> — ' +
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
        '<span class="px-2 py-0.5 rounded-full bg-slate-800 text-slate-200 border border-slate-700 font-bold">גולמי: ' + fmtNum(s.raw) + '</span>',
        '<span class="text-slate-500">→</span>',
        '<span class="px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 font-bold">נקי: ' + fmtNum(s.clean) + '</span>',
        '<span class="px-2 py-0.5 rounded-full bg-blue-500/15 text-blue-300 border border-blue-500/30">🔗 מוזגו פיצולים: ' + fmtNum(s.mergedSplits) + '</span>',
        '<span class="px-2 py-0.5 rounded-full bg-slate-800/80 text-slate-300 border border-slate-700">🏢 לא-מגורים: ' + fmtNum(s.droppedNonApt) + '</span>',
        '<span class="px-2 py-0.5 rounded-full bg-slate-800/80 text-slate-300 border border-slate-700">✂️ חלקיות: ' + fmtNum(s.droppedPartial) + '</span>',
        '<span class="px-2 py-0.5 rounded-full bg-slate-800/80 text-slate-300 border border-slate-700">📉 חריגים (IQR): ' + fmtNum(s.droppedOutliers) + '</span>',
        s.combinationDeals > 0
          ? '<span class="px-2 py-0.5 rounded-full bg-amber-500/20 text-amber-300 border border-amber-500/40 font-semibold">🏗️ קומבינציה (אות התחדשות): ' + fmtNum(s.combinationDeals) + '</span>'
          : ''
      ].join(' ');
    }

    // PB Highlight Card
    const pb = uiState.lastAnalysis.pbComparison;
    const oldRoomLabel = pb.oldRooms === 'all' ? 'כל החדרים' : pb.oldRooms + ' חד׳';
    const newRoomLabel = pb.newRooms === 'all' ? 'כל החדרים' : pb.newRooms + ' חד׳';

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

    const real = pb.realistic || {};
    const fmtSignPct = (v) => (v !== null && v !== undefined && Number.isFinite(v))
      ? ((v >= 0 ? '+' : '') + v.toFixed(1) + '%')
      : '—';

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
        ? 'דירת תמורה משוערת (' + targetAreaShow + ' מ"ר · ' + ppsqmShow + ') · n=' + pb.new.count
        : 'חדש (2015+, ' + newRoomLabel + ') · n=' + pb.new.count;
    }

    const confLabels = {
      high: 'מובהקות גבוהה',
      medium: 'מובהקות בינונית',
      low: 'מדגם קטן',
      none: 'אין מספיק עסקאות'
    };

    const primaryUplift = real.p50 !== null && real.p50 !== undefined ? real.p50 : pb.upliftPct;
    if (elUplift) {
      elUplift.textContent = fmtSignPct(primaryUplift);
    }
    if (elUpliftMeta) {
      const yearsBadge = real.sameYearMatched && real.matchedYears && real.matchedYears.length > 0
        ? 'מותאם שנים: ' + real.matchedYears.slice().reverse().join(', ')
        : 'חישוב כולל (ללא חפיפת שנה)';
      elUpliftMeta.textContent = 'תקן 21 (+' + (real.extraInteriorSqm || 12) + ' מ"ר) · ' + yearsBadge + ' · ' + (confLabels[pb.confidence] || '');
    }

    if (elPercentiles) {
      if (real.p50 !== null && real.p50 !== undefined) {
        elPercentiles.innerHTML = [
          '<span class="px-2 py-0.5 rounded-md bg-amber-500/15 text-amber-300 border border-amber-500/30" title="רבעון תחתון: מייצג בניינים שבהם פ״ב כבר מגולם במחיר">P25 שמרני: <strong>' + fmtSignPct(real.p25) + '</strong></span>',
          '<span class="px-2 py-0.5 rounded-md bg-blue-500/20 text-blue-200 border border-blue-400/40 font-bold" title="חציון העסקאות בשכונה לפי תוספת השטח שנבחרה">P50 חציון: ' + fmtSignPct(real.p50) + '</span>',
          '<span class="px-2 py-0.5 rounded-md bg-emerald-500/15 text-emerald-300 border border-emerald-500/30" title="רבעון עליון: שיכונים זולים בשלב מוקדם (סיכון גבוה יותר)">P75 מוקדם: <strong>' + fmtSignPct(real.p75) + '</strong></span>',
          '<span class="px-2 py-0.5 rounded-md bg-slate-800 text-slate-400 border border-slate-700" title="פער מחיר חציוני גולמי בין ישן לחדש ללא נרמול שטח">פער שוק גולמי: ' + fmtSignPct(pb.upliftPct) + '</span>'
        ].join(' ');
        elPercentiles.classList.remove('hidden');
      } else {
        elPercentiles.innerHTML = '';
        elPercentiles.classList.add('hidden');
      }
    }

    if (elWarnings) {
      const warns = Array.isArray(pb.warnings) ? pb.warnings : [];
      if (warns.length > 0) {
        const warnHtml = warns.map(function (w) {
          if (w.code === 'area_gap_inflation') {
            return '<span class="px-2 py-0.5 rounded-md bg-amber-950/80 text-amber-200 border border-amber-500/40">⚠️ פער שטח גולמי גדול (+' + w.rawAreaDiff + ' מ"ר מול +' + w.extraSqm + ' מ"ר בתמורה) — החישוב הריאלי מנרמל זאת</span>';
          }
          if (w.code === 'high_offplan_share') {
            return '<span class="px-2 py-0.5 rounded-md bg-purple-950/80 text-purple-200 border border-purple-500/40">⚠️ ' + w.offPlanPct + '% מהחדשות הן על הנייר (ייתכן מימון 20/80 מגולם במחיר)</span>';
          }
          if (w.code === 'year_skew') {
            return '<span class="px-2 py-0.5 rounded-md bg-rose-950/80 text-rose-200 border border-rose-500/40">⚠️ אין חפיפת שנים מלאה בין ישן לחדש (פער תאריכים עלול להטות תשואה)</span>';
          }
          if (w.code === 'hope_value_spread') {
            return '<span class="px-2 py-0.5 rounded-md bg-amber-950/80 text-amber-200 border border-amber-500/40">⚠️ פיזור מחיר רחב בישנות (' + fmtILSLocal(w.q1Ppsqm) + '–' + fmtILSLocal(w.q3Ppsqm) + '/מ"ר) — ערבוב בניינים מאושרי פ"ב מול מוקדמים (בדוק P25)</span>';
          }
          return '';
        }).filter(Boolean).join(' ');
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
        elSeries.textContent = 'לא זמין במצב CSV מקומי / מדגם קטן';
      }
    }

    if (btnInject) {
      const canInject = pb.old.medianPrice !== null || uiState.lastAnalysis.buckets.all.medianPrice !== null;
      btnInject.disabled = !canInject;
    }

    // Comparison Table
    const tbody = getEl('me-comparison-tbody');
    if (tbody) {
      const b = uiState.lastAnalysis.buckets;
      const rows = [
        { label: 'ישן (≤ 1980 — פוטנציאל פ"ב)', data: b.old, cls: 'text-amber-300' },
        { label: 'ביניים (1981–2014)', data: b.mid, cls: 'text-slate-200' },
        { label: 'חדש יד 2 (2015+)', data: b.new_yad2, cls: 'text-emerald-300' },
        { label: 'על הנייר / קבלן', data: b.off_plan, cls: 'text-purple-300' },
        { label: 'סה"כ עסקאות נקיות', data: b.all, cls: 'text-blue-300 font-bold' }
      ];
      tbody.innerHTML = rows.map(r => (
        '<tr class="hover:bg-slate-800/40">' +
          '<td class="py-1.5 px-2 font-medium ' + r.cls + '">' + r.label + '</td>' +
          '<td class="py-1.5 px-2 text-slate-300">' + fmtNum(r.data.count) + '</td>' +
          '<td class="py-1.5 px-2 font-bold text-white">' + fmtILSLocal(r.data.medianPrice) + '</td>' +
          '<td class="py-1.5 px-2 text-slate-300">' + (r.data.medianArea ? Math.round(r.data.medianArea) + ' מ"ר' : '—') + '</td>' +
          '<td class="py-1.5 px-2 text-emerald-300 font-semibold">' + (r.data.medianPricePerSqm ? fmtILSLocal(r.data.medianPricePerSqm) : '—') + '</td>' +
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
      setStatus('⚡ הוזרק לסימולטור ונשמר! (' + parts.join(' | ') + ')', 'success');
    }
  }

  // --- Phase 3: Building / Address Inspector & Pinui-Binui GIS Detector ---
  function escapeHtml(str) {
    return String(str || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  async function inspectParcelDossier(dossier) {
    if (!dossier || !dossier.identity || !globalRoot.OverAPI || !globalRoot.MarketEngine) {
      setStatus('⚠️ לא נמצא תיק חלקה עבור החיפוש שהוזן.', 'warn');
      return;
    }

    const gush = dossier.identity.gush;
    const helka = dossier.identity.helka;
    const pt = dossier.identity.point || {};

    setStatus('⏳ שולף היסטוריית עסקאות ופוליגוני התחדשות עירונית (GIS) עבור גוש ' + gush + ' חלקה ' + helka + '...', 'info');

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

    // Sync gush/helka fields for easy inspection
    const gushInp = getEl('me-insp-gush');
    const helkaInp = getEl('me-insp-helka');
    if (gushInp && summary.identity.gush) gushInp.value = summary.identity.gush;
    if (helkaInp && summary.identity.helka) helkaInp.value = summary.identity.helka;

    renderParcelInspector();

    const pbTag = gisMatches.inside.length > 0
      ? ' · 🏗️ בתוך מתחם פינוי-בינוי מוכרז!'
      : '';
    setStatus(
      '✅ הושלמה בדיקת חלקה <strong>' + escapeHtml(summary.identity.parcelKey) + '</strong> (' +
      escapeHtml(summary.identity.settlement) + ') — ' + summary.dealsStats.totalRaw + ' עסקאות היסטוריות' + pbTag,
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
      btn.textContent = '⏳ מחפש...';
    }
    setStatus('⏳ מאתר חלקה לפי כתובת <strong>' + escapeHtml(street + (number ? ' ' + number : '') + ', ' + city) + '</strong>...', 'info');

    const res = await globalRoot.OverAPI.lookupAddress({ city, street, number });
    if (btn) {
      btn.disabled = false;
      btn.textContent = '🔍 חפש כתובת';
    }

    if (!res.ok) {
      showOfflineFallback(res.error);
      return;
    }
    if (!res.first) {
      setStatus('⚠️ לא נמצאה התאמה לכתובת "' + escapeHtml(street + (number ? ' ' + number : '') + ', ' + city) + '". נסה לבדוק איות או לחפש לפי גוש/חלקה.', 'warn');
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
      btn.textContent = '⏳ שולף...';
    }
    setStatus('⏳ שולף תיק חלקה עבור <strong>גוש ' + escapeHtml(gush) + ' חלקה ' + escapeHtml(helka) + '</strong>...', 'info');

    const res = await globalRoot.OverAPI.getParcelDossier(gush, helka);
    if (btn) {
      btn.disabled = false;
      btn.textContent = '🔍 בדוק גוש/חלקה';
    }

    if (!res.ok) {
      showOfflineFallback(res.error);
      return;
    }
    if (!res.data) {
      setStatus('⚠️ לא נמצאה חלקה ' + escapeHtml(gush + '/' + helka) + '.', 'warn');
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
            ? (fmtNum(m.existingUnits) + ' → ' + fmtNum(m.proposedUnits) + ' יח"ד (+' + fmtNum(m.addedUnits) + ', מכפיל ' + mult + ')')
            : 'נתוני יח"ד לא דווחו';
          const mavatBtn = m.mavatUrl
            ? '<a href="' + escapeHtml(m.mavatUrl) + '" target="_blank" rel="noopener noreferrer" class="px-2.5 py-1 rounded-lg bg-blue-600 hover:bg-blue-500 text-white font-bold transition">📄 תכנית במבא"ת</a>'
            : '';
          const govBtn = summary.identity.govMapUrl
            ? '<a href="' + escapeHtml(summary.identity.govMapUrl) + '" target="_blank" rel="noopener noreferrer" class="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-emerald-300 border border-emerald-500/40 font-bold transition">🗺️ GovMap</a>'
            : '';
          return (
            '<div class="p-3 rounded-xl bg-emerald-950/70 border-2 border-emerald-400/60 space-y-1.5">' +
              '<div class="flex flex-wrap items-center justify-between gap-2">' +
                '<div class="flex items-center gap-2">' +
                  '<span class="text-base">🏗️</span>' +
                  '<span class="text-sm font-extrabold text-emerald-300">בתוך מתחם התחדשות עירונית מוכרז (GIS): ' + escapeHtml(m.name) + '</span>' +
                  '<span class="text-[11px] px-2 py-0.5 rounded-full bg-emerald-500/20 text-emerald-200 border border-emerald-400/40 font-bold">' + escapeHtml(m.track) + (m.subTrack ? ' · ' + escapeHtml(m.subTrack) : '') + '</span>' +
                '</div>' +
                '<div class="flex items-center gap-1.5 text-xs">' + mavatBtn + govBtn + '</div>' +
              '</div>' +
              '<div class="flex flex-wrap gap-x-4 gap-y-1 text-xs text-slate-200">' +
                '<span><strong>יח"ד:</strong> ' + unitsTxt + '</span>' +
                (m.planName ? '<span><strong>תכנית:</strong> ' + escapeHtml(m.planName) + '</span>' : '') +
                (m.approvalDate ? '<span><strong>תאריך תוקף:</strong> ' + escapeHtml(m.approvalDate) + '</span>' : '') +
              '</div>' +
            '</div>'
          );
        }).join('');
        gisEl.innerHTML = cards;
      } else {
        const nearbyHtml = gis && gis.nearby && gis.nearby.length > 0
          ? '<div class="mt-1.5 text-[11px] text-slate-300"><strong>מתחמי פ"ב מוכרזים בקרבת מקום (עד 500 מ׳):</strong> ' +
            gis.nearby.map(n => {
              const mult = n.unitMultiplier ? ' (×' + n.unitMultiplier.toFixed(1) + ')' : '';
              return '<span class="inline-block ml-2 px-2 py-0.5 rounded-md bg-slate-800 border border-slate-700">' +
                escapeHtml(n.name) + mult + ' · ~' + n.distanceMeters + ' מ׳' +
                (n.mavatUrl ? ' <a href="' + escapeHtml(n.mavatUrl) + '" target="_blank" rel="noopener noreferrer" class="text-blue-400 underline">מבא"ת</a>' : '') +
              '</span>';
            }).join('') + '</div>'
          : '';
        gisEl.innerHTML =
          '<div class="p-3 rounded-xl bg-slate-900/80 border border-slate-700 text-xs text-slate-300">' +
            '<div class="flex flex-wrap items-center justify-between gap-2">' +
              '<span>ℹ️ <strong>החלקה אינה נמצאת בתוך פוליגון פינוי-בינוי מוכרז</strong> (נבדקו ' + (gis ? gis.totalChecked : 0) + ' מתחמים ברדיוס ~500 מ׳).</span>' +
              (summary.identity.govMapUrl ? '<a href="' + escapeHtml(summary.identity.govMapUrl) + '" target="_blank" rel="noopener noreferrer" class="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-blue-300 border border-slate-600 font-semibold">🗺️ פתח ב-GovMap</a>' : '') +
            '</div>' +
            nearbyHtml +
          '</div>';
      }
    }

    // 2. Deal-based Renewal Signals (קומבינציה + Mixed-Era)
    const sigEl = getEl('me-insp-renewal-signals');
    if (sigEl) {
      const rs = summary.renewalSignals;
      const pills = [];
      if (rs.hasCombinationDeal) {
        pills.push(
          '<span class="px-2.5 py-1 rounded-lg bg-amber-500/20 text-amber-200 border border-amber-400/40 font-bold">🏗️ זוהו ' +
          rs.combinationCount + ' עסקאות קומבינציה בחלקה (אות התחדשות עירונית!)</span>'
        );
      }
      if (rs.isMixedEra) {
        pills.push(
          '<span class="px-2.5 py-1 rounded-lg bg-purple-500/20 text-purple-200 border border-purple-400/40 font-bold">🔄 מעבר התחדשות עירונית היסטורי בבניין: שנות בנייה ' +
          rs.minYearBuilt + ' → ' + rs.maxYearBuilt + ' (תמ"א 38/2 או פינוי-בינוי שבוצע)</span>'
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
      const areaTxt = id.legalArea ? ' · שטח מגרש: ' + fmtNum(id.legalArea) + ' מ"ר' : '';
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
          pr.count + ' עסקאות דירה אחרונות (מתוך ' + summary.dealsStats.totalRaw + ')'
        : 'אין עסקאות דירה נקיות בחלקה (' + summary.dealsStats.totalRaw + ' שורות גולמיות)';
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
        tbody.innerHTML = '<tr><td colspan="7" class="py-3 text-center text-slate-400">אין היסטוריית עסקאות רשומה לחלקה זו</td></tr>';
      } else {
        tbody.innerHTML = summary.timeline.slice(0, 40).map(d => {
          const isComb = d.nature === globalRoot.MarketEngine.COMBINATION_NATURE;
          const rowCls = isComb ? 'bg-amber-950/40' : 'hover:bg-slate-800/40';
          const natureBadge = isComb
            ? '<span class="px-1.5 py-0.5 rounded bg-amber-500/25 text-amber-300 font-bold">🏗️ קומבינציה</span>'
            : escapeHtml(d.nature || '—');
          const partialTag = d.portion > 0 && d.portion < 0.95
            ? ' <span class="text-[10px] text-amber-400">(' + Math.round(d.portion * 100) + '%)</span>'
            : '';
          return (
            '<tr class="' + rowCls + '">' +
              '<td class="py-1.5 px-2 text-slate-300 whitespace-nowrap">' + escapeHtml(d.dateIso || '—') + '</td>' +
              '<td class="py-1.5 px-2">' + natureBadge + partialTag + '</td>' +
              '<td class="py-1.5 px-2 text-slate-300">' + (d.rooms > 0 ? d.rooms : '—') + '</td>' +
              '<td class="py-1.5 px-2 text-slate-300">' + (d.areaSqm > 0 ? Math.round(d.areaSqm) + ' מ"ר' : '—') + '</td>' +
              '<td class="py-1.5 px-2 text-slate-300">' + (d.yearBuilt > 0 ? d.yearBuilt : '—') + '</td>' +
              '<td class="py-1.5 px-2 font-bold text-white">' + fmtILSLocal(d.amount) + '</td>' +
              '<td class="py-1.5 px-2 text-emerald-300">' + (d.pricePerSqm > 0 ? fmtILSLocal(d.pricePerSqm) : '—') + '</td>' +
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
      setStatus('⚡ שווי הנכס מהחלקה הוזרק לסימולטור: ' + fmtILSLocal(res.applied.propertyPrice), 'success');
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

    // Re-run pure local analysis instantly when room/filter/תקן 21 controls change on loaded data
    ['me-old-rooms', 'me-new-rooms', 'me-chk-legacy', 'me-chk-exclude-partial', 'me-years', 'me-pb-extra-sqm', 'me-pb-offplan-discount'].forEach(function (id) {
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
