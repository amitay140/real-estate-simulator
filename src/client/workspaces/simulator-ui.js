/**
 * src/client/workspaces/simulator-ui.js
 * Workspace 1 DOM Controller + Global Navigation / Presets / Toast / Floating Heatmap HUD.
 * Pure ES Module without inline event handlers or localStorage assumptions.
 */

import {
  CategoryScale,
  Chart,
  Filler,
  Legend,
  LinearScale,
  LineController,
  LineElement,
  PointElement,
  Tooltip
} from 'chart.js';

let chartRegistered = false;
function ensureChartRegistered() {
  if (!chartRegistered && typeof Chart?.register === 'function') {
    Chart.register(
      LineController,
      LineElement,
      PointElement,
      CategoryScale,
      LinearScale,
      Legend,
      Tooltip,
      Filler
    );
    chartRegistered = true;
  }
}

/**
 * @param {unknown} str
 */
export function escapeHtml(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/**
 * @param {number} num
 */
export function fmtILS(num) {
  return (num < 0 ? '-₪' : '₪') + Math.round(Math.abs(Number(num) || 0)).toLocaleString('en-US');
}

/**
 * @param {number} num
 */
export function fmtShortILS(num) {
  const abs = Math.abs(Number(num) || 0);
  const sign = num < 0 ? '-' : '';
  if (abs >= 1000000) return sign + '₪' + (abs / 1000000).toFixed(2) + 'M';
  if (abs >= 1000) return sign + '₪' + Math.round(abs / 1000) + 'K';
  return fmtILS(num);
}

/**
 * @param {number} num
 * @param {number} [decimals]
 */
export function fmtPct(num, decimals = 2) {
  return (Number(num) || 0).toFixed(decimals) + '%';
}

/**
 * @param {object} deps
 */
export function createSimulatorUI(deps = {}) {
  const appStore = deps.appStore;
  const simEngine = deps.simEngine;
  const appLogger = deps.appLogger;
  const doc = deps.document || globalThis.document;
  const win = deps.window || globalThis;

  /** @type {any} */
  let mainChartInstance = null;
  let toastTimer = null;
  let sliderDragging = false;

  /**
   * @param {string} id
   * @returns {any}
   */
  function getEl(id) {
    return doc ? doc.getElementById(id) : null;
  }

  function getState() {
    return appStore.getState();
  }

  function log(level, event, meta) {
    if (appLogger && typeof appLogger.log === 'function') {
      appLogger.log(level, 'simulator-ui', event, meta);
    }
  }

  /**
   * @param {string} msg
   * @param {boolean} [isError]
   */
  function showSimToast(msg, isError = false) {
    const el = getEl('sim-toast');
    if (!el) return;
    el.textContent = msg;
    el.className = isError
      ? 'fixed bottom-5 left-5 z-50 px-4 py-2.5 rounded-lg bg-[#181b24] border border-rose-500/45 text-rose-300 text-xs font-medium shadow-2xl'
      : 'fixed bottom-5 left-5 z-50 px-4 py-2.5 rounded-lg bg-[#181b24] border border-emerald-500/40 text-emerald-300 text-xs font-medium shadow-2xl';
    el.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
      el.classList.add('hidden');
    }, 3400);
  }

  function togglePresetsMenu(forceOpen) {
    const menu = getEl('presets-menu');
    if (!menu) return;
    const isHidden = menu.classList.contains('hidden');
    const shouldOpen = forceOpen !== undefined ? Boolean(forceOpen) : isHidden;
    menu.classList.toggle('hidden', !shouldOpen);
  }

  /**
   * @param {string} target
   * @param {{ silent?: boolean, fromRouter?: boolean, skipHistory?: boolean }} [opts]
   */
  function switchWorkspace(target, opts = {}) {
    const state = getState();
    const resolved = typeof appStore.resolveWorkspace === 'function'
      ? appStore.resolveWorkspace(target)
      : target;
    state.activeWorkspace = resolved;

    const wsIds = typeof appStore.getWorkspaces === 'function'
      ? appStore.getWorkspaces()
      : ['simulator', 'market', 'ranker', 'complexes'];
    const activeTabCls = 'px-3.5 py-1.5 rounded-md bg-[#1e212b] text-white font-semibold shadow-sm transition';
    const idleTabCls = 'px-3.5 py-1.5 rounded-md text-slate-400 hover:text-white font-medium transition';

    wsIds.forEach((ws) => {
      const pane = getEl(`workspace-${ws}`);
      const tab = getEl(`ws-tab-${ws}`);
      const isMatch = ws === resolved;
      if (pane) pane.classList.toggle('hidden', !isMatch);
      if (tab) {
        tab.className = isMatch ? activeTabCls : idleTabCls;
        if (isMatch) tab.setAttribute('aria-current', 'page');
        else tab.removeAttribute('aria-current');
      }
    });

    togglePresetsMenu(false);
    if (resolved === 'simulator' && mainChartInstance && typeof mainChartInstance.resize === 'function') {
      try {
        mainChartInstance.resize();
      } catch (err) {
        log('debug', 'chart_resize_failed', { error: err?.message || String(err) });
      }
    }

    if (!opts?.silent) {
      appStore.save();
    }
    if (!opts?.silent && !opts?.fromRouter && !opts?.skipHistory && typeof deps.onNavigateWorkspace === 'function') {
      deps.onNavigateWorkspace(resolved, opts);
    }
    appStore.emit('workspace:changed', resolved);
    log('debug', 'workspace_switched', { workspace: resolved });
  }

  function updateHeaderSummary() {
    const state = getState();
    const hdr = getEl('hdr-active-summary');
    if (!hdr) return;
    const modeLabel = state.mode === 'kablan'
      ? `קבלן ${Math.round((state.paymentPlanUpfront || 0.1) * 100)}/${Math.round((1 - (state.paymentPlanUpfront || 0.1)) * 100)}`
      : (state.noPb ? 'ללא פ"ב' : `פ"ב +${state.advanced?.pbUplift ?? 30}%`);
    hdr.textContent = `${fmtILS(state.propertyPrice)} · ${modeLabel}`;
  }

  function syncModeAndPlanButtons() {
    const state = getState();
    const isYad2 = state.mode !== 'kablan';

    const yad2Cell = getEl('param-yad2-cell');
    const kablanCell = getEl('param-kablan-cell');
    if (yad2Cell) yad2Cell.classList.toggle('hidden', !isYad2);
    if (kablanCell) kablanCell.classList.toggle('hidden', isYad2);

    const activeTop = 'px-3 py-1 rounded-md text-xs font-semibold transition bg-[#232735] text-white';
    const idleTop = 'px-3 py-1 rounded-md text-xs font-medium transition text-slate-400 hover:text-white';
    const activeMini = 'px-2 py-0.5 rounded text-[11px] font-semibold transition bg-[#232735] text-white';
    const idleMini = 'px-2 py-0.5 rounded text-[11px] font-medium transition text-slate-400 hover:text-white';

    const btnTopYad2 = getEl('btn-top-yad2');
    const btnTopKablan = getEl('btn-top-kablan');
    const btnModeYad2 = getEl('btn-mode-yad2');
    const btnModeKablan = getEl('btn-mode-kablan');

    if (btnTopYad2) btnTopYad2.className = isYad2 ? activeTop : idleTop;
    if (btnTopKablan) btnTopKablan.className = !isYad2 ? activeTop : idleTop;
    if (btnModeYad2) btnModeYad2.className = isYad2 ? activeMini : idleMini;
    if (btnModeKablan) btnModeKablan.className = !isYad2 ? activeMini : idleMini;

    const plans = [
      { id: 'btn-plan-10', ratio: 0.10 },
      { id: 'btn-plan-15', ratio: 0.15 },
      { id: 'btn-plan-20', ratio: 0.20 },
      { id: 'btn-plan-50', ratio: 0.50 }
    ];
    plans.forEach((p) => {
      const btn = getEl(p.id);
      if (!btn) return;
      const selected = Math.abs((state.paymentPlanUpfront ?? 0.10) - p.ratio) < 0.005;
      btn.className = selected
        ? 'py-0.5 rounded text-[10px] font-semibold border border-indigo-500/60 bg-indigo-500/20 text-indigo-200 tnum'
        : 'py-0.5 rounded text-[10px] font-medium border border-[#262a36] bg-[#0a0b0f] text-slate-400 tnum';
    });

    const chartBtns = [
      { id: 'btn-chart-cagr', metric: 'cagr' },
      { id: 'btn-chart-networth', metric: 'networth' },
      { id: 'btn-chart-profit', metric: 'profit' }
    ];
    chartBtns.forEach((b) => {
      const el = getEl(b.id);
      if (!el) return;
      const active = state.chartMetric === b.metric;
      el.className = active
        ? 'px-3 py-1 rounded-md text-xs font-semibold bg-[#232735] text-white'
        : 'px-3 py-1 rounded-md text-xs font-medium text-slate-400 hover:text-white';
    });

    const sub = getEl('chart-subtitle');
    if (sub) {
      if (state.chartMetric === 'networth') {
        sub.textContent = 'שווי הון נטו (₪) בכל שנת יציאה מול שוק ההון + DCA';
      } else if (state.chartMetric === 'profit') {
        sub.textContent = 'רווח נקי מצטבר (₪) אחרי עלויות ומיסים בכל שנת יציאה';
      } else {
        sub.textContent = 'תשואה שנתית משוקללת (IRR %) בכל שנת יציאה מול שוק ההון + DCA';
      }
    }
  }

  function syncInputsFromState() {
    const state = getState();
    const adv = state.advanced || {};

    const setVal = (id, val) => {
      const el = getEl(id);
      if (el && val !== undefined && val !== null) el.value = String(val);
    };
    const setCheck = (id, checked) => {
      const el = getEl(id);
      if (el) el.checked = Boolean(checked);
    };

    setVal('inp-property-price', state.propertyPrice);
    setVal('num-property-price', state.propertyPrice);
    setVal('inp-monthly-rent', adv.monthlyRent);
    setVal('num-monthly-rent', adv.monthlyRent);
    setVal('inp-mortgage-rate', state.mortgageRate);
    setVal('inp-equity-pct', state.equityPct);
    setVal('inp-appreciation', adv.appreciation);
    setVal('inp-stock-return', state.stockReturn);
    setVal('inp-pb-year', state.pbYear);
    setCheck('chk-no-pb', state.noPb);
    setVal('adv-pb-uplift', adv.pbUplift);
    setVal('inp-key-years', state.keyYears);
    setVal('adv-idle-yield', adv.idleYield);
    setVal('inp-horizon', state.horizon);

    setVal('adv-tax-profile', adv.taxProfile || 'single');
    setVal('adv-re-tax', adv.reCapGainsTax ?? 0);
    setVal('adv-buy-costs', adv.buyCosts ?? 120000);
    setVal('adv-selling-cost-pct', adv.sellingCostPct ?? 2.0);
    setVal('adv-exit-fee', adv.exitFee ?? 18000);
    setVal('adv-stock-tax', adv.stockTax ?? 25);
    setVal('adv-rent-growth', adv.rentGrowth ?? 2.0);
    setVal('adv-maintenance', adv.maintenance ?? 0);
    setVal('adv-mortgage-years', adv.mortgageYears ?? 25);
    setVal('adv-mortgage-method', adv.mortgageMethod || 'spitzer');
    setVal('adv-pb-replace', adv.pbReplace || 'replace');
    setCheck('adv-cashflow-dca', adv.cashflowDca !== false);
    setCheck('adv-pb-rent-stepup', adv.pbRentStepUp !== false);

    const pbRange = getEl('inp-pb-year');
    if (pbRange) pbRange.disabled = Boolean(state.noPb);

    const heatContainer = getEl('heatmap-Collapsible-container');
    const lblToggle = getEl('lbl-toggle-heatmap');
    const icnToggle = getEl('icn-toggle-heatmap');
    const open = state.heatmapOpen !== false;
    if (heatContainer) heatContainer.classList.toggle('hidden', !open);
    if (lblToggle) lblToggle.textContent = open ? 'צמצם מפה' : 'הצג מפה';
    if (icnToggle) icnToggle.textContent = open ? '−' : '+';

    syncModeAndPlanButtons();
    renderCapitalSources();
    updateDynamicLabels();
  }

  function updateDynamicLabels() {
    const state = getState();
    const adv = state.advanced || {};
    const reqEquity = state.propertyPrice * (state.equityPct / 100);
    const mortgage = Math.max(0, state.propertyPrice - reqEquity);
    const annualRent = (adv.monthlyRent || 0) * 12;
    const grossYield = state.propertyPrice > 0 ? (annualRent / state.propertyPrice) * 100 : 0;

    const setText = (id, txt) => {
      const el = getEl(id);
      if (el) el.textContent = txt;
    };

    setText('lbl-rent-yield', fmtPct(grossYield, 2));
    setText('lbl-mortgage-rate', fmtPct(state.mortgageRate, 2));
    setText('lbl-equity-pct', `${Math.round(state.equityPct)}%`);
    setText('lbl-equity-auto', fmtShortILS(reqEquity));
    setText('lbl-mortgage-auto', fmtILS(mortgage));
    setText('lbl-appreciation', fmtPct(adv.appreciation || 0, 2));
    setText('lbl-stock-return', fmtPct(state.stockReturn, 2));
    setText('lbl-pb-year', state.noPb ? 'ללא פ"ב' : `שנה ${state.pbYear}`);
    setText('lbl-key-years', `${state.keyYears} ${state.keyYears === 1 ? 'שנה' : 'שנים'}`);
    setText('lbl-horizon', `${state.horizon} שנים`);
    setText('heatmap-horizon-lbl', `${state.horizon} שנים`);
    setText('heatmap-stock-lbl', fmtPct(state.stockReturn, 1));

    const upfront = state.propertyPrice * (state.paymentPlanUpfront ?? 0.10);
    const buyCosts = Number(adv.buyCosts) || 0;
    const idle = Math.max(0, reqEquity - upfront - buyCosts);
    setText('lbl-kablan-upfront', fmtShortILS(upfront + buyCosts));
    setText('lbl-kablan-idle', fmtShortILS(idle));

    updateHeaderSummary();
  }

  function syncDefaultEquityToRequired() {
    const state = getState();
    const required = Math.round(state.propertyPrice * (state.equityPct / 100));
    const sources = Array.isArray(state.capitalSources) ? state.capitalSources : [];
    if (sources.length === 0) return;

    const primary = sources.find((s) => s.type === 'equity') || sources[0];
    const othersTotal = sources
      .filter((s) => s.id !== primary.id)
      .reduce((sum, s) => sum + (Number(s.amount) || 0), 0);
    primary.amount = Math.max(0, required - othersTotal);
  }

  function renderCapitalSources() {
    const state = getState();
    const listEl = getEl('capital-sources-list');
    const sources = Array.isArray(state.capitalSources) ? state.capitalSources : [];

    if (listEl) {
      listEl.innerHTML = sources.map((src) => {
        const canRemove = sources.length > 1;
        return `
          <div class="grid grid-cols-12 gap-2 items-center bg-[#0a0b0f] p-2 rounded-lg border border-[#22252f]">
            <div class="col-span-4">
              <input type="text" value="${escapeHtml(src.name)}" data-cap-id="${src.id}" data-cap-field="name"
                class="w-full bg-[#13151c] border border-[#262a36] rounded px-2 py-1 text-white text-xs" />
            </div>
            <div class="col-span-3">
              <input type="number" step="10000" min="0" value="${Number(src.amount) || 0}" data-cap-id="${src.id}" data-cap-field="amount"
                class="w-full bg-[#13151c] border border-[#262a36] rounded px-2 py-1 text-white text-xs tnum" />
            </div>
            <div class="col-span-2">
              <select data-cap-id="${src.id}" data-cap-field="type"
                class="w-full bg-[#13151c] border border-[#262a36] rounded px-1.5 py-1 text-slate-200 text-xs">
                <option value="equity" ${src.type === 'equity' ? 'selected' : ''}>הון עצמי</option>
                <option value="loan" ${src.type === 'loan' ? 'selected' : ''}>הלוואה</option>
              </select>
            </div>
            <div class="col-span-2">
              <div class="flex items-center gap-1">
                <input type="number" step="0.25" min="0" max="20" value="${Number(src.costRate) || 0}" data-cap-id="${src.id}" data-cap-field="costRate"
                  class="w-full bg-[#13151c] border border-[#262a36] rounded px-1.5 py-1 text-white text-xs tnum text-center" />
                <span class="text-[10px] text-slate-500">%</span>
              </div>
            </div>
            <div class="col-span-1 text-left">
              <button type="button" data-action="remove-capital-source" data-cap-id="${src.id}" ${canRemove ? '' : 'disabled'}
                class="px-2 py-1 rounded text-xs ${canRemove ? 'text-rose-400 hover:bg-rose-500/10' : 'text-slate-600 cursor-not-allowed'}">×</button>
            </div>
          </div>
        `;
      }).join('');
    }

    const totalEntered = sources.reduce((sum, s) => sum + (Number(s.amount) || 0), 0);
    const required = Math.round(state.propertyPrice * (state.equityPct / 100));
    const diff = totalEntered - required;
    const mortgageNeeded = Math.max(0, state.propertyPrice - totalEntered);
    const ltv = state.propertyPrice > 0 ? Math.round((mortgageNeeded / state.propertyPrice) * 100) : 0;
    const wacc = totalEntered > 0
      ? sources.reduce((sum, s) => sum + ((Number(s.amount) || 0) * (Number(s.costRate) || 0)), 0) / totalEntered
      : 0;

    const setText = (id, txt) => {
      const el = getEl(id);
      if (el) el.textContent = txt;
    };

    setText('sum-total-capital', fmtILS(totalEntered));
    setText('lbl-equity-required', fmtILS(required));
    setText('lbl-equity-required-summary', fmtILS(required));
    setText('lbl-equity-entered-summary', fmtILS(totalEntered));
    setText('sum-mortgage-needed', fmtILS(mortgageNeeded));
    setText('sum-ltv-wacc', `${ltv}% | ${wacc.toFixed(1)}%`);

    const missingEl = getEl('lbl-equity-missing');
    if (missingEl) {
      if (Math.abs(diff) < 100) {
        missingEl.textContent = '₪0';
        missingEl.className = 'text-xs font-semibold text-emerald-400';
      } else if (diff < 0) {
        missingEl.textContent = `חסר ${fmtILS(Math.abs(diff))}`;
        missingEl.className = 'text-xs font-semibold text-rose-400';
      } else {
        missingEl.textContent = `עודף ${fmtILS(diff)}`;
        missingEl.className = 'text-xs font-semibold text-amber-300';
      }
    }

    const pillEl = getEl('lbl-equity-status-pill');
    const gapBox = getEl('equity-gap-actions');
    const hasGap = Math.abs(diff) >= 500;
    if (gapBox) gapBox.classList.toggle('hidden', !hasGap);
    if (pillEl) {
      if (!hasGap) {
        pillEl.textContent = 'מלא';
        pillEl.className = 'text-[10px] px-1.5 py-0 rounded bg-emerald-500/10 text-emerald-400 border border-emerald-500/25 font-medium';
      } else if (diff < 0) {
        pillEl.textContent = 'חסר הון';
        pillEl.className = 'text-[10px] px-1.5 py-0 rounded bg-rose-500/15 text-rose-300 border border-rose-500/35 font-medium';
      } else {
        pillEl.textContent = 'עודף הון';
        pillEl.className = 'text-[10px] px-1.5 py-0 rounded bg-amber-500/15 text-amber-300 border border-amber-500/35 font-medium';
      }
    }
  }

  function addCapitalSource() {
    const state = getState();
    const maxId = state.capitalSources.reduce((m, s) => Math.max(m, Number(s.id) || 0), 0);
    state.capitalSources.push({
      id: maxId + 1,
      name: 'מקור נוסף',
      amount: 50000,
      type: 'equity',
      costRate: 0.0
    });
    renderCapitalSources();
    recalculateAndRender();
    appStore.save();
  }

  /**
   * @param {number} id
   */
  function removeCapitalSource(id) {
    const state = getState();
    if (state.capitalSources.length <= 1) return;
    state.capitalSources = state.capitalSources.filter((s) => Number(s.id) !== Number(id));
    renderCapitalSources();
    recalculateAndRender();
    appStore.save();
  }

  /**
   * @param {number} id
   * @param {string} field
   * @param {string|number} value
   */
  function updateCapitalSource(id, field, value) {
    const state = getState();
    const src = state.capitalSources.find((s) => Number(s.id) === Number(id));
    if (!src) return;
    if (field === 'amount' || field === 'costRate') {
      src[field] = Math.max(0, Number(value) || 0);
    } else if (field === 'type') {
      src.type = value === 'loan' ? 'loan' : 'equity';
    } else {
      src[field] = String(value ?? '');
    }
    renderCapitalSources();
    recalculateAndRender();
    appStore.save();
  }

  function recalcPriceFromEquity() {
    const state = getState();
    const total = state.capitalSources.reduce((s, c) => s + (Number(c.amount) || 0), 0);
    if (total <= 0) return;
    const ratio = Math.max(0.25, (Number(state.equityPct) || 25) / 100);
    state.propertyPrice = Math.max(500000, Math.round(total / ratio / 1000) * 1000);
    syncInputsFromState();
    recalculateAndRender();
    appStore.save();
    showSimToast(`שווי הנכס עודכן ל-${fmtILS(state.propertyPrice)} לפי ההון שהוזן`);
  }

  function applyAutoBuyCosts(silent = false) {
    const state = getState();
    const profile = state.advanced.taxProfile || 'single';
    const tax = simEngine.calcIsraeliPurchaseTax(state.propertyPrice, profile);
    const totalBuyCosts = Math.round((tax + 35000) / 1000) * 1000;
    state.advanced.buyCosts = totalBuyCosts;
    const inp = getEl('adv-buy-costs');
    if (inp) inp.value = String(totalBuyCosts);
    if (!silent) {
      recalculateAndRender();
      appStore.save();
      showSimToast(`עודכנו הוצאות רכישה ל-${fmtILS(totalBuyCosts)} (מס רכישה ${fmtILS(tax)} + ₪35K)`);
    }
  }

  function onTaxProfileChange() {
    const state = getState();
    const sel = getEl('adv-tax-profile');
    const profile = sel ? sel.value : 'single';
    state.advanced.taxProfile = profile;
    state.advanced.reCapGainsTax = profile === 'single' ? 0 : 25;
    const reTaxEl = getEl('adv-re-tax');
    if (reTaxEl) reTaxEl.value = String(state.advanced.reCapGainsTax);
    applyAutoBuyCosts(true);
    recalculateAndRender();
    appStore.save();
  }

  /**
   * @param {'yad2'|'kablan'} mode
   * @param {{ skipHistory?: boolean }} [opts]
   */
  function setMode(mode, opts = {}) {
    const state = getState();
    state.mode = mode === 'kablan' ? 'kablan' : 'yad2';
    syncModeAndPlanButtons();
    updateDynamicLabels();
    recalculateAndRender();
    appStore.save();
    if (!opts?.skipHistory && typeof deps.onSubStateChanged === 'function') {
      deps.onSubStateChanged();
    }
  }

  /**
   * @param {number} ratio
   */
  function setPaymentPlan(ratio) {
    const state = getState();
    state.paymentPlanUpfront = Number(ratio) || 0.10;
    syncModeAndPlanButtons();
    updateDynamicLabels();
    recalculateAndRender();
    appStore.save();
  }

  /**
   * @param {'cagr'|'networth'|'profit'} metric
   * @param {{ skipHistory?: boolean }} [opts]
   */
  function setChartMetric(metric, opts = {}) {
    const state = getState();
    state.chartMetric = metric || 'cagr';
    syncModeAndPlanButtons();
    recalculateAndRender();
    appStore.save();
    if (!opts?.skipHistory && typeof deps.onSubStateChanged === 'function') {
      deps.onSubStateChanged();
    }
  }

  /**
   * @param {string} panelId
   * @param {{ forceOpen?: boolean, skipHistory?: boolean }} [opts]
   */
  function toggleDrawer(panelId, opts = {}) {
    const panel = getEl(panelId);
    if (!panel) return;
    const isHidden = panel.classList.contains('hidden');
    const opening = opts.forceOpen !== undefined ? Boolean(opts.forceOpen) : isHidden;

    if (opening) {
      ['capital-sources-panel', 'advanced-settings-panel'].forEach((otherId) => {
        if (otherId !== panelId) {
          const other = getEl(otherId);
          if (other) other.classList.add('hidden');
        }
      });
    }

    panel.classList.toggle('hidden', !opening);
    const capOpen = !getEl('capital-sources-panel')?.classList.contains('hidden');
    const advOpen = !getEl('advanced-settings-panel')?.classList.contains('hidden');
    const icnCap = getEl('icn-drawer-capital');
    if (icnCap) icnCap.textContent = capOpen ? '−' : '+';
    const icnAdv = getEl('icn-drawer-advanced');
    if (icnAdv) icnAdv.textContent = advOpen ? '−' : '+';

    if (!opts?.skipHistory && typeof deps.onSubStateChanged === 'function') {
      deps.onSubStateChanged();
    }
  }

  function toggleHeatmap() {
    const state = getState();
    state.heatmapOpen = state.heatmapOpen === false;
    syncInputsFromState();
    appStore.save();
  }

  /**
   * @param {'propertyPrice'|'monthlyRent'} field
   * @param {string|number} rawVal
   */
  function syncFromNumber(field, rawVal) {
    const state = getState();
    const val = Math.max(0, Number(rawVal) || 0);
    if (field === 'propertyPrice') {
      state.propertyPrice = val;
      const slider = getEl('inp-property-price');
      if (slider) slider.value = String(Math.min(Math.max(val, Number(slider.min) || 0), Number(slider.max) || val));
      syncDefaultEquityToRequired();
      renderCapitalSources();
    } else if (field === 'monthlyRent') {
      state.advanced.monthlyRent = val;
      const slider = getEl('inp-monthly-rent');
      if (slider) slider.value = String(Math.min(Math.max(val, Number(slider.min) || 0), Number(slider.max) || val));
    }
    updateDynamicLabels();
    recalculateAndRender();
    appStore.save();
  }

  /**
   * @param {Event} [evt]
   */
  function onInputChange(evt) {
    const state = getState();
    const targetId = /** @type {HTMLElement|null} */ (evt?.target)?.id || '';

    const readNum = (id, fallback) => {
      const el = getEl(id);
      return el ? (Number(el.value) || 0) : fallback;
    };

    const nextPrice = readNum('inp-property-price', state.propertyPrice);
    const nextRent = readNum('inp-monthly-rent', state.advanced.monthlyRent);
    const nextEquity = Math.min(100, Math.max(25, readNum('inp-equity-pct', state.equityPct)));

    const priceOrEquityChanged = (
      targetId === 'inp-property-price' ||
      targetId === 'inp-equity-pct' ||
      nextPrice !== state.propertyPrice ||
      nextEquity !== state.equityPct
    );

    state.propertyPrice = nextPrice;
    state.mortgageRate = readNum('inp-mortgage-rate', state.mortgageRate);
    state.equityPct = nextEquity;
    state.stockReturn = readNum('inp-stock-return', state.stockReturn);
    state.pbYear = readNum('inp-pb-year', state.pbYear);
    state.noPb = Boolean(getEl('chk-no-pb')?.checked);
    state.keyYears = readNum('inp-key-years', state.keyYears);
    state.horizon = Math.max(2, readNum('inp-horizon', state.horizon));

    const numPrice = getEl('num-property-price');
    if (numPrice && targetId !== 'num-property-price') numPrice.value = String(state.propertyPrice);
    const numRent = getEl('num-monthly-rent');
    if (numRent && targetId !== 'num-monthly-rent') numRent.value = String(nextRent);

    const pbRange = getEl('inp-pb-year');
    if (pbRange) pbRange.disabled = state.noPb;

    state.advanced.monthlyRent = nextRent;
    state.advanced.appreciation = readNum('inp-appreciation', state.advanced.appreciation);
    state.advanced.pbUplift = readNum('adv-pb-uplift', state.advanced.pbUplift);
    state.advanced.idleYield = readNum('adv-idle-yield', state.advanced.idleYield);
    state.advanced.reCapGainsTax = readNum('adv-re-tax', state.advanced.reCapGainsTax);
    state.advanced.buyCosts = readNum('adv-buy-costs', state.advanced.buyCosts);
    state.advanced.sellingCostPct = readNum('adv-selling-cost-pct', state.advanced.sellingCostPct);
    state.advanced.exitFee = readNum('adv-exit-fee', state.advanced.exitFee);
    state.advanced.stockTax = readNum('adv-stock-tax', state.advanced.stockTax);
    state.advanced.rentGrowth = readNum('adv-rent-growth', state.advanced.rentGrowth);
    state.advanced.maintenance = readNum('adv-maintenance', state.advanced.maintenance);
    state.advanced.mortgageYears = Math.max(5, readNum('adv-mortgage-years', state.advanced.mortgageYears));
    state.advanced.mortgageMethod = getEl('adv-mortgage-method')?.value || 'spitzer';
    state.advanced.pbReplace = getEl('adv-pb-replace')?.value || 'replace';
    state.advanced.cashflowDca = Boolean(getEl('adv-cashflow-dca')?.checked);
    state.advanced.pbRentStepUp = Boolean(getEl('adv-pb-rent-stepup')?.checked);

    if (priceOrEquityChanged) {
      syncDefaultEquityToRequired();
      renderCapitalSources();
    }

    updateDynamicLabels();
    recalculateAndRender();
    appStore.save();
  }

  function renderHeatmap(headId = 'heatmap-head', bodyId = 'heatmap-body', isHud = false) {
    const state = getState();
    const headEl = getEl(headId);
    const bodyEl = getEl(bodyId);
    if (!headEl || !bodyEl) return;

    const rates = [2.5, 3.0, 3.5, 3.75, 4.0, 4.5, 5.0];
    const isYad2 = state.mode !== 'kablan';

    /** @type {Array<any>} */
    const columns = isYad2
      ? [
          ...[1, 2, 3, 4, 5, 7, 10].map((pb) => ({
            label: `פ"ב שנה ${pb}`,
            pbYear: pb,
            noPb: false,
            evalHorizon: pb
          })),
          {
            label: 'ללא פ"ב',
            pbYear: state.pbYear,
            noPb: true,
            evalHorizon: state.horizon
          }
        ]
      : [1, 2, 3, 4, 5, 6].map((ky) => ({
          label: `מפתח ${ky}ש`,
          keyYears: ky,
          evalHorizon: state.horizon
        }));

    headEl.innerHTML = `
      <tr>
        <th class="p-1.5 text-right text-slate-500 font-medium">ריבית \\ ${isYad2 ? 'מועד פ"ב' : 'שנות מפתח'}</th>
        ${columns.map((c) => `<th class="p-1.5 text-slate-300 font-semibold tnum">${c.label}</th>`).join('')}
      </tr>
    `;

    bodyEl.innerHTML = rates.map((rate) => {
      const cells = columns.map((col) => {
        const overrides = isYad2
          ? { mortgageRate: rate, noPb: col.noPb, pbYear: col.pbYear }
          : { mortgageRate: rate, keyYears: col.keyYears };
        const sim = simEngine.runSimulation(state, overrides);
        const hIdx = Math.max(0, Math.min(sim.yearsData.length - 1, (col.evalHorizon || state.horizon) - 1));
        const d = sim.yearsData[hIdx];
        if (!d) return '<td>—</td>';

        const diff = d.cagrTotalCapital - d.cagrStock;
        const reWins = d.netWorthRealEstate >= d.netWorthStock;
        const absDiff = Math.min(12, Math.abs(diff));
        const alpha = (0.12 + (absDiff / 12) * 0.30).toFixed(2);
        const bgStyle = reWins
          ? `background-color: rgba(16, 185, 129, ${alpha}); border-color: rgba(16, 185, 129, 0.35);`
          : `background-color: rgba(225, 29, 72, ${alpha}); border-color: rgba(225, 29, 72, 0.35);`;

        const isActive = isYad2
          ? (Math.abs(state.mortgageRate - rate) < 0.01 && ((col.noPb && state.noPb) || (!col.noPb && !state.noPb && state.pbYear === col.pbYear)))
          : (Math.abs(state.mortgageRate - rate) < 0.01 && state.keyYears === col.keyYears);

        const dataAttrs = isYad2
          ? (col.noPb ? `data-rate="${rate}" data-no-pb="true"` : `data-rate="${rate}" data-pb-year="${col.pbYear}"`)
          : `data-rate="${rate}" data-key-years="${col.keyYears}"`;

        return `
          <td ${isHud ? '' : `data-action="select-heatmap-cell" ${dataAttrs}`}
              style="${bgStyle}"
              class="heatmap-cell rounded-md p-1.5 border text-center tnum ${isActive ? 'heatmap-active ring-2 ring-white/80' : ''}">
            <div class="text-[11px] font-bold text-white">${d.cagrTotalCapital.toFixed(1)}%</div>
            <div class="text-[9px] text-slate-300/80">מול ${d.cagrStock.toFixed(1)}%</div>
          </td>
        `;
      }).join('');

      return `
        <tr>
          <td class="p-1.5 text-right font-semibold text-slate-300 bg-[#0a0b0f] rounded-md border border-[#22252f] tnum">${rate.toFixed(2)}%</td>
          ${cells}
        </tr>
      `;
    }).join('');
  }

  /**
   * @param {{ rate: number, pbYear?: number, noPb?: boolean, keyYears?: number }} sel
   */
  function selectHeatmapCell(sel) {
    const state = getState();
    state.mortgageRate = Number(sel.rate) || state.mortgageRate;
    if (state.mode === 'kablan') {
      if (sel.keyYears !== undefined) state.keyYears = Number(sel.keyYears) || state.keyYears;
    } else if (sel.noPb) {
      state.noPb = true;
    } else if (sel.pbYear !== undefined) {
      state.noPb = false;
      state.pbYear = Number(sel.pbYear) || state.pbYear;
    }

    if (getEl('chk-auto-close-heatmap')?.checked) {
      state.heatmapOpen = false;
    }

    syncInputsFromState();
    recalculateAndRender();
    appStore.save();
  }

  /**
   * @param {any} sim
   */
  function renderChart(sim) {
    const canvas = getEl('mainChart');
    if (!canvas || typeof canvas.getContext !== 'function') return;

    let ctx = null;
    try {
      ctx = canvas.getContext('2d');
    } catch (err) {
      log('debug', 'chart_context_unavailable', { error: err?.message || String(err) });
      return;
    }
    if (!ctx) return;

    ensureChartRegistered();
    const state = getState();
    const years = sim.yearsData;
    const labels = years.map((d) => `שנה ${d.year}`);

    let reData = years.map((d) => Number(d.cagrTotalCapital.toFixed(2)));
    let stockData = years.map((d) => Number(d.cagrStock.toFixed(2)));
    let ySuffix = '%';

    if (state.chartMetric === 'networth') {
      reData = years.map((d) => Math.round(d.netWorthRealEstate));
      stockData = years.map((d) => Math.round(d.netWorthStock));
      ySuffix = '₪';
    } else if (state.chartMetric === 'profit') {
      reData = years.map((d) => Math.round(d.netProfitOnSale));
      stockData = years.map((d) => Math.round(d.netStockProfit));
      ySuffix = '₪';
    }

    if (mainChartInstance && typeof mainChartInstance.destroy === 'function') {
      mainChartInstance.destroy();
      mainChartInstance = null;
    }

    try {
      mainChartInstance = new Chart(ctx, {
        type: 'line',
        data: {
          labels,
          datasets: [
            {
              label: 'נדל"ן (תזרים + מינוף)',
              data: reData,
              borderColor: '#818cf8',
              backgroundColor: 'rgba(129, 140, 248, 0.14)',
              borderWidth: 2.5,
              tension: 0.25,
              pointRadius: 3
            },
            {
              label: 'שוק ההון + DCA',
              data: stockData,
              borderColor: '#34d399',
              backgroundColor: 'rgba(52, 211, 153, 0.10)',
              borderWidth: 2.5,
              tension: 0.25,
              pointRadius: 3
            }
          ]
        },
        options: {
          responsive: true,
          maintainAspectRatio: false,
          interaction: { mode: 'index', intersect: false },
          plugins: {
            legend: { labels: { color: '#cbd5e1', font: { size: 12 } } }
          },
          scales: {
            x: { ticks: { color: '#64748b' }, grid: { color: 'rgba(255,255,255,0.04)' } },
            y: {
              ticks: {
                color: '#94a3b8',
                callback: (val) => ySuffix === '₪' ? fmtShortILS(Number(val)) : `${val}%`
              },
              grid: { color: 'rgba(255,255,255,0.05)' }
            }
          }
        }
      });
    } catch (err) {
      log('warn', 'chart_render_failed', { error: err?.message || String(err) });
    }
  }

  /**
   * @param {any} sim
   */
  function renderYearlyTable(sim) {
    const tbody = getEl('yearly-table-body');
    if (!tbody) return;
    const state = getState();
    const maxTableYears = Math.min(25, Math.max(20, state.horizon || 10));
    const rows = sim.yearsData.slice(1, maxTableYears);

    tbody.innerHTML = rows.map((d) => {
      const isHorizon = d.year === state.horizon;
      const rowCls = isHorizon
        ? 'bg-indigo-500/[0.10] font-semibold'
        : (d.isMilestone ? 'bg-emerald-500/[0.06]' : 'hover:bg-white/[0.02]');
      const badge = d.isMilestone ? '<span class="mr-1 text-[10px] px-1 rounded bg-indigo-500/20 text-indigo-300">יעד</span>' : '';
      return `
        <tr class="${rowCls} tnum">
          <td class="py-2 px-2.5 text-slate-200">${d.year}${badge}</td>
          <td class="py-2 px-2.5 text-slate-200">${fmtILS(d.propertyValue)}</td>
          <td class="py-2 px-2.5 text-slate-400">${fmtILS(d.remainingMortgage)}</td>
          <td class="py-2 px-2.5 text-slate-300">${fmtILS(d.cumulativeNetRentMinusMortgage)}</td>
          <td class="py-2 px-2.5 text-slate-300">${fmtILS(d.cumulativeIdleCashProfit)}</td>
          <td class="py-2 px-2.5 ${d.netProfitOnSale >= 0 ? 'text-emerald-400' : 'text-rose-400'}">${fmtILS(d.netProfitOnSale)}</td>
          <td class="py-2 px-2.5 font-semibold text-white">${fmtILS(d.netWorthRealEstate)}</td>
          <td class="py-2 px-2.5 font-semibold text-indigo-300">${fmtPct(d.cagrTotalCapital, 2)}</td>
          <td class="py-2 px-2.5 font-semibold text-emerald-400">${fmtPct(d.cagrStock, 2)}</td>
        </tr>
      `;
    }).join('');
  }

  function recalculateAndRender() {
    const state = getState();
    const sim = simEngine.runSimulation(state);
    const hIdx = Math.max(0, Math.min(sim.yearsData.length - 1, (state.horizon || 10) - 1));
    const d = sim.yearsData[hIdx];

    const setText = (id, txt) => {
      const el = getEl(id);
      if (el) el.textContent = txt;
    };

    if (d) {
      setText('kpi-re-cagr', fmtPct(d.cagrTotalCapital, 2));
      setText('kpi-re-networth', `הון נטו: ${fmtILS(d.netWorthRealEstate)}`);
      setText('kpi-stock-cagr', fmtPct(d.cagrStock, 2));
      setText('kpi-stock-networth', `הון נטו: ${fmtILS(d.netWorthStock)}`);

      const gap = d.netWorthRealEstate - d.netWorthStock;
      const reWins = gap >= 0;
      const diffEl = getEl('kpi-diff-shekel');
      if (diffEl) {
        diffEl.textContent = `${reWins ? '+' : '-'}${fmtILS(Math.abs(gap))}`;
        diffEl.className = `text-2xl font-bold mt-1 tnum ${reWins ? 'text-indigo-300' : 'text-emerald-400'}`;
      }
      const badgeEl = getEl('kpi-winner-badge');
      if (badgeEl) {
        badgeEl.textContent = reWins ? 'יתרון לנדל"ן באופק שנבחר' : 'יתרון לשוק ההון באופק שנבחר';
        badgeEl.className = `text-[11px] font-medium mt-1 ${reWins ? 'text-indigo-400' : 'text-emerald-400'}`;
      }
    }

    const adv = state.advanced || {};
    const maintPct = Number(adv.maintenance) || 0;
    const initialMonthlyNetRent = (Number(adv.monthlyRent) || 0) * (1 - maintPct / 100);
    const initialCf = state.mode === 'kablan' ? 0 : (initialMonthlyNetRent - sim.monthlyMortgagePmt);
    const cfEl = getEl('kpi-monthly-cf');
    if (cfEl) {
      cfEl.textContent = fmtILS(initialCf);
      cfEl.className = `text-2xl font-bold mt-1 tnum ${initialCf >= 0 ? 'text-emerald-400' : 'text-rose-400'}`;
    }
    setText('kpi-monthly-pmt', `החזר משכנתא: ${fmtILS(sim.monthlyMortgagePmt)}`);

    const pillText = state.mode === 'kablan'
      ? `ריבית ${fmtPct(state.mortgageRate, 2)} · מפתח ${state.keyYears}ש`
      : `ריבית ${fmtPct(state.mortgageRate, 2)} · ${state.noPb ? 'ללא פ"ב' : `פ"ב שנה ${state.pbYear}`}`;
    setText('heatmap-active-pill', pillText);
    setText('hud-active-pill', pillText);

    renderHeatmap('heatmap-head', 'heatmap-body', false);
    if (sliderDragging) {
      renderHeatmap('hud-heatmap-head', 'hud-heatmap-body', true);
    }
    renderChart(sim);
    renderYearlyTable(sim);
    updateHeaderSummary();
    return sim;
  }

  /**
   * @param {string} name
   */
  function loadPreset(name) {
    const ok = appStore.applyPreset(name);
    togglePresetsMenu(false);
    if (!ok) return;
    syncInputsFromState();
    recalculateAndRender();
    appStore.save();
    showSimToast(`נטען תרחיש: ${name}`);
  }

  function resetSavedState() {
    appStore.reset();
    togglePresetsMenu(false);
    syncInputsFromState();
    recalculateAndRender();
    showSimToast('הנתונים אופסו לברירת המחדל');
  }

  function bindFloatingHud() {
    const strip = getEl('params-strip');
    const hud = getEl('floating-heatmap-hud');
    if (!strip || !hud || !doc || !win) return;

    let hudHideTimer = null;

    const showHud = () => {
      if (!getEl('chk-floating-hud')?.checked) return;
      if (hudHideTimer) {
        clearTimeout(hudHideTimer);
        hudHideTimer = null;
      }
      if (typeof strip.getBoundingClientRect === 'function') {
        const rect = strip.getBoundingClientRect();
        if (rect && Number.isFinite(rect.bottom) && rect.bottom > 0) {
          hud.style.top = Math.max(140, Math.round(rect.bottom + 8)) + 'px';
        }
      }
      sliderDragging = true;
      renderHeatmap('hud-heatmap-head', 'hud-heatmap-body', true);
      hud.classList.remove('hidden');
      hud.classList.remove('opacity-0', 'translate-y-2');
      hud.classList.add('opacity-100', 'translate-y-0');
    };

    const scheduleHideHud = (delayMs = 260) => {
      sliderDragging = false;
      if (hudHideTimer) clearTimeout(hudHideTimer);
      hudHideTimer = setTimeout(() => {
        if (sliderDragging) return;
        hud.classList.add('opacity-0', 'translate-y-2');
        hud.classList.remove('opacity-100', 'translate-y-0');
        setTimeout(() => {
          if (!sliderDragging && hud.classList.contains('opacity-0')) {
            hud.classList.add('hidden');
          }
        }, 200);
      }, delayMs);
    };

    strip.addEventListener('pointerdown', (e) => {
      const target = /** @type {HTMLInputElement|null} */ (e.target);
      if (!target || target.closest('#capital-sources-panel') || target.closest('#advanced-settings-panel')) return;
      if (target.tagName === 'INPUT' && (target.type === 'range' || target.type === 'number')) {
        showHud();
      }
    });
    strip.addEventListener('input', (e) => {
      const target = /** @type {HTMLInputElement|null} */ (e.target);
      if (!target || target.closest('#capital-sources-panel') || target.closest('#advanced-settings-panel')) return;
      if (target.tagName === 'INPUT' && (target.type === 'range' || target.type === 'number')) {
        const wasDragging = sliderDragging;
        showHud();
        if (!wasDragging) {
          scheduleHideHud(600);
        }
      }
    });
    win.addEventListener('pointerup', () => {
      if (sliderDragging) scheduleHideHud(260);
    });
    win.addEventListener('pointercancel', () => {
      if (sliderDragging) scheduleHideHud(260);
    });
    win.addEventListener('touchend', () => {
      if (sliderDragging) scheduleHideHud(260);
    });
    win.addEventListener('blur', () => {
      if (sliderDragging) scheduleHideHud(100);
    });
  }

  function getRouteSnapshot() {
    const state = getState();
    const capOpen = !getEl('capital-sources-panel')?.classList.contains('hidden');
    const advOpen = !getEl('advanced-settings-panel')?.classList.contains('hidden');
    return {
      simMode: state.mode === 'kablan' ? 'kablan' : 'yad2',
      chartMetric: state.chartMetric || 'cagr',
      simDrawer: capOpen ? 'capital' : (advOpen ? 'advanced' : null)
    };
  }

  function applyRouteState(route = {}, historyState = null) {
    const activeBefore = getState().activeWorkspace;
    if (historyState?.simSnapshot && typeof historyState.simSnapshot === 'object') {
      appStore.mergeIntoState(historyState.simSnapshot);
      getState().activeWorkspace = activeBefore || route.workspace || 'simulator';
    } else {
      if (route.simMode) getState().mode = route.simMode;
      if (route.chartMetric) getState().chartMetric = route.chartMetric;
    }

    const capPanel = getEl('capital-sources-panel');
    const advPanel = getEl('advanced-settings-panel');
    const capOpen = route.simDrawer === 'capital';
    const advOpen = route.simDrawer === 'advanced';
    if (capPanel) capPanel.classList.toggle('hidden', !capOpen);
    if (advPanel) advPanel.classList.toggle('hidden', !advOpen);
    const icnCap = getEl('icn-drawer-capital');
    if (icnCap) icnCap.textContent = capOpen ? '−' : '+';
    const icnAdv = getEl('icn-drawer-advanced');
    if (icnAdv) icnAdv.textContent = advOpen ? '−' : '+';

    syncInputsFromState();
    recalculateAndRender();
  }

  function init() {
    syncInputsFromState();
    recalculateAndRender();
    switchWorkspace(getState().activeWorkspace || 'simulator', { silent: true, fromRouter: true });
    bindFloatingHud();
  }

  return {
    init,
    switchWorkspace,
    getRouteSnapshot,
    applyRouteState,
    togglePresetsMenu,
    showSimToast,
    toggleHeatmap,
    syncFromNumber,
    syncDefaultEquityToRequired,
    recalcPriceFromEquity,
    renderCapitalSources,
    addCapitalSource,
    removeCapitalSource,
    updateCapitalSource,
    applyAutoBuyCosts,
    onTaxProfileChange,
    onInputChange,
    syncInputsFromState,
    setMode,
    setPaymentPlan,
    toggleDrawer,
    setChartMetric,
    selectHeatmapCell,
    recalculateAndRender,
    loadPreset,
    resetSavedState
  };
}

export default createSimulatorUI;
