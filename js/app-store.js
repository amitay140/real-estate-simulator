/**
 * js/app-store.js
 * Unified Application State Store, Safe localStorage Persistence, Workspace Registry
 * (extensible for Phase 6 GIS-First Explorer), and Typed Pub/Sub Event Bus.
 *
 * Pure UMD (window.AppStore / module.exports), zero DOM dependencies, file:// compatible.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) {
    module.exports = factory(root);
  }
  root.AppStore = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (globalRoot) {
  'use strict';

  const STORAGE_KEY = 're_vs_stock_simulator_v2_state';

  function fallbackDefaultState() {
    if (globalRoot.SimEngine && typeof globalRoot.SimEngine.createDefaultState === 'function') {
      return globalRoot.SimEngine.createDefaultState();
    }
    return {
      activeWorkspace: 'simulator',
      heatmapOpen: true,
      mode: 'yad2',
      propertyPrice: 2400000,
      mortgageRate: 3.75,
      pbYear: 5,
      noPb: false,
      keyYears: 2,
      paymentPlanUpfront: 0.10,
      stockReturn: 10.0,
      horizon: 10,
      equityPct: 25,
      chartMetric: 'cagr',
      capitalSources: [
        { id: 1, name: 'הון עצמי', amount: 500000, type: 'equity', costRate: 0.0 },
        { id: 2, name: 'הלוואה מאבא', amount: 100000, type: 'loan', costRate: 0.0 }
      ],
      advanced: {
        monthlyRent: 6500,
        appreciation: 2.0,
        rentGrowth: 2.0,
        maintenance: 0,
        buyCosts: 120000,
        exitFee: 18000,
        sellingCostPct: 2.0,
        pbUplift: 30,
        idleYield: 2.75,
        mortgageYears: 25,
        mortgageMethod: 'spitzer',
        pbReplace: 'replace',
        stockTax: 25,
        taxProfile: 'single',
        reCapGainsTax: 0,
        cashflowDca: true,
        pbRentStepUp: true
      }
    };
  }

  function createStore(options) {
    const opts = options || {};
    const engine = opts.simEngine || globalRoot.SimEngine || null;
    const storageKey = opts.storageKey || STORAGE_KEY;
    const storageImpl = opts.storageImpl !== undefined
      ? opts.storageImpl
      : (function () {
          try { return globalRoot.localStorage || null; } catch (_e) { return null; }
        })();

    function emitLog(level, event, meta) {
      const logger = opts.logger || globalRoot.AppLogger || null;
      if (logger && typeof logger.log === 'function') {
        logger.log(level, 'app-store', event, meta);
      }
    }

    let state = engine && typeof engine.createDefaultState === 'function'
      ? engine.createDefaultState()
      : fallbackDefaultState();

    const listeners = new Map();
    const workspaces = new Set(['simulator', 'market', 'ranker']);

    function on(eventName, fn) {
      if (!eventName || typeof fn !== 'function') return function () {};
      if (!listeners.has(eventName)) listeners.set(eventName, new Set());
      listeners.get(eventName).add(fn);
      return function unsubscribe() {
        off(eventName, fn);
      };
    }

    function off(eventName, fn) {
      const set = listeners.get(eventName);
      if (set) set.delete(fn);
    }

    function emit(eventName, payload) {
      const set = listeners.get(eventName);
      if (!set || set.size === 0) return;
      set.forEach(function (fn) {
        try {
          fn(payload, state);
        } catch (err) {
          emitLog('error', 'event_listener_error', {
            eventName,
            error: err && err.message ? err.message : String(err)
          });
        }
      });
    }

    function getState() {
      return state;
    }

    function mergeIntoState(parsed) {
      if (!parsed || typeof parsed !== 'object') return false;
      const next = {
        ...state,
        ...parsed,
        capitalSources: Array.isArray(parsed.capitalSources) && parsed.capitalSources.length > 0
          ? parsed.capitalSources
          : state.capitalSources,
        advanced: {
          ...state.advanced,
          ...(parsed.advanced || {})
        }
      };
      // Mutate in place so any held reference to `state` stays synchronized
      Object.keys(next).forEach(function (k) {
        state[k] = next[k];
      });
      return true;
    }

    function save() {
      if (!storageImpl || typeof storageImpl.setItem !== 'function') return false;
      try {
        storageImpl.setItem(storageKey, JSON.stringify(state));
        return true;
      } catch (err) {
        emitLog('warn', 'storage_save_failed', { key: storageKey, error: err && err.message ? err.message : String(err) });
        return false;
      }
    }

    function load() {
      if (!storageImpl || typeof storageImpl.getItem !== 'function') return false;
      try {
        const raw = storageImpl.getItem(storageKey);
        if (!raw) return false;
        const parsed = JSON.parse(raw);
        const ok = mergeIntoState(parsed);
        if (ok) emit('state:loaded', state);
        return ok;
      } catch (err) {
        emitLog('warn', 'storage_load_failed', { key: storageKey, error: err && err.message ? err.message : String(err) });
        return false;
      }
    }

    function reset() {
      if (storageImpl && typeof storageImpl.removeItem === 'function') {
        try {
          storageImpl.removeItem(storageKey);
        } catch (err) {
          emitLog('warn', 'storage_reset_failed', { key: storageKey, error: err && err.message ? err.message : String(err) });
        }
      }
      const fresh = engine && typeof engine.createDefaultState === 'function'
        ? engine.createDefaultState()
        : fallbackDefaultState();
      mergeIntoState(fresh);
      emitLog('info', 'state_reset', {});
      emit('state:reset', state);
      emit('state:changed', { reason: 'reset', state });
      return state;
    }

    function applyPreset(presetName) {
      const patch = engine && typeof engine.getPresetPatch === 'function'
        ? engine.getPresetPatch(presetName)
        : null;
      if (!patch) return false;
      mergeIntoState(patch);
      emitLog('info', 'preset_loaded', { presetName });
      emit('preset:loaded', { presetName, state });
      emit('state:changed', { reason: 'preset:' + presetName, state });
      return true;
    }

    function registerWorkspace(id) {
      if (id && typeof id === 'string') {
        workspaces.add(id);
      }
      return Array.from(workspaces);
    }

    function getWorkspaces() {
      return Array.from(workspaces);
    }

    function resolveWorkspace(target) {
      return workspaces.has(target) ? target : 'simulator';
    }

    return {
      STORAGE_KEY: storageKey,
      getState,
      mergeIntoState,
      save,
      load,
      reset,
      applyPreset,
      registerWorkspace,
      getWorkspaces,
      resolveWorkspace,
      on,
      off,
      emit
    };
  }

  const defaultStore = createStore();

  return Object.assign(defaultStore, {
    STORAGE_KEY,
    createStore
  });
});
