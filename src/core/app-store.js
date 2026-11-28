/**
 * src/core/app-store.js
 * Unified Application State Store, Workspace Registry, and Typed Pub/Sub Event Bus.
 *
 * Pure ES Module without localStorage shims — SQLite/server hydration via
 * `hydrate()` and persistence via `'state:saved'` event (plus optional injected storageImpl for tests).
 */
import * as DefaultSimEngine from './sim-engine.js';
import defaultLogger from './app-logger.js';

export const STORAGE_KEY = 're_vs_stock_simulator_v2_state';

/**
 * @param {object} [options]
 */
export function createStore(options = {}) {
  const opts = options || {};
  const engine = opts.simEngine || DefaultSimEngine;
  const storageKey = opts.storageKey || STORAGE_KEY;
  const storageImpl = opts.storageImpl !== undefined ? opts.storageImpl : null;

  function emitLog(level, event, meta) {
    const logger = opts.logger || defaultLogger;
    if (logger && typeof logger.log === 'function') {
      logger.log(level, 'app-store', event, meta);
    }
  }

  let state = engine.createDefaultState();

  const listeners = new Map();
  const workspaces = new Set(['simulator', 'market', 'ranker']);

  function on(eventName, fn) {
    if (!eventName || typeof fn !== 'function') return () => {};
    if (!listeners.has(eventName)) listeners.set(eventName, new Set());
    listeners.get(eventName).add(fn);
    return () => {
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
    set.forEach((fn) => {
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
    Object.keys(next).forEach((k) => {
      state[k] = next[k];
    });
    return true;
  }

  function hydrate(parsed) {
    const ok = mergeIntoState(parsed);
    if (ok) {
      emit('state:loaded', state);
    }
    return ok;
  }

  function save() {
    let ok = true;
    if (storageImpl && typeof storageImpl.setItem === 'function') {
      try {
        storageImpl.setItem(storageKey, JSON.stringify(state));
      } catch (err) {
        emitLog('warn', 'storage_save_failed', { key: storageKey, error: err && err.message ? err.message : String(err) });
        ok = false;
      }
    }
    emit('state:saved', state);
    return ok;
  }

  function load() {
    if (!storageImpl || typeof storageImpl.getItem !== 'function') return false;
    try {
      const raw = storageImpl.getItem(storageKey);
      if (!raw) return false;
      const parsed = JSON.parse(raw);
      return hydrate(parsed);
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
    const fresh = engine.createDefaultState();
    mergeIntoState(fresh);
    emitLog('info', 'state_reset', {});
    emit('state:reset', state);
    emit('state:changed', { reason: 'reset', state });
    emit('state:saved', state);
    return state;
  }

  function applyPreset(presetName) {
    const patch = typeof engine.getPresetPatch === 'function'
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
    hydrate,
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

export const getState = defaultStore.getState;
export const mergeIntoState = defaultStore.mergeIntoState;
export const hydrate = defaultStore.hydrate;
export const save = defaultStore.save;
export const load = defaultStore.load;
export const reset = defaultStore.reset;
export const applyPreset = defaultStore.applyPreset;
export const registerWorkspace = defaultStore.registerWorkspace;
export const getWorkspaces = defaultStore.getWorkspaces;
export const resolveWorkspace = defaultStore.resolveWorkspace;
export const on = defaultStore.on;
export const off = defaultStore.off;
export const emit = defaultStore.emit;

const AppStore = Object.assign(defaultStore, {
  STORAGE_KEY,
  createStore
});

export default AppStore;
