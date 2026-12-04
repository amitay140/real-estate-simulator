/**
 * src/client/workspaces/guide-ui.js
 * Workspace 5 UI Controller: Visual Pinui-Binui & Methodology Playbook (/guide).
 * Renders live-synced numerical bars, interactive 7-stage Pinui-Binui state machine,
 * statutory vs. pricing SVG curves, spatial concentric rings, Hope-Value thermometer,
 * underwriting decision funnel, GIS complex classifier diagram, 4-gate checklist,
 * and searchable glossary — zero emojis, zero inline handlers.
 */

import * as DefaultGuideContent from '../../core/guide-content.js';

function escHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtILS(n) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
  const num = Math.round(Number(n));
  return (num < 0 ? '-₪' : '₪') + Math.abs(num).toLocaleString('en-US');
}

function fmtShortILS(n) {
  const num = Number(n) || 0;
  const abs = Math.abs(num);
  const sign = num < 0 ? '-' : '';
  if (abs >= 1000000) return `${sign}₪${(abs / 1000000).toFixed(2)}M`;
  if (abs >= 1000) return `${sign}₪${Math.round(abs / 1000)}K`;
  return fmtILS(num);
}

function fmtPct(n, decimals = 1) {
  if (n === null || n === undefined || Number.isNaN(Number(n))) return '—';
  const num = Number(n);
  const sign = num > 0 ? '+' : '';
  return `${sign}${num.toFixed(decimals)}%`;
}

function getTonePalette(tone) {
  const map = {
    emerald: {
      border: 'border-emerald-500/45',
      bgSoft: 'bg-emerald-500/10',
      badge: 'bg-emerald-500/15 border-emerald-500/40 text-emerald-300',
      bar: 'bg-emerald-400',
      text: 'text-emerald-300'
    },
    amber: {
      border: 'border-amber-500/45',
      bgSoft: 'bg-amber-500/10',
      badge: 'bg-amber-500/15 border-amber-500/40 text-amber-200',
      bar: 'bg-amber-400',
      text: 'text-amber-300'
    },
    cyan: {
      border: 'border-cyan-500/45',
      bgSoft: 'bg-cyan-500/10',
      badge: 'bg-cyan-500/15 border-cyan-500/40 text-cyan-200',
      bar: 'bg-cyan-400',
      text: 'text-cyan-300'
    },
    rose: {
      border: 'border-rose-500/45',
      bgSoft: 'bg-rose-500/10',
      badge: 'bg-rose-500/15 border-rose-500/40 text-rose-300',
      bar: 'bg-rose-400',
      text: 'text-rose-300'
    },
    slate: {
      border: 'border-[#323748]',
      bgSoft: 'bg-[#171a23]',
      badge: 'bg-[#1a1d27] border-[#2d3242] text-slate-300',
      bar: 'bg-slate-400',
      text: 'text-slate-300'
    },
    indigo: {
      border: 'border-indigo-500/45',
      bgSoft: 'bg-indigo-500/10',
      badge: 'bg-indigo-500/15 border-indigo-500/40 text-indigo-200',
      bar: 'bg-indigo-400',
      text: 'text-indigo-300'
    }
  };
  return map[tone] || map.indigo;
}

/**
 * Inline monochrome SVG checkmark (strictly emoji-free).
 * @param {boolean} checked
 */
function renderCheckIconSvg(checked) {
  if (!checked) {
    return '<span class="w-4 h-4 rounded border border-[#3a4054] bg-[#0a0b0f] inline-flex shrink-0"></span>';
  }
  return '<span class="w-4 h-4 rounded border border-emerald-400/70 bg-emerald-500/20 text-emerald-300 inline-flex items-center justify-center shrink-0"><svg direction="ltr" style="direction: ltr" class="w-3 h-3" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="2.2"><path stroke-linecap="round" stroke-linejoin="round" d="M3.5 8.5 6.5 11.5 12.5 4.5"/></svg></span>';
}

/**
 * Builds the LTR-safe SVG Dual Curve comparing Statutory Certainty vs. Market Price Ask across the 7 PB stages.
 * @param {any[]} stages
 * @param {number | 'all'} selectedStep
 */
function renderCertaintyVsPriceSvg(stages, selectedStep) {
  const width = 760;
  const height = 228;
  const padL = 56;
  const padR = 36;
  const padT = 26;
  const padB = 42;
  const plotW = width - padL - padR;
  const plotH = height - padT - padB;

  const xFor = (idx) => padL + (idx / Math.max(1, stages.length - 1)) * plotW;
  const yFor = (pct) => padT + plotH * (1 - Math.max(0, Math.min(100, Number(pct) || 0)) / 100);

  const gridLines = [0, 25, 50, 75, 100].map((v) => {
    const y = yFor(v);
    return `
      <line x1="${padL}" y1="${y}" x2="${width - padR}" y2="${y}" stroke="#22252f" stroke-width="1" stroke-dasharray="${v === 0 ? '' : '3 4'}"/>
      <text x="${padL - 8}" y="${y + 4}" text-anchor="end" fill="#64748b" font-size="10.5" font-family="monospace">${v}%</text>
    `;
  }).join('');

  // Golden window band centered around Stage 4 (idx = 3)
  const x3 = xFor(2.65);
  const x4 = xFor(3.35);
  const goldenBand = `
    <rect x="${x3.toFixed(1)}" y="${padT}" width="${(x4 - x3).toFixed(1)}" height="${plotH}" fill="rgba(16,185,129,0.10)" stroke="rgba(16,185,129,0.35)" stroke-dasharray="4 3" rx="6"/>
  `;

  const certPts = stages.map((s, idx) => `${xFor(idx).toFixed(1)},${yFor(s.certaintyPct).toFixed(1)}`).join(' ');
  const pricePts = stages.map((s, idx) => `${xFor(idx).toFixed(1)},${yFor(s.marketPriceCitedPct).toFixed(1)}`).join(' ');

  const spreadLine = (() => {
    const s4 = stages[3];
    if (!s4) return '';
    const sx = xFor(3);
    const yCert = yFor(s4.certaintyPct);
    const yPrice = yFor(s4.marketPriceCitedPct);
    return `<line x1="${sx}" y1="${yCert}" x2="${sx}" y2="${yPrice}" stroke="#34d399" stroke-width="2" stroke-dasharray="3 2"/>`;
  })();

  const pointsAndLabels = stages.map((s, idx) => {
    const cx = xFor(idx);
    const cyCert = yFor(s.certaintyPct);
    const cyPrice = yFor(s.marketPriceCitedPct);
    const isActive = selectedStep === s.step;
    const xLabel = `0${s.step}`;
    return `
      <circle cx="${cx.toFixed(1)}" cy="${cyCert.toFixed(1)}" r="${isActive ? 6.5 : 4.5}" fill="#10b981" stroke="#0d0e12" stroke-width="2"/>
      <circle cx="${cx.toFixed(1)}" cy="${cyPrice.toFixed(1)}" r="${isActive ? 6.5 : 4.5}" fill="#f59e0b" stroke="#0d0e12" stroke-width="2"/>
      <text x="${cx.toFixed(1)}" y="${Math.max(14, cyCert - 10).toFixed(1)}" text-anchor="middle" fill="#6ee7b7" font-size="10" font-family="monospace">${s.certaintyPct}%</text>
      <text x="${cx.toFixed(1)}" y="${Math.min(padT + plotH - 4, cyPrice + 15).toFixed(1)}" text-anchor="middle" fill="#fcd34d" font-size="10" font-family="monospace">${s.marketPriceCitedPct}%</text>
      <text x="${cx.toFixed(1)}" y="${height - 14}" text-anchor="middle" fill="${isActive ? '#ffffff' : '#94a3b8'}" font-weight="${isActive ? '700' : '500'}" font-size="11" font-family="monospace">${xLabel}</text>
    `;
  }).join('');

  return `
    <div class="bg-[#0a0b0f] border border-[#22252f] rounded-xl p-3 space-y-2">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="font-semibold text-white">עקומת התבגרות: ודאות תכנונית מול גילום פ"ב במחיר המבוקש (שלבים 01 עד 07)</div>
        <div class="flex flex-wrap items-center gap-3 text-[11px]">
          <span class="inline-flex items-center gap-1.5 text-emerald-300"><span class="w-2.5 h-0.5 bg-emerald-400 inline-block"></span>ודאות סטטוטורית (%)</span>
          <span class="inline-flex items-center gap-1.5 text-amber-300"><span class="w-2.5 h-0.5 bg-amber-400 inline-block"></span>מחיר שוק ממוצע שמוכרים מבקשים (%)</span>
          <span class="inline-flex items-center gap-1.5 text-emerald-200 px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/30">שלב 04: חלון הזהב (+30% פער ודאות מול תמחור)</span>
        </div>
      </div>
      <div class="w-full overflow-x-auto">
        <svg direction="ltr" style="direction: ltr" viewBox="0 0 ${width} ${height}" class="w-full min-w-[540px] h-52 block" role="img" aria-label="Certainty vs Asking Price Curve">
          ${gridLines}
          ${goldenBand}
          ${spreadLine}
          <polyline fill="none" stroke="#10b981" stroke-width="2.5" points="${certPts}"/>
          <polyline fill="none" stroke="#f59e0b" stroke-width="2.5" stroke-dasharray="6 3" points="${pricePts}"/>
          ${pointsAndLabels}
        </svg>
      </div>
    </div>
  `;
}

/**
 * Builds LTR-safe SVG Concentric Spatial Valuation Rings (150m / 300m / 500m / 750m StatArea + T_taint quarantine).
 * @param {number} activeRadiusM
 */
