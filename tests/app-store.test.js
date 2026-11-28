import { describe, it, expect } from 'vitest';
import { createStore } from '../src/core/app-store.js';

describe('AppStore — Unified State, Events & Workspace Registry', () => {
  it('Persists state via injected storage, emits state:saved & typed pub/sub events, supports preset/reset & Phase 6 workspaces', () => {
    const mem = {};
    const mockStorage = {
      getItem: (k) => (k in mem ? mem[k] : null),
      setItem: (k, v) => { mem[k] = String(v); },
      removeItem: (k) => { delete mem[k]; }
    };
    const events = [];
    const store = createStore({ storageImpl: mockStorage });
    store.on('preset:loaded', (p) => events.push('preset:' + p.presetName));
    store.on('state:saved', () => events.push('saved'));
    store.on('state:loaded', () => events.push('loaded'));
    store.on('state:reset', () => events.push('reset'));

    expect(store.applyPreset('test3')).toBe(true);
    expect(store.getState().mode).toBe('kablan');
    expect(store.save()).toBe(true);
    expect(events).toContain('saved');

    const store2 = createStore({ storageImpl: mockStorage });
    expect(store2.load()).toBe(true);
    expect(store2.getState().mode).toBe('kablan');

    store.reset();
    expect(store.getState().mode).toBe('yad2');
    expect(store.getState().propertyPrice).toBe(2400000);
    expect(events.filter((e) => e !== 'saved').join(',')).toBe('preset:test3,reset');

    expect(store.resolveWorkspace('complexes')).toBe('simulator');
    store.registerWorkspace('complexes');
    expect(store.resolveWorkspace('complexes')).toBe('complexes');
  });

  it('save() emits state:saved even without localStorage shim & hydrate() emits state:loaded', () => {
    const store = createStore();
    let savedCount = 0;
    let loadedPrice = null;
    store.on('state:saved', () => { savedCount++; });
    store.on('state:loaded', (s) => { loadedPrice = s.propertyPrice; });

    expect(store.hydrate({ propertyPrice: 3150000 })).toBe(true);
    expect(loadedPrice).toBe(3150000);
    expect(store.save()).toBe(true);
    expect(savedCount).toBe(1);
  });
});