function renderSpatialRingsSvg(activeRadiusM = 300) {
  const rPreset = [150, 300, 500].includes(Number(activeRadiusM)) ? Number(activeRadiusM) : 300;
  return `
    <div class="bg-[#0a0b0f] border border-[#22252f] rounded-xl p-3 space-y-2.5">
      <div class="flex flex-wrap items-center justify-between gap-2">
        <div class="font-semibold text-white">דיאגרמת טבעות מרחביות (הרדיוס הפעיל: ${rPreset} מ׳)</div>
        <span class="text-[11px] text-slate-400 tnum">הרחבה אוטומטית עד 750 מ׳ כאשר N_eff &lt; 8</span>
      </div>
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-3 items-center">
        <div class="lg:col-span-6 flex justify-center">
          <svg direction="ltr" style="direction: ltr" viewBox="0 0 340 240" class="w-full max-w-[340px] h-56 block" role="img" aria-label="Spatial Valuation Rings">
            <!-- Outer Stat-Area / Fallback Ring -->
            <circle cx="170" cy="120" r="106" fill="rgba(99,102,241,0.03)" stroke="#334155" stroke-width="1" stroke-dasharray="4 4"/>
            <circle cx="170" cy="120" r="84" fill="${rPreset === 500 ? 'rgba(6,182,212,0.08)' : 'none'}" stroke="${rPreset === 500 ? '#22d3ee' : '#334155'}" stroke-width="${rPreset === 500 ? 2 : 1}"/>
            <circle cx="170" cy="120" r="60" fill="${rPreset === 300 ? 'rgba(6,182,212,0.10)' : 'none'}" stroke="${rPreset === 300 ? '#22d3ee' : '#475569'}" stroke-width="${rPreset === 300 ? 2.2 : 1}"/>
            <circle cx="170" cy="120" r="34" fill="${rPreset === 150 ? 'rgba(16,185,129,0.14)' : 'rgba(99,102,241,0.08)'}" stroke="${rPreset === 150 ? '#34d399' : '#818cf8'}" stroke-width="1.8"/>

            <!-- Clean old comps (emerald) -->
            <circle cx="145" cy="96" r="4.5" fill="#10b981"/>
            <circle cx="204" cy="102" r="4.5" fill="#10b981"/>
            <circle cx="152" cy="154" r="4.5" fill="#10b981"/>
            <circle cx="122" cy="126" r="4" fill="#10b981"/>
            <circle cx="212" cy="146" r="4" fill="#10b981"/>

            <!-- T_taint quarantined PB comps (amber X markers) -->
            <circle cx="195" cy="82" r="4.5" fill="#f59e0b" opacity="0.85"/>
            <line x1="191" y1="78" x2="199" y2="86" stroke="#0d0e12" stroke-width="1.6"/>
            <line x1="199" y1="78" x2="191" y2="86" stroke="#0d0e12" stroke-width="1.6"/>

            <circle cx="128" cy="88" r="4.5" fill="#f59e0b" opacity="0.85"/>
            <line x1="124" y1="84" x2="132" y2="92" stroke="#0d0e12" stroke-width="1.6"/>
            <line x1="132" y1="84" x2="124" y2="92" stroke="#0d0e12" stroke-width="1.6"/>

            <!-- Center target parcel -->
            <circle cx="170" cy="120" r="7" fill="#6366f1" stroke="#ffffff" stroke-width="2"/>

            <!-- Radius labels placed cleanly in upper/lower axes -->
            <text x="170" y="23" text-anchor="middle" fill="#64748b" font-size="9.5" font-family="monospace">750m StatArea fallback</text>
            <text x="170" y="45" text-anchor="middle" fill="${rPreset === 500 ? '#67e8f9' : '#64748b'}" font-size="9.5" font-family="monospace">500m</text>
            <text x="170" y="69" text-anchor="middle" fill="${rPreset === 300 ? '#67e8f9' : '#94a3b8'}" font-size="9.5" font-family="monospace">300m</text>
            <text x="170" y="95" text-anchor="middle" fill="#c7d2fe" font-size="9.5" font-family="monospace">150m</text>
            <text x="170" y="138" text-anchor="middle" fill="#ffffff" font-size="10" font-weight="700" font-family="monospace">TARGET</text>
          </svg>
        </div>
        <div class="lg:col-span-6 space-y-2 text-[11.5px]">
          <div class="p-2.5 rounded-lg bg-[#13151c] border border-[#22252f]">
            <div class="font-semibold text-indigo-300 mb-0.5">1. משקל מיקרו-מיקום מרכזי (<code>λ_loc</code>)</div>
            <div class="text-slate-300">משווה עסקאות עבר באותה חלקה (משקל 1.0) ואותו רחוב עד 150 מ׳ (משקל 0.7) עד 16 שנה אחורה, <strong>לפני</strong> חלון הזיהום, עם כיווץ Empirical Bayes (<code>k=5</code>, תחום <code>±20%</code>).</div>
          </div>
          <div class="p-2.5 rounded-lg bg-[#13151c] border border-emerald-500/30">
            <div class="font-semibold text-emerald-300 mb-0.5">2. נקודות ירוקות: עסקאות ישן טהורות (<code>pure_old</code>)</div>
            <div class="text-slate-300">עסקאות בבניינים עד 1980 שמחוץ לחלון הפינוי-בינוי, משוקללות בגאוסי מרחק × דעיכת זמן (חצי-חיים 15 ח׳) × דמיון חדרים.</div>
          </div>
          <div class="p-2.5 rounded-lg bg-[#13151c] border border-amber-500/30">
            <div class="font-semibold text-amber-300 mb-0.5">3. סימון X כתום: עסקאות מבודדות (<code>pb_tainted</code>)</div>
            <div class="text-slate-300">נזרקות מהחציון ה"ישן" כי כבר מגלמות ציפיות פ"ב: 36 ח׳ לפני מתן תוקף לתב"ע, 24 ח׳ לפני הכרזה/קומבינציה, או 6 שנים לפוליגון ללא תאריך.</div>
          </div>
        </div>
      </div>
    </div>
  `;
}

/**
 * @param {object} [deps]
 */
export function createGuideUI(deps = {}) {
  const guideContent = deps.guideContent || DefaultGuideContent;
  const appStore = deps.appStore;
  const simEngine = deps.simEngine;
  const yad2Parser = deps.yad2Parser;
  const appLogger = deps.appLogger;
  const doc = deps.document || globalThis.document;
  const getRankerState = typeof deps.getRankerState === 'function' ? deps.getRankerState : (() => ({}));

  if (appStore && typeof appStore.registerWorkspace === 'function') {
    appStore.registerWorkspace('guide');
  }

  /** @type {{ section: 'overview'|'pb-israel'|'ws3-ranker'|'ws4-complexes', selectedPbStep: number|'all', searchQuery: string, checkedIds: Set<string> }} */
  const uiState = {
    section: 'overview',
    selectedPbStep: 4, // Default highlight on Stage 4 ("חלון הזהב")
    searchQuery: '',
    checkedIds: new Set()
  };

  function getEl(id) {
    return doc ? doc.getElementById(id) : null;
  }

  function log(level, event, meta) {
    if (appLogger && typeof appLogger.log === 'function') {
      appLogger.log(level, 'guide-ui', event, meta);
    }
  }

  function computeLiveSnapshot() {
    const simState = typeof appStore?.getState === 'function' ? appStore.getState() : undefined;
    const rankerState = getRankerState() || {};
    return guideContent.buildLiveGuideSnapshot({
      simState,
      simEngine,
      rankerState,
      yad2Parser
    });
  }

  function syncSubTabButtons() {
    const sections = ['overview', 'pb-israel', 'ws3-ranker', 'ws4-complexes'];
    const activeCls = 'px-3 py-1.5 rounded-lg font-semibold bg-[#232735] text-white transition';
    const idleCls = 'px-3 py-1.5 rounded-lg font-medium text-slate-400 hover:text-white transition';
    sections.forEach((sec) => {
      const btn = getEl(`guide-tab-${sec}`);
      if (!btn) return;
      btn.className = sec === uiState.section ? activeCls : idleCls;
      if (sec === uiState.section) btn.setAttribute('aria-current', 'step');
      else btn.removeAttribute('aria-current');
    });
  }

  function renderLiveStrip(snap) {
    const strip = getEl('guide-live-strip');
    if (!strip) return;
    const spreadTone = snap.irrSpreadPct >= 2 ? 'text-emerald-300' : (snap.irrSpreadPct >= 0 ? 'text-indigo-300' : 'text-rose-300');
    const cfLabel = snap.monthlyCashflow < 0
      ? `גירעון ${fmtILS(Math.abs(snap.monthlyCashflow))}/ח׳ (מוזרם ב-DCA)`
      : `עודף +${fmtILS(snap.monthlyCashflow)}/ח׳`;
    const ceilSource = snap.ceilingIsManual
      ? 'סוגר מחיר ידני'
      : (snap.benchmarkSource === 'live_neighborhood' ? 'מחיר מ"ר שכונתי חי' : 'ייחוס תאורטי ₪42K/מ"ר');

    strip.innerHTML = `
      <div class="flex flex-wrap items-center justify-between gap-2 pb-2 mb-2.5 border-b border-[#22252f]">
        <div class="flex flex-wrap items-center gap-2">
          <span class="w-2 h-2 rounded-full bg-emerald-400"></span>
          <strong class="text-white">המצב החי שלך כרגע באפליקציה</strong>
          <span class="text-[11px] text-slate-400">(כל הנוסחאות למטה מתעדכנות אוטומטית מהסימולטור והסורק)</span>
        </div>
        <div class="flex flex-wrap items-center gap-1.5 text-[11px]">
          <button type="button" data-action="guide-jump-workspace" data-ws="simulator" class="px-2 py-0.5 rounded bg-[#181b24] hover:bg-[#222633] border border-[#272b38] text-indigo-300 font-medium transition">ערוך בסימולטור ←</button>
          <button type="button" data-action="guide-jump-workspace" data-ws="ranker" class="px-2 py-0.5 rounded bg-[#181b24] hover:bg-[#222633] border border-[#272b38] text-emerald-300 font-medium transition">סורק יד2 ←</button>
        </div>
      </div>
      <div class="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5 tnum">
        <div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg px-2.5 py-2">
          <div class="text-[10px] text-slate-500">מחיר נכס והון עצמי</div>
          <div class="font-bold text-white mt-0.5">${fmtShortILS(snap.propertyPrice)} · ${snap.equityPct}%</div>
          <div class="text-[10px] text-slate-400">מזומן בפועל (כולל מס): ${fmtShortILS(snap.totalCashDeployed)}</div>
        </div>
        <div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg px-2.5 py-2">
          <div class="text-[10px] text-slate-500">משכנתא ותזרים חודשי</div>
          <div class="font-bold text-slate-100 mt-0.5">${snap.mortgageRate}% · ${snap.mortgageMethod === 'spitzer' ? 'שפיצר' : 'ריבית בלבד'}</div>
          <div class="text-[10px] text-slate-400">${escHtml(cfLabel)}</div>
        </div>
        <div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg px-2.5 py-2">
          <div class="text-[10px] text-slate-500">אופק השוואה ופער IRR</div>
          <div class="font-bold ${spreadTone} mt-0.5">${fmtPct(snap.reIrrPct, 1)} מול ${fmtPct(snap.stockIrrPct, 1)} (${fmtPct(snap.irrSpreadPct, 1)})</div>
          <div class="text-[10px] text-slate-400">שנה ${snap.evalYear} · שוק ההון ${snap.stockReturn}% (מס ${snap.stockTax}%)</div>
        </div>
        <div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg px-2.5 py-2">
          <div class="text-[10px] text-slate-500">שווי נקי באקזיט</div>
          <div class="font-bold text-white mt-0.5">${fmtShortILS(snap.reNetWorth)} מול ${fmtShortILS(snap.stockNetWorth)}</div>
          <div class="text-[10px] text-slate-400">פ"ב +${snap.pbUplift}% · מס שבח ${snap.reCapGainsTax}%</div>
        </div>
        <div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg px-2.5 py-2">
          <div class="text-[10px] text-slate-500">מנוע המדרג בטאב 3</div>
          <div class="font-bold text-cyan-300 mt-0.5">${snap.valuationMode === 'spatial' ? 'מרחבי מנוקה' : 'שכונתי תמים'} · ${snap.compRadiusMeters} מ׳</div>
          <div class="text-[10px] text-slate-400">אופקים: ${snap.waitHorizons.approved} / ${snap.waitHorizons.inProgress} / ${snap.waitHorizons.outsideOld} ש׳</div>
        </div>
        <div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg px-2.5 py-2">
          <div class="text-[10px] text-slate-500">תקרת עצירה בסורק (Pass 1)</div>
          <div class="font-bold text-amber-300 mt-0.5">${fmtILS(snap.effectiveCeilingIls)}</div>
          <div class="text-[10px] text-slate-400">${escHtml(ceilSource)}</div>
        </div>
      </div>
    `;
  }

  function renderOverviewSection(snap) {
    const maxNet = Math.max(1, snap.reNetWorth, snap.stockNetWorth);
    const reBarW = Math.max(8, Math.round((snap.reNetWorth / maxNet) * 100));
    const stBarW = Math.max(8, Math.round((snap.stockNetWorth / maxNet) * 100));
    const maxIrr = Math.max(1, Math.abs(snap.reIrrPct), Math.abs(snap.stockIrrPct), 12);
    const reIrrBarW = Math.max(6, Math.min(100, Math.round((Math.max(0, snap.reIrrPct) / maxIrr) * 100)));
    const stIrrBarW = Math.max(6, Math.min(100, Math.round((Math.max(0, snap.stockIrrPct) / maxIrr) * 100)));
    const taxSingle = snap.taxProfile !== 'investor';

    return `
      <!-- VIZ 2: 4-Tab Closed Loop Workflow -->
      <div class="terminal-card rounded-xl p-4 space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2 border-b border-[#22252f] pb-2.5">
          <div>
            <h2 class="text-sm font-bold text-white">מפת ההתמצאות: איך 4 הטאבים עובדים יחד כצינורית קבלת החלטות</h2>
            <p class="text-[11px] text-slate-400 mt-0.5">אחרי חודשיים הפסקה: מתחילים מלמעלה למטה (טאב 4 &#8594; טאב 3) ואז חוקרים לעומק (טאב 2 &#8594; טאב 1).</p>
          </div>
          <span class="px-2.5 py-1 rounded-md bg-indigo-500/10 border border-indigo-500/35 text-indigo-200 text-[11px] font-semibold">זרימת עבודה מומלצת</span>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-4 gap-3">
          <div class="bg-[#0a0b0f] border border-emerald-500/35 rounded-xl p-3 flex flex-col justify-between gap-2.5">
            <div>
              <span class="px-2 py-0.5 rounded bg-emerald-500/15 border border-emerald-500/35 text-emerald-300 text-[10px] font-bold">שלב א׳ · Top-Down (טאב 4)</span>
              <h3 class="text-sm font-bold text-white mt-1.5">מאתרים מתחם GIS לפני היתר</h3>
              <p class="text-[11.5px] text-slate-300 mt-1 leading-relaxed">מוצאים בעיר מתחמי "חלון הזהב" (תב"ע מאושרת עם 0 היתרים), בודקים מכפיל יח"ד וחושפים גושים/חלקות.</p>
            </div>
            <button type="button" data-action="guide-jump-workspace" data-ws="complexes" class="w-full py-1.5 rounded-lg bg-[#181b24] hover:bg-[#222633] border border-emerald-500/35 text-emerald-300 font-semibold text-[11px] transition">
              פתח חוקר מתחמים (טאב 4) ←
            </button>
          </div>

          <div class="bg-[#0a0b0f] border border-cyan-500/35 rounded-xl p-3 flex flex-col justify-between gap-2.5">
            <div>
              <span class="px-2 py-0.5 rounded bg-cyan-500/15 border border-cyan-500/35 text-cyan-200 text-[10px] font-bold">שלב ב׳ · סריקה וסינון (טאב 3)</span>
              <h3 class="text-sm font-bold text-white mt-1.5">אוספים יד2 ומאמתים רשות המסים</h3>
              <p class="text-[11.5px] text-slate-300 mt-1 leading-relaxed">סורקים חיפושים שמורים עד תקרת המחיר, מנקים רעשי פ"ב ומדרגים לפי מרווח IRR מול המניות.</p>
            </div>
            <button type="button" data-action="guide-jump-workspace" data-ws="ranker" class="w-full py-1.5 rounded-lg bg-[#181b24] hover:bg-[#222633] border border-cyan-500/35 text-cyan-200 font-semibold text-[11px] transition">
              פתח סורק עסקאות (טאב 3) ←
            </button>
          </div>

          <div class="bg-[#0a0b0f] border border-amber-500/35 rounded-xl p-3 flex flex-col justify-between gap-2.5">
            <div>
              <span class="px-2 py-0.5 rounded bg-amber-500/15 border border-amber-500/35 text-amber-200 text-[10px] font-bold">שלב ג׳ · חקירת חלקה (טאב 2)</span>
              <h3 class="text-sm font-bold text-white mt-1.5">מאמתים את הבניין והגוש/חלקה</h3>
              <p class="text-[11.5px] text-slate-300 mt-1 leading-relaxed">בודקים שנת בנייה (&lt;=1980), היעדר Mixed-Era ועסקאות קומבינציה ישירות מול מרשם over.org.il.</p>
            </div>
            <button type="button" data-action="guide-jump-workspace" data-ws="market" data-market-mode="inspector" class="w-full py-1.5 rounded-lg bg-[#181b24] hover:bg-[#222633] border border-amber-500/35 text-amber-200 font-semibold text-[11px] transition">
              פתח בודק חלקה (טאב 2) ←
            </button>
          </div>

          <div class="bg-[#0a0b0f] border border-indigo-500/40 rounded-xl p-3 flex flex-col justify-between gap-2.5">
            <div>
              <span class="px-2 py-0.5 rounded bg-indigo-500/15 border border-indigo-500/40 text-indigo-200 text-[10px] font-bold">שלב ד׳ · מבחן עמידות (טאב 1)</span>
              <h3 class="text-sm font-bold text-white mt-1.5">מריצים מפת רגישות לשנים וריבית</h3>
              <p class="text-[11.5px] text-slate-300 mt-1 leading-relaxed">טוענים את הדירה ישירות לסימולטור ובודקים מה קורה לתשואה אם הפ"ב מתעכב שנתיים או הריבית עולה.</p>
            </div>
            <button type="button" data-action="guide-jump-workspace" data-ws="simulator" class="w-full py-1.5 rounded-lg bg-[#181b24] hover:bg-[#222633] border border-indigo-500/40 text-indigo-200 font-semibold text-[11px] transition">
              פתח סימולטור (טאב 1) ←
            </button>
          </div>
        </div>
      </div>

      <!-- VIZ 3: Live Dual-Track Cashflow & DCA Fairness + Proportion Bars -->
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div class="lg:col-span-6 terminal-card rounded-xl p-4 space-y-3">
          <div class="flex items-center justify-between border-b border-[#22252f] pb-2">
            <h2 class="text-sm font-bold text-white">טאב 1 בקצרה: למה ההשוואה מול הבורסה הוגנת? (DCA)</h2>
            <span class="text-[11px] px-2 py-0.5 rounded bg-[#181b24] border border-[#272b38] text-slate-300 tnum">אופק מוצג: שנה ${snap.evalYear}</span>
          </div>
          <p class="text-[11.5px] text-slate-300 leading-relaxed">
            משקיע ששם הון עצמי בדירה ומוסיף בכל חודש מכיסו כי המשכנתא יקרה מהשכירות, בעצם משקיע עוד כסף לאורך השנים. לכן המנוע (<code>solveAnnualIRR</code>) מבטיח ששני המסלולים מוציאים מהכיס בדיוק את אותו כסף בכל חודש:
          </p>
          <div class="space-y-2 tnum">
            <div class="bg-[#0a0b0f] border border-indigo-500/35 rounded-lg p-2.5 flex flex-wrap items-center justify-between gap-2">
              <div>
                <div class="font-bold text-indigo-200">מסלול נדל"ן ממונף</div>
                <div class="text-[11px] text-slate-400">t=0: ${fmtShortILS(snap.totalCapital)} הון + ${fmtShortILS(snap.totalCashDeployed - snap.totalCapital)} רכישה + ${fmtShortILS(snap.mortgagePrincipal)} משכנתא</div>
              </div>
              <div class="text-left">
                <div class="font-bold ${snap.monthlyCashflow < 0 ? 'text-amber-300' : 'text-emerald-300'}">${snap.monthlyCashflow < 0 ? fmtILS(snap.monthlyCashflow) : '+' + fmtILS(snap.monthlyCashflow)} / חודש</div>
                <div class="text-[10px] text-slate-500">שכירות ${fmtILS(snap.monthlyRentNet)} פחות משכנתא ${fmtILS(snap.monthlyMortgagePmt)}</div>
              </div>
            </div>
            <div class="bg-[#0a0b0f] border border-emerald-500/35 rounded-lg p-2.5 flex flex-wrap items-center justify-between gap-2">
              <div>
                <div class="font-bold text-emerald-300">מסלול מתחרה: תיק מניות (${snap.stockReturn}% ברוטו)</div>
                <div class="text-[11px] text-slate-400">אותו סכום מזומן התחלתי (${fmtShortILS(snap.totalCashDeployed)}) נכנס לתיק ביום הראשון</div>
              </div>
              <div class="text-left">
                <div class="font-bold text-emerald-200">${snap.monthlyCashflow < 0 ? '+' + fmtILS(Math.abs(snap.monthlyCashflow)) + ' DCA / חודש' : '₪0 תוספת חודשית'}</div>
                <div class="text-[10px] text-slate-500">כל גירעון נדל"ן מופקד גם למניות · מס רווח הון ${snap.stockTax}%</div>
              </div>
            </div>
          </div>
          <div class="space-y-2 pt-1 tnum">
            <div class="grid grid-cols-12 gap-2 items-center">
              <div class="col-span-4 text-[11px] text-slate-300 font-semibold">הון נקי נדל"ן (${fmtShortILS(snap.reNetWorth)})</div>
              <div class="col-span-6 h-2.5 rounded-full bg-[#181b24] overflow-hidden"><div class="h-full rounded-full bg-indigo-400" style="width:${reBarW}%"></div></div>
              <div class="col-span-2 text-left font-bold text-indigo-300">${fmtPct(snap.reIrrPct, 1)}</div>
            </div>
            <div class="grid grid-cols-12 gap-2 items-center">
              <div class="col-span-4 text-[11px] text-slate-300 font-semibold">הון נקי מניות (${fmtShortILS(snap.stockNetWorth)})</div>
              <div class="col-span-6 h-2.5 rounded-full bg-[#181b24] overflow-hidden"><div class="h-full rounded-full bg-emerald-400" style="width:${stBarW}%"></div></div>
              <div class="col-span-2 text-left font-bold text-emerald-300">${fmtPct(snap.stockIrrPct, 1)}</div>
            </div>
            <div class="grid grid-cols-12 gap-2 items-center pt-1 border-t border-[#22252f] text-[11px]">
              <div class="col-span-4 text-slate-400">השוואת IRR ויזואלית</div>
              <div class="col-span-6 flex flex-col gap-1">
                <div class="h-1.5 rounded bg-[#181b24] overflow-hidden"><div class="h-full bg-indigo-400" style="width:${reIrrBarW}%"></div></div>
                <div class="h-1.5 rounded bg-[#181b24] overflow-hidden"><div class="h-full bg-emerald-400" style="width:${stIrrBarW}%"></div></div>
              </div>
              <div class="col-span-2 text-left font-bold ${snap.irrSpreadPct >= 0 ? 'text-emerald-300' : 'text-rose-300'}">${fmtPct(snap.irrSpreadPct, 1)}</div>
            </div>
          </div>
        </div>

        <!-- VIZ 4: Heatmap Semantics, Kablan 10/90 Timeline & Purchase Tax -->
        <div class="lg:col-span-6 terminal-card rounded-xl p-4 space-y-3">
          <div class="border-b border-[#22252f] pb-2">
            <h2 class="text-sm font-bold text-white">מפת הרגישות (Heatmap), קבלן 10/90 ומדרגות מס רכישה</h2>
          </div>

          <div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg p-3 space-y-2">
            <div class="font-semibold text-white">סמנטיקת מפת הרגישות ביד 2 מול קבלן</div>
            <div class="grid grid-cols-1 sm:grid-cols-2 gap-2 text-[11px]">
              <div class="p-2 rounded bg-[#13151c] border border-indigo-500/30">
                <div class="font-bold text-indigo-300">יד 2 + פינוי-בינוי</div>
                <div class="text-slate-300 mt-0.5">כל עמודת שנת פ"ב במפה בודקת <strong>יציאה/מכירה מיד עם סיום הפרויקט באותה שנה</strong> (ולא המתנה קבועה ל-10 שנים). עמודת "ללא פ"ב" לבדה משתמשת באופק הגלובלי (מינימום שנתיים).</div>
              </div>
              <div class="p-2 rounded bg-[#13151c] border border-cyan-500/30">
                <div class="font-bold text-cyan-200">קבלן 10/90 (${snap.paymentPlanUpfrontPct}/${100 - snap.paymentPlanUpfrontPct})</div>
                <div class="text-slate-300 mt-0.5">משלמים רק <code>${snap.paymentPlanUpfrontPct}%</code> בחוזה; יתרת ההון צוברת כסף פנוי (<code>${snap.idleYield}%</code> בשנה) בזמן הבנייה (<code>${snap.keyYears} ש׳</code>), והמשכנתא והשכירות מתחילות רק במפתח.</div>
              </div>
            </div>
          </div>

          <div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg p-3 space-y-2 tnum">
            <div class="flex flex-wrap items-center justify-between gap-2">
              <span class="font-semibold text-white">מדרגות מס רכישה (2024–2026) · פרופיל פעיל: <strong class="text-indigo-300">${taxSingle ? 'דירה יחידה' : 'משקיע (דירה נוספת)'}</strong></span>
              <span class="font-bold text-amber-300">מס רכישה משוער: ${fmtILS(snap.purchaseTaxIls)}</span>
            </div>
            <div class="grid grid-cols-5 gap-1 text-center text-[10px]">
              <div class="p-1.5 rounded ${taxSingle ? 'bg-emerald-500/15 border border-emerald-500/35 text-emerald-200' : 'bg-rose-500/15 border border-rose-500/35 text-rose-200'}">
                <div class="font-bold">${taxSingle ? '0%' : '8%'}</div>
                <div class="text-slate-400">עד 1.98M</div>
              </div>
              <div class="p-1.5 rounded ${taxSingle ? 'bg-indigo-500/15 border border-indigo-500/35 text-indigo-200' : 'bg-rose-500/15 border border-rose-500/35 text-rose-200'}">
                <div class="font-bold">${taxSingle ? '3.5%' : '8%'}</div>
                <div class="text-slate-400">עד 2.35M</div>
              </div>
              <div class="p-1.5 rounded bg-indigo-500/15 border border-indigo-500/35 text-indigo-200">
                <div class="font-bold">${taxSingle ? '5%' : '8%'}</div>
                <div class="text-slate-400">עד 6.06M</div>
              </div>
              <div class="p-1.5 rounded bg-amber-500/15 border border-amber-500/35 text-amber-200">
                <div class="font-bold">${taxSingle ? '8%' : '10%'}</div>
                <div class="text-slate-400">עד 20.18M</div>
              </div>
              <div class="p-1.5 rounded bg-rose-500/15 border border-rose-500/35 text-rose-200">
                <div class="font-bold">10%</div>
                <div class="text-slate-400">מעל 20.18M</div>
              </div>
            </div>
            <div class="text-[11px] text-slate-400">חיכוך יציאה באקזיט: עלות מכירה 2% (תיווך + עו"ד) + עמלת יציאה + מס שבח (${snap.reCapGainsTax}%).</div>
          </div>
        </div>
      </div>
    `;
  }

  function renderSingleStageDossierCard(st) {
    const pal = getTonePalette(st.badgeTone);
    const jump = st.jumpTarget || {};
    return `
      <div class="bg-[#0a0b0f] border ${pal.border} rounded-xl p-4 space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-3 border-b border-[#22252f] pb-2.5">
          <div class="flex flex-wrap items-center gap-2.5">
            <span class="px-2.5 py-0.5 rounded-md border text-[11px] font-bold tnum ${pal.badge}">שלב 0${st.step}</span>
            <h3 class="text-base font-bold text-white">${escHtml(st.titleHe)}</h3>
            <span class="text-[11px] text-slate-400 tnum">(${escHtml(st.typicalDurationHe)})</span>
          </div>
          <div class="flex flex-wrap items-center gap-2">
            <span class="px-2 py-0.5 rounded bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-[11px] tnum">ודאות: ${st.certaintyPct}%</span>
            <span class="px-2 py-0.5 rounded bg-amber-500/10 border border-amber-500/30 text-amber-200 text-[11px] tnum">תמחור שוק: ${st.marketPriceCitedPct}%</span>
            <button type="button"
              data-action="guide-jump-workspace"
              data-ws="${escHtml(jump.workspace || 'ranker')}"
              ${jump.filter ? `data-filter="${escHtml(jump.filter)}"` : ''}
              ${jump.stage ? `data-stage="${escHtml(jump.stage)}"` : ''}
              ${jump.marketMode ? `data-market-mode="${escHtml(jump.marketMode)}"` : ''}
              class="px-2.5 py-1 rounded-lg bg-[#181b24] hover:bg-[#222633] border border-indigo-500/40 text-indigo-200 text-[11px] font-semibold transition">
              ${escHtml(jump.labelHe || 'פתח באתר')} ←
            </button>
          </div>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-3 gap-2.5 tnum">
          <div class="bg-[#13151c] border border-[#22252f] rounded-lg px-3 py-2">
            <div class="flex justify-between text-[11px] text-slate-400 mb-1"><span>סיכון תכנוני / סטטוטורי</span><strong class="text-white">${st.riskMeters.statutory}%</strong></div>
            <div class="h-1.5 rounded-full bg-[#1f2330] overflow-hidden"><div class="h-full bg-indigo-400 rounded-full" style="width:${st.riskMeters.statutory}%"></div></div>
          </div>
          <div class="bg-[#13151c] border border-[#22252f] rounded-lg px-3 py-2">
            <div class="flex justify-between text-[11px] text-slate-400 mb-1"><span>סיכון גילום יתר במחיר</span><strong class="text-amber-300">${st.riskMeters.overpaying}%</strong></div>
            <div class="h-1.5 rounded-full bg-[#1f2330] overflow-hidden"><div class="h-full bg-amber-400 rounded-full" style="width:${st.riskMeters.overpaying}%"></div></div>
          </div>
          <div class="bg-[#13151c] border border-[#22252f] rounded-lg px-3 py-2">
            <div class="flex justify-between text-[11px] text-slate-400 mb-1"><span>סיכון התמשכות זמנים</span><strong class="text-cyan-300">${st.riskMeters.delay}%</strong></div>
            <div class="h-1.5 rounded-full bg-[#1f2330] overflow-hidden"><div class="h-full bg-cyan-400 rounded-full" style="width:${st.riskMeters.delay}%"></div></div>
          </div>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-4 gap-3 text-[11.5px]">
          <div class="bg-[#13151c] border border-[#22252f] rounded-lg p-3 space-y-1.5">
            <div class="font-bold text-white">1. מה קורה במציאות + מעבר שלב</div>
            <p class="text-slate-300 leading-relaxed">${escHtml(st.whatHappensHe)}</p>
            <div class="pt-1 border-t border-[#22252f] text-[11px] text-emerald-300">
              <strong>טריגר לשלב הבא:</strong> ${escHtml(st.transitionConditionHe)}
            </div>
          </div>
          <div class="bg-[#13151c] border border-rose-500/30 rounded-lg p-3 space-y-1.5">
            <div class="font-bold text-rose-300">2. סיכונים ומלכודות בשלב</div>
            <ul class="space-y-1 text-slate-300 list-disc pr-4">
              ${st.risksHe.map((r) => `<li>${escHtml(r)}</li>`).join('')}
            </ul>
            <div class="pt-1 border-t border-[#22252f] text-[11px] text-rose-200">
              <strong>ענף עצירה / תקלה:</strong> ${escHtml(st.stallStateHe)}
            </div>
          </div>
          <div class="bg-[#13151c] border border-amber-500/30 rounded-lg p-3 space-y-1.5">
            <div class="font-bold text-amber-200">3. מידע ומסמכים קריטיים לבדיקה</div>
            <ul class="space-y-1 text-slate-300 list-disc pr-4">
              ${st.verifyDocsHe.map((d) => `<li>${escHtml(d)}</li>`).join('')}
            </ul>
          </div>
          <div class="bg-[#13151c] border border-indigo-500/35 rounded-lg p-3 space-y-1.5">
            <div class="font-bold text-indigo-200">4. איך זה מתורגם באפליקציה שלנו</div>
            <ul class="space-y-1 text-slate-300 list-disc pr-4">
              ${st.appMappingHe.map((m) => `<li>${escHtml(m)}</li>`).join('')}
            </ul>
          </div>
        </div>
      </div>
    `;
  }

  function renderPbIsraelSection() {
    const stages = guideContent.PB_LIFECYCLE_STAGES;
    const isAll = uiState.selectedPbStep === 'all';
    const activeStage = isAll
      ? null
      : (stages.find((s) => s.step === Number(uiState.selectedPbStep)) || stages[3]);

    const stateNodesHtml = stages.map((st, idx) => {
      const pal = getTonePalette(st.badgeTone);
      const isSelected = !isAll && activeStage && st.step === activeStage.step;
      const cls = isSelected
        ? `border-2 ${pal.border} ${pal.bgSoft} shadow-lg`
        : 'border border-[#272b38] bg-[#0a0b0f] hover:border-[#3e455c]';
      return `
        <button type="button" data-action="guide-select-pb-stage" data-pb-step="${st.step}"
          class="text-right rounded-xl p-2.5 flex flex-col justify-between gap-2 transition ${cls}">
          <div class="flex items-center justify-between gap-1">
            <span class="px-1.5 py-0.5 rounded border text-[10px] font-bold tnum ${pal.badge}">0${st.step}</span>
            <span class="text-[10px] text-slate-400 tnum">${st.certaintyPct}% ודאות</span>
          </div>
          <div class="font-bold text-white text-[12px] leading-snug">${escHtml(st.shortTitleHe)}</div>
          <div class="pt-1 border-t border-[#22252f] text-[10px] text-slate-400 leading-tight">
            ${idx < stages.length - 1 ? `<span class="text-emerald-300">מעבר:</span> ${escHtml(st.transitionConditionHe.split('+')[0])}` : '<span class="text-slate-300">מצב קצה: טופס 4 ואקזיט</span>'}
          </div>
          <div class="text-[10px] text-rose-300/90 leading-tight truncate" title="${escHtml(st.stallStateHe)}">תקלה: ${escHtml(st.stallStateHe)}</div>
        </button>
      `;
    }).join('');

    const totalChecklistItems = guideContent.DUE_DILIGENCE_GATES.reduce((sum, g) => sum + g.items.length, 0);
    const checkedCount = uiState.checkedIds.size;
    const checkPct = totalChecklistItems > 0 ? Math.round((checkedCount / totalChecklistItems) * 100) : 0;

    return `
      <!-- VIZ 5: Interactive 7-Stage Pinui-Binui State Machine -->
      <div class="terminal-card rounded-xl p-4 space-y-3.5">
        <div class="flex flex-wrap items-center justify-between gap-2 border-b border-[#22252f] pb-2.5">
          <div>
            <h2 class="text-sm font-bold text-white">מכונת מצבים: פינוי-בינוי בישראל (01 התארגנות &#8594; 04 חלון הזהב &#8594; 07 טופס 4)</h2>
            <p class="text-[11px] text-slate-400 mt-0.5">לחץ על כל מצב כדי לבדוק את תנאי המעבר, ענף הכשל (Stall), המסמכים הנדרשים והייצוג באפליקציה.</p>
          </div>
          <button type="button" data-action="guide-select-pb-stage" data-pb-step="${isAll ? '4' : 'all'}"
            class="px-3 py-1 rounded-lg bg-[#181b24] hover:bg-[#222633] border border-[#272b38] text-slate-200 text-[11px] font-semibold transition">
            ${isAll ? 'חזור לתצוגת מצב ממוקד' : 'פרוס את כל 7 השלבים'}
          </button>
        </div>

        <div class="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 gap-2">
          ${stateNodesHtml}
        </div>

        <div id="guide-pb-dossier">
          ${isAll
            ? `<div class="space-y-3">${stages.map((st) => renderSingleStageDossierCard(st)).join('')}</div>`
            : renderSingleStageDossierCard(activeStage)}
        </div>
      </div>

      <!-- VIZ 6: Statutory Certainty vs Market Pricing SVG Curve -->
      <div class="terminal-card rounded-xl p-4">
        ${renderCertaintyVsPriceSvg(stages, isAll ? 'all' : activeStage.step)}
      </div>

      <!-- VIZ 7: Standard-21 Unit Multiplier Feasibility Gauge + 4-Gate Due Diligence Checklist -->
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div class="lg:col-span-4 terminal-card rounded-xl p-4 space-y-3">
          <div class="border-b border-[#22252f] pb-2">
            <h2 class="text-sm font-bold text-white">מדד תקן 21 — מכפיל יח"ד (<code>מוצע / קיים</code>)</h2>
            <p class="text-[11px] text-slate-400 mt-0.5">למה יזם נשאר או בורח מפרויקט (מוצג בכל כרטיס בטאב 4):</p>
          </div>
          <div class="space-y-2.5">
            ${guideContent.TEKEN_21_ZONES.map((z) => {
              const pal = getTonePalette(z.tone);
              return `
                <div class="bg-[#0a0b0f] border ${pal.border} rounded-lg p-2.5 space-y-1">
                  <div class="flex items-center justify-between gap-2">
                    <strong class="${pal.text} tnum">${escHtml(z.rangeHe)}</strong>
                    <span class="px-2 py-0.5 rounded border text-[10px] font-semibold ${pal.badge}">${escHtml(z.labelHe)}</span>
                  </div>
                  <div class="text-[11px] text-slate-300 leading-relaxed">${escHtml(z.noteHe)}</div>
                </div>
              `;
            }).join('')}
          </div>
        </div>

        <div class="lg:col-span-8 terminal-card rounded-xl p-4 space-y-3">
          <div class="flex flex-wrap items-center justify-between gap-2 border-b border-[#22252f] pb-2.5">
            <div>
              <h2 class="text-sm font-bold text-white">צ'קליסט 4 שערים לבדיקת נאותות לפני הצעה לדירה</h2>
              <p class="text-[11px] text-slate-400 mt-0.5">סמן כל בדיקה שהשלמת על העסקה המועמדת כדי לא לפספס אף סיכון משפטי, תכנוני או שמאי.</p>
            </div>
            <div class="flex items-center gap-2.5 tnum">
              <span id="guide-checklist-progress" class="text-[11px] font-bold text-emerald-300">${checkedCount}/${totalChecklistItems} בדיקות (${checkPct}%)</span>
              <button type="button" data-action="guide-reset-checks" class="px-2 py-1 rounded bg-[#181b24] hover:bg-[#222633] border border-[#272b38] text-slate-300 text-[10.5px] transition">אפס סימונים</button>
            </div>
          </div>
          <div class="h-1.5 rounded-full bg-[#181b24] overflow-hidden">
            <div class="h-full bg-emerald-400 transition-all duration-200" style="width:${checkPct}%"></div>
          </div>
          <div class="grid grid-cols-1 md:grid-cols-2 gap-3">
            ${guideContent.DUE_DILIGENCE_GATES.map((gate) => `
              <div class="bg-[#0a0b0f] border border-[#22252f] rounded-xl p-3 space-y-2">
                <div>
                  <div class="font-bold text-white text-[12px]">${escHtml(gate.titleHe)}</div>
                  <div class="text-[10.5px] text-slate-400">${escHtml(gate.subtitleHe)}</div>
                </div>
                <div class="space-y-1.5">
                  ${gate.items.map((item) => {
                    const isChecked = uiState.checkedIds.has(item.id);
                    return `
                      <button type="button" data-action="guide-toggle-check" data-check-id="${escHtml(item.id)}"
                        class="w-full text-right p-2 rounded-lg border transition flex items-start gap-2 ${isChecked ? 'bg-emerald-500/10 border-emerald-500/40' : 'bg-[#13151c] border-[#22252f] hover:border-[#343a4d]'}">
                        <span class="mt-0.5">${renderCheckIconSvg(isChecked)}</span>
                        <span class="flex-1 min-w-0">
                          <span class="block font-semibold text-[11.5px] ${isChecked ? 'text-emerald-200 line-through' : 'text-slate-100'}">${escHtml(item.titleHe)}</span>
                          <span class="block text-[10.5px] text-slate-400 mt-0.5">${escHtml(item.detailHe)}</span>
                          <span class="inline-block text-[10px] text-indigo-300 mt-0.5">${escHtml(item.whereInAppHe)}</span>
                        </span>
                      </button>
                    `;
                  }).join('')}
                </div>
              </div>
            `).join('')}
          </div>
        </div>
      </div>
    `;
  }

  function renderWs3RankerSection(snap) {
    const ex = guideContent.WORKED_VALUATION_EXAMPLE;
    const span = Math.max(1, ex.expectedNewValue - ex.pureOldFloorValue);
    const dealAPos = Math.max(5, Math.min(95, Math.round(((ex.scenarios[0].askingPrice - ex.pureOldFloorValue) / span) * 100)));
    const dealBPos = Math.max(5, Math.min(95, Math.round(((ex.scenarios[1].askingPrice - ex.pureOldFloorValue) / span) * 100)));

    return `
      <!-- VIZ 8: Yad2 Collector State Machine -->
      <div class="terminal-card rounded-xl p-4 space-y-3">
        <div class="flex flex-wrap items-center justify-between gap-2 border-b border-[#22252f] pb-2">
          <div>
            <h2 class="text-sm font-bold text-white">1. סורק יד2 (Playwright Collector): מכונת מצבים ותקרת מחיר כלכלית</h2>
            <p class="text-[11px] text-slate-400 mt-0.5">למה הסורק לא "חופר סתם" ולא נחסם: עוצר לבד בתקרת הכדאיות (כעת: <strong class="text-amber-300 tnum">${fmtILS(snap.effectiveCeilingIls)}</strong>) ונכנס לעמוד מודעה רק כשצריך.</p>
          </div>
          <button type="button" data-action="guide-jump-workspace" data-ws="ranker" class="px-3 py-1 rounded-lg bg-[#181b24] hover:bg-[#222633] border border-emerald-500/35 text-emerald-300 text-[11px] font-semibold transition">
            פתח סורק יד2 ←
          </button>
        </div>
        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5 text-[11px]">
          <div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg p-2.5 space-y-1">
            <span class="text-[10px] font-bold text-indigo-300">מצב 1 · חיפוש ממוין</span>
            <div class="font-semibold text-white">חיפושים שמורים (<code>price-asc</code>)</div>
            <div class="text-slate-400">הסורק הולך מהדירה הזולה ליקרה בטאב Chrome יחיד בהשהיית 8–20 שנ׳, ללא פרוקסי או זיוף זהות.</div>
          </div>
          <div class="bg-[#0a0b0f] border border-cyan-500/35 rounded-lg p-2.5 space-y-1">
            <span class="text-[10px] font-bold text-cyan-200">מצב 2 · Pass 1 (דפי תוצאות)</span>
            <div class="font-semibold text-white">סינון + עצירה בתקרת מחיר</div>
            <div class="text-slate-400">זורק מודעות קבלן (יד1) ובאנרים ממומנים, ועוצר אוטומטית ברגע ש-3 המודעות האחרונות חוצות <code>${fmtShortILS(snap.effectiveCeilingIls)}</code>.</div>
          </div>
          <div class="bg-[#0a0b0f] border border-emerald-500/35 rounded-lg p-2.5 space-y-1">
            <span class="text-[10px] font-bold text-emerald-300">מצב 3 · Pass 2 (דלתא בלבד)</span>
            <div class="font-semibold text-white">פתיחת חדשות / ירידות מחיר</div>
            <div class="text-slate-400">מדלג על מודעות שמורות ומחירן זהה; פותח רק מודעות חדשות או ששינו מחיר לקריאת תיאור המוכר (ללא מספרי טלפון).</div>
          </div>
          <div class="bg-[#0a0b0f] border border-indigo-500/35 rounded-lg p-2.5 space-y-1">
            <span class="text-[10px] font-bold text-indigo-200">מצב 4 · SQLite Snapshots</span>
            <div class="font-semibold text-white">מעקב ירידות וזמן באוויר</div>
            <div class="text-slate-400">שומר תמונת מצב עם חותמת זמן: ירידות מחיר (&lt;= -₪1,000), ימים בלוח ומניעת ניתוח agy כפול (<code>descriptionHash</code>).</div>
          </div>
          <div class="bg-[#0a0b0f] border border-amber-500/40 rounded-lg p-2.5 space-y-1">
            <span class="text-[10px] font-bold text-amber-200">מצב 5 · Human Gate</span>
            <div class="font-semibold text-white">עצירה מיידית בהתנגדות</div>
            <div class="text-slate-400">בכל 403/429 או CAPTCHA עובר מיד לחלון גלוי, משהה ריצה וממתין שתאשר ידנית (אפס ניסיונות עקיפה אוטומטיים).</div>
          </div>
        </div>
      </div>

      <!-- VIZ 9: Spatial Concentric Rings + Hope Value Thermometer -->
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div class="lg:col-span-7 terminal-card rounded-xl p-4 space-y-3">
          ${renderSpatialRingsSvg(snap.compRadiusMeters)}
          <div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg p-3 space-y-2 text-[11px]">
            <div class="font-semibold text-white">ציר ניקוי חלון הזיהום (<code>T_taint</code>) — למה ממוצע שכונתי משקר</div>
            <div class="grid grid-cols-3 gap-2 text-center tnum">
              <div class="p-2 rounded bg-emerald-500/10 border border-emerald-500/30">
                <div class="font-bold text-emerald-300">עבר נקי (Pure Old)</div>
                <div class="text-slate-300">לפני <code>T_taint</code> -> נשאר לחישוב רצפת הישן</div>
              </div>
              <div class="p-2 rounded bg-amber-500/10 border border-amber-500/30">
                <div class="font-bold text-amber-200">24–36 ח׳ לפני אירוע</div>
                <div class="text-slate-300">קומבינציה/הכרזה (-24ח׳) או תב"ע (-36ח׳) -> נחתך!</div>
              </div>
              <div class="p-2 rounded bg-rose-500/10 border border-rose-500/30">
                <div class="font-bold text-rose-300">בתוך פוליגון ללא תאריך</div>
                <div class="text-slate-300">6 שנים אחרונות מסומנות כנגועות פ"ב</div>
              </div>
            </div>
          </div>
        </div>

        <div class="lg:col-span-5 terminal-card rounded-xl p-4 space-y-3">
          <div class="border-b border-[#22252f] pb-2">
            <h2 class="text-sm font-bold text-white">2. מדחום גילום הפ"ב (Hope Value Thermometer)</h2>
            <p class="text-[11px] text-slate-400 mt-0.5">${escHtml(ex.titleHe)}</p>
          </div>
          <div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg p-2.5 text-[11px] text-slate-300 space-y-1 tnum">
            <div>${escHtml(ex.subjectHe)}</div>
            <div class="flex flex-wrap gap-2 pt-1 text-[10.5px]">
              <span class="text-rose-300">שכונתי תמים: ${fmtILS(ex.naiveOldPpsqm)}/מ"ר</span>
              <span class="text-emerald-300">מרחבי טהור: ${fmtILS(ex.pureOldLocPpsqm)}/מ"ר (+${ex.microLocPct}% רחוב)</span>
            </div>
          </div>

          <!-- Horizontal Thermometer Track -->
          <div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg p-3 space-y-2.5 tnum">
            <div class="flex justify-between text-[11px]">
              <span class="text-emerald-300 font-bold">0% רצפת ישן: ${fmtShortILS(ex.pureOldFloorValue)}</span>
              <span class="text-amber-300 font-bold">סף חסימה: 55%</span>
              <span class="text-indigo-300 font-bold">100% חדש: ${fmtShortILS(ex.expectedNewValue)}</span>
            </div>
            <div class="relative h-5 rounded-full bg-[#181b24] border border-[#2b3042] overflow-hidden" style="direction: ltr;">
              <div class="absolute inset-y-0 left-0 bg-emerald-500/35" style="width: 55%;"></div>
              <div class="absolute inset-y-0 right-0 bg-rose-500/25" style="width: 45%;"></div>
              <div class="absolute inset-y-0 bg-amber-400" style="left: 55%; width: 2px;"></div>
              <div class="absolute top-1/2 -translate-y-1/2 w-3 h-3 rounded-full bg-emerald-300 border-2 border-[#0a0b0f]" style="left: calc(${dealAPos}% - 6px);" title="עסקה א׳"></div>
              <div class="absolute top-1/2 -translate-y-1/2 w-3 h-3 rounded-full bg-amber-300 border-2 border-[#0a0b0f]" style="left: calc(${dealBPos}% - 6px);" title="עסקה ב׳"></div>
            </div>
            <div class="space-y-2 text-[11px]">
              <div class="p-2 rounded bg-emerald-500/10 border border-emerald-500/35">
                <div class="flex justify-between font-bold text-emerald-200">
                  <span>${escHtml(ex.scenarios[0].labelHe)}</span>
                  <span>${fmtILS(ex.scenarios[0].askingPrice)} · גילום ${ex.scenarios[0].hopeSharePct}% · ציון ${ex.scenarios[0].grade}</span>
                </div>
                <div class="text-slate-300 mt-0.5">${escHtml(ex.scenarios[0].verdictHe)}</div>
              </div>
              <div class="p-2 rounded bg-amber-500/10 border border-amber-500/35">
                <div class="flex justify-between font-bold text-amber-200">
                  <span>${escHtml(ex.scenarios[1].labelHe)}</span>
                  <span>${fmtILS(ex.scenarios[1].askingPrice)} · גילום ${ex.scenarios[1].hopeSharePct}% · ${ex.scenarios[1].grade}</span>
                </div>
                <div class="text-slate-300 mt-0.5">${escHtml(ex.scenarios[1].verdictHe)}</div>
              </div>
            </div>
          </div>
        </div>
      </div>

      <!-- VIZ 10: 4-Tier Underwriting Decision Funnel + agy Credibility & Grades -->
      <div class="grid grid-cols-1 lg:grid-cols-12 gap-4">
        <div class="lg:col-span-6 terminal-card rounded-xl p-4 space-y-2.5">
          <div class="border-b border-[#22252f] pb-2">
            <h2 class="text-sm font-bold text-white">3. משפך 4 השכבות (Tiers 0–3) והגנות ניתוח המודעה</h2>
          </div>
          <div class="space-y-2">
            ${guideContent.RANKER_TIERS.map((t) => {
              const pal = getTonePalette(t.colorClass);
              return `
                <div class="bg-[#0a0b0f] border ${pal.border} rounded-lg p-2.5">
                  <div class="font-bold ${pal.text} text-[12px]">${escHtml(t.labelHe)}</div>
                  <div class="text-[11px] text-slate-300 mt-0.5">${escHtml(t.ruleHe)}</div>
                </div>
              `;
            }).join('')}
          </div>
          <div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg p-2.5 text-[11px] text-slate-300 space-y-1">
            <div class="font-bold text-indigo-200">איך <code>agy</code> (4 עובדים) + הצלבת GIS עובדים יחד:</div>
            <div>• <strong>מודעות חיוביות לשלילה:</strong> ביטויים כמו <code>"ללא דייר מוגן"</code> אינם סופגים קנס דגל אדום; רק חיובי אמיתי (<code>דייר מוגן / מושע / כונס</code>) מוריד ל-Tier 2 וציון C.</div>
            <div>• <strong>אלפא שקטה מול סתירה:</strong> מודעה ב-GIS שהמוכר שתק עליה = הזדמנות נסתרת; מודעה שטוענת "מאושר" מחוץ ל-GIS = אזהרת <code>mismatch</code>.</div>
            <div>• <strong>הגנת שטח מנופח:</strong> פער <code>>= +25%</code> מהמ"ר ברשות המסים לאותם חדרים נחתך שמרנית (<code>חציון × 1.15</code>).</div>
          </div>
        </div>

        <div class="lg:col-span-6 terminal-card rounded-xl p-4 space-y-2.5">
          <div class="border-b border-[#22252f] pb-2">
            <h2 class="text-sm font-bold text-white">4. ציוני עסקה (A–D) תחת חיתום שמרני של 0% עליית ערך שוק</h2>
            <p class="text-[11px] text-slate-400 mt-0.5">הדירה חייבת לנצח את הבורסה נטו מכוח ההשבחה והתזרים — ללא הנחת "מחירי הנדל"ן תמיד עולים".</p>
          </div>
          <div class="space-y-2">
            ${guideContent.RANKER_GRADES.map((g) => {
              const pal = getTonePalette(g.tone);
              return `
                <div class="bg-[#0a0b0f] border ${pal.border} rounded-lg p-2.5 flex items-start gap-2.5">
                  <span class="w-8 h-8 rounded-lg border flex items-center justify-center font-extrabold text-sm shrink-0 tnum ${pal.badge}">${escHtml(g.grade)}</span>
                  <div>
                    <div class="font-bold text-white text-[12px]">${escHtml(g.titleHe)}</div>
                    <div class="text-[11px] text-slate-300 mt-0.5">${escHtml(g.ruleHe)}</div>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
          <div class="bg-[#0a0b0f] border border-emerald-500/30 rounded-lg p-2.5 text-[11px] text-slate-300">
            <strong class="text-emerald-300">פסק דין מנהלים (Top-3):</strong> בוחר אוטומטית את 3 המועמדות החזקות ביותר מ-Tier 0–1 בלבד (נקיות מדגלים חמורים, מחיר חשוד וכפילויות) וממליץ על הצעד המעשי הבא לכל אחת.
          </div>
        </div>
      </div>
    `;
  }

  function renderWs4ComplexesSection(snap) {
    const complexStages = [
      {
        order: '1',
        key: 'approved_pre_permit',
        tone: 'emerald',
        titleHe: 'מאושר לפני היתר (חלון הזהב)',
        ruleHe: 'תוקף תב"ע (Status "לפני מימוש" / "מאושר" או תאריך תוקף) + 0 היתרים שיצאו.',
        actionHe: 'יעד המיקוד הראשון: הזכויות נעולות ואפשר לחפש דירות ישנות בתוך גבול הפוליגון.'
      },
      {
        order: '2',
        key: 'phased_execution',
        tone: 'amber',
        titleHe: 'ביצוע שלבי — בדוק תת-מתחם',
        ruleHe: 'סטטוס "במימוש" או בביצוע, או 0 < היתרים < יח"ד מוצע (חלק כבר בהיתר וחלק מחכה).',
        actionHe: 'חובה ללחוץ "חשוף גושים/חלקות" ולוודא בטאב 2 שהבניין המיועד טרם נבנה מחדש.'
      },
      {
        order: '3',
        key: 'in_planning',
        tone: 'indigo',
        titleHe: 'בהליך תכנוני / סטטוטורי',
        ruleHe: 'מתחם מוכרז שטרם קיבל מתן תוקף לתב"ע (התארגנות / תכנית מוגשת / הפקדה).',
        actionHe: 'בדוק מכפיל יח"ד (תקן 21 >= ×2.8) ואת סטטוס ההפקדה במבא"ת; צפה המתנה של ~8 ש׳.'
      },
      {
        order: '4',
        key: 'completed_or_fully_permitted',
        tone: 'slate',
        titleHe: 'אחרי רישוי / הושלם (מוסתר כברירת מחדל)',
        ruleHe: 'סטטוס "אחרי רישוי" או סך היתרים >= יח"ד מוצע (מיצוי הזכויות במתחם).',
        actionHe: 'מוסתר אוטומטית כדי שלא תבזבז זמן על בניינים שכבר אחרי היתר או אוכלסו.'
      }
    ];

    return `
      <!-- VIZ 11: Dual-Source Fusion + State Machine + Polygon Card Anatomy -->
      <div class="terminal-card rounded-xl p-4 space-y-3.5">
        <div class="flex flex-wrap items-center justify-between gap-2 border-b border-[#22252f] pb-2.5">
          <div>
            <h2 class="text-sm font-bold text-white">1. איך טאב 4 ממזג שתי שכבות ממשלתיות ומסווג כל מתחם (State Machine)</h2>
            <p class="text-[11px] text-slate-400 mt-0.5">כיום מכסה 24 ערים בקטלוג עם גבולות bbox מדויקים + קישורים למודעות ב-${snap.listingsCount} נכסים בסורק שלך.</p>
          </div>
          <button type="button" data-action="guide-jump-workspace" data-ws="complexes" class="px-3 py-1 rounded-lg bg-[#181b24] hover:bg-[#222633] border border-indigo-500/40 text-indigo-200 text-[11px] font-semibold transition">
            פתח חוקר מתחמים (טאב 4) ←
          </button>
        </div>

        <div class="grid grid-cols-1 md:grid-cols-3 gap-3 text-[11px]">
          <div class="bg-[#0a0b0f] border border-indigo-500/35 rounded-lg p-3 space-y-1">
            <span class="text-[10px] font-bold text-indigo-300">קלט א׳ · שכבת GIS ארצית</span>
            <div class="font-bold text-white">פוליגוני מתחמים (<code>append_gis_urban_renewal</code>)</div>
            <div class="text-slate-300">מספקת קואורדינטות מדויקות של כל גבול מתחם, מספר תכנית ותאריך אישור תב"ע.</div>
          </div>
          <div class="bg-[#0a0b0f] border border-cyan-500/35 rounded-lg p-3 space-y-1">
            <span class="text-[10px] font-bold text-cyan-200">קלט ב׳ · טבלת הרשות להתחדשות</span>
            <div class="font-bold text-white">נתוני ביצוע + הגנת עמודות מוסחות</div>
            <div class="text-slate-300">שולף <code>YachadKayam</code>, <code>YachadMutza</code>, <code>SachHeterim</code> ו-<code>Status</code> — ומנקה אוטומטית שורות עם עמודות מוסטות (<code>isShiftedRow</code>) כדי שלא יתערבב URL במספרי יח"ד.</div>
          </div>
          <div class="bg-[#0a0b0f] border border-emerald-500/35 rounded-lg p-3 space-y-1">
            <span class="text-[10px] font-bold text-emerald-300">מיזוג והצלבה (<code>enrichAndClassifyComplexes</code>)</span>
            <div class="font-bold text-white">סיווג + הצלבה גיאומטרית לטאב 3</div>
            <div class="text-slate-300">מריץ <code>pointInPolygon</code> על כל מודעות טאב 3 ומציג בתוך הכרטיס מודעות פעילות שנופלות ממש בתוך הפוליגון.</div>
          </div>
        </div>

        <div class="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-2.5">
          ${complexStages.map((cs) => {
            const pal = getTonePalette(cs.tone);
            return `
              <div class="bg-[#0a0b0f] border ${pal.border} rounded-xl p-3 flex flex-col justify-between gap-2.5">
                <div class="space-y-1.5">
                  <span class="inline-flex px-2 py-0.5 rounded border text-[10px] font-bold ${pal.badge}">שלב ${cs.order}</span>
                  <h3 class="text-[13px] font-bold text-white">${escHtml(cs.titleHe)}</h3>
                  <div class="text-[11px] text-slate-300"><strong>חוק סיווג:</strong> ${escHtml(cs.ruleHe)}</div>
                  <div class="text-[11px] text-slate-400"><strong>פעולה מומלצת:</strong> ${escHtml(cs.actionHe)}</div>
                </div>
                <button type="button" data-action="guide-jump-workspace" data-ws="complexes" data-stage="${escHtml(cs.key)}"
                  class="w-full py-1 rounded bg-[#181b24] hover:bg-[#222633] border border-[#272b38] text-slate-200 text-[10.5px] font-semibold transition">
                  סנן שלב ${cs.order} בטאב 4 ←
                </button>
              </div>
            `;
          }).join('')}
        </div>
      </div>

      <!-- Polygon Cadastral Extraction Visual Flow -->
      <div class="terminal-card rounded-xl p-4 space-y-3">
        <div class="border-b border-[#22252f] pb-2">
          <h2 class="text-sm font-bold text-white">2. איך מגיעים מכרטיס מתחם אל דירה ספציפית ובדיקת חלקה (Top-Down)</h2>
        </div>
        <div class="grid grid-cols-1 md:grid-cols-4 gap-3 text-[11px]">
          <div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg p-3 space-y-1">
            <div class="font-bold text-indigo-300">1. חשיפת חלקות מהמפה</div>
            <div class="text-slate-300">לחיצה על <strong>"חשוף גושים/חלקות וכתובות במתחם"</strong> שולפת שכבת קדסטר ל-bbox המתחם וחותכת רק חלקות שמרכזן בתוך הפוליגון.</div>
          </div>
          <div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg p-3 space-y-1">
            <div class="font-bold text-emerald-300">2. משיכת כתובות רחוב</div>
            <div class="text-slate-300">השרת שולף דוסייה מרשם ל-6 החלקות המובילות ומצרף את שמות הרחובות ומספרי הבתים מתחת לכל <code>גוש / חלקה</code>.</div>
          </div>
          <div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg p-3 space-y-1">
            <div class="font-bold text-amber-300">3. קפיצה לבודק החלקה (טאב 2)</div>
            <div class="text-slate-300">לחיצה על <strong>"בדוק חלקה (Tab 2)"</strong> טוענת מיד עסקאות היסטוריות, אשכול סוציואקונומי ובניין מינימלי/מקסימלי (PushState).</div>
          </div>
          <div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg p-3 space-y-1">
            <div class="font-bold text-cyan-200">4. איתור ביד2 ובמבא"ת</div>
            <div class="text-slate-300">לחיצת <strong>מבא"ת</strong> מציגה מסמכי תכנית והיתרים, וקישור <strong>יד2 בעיר</strong> פותח חיפוש ממוקד עם קוד עיר, מצב ישן ומיון מחיר עולה.</div>
          </div>
        </div>
      </div>
    `;
  }

  function renderGlossary() {
    const grid = getEl('guide-glossary-grid');
    const countEl = getEl('guide-glossary-count');
    const input = getEl('guide-search-input');
    if (input && input.value !== uiState.searchQuery) {
      input.value = uiState.searchQuery;
    }
    const items = guideContent.filterGlossaryItems(uiState.searchQuery);
    if (countEl) {
      countEl.textContent = `מציג ${items.length} מתוך ${guideContent.GUIDE_GLOSSARY.length} מושגים`;
    }
    if (!grid) return;

    if (items.length === 0) {
      grid.innerHTML = `
        <div class="col-span-full bg-[#0a0b0f] border border-[#22252f] rounded-lg p-5 text-center text-slate-400">
          לא נמצאו מושגים התואמים לחיפוש "${escHtml(uiState.searchQuery)}". נסה מילה כמו <code>תקן 21</code>, <code>גילום</code> או <code>T_taint</code>.
        </div>
      `;
      return;
    }

    grid.innerHTML = items.map((it) => `
      <div class="bg-[#0a0b0f] border border-[#22252f] rounded-lg p-3 space-y-1.5">
        <div class="flex flex-wrap items-center justify-between gap-1.5">
          <strong class="text-white text-[12px]">${escHtml(it.termHe)}</strong>
          <span class="px-1.5 py-0.5 rounded bg-[#181b24] border border-[#272b38] text-indigo-300 text-[10px]">${escHtml(it.categoryHe)}</span>
        </div>
        <div class="text-[11px] text-slate-300 leading-relaxed">${escHtml(it.descHe)}</div>
      </div>
    `).join('');
  }

  function renderBody(snap) {
    const body = getEl('guide-body');
    if (!body) return;
    if (uiState.section === 'pb-israel') {
      body.innerHTML = renderPbIsraelSection();
    } else if (uiState.section === 'ws3-ranker') {
      body.innerHTML = renderWs3RankerSection(snap);
    } else if (uiState.section === 'ws4-complexes') {
      body.innerHTML = renderWs4ComplexesSection(snap);
    } else {
      body.innerHTML = renderOverviewSection(snap);
    }
  }

  function render() {
    syncSubTabButtons();
    const snap = computeLiveSnapshot();
    renderLiveStrip(snap);
    renderBody(snap);
    renderGlossary();
  }

  /**
   * @param {string} sectionKey
   * @returns {'overview'|'pb-israel'|'ws3-ranker'|'ws4-complexes'}
   */
  function resolveSectionKey(sectionKey) {
    if (sectionKey === 'pb-israel' || sectionKey === 'ws3-ranker' || sectionKey === 'ws4-complexes') {
      return sectionKey;
    }
    return 'overview';
  }

  /**
   * Switches sub-tab inside Workspace 5.
   * @param {string} sectionKey
   * @param {{ skipHistory?: boolean }} [opts]
   */
  function setSection(sectionKey, opts = {}) {
    uiState.section = resolveSectionKey(sectionKey);
    render();
    if (!opts?.skipHistory && typeof deps.onSubStateChanged === 'function') {
      deps.onSubStateChanged();
    }
    log('debug', 'guide_section_changed', { section: uiState.section });
  }

  /**
   * Jumps from another workspace into `/guide?section=...` via Tier A `pushState`.
   * @param {string} sectionKey
   */
  function openSection(sectionKey) {
    uiState.section = resolveSectionKey(sectionKey);
    if (typeof deps.switchWorkspace === 'function') {
      deps.switchWorkspace('guide', { skipHistory: true });
    }
    render();
    if (typeof deps.onRoutePush === 'function') {
      deps.onRoutePush({ workspace: 'guide', guideSection: uiState.section }, { scrollToTop: true });
    }
    log('info', 'guide_opened_from_context', { section: uiState.section });
  }

  function selectPbStage(stepVal) {
    if (stepVal === 'all') {
      uiState.selectedPbStep = 'all';
    } else {
      const n = Number(stepVal);
      uiState.selectedPbStep = n >= 1 && n <= 7 ? n : 4;
    }
    render();
  }

  function toggleChecklistItem(checkId) {
    if (!checkId) return;
    if (uiState.checkedIds.has(checkId)) {
      uiState.checkedIds.delete(checkId);
    } else {
      uiState.checkedIds.add(checkId);
    }
    render();
  }

  function resetChecklist() {
    uiState.checkedIds.clear();
    render();
  }

  function setSearchQuery(q) {
    uiState.searchQuery = String(q ?? '');
    renderGlossary();
  }

  function getRouteSnapshot() {
    return {
      guideSection: uiState.section
    };
  }

  function applyRouteState(route) {
    const sec = route?.guideSection || 'overview';
    setSection(sec, { skipHistory: true });
  }

  const unsubs = [];
  function bindStoreListeners() {
    if (!appStore || typeof appStore.on !== 'function') return;
    const refreshIfVisible = () => {
      if (appStore.getState()?.activeWorkspace === 'guide') {
        render();
      }
    };
    unsubs.push(appStore.on('state:saved', refreshIfVisible));
    unsubs.push(appStore.on('state:loaded', refreshIfVisible));
    unsubs.push(appStore.on('state:reset', refreshIfVisible));
    unsubs.push(appStore.on('preset:loaded', refreshIfVisible));
    unsubs.push(appStore.on('workspace:changed', (ws) => {
      if (ws === 'guide') {
        render();
      }
    }));
  }

  function init() {
    bindStoreListeners();
    render();
  }

  function destroy() {
    while (unsubs.length > 0) {
      const unsub = unsubs.pop();
      if (typeof unsub === 'function') unsub();
    }
  }

  return {
    init,
    render,
    setSection,
    openSection,
    selectPbStage,
    toggleChecklistItem,
    resetChecklist,
    setSearchQuery,
    getRouteSnapshot,
    applyRouteState,
    getState: () => ({
      section: uiState.section,
      selectedPbStep: uiState.selectedPbStep,
      searchQuery: uiState.searchQuery,
      checkedCount: uiState.checkedIds.size
    }),
    destroy
  };
}

export default createGuideUI;
