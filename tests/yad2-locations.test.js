import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import * as Yad2Locations from '../src/core/yad2-locations.js';
import * as Yad2Parser from '../src/core/yad2-parser.js';
import { createGitInspector } from '../src/server/git-version.js';
import { createYad2LocationStore } from '../src/server/yad2-location-store.js';
import { createAgyLocationReconciler } from '../src/server/agy-location-reconciler.js';

const tempDirs = [];
function makeTempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 're-loc-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && fs.existsSync(d)) {
      fs.rmSync(d, { recursive: true, force: true });
    }
  }
});

describe('Yad2Locations — Pure Catalog, Autocomplete Extraction, PathSlug & Alias Validation', () => {
  it('Sanitizes config, builds flat catalog including aliases, and serializes deterministically with zero churn', () => {
    const base = Yad2Locations.DEFAULT_SEED_LOCATIONS;
    const flat1 = Yad2Locations.toFlatCatalog(base);
    expect(flat1['8600']['מרכז העיר א']).toBe(1477);
    expect(flat1['8600']["מרכז העיר א'"]).toBe(1477);

    // Identical re-merge must be a zero-churn no-op (does NOT update verifiedAt)
    const idem = Yad2Locations.mergeLocationRecords(base, [
      { cityCode: 8600, cityName: 'רמת גן', pathSlug: 'tel-aviv-area', yad2Id: 1477, name: "מרכז העיר א'", source: 'autocomplete' }
    ], { nowIso: '2027-01-01T00:00:00.000Z' });
    expect(idem.changed).toBe(false);
    expect(idem.addedCount).toBe(0);
    expect(idem.nextConfig.cities['8600'].neighborhoods['1477'].verifiedAt).toBe('2026-12-07T00:00:00.000Z');

    // Drift detection when an authoritative source renames an ID
    const drift = Yad2Locations.mergeLocationRecords(base, [
      { cityCode: 8600, yad2Id: 1477, name: 'חשמונאים מרכז', source: 'autocomplete' }
    ], { nowIso: '2027-02-01T00:00:00.000Z' });
    expect(drift.changed).toBe(true);
    expect(drift.updatedCount).toBe(1);
    expect(drift.driftEvents).toHaveLength(1);
    expect(drift.nextConfig.cities['8600'].neighborhoods['1477'].name).toBe('חשמונאים מרכז');
    expect(drift.nextConfig.cities['8600'].neighborhoods['1477'].aliases).toContain('מרכז העיר א');

    // Deterministic sorted serialization (cities asc, neighborhood IDs asc)
    const multi = Yad2Locations.mergeLocationRecords(base, [
      { cityCode: 5000, cityName: 'תל אביב -יפו', pathSlug: 'tel-aviv-area', yad2Id: 1515, name: "רמת אביב ג'" },
      { cityCode: 8600, yad2Id: 235, name: 'הגפן' }
    ], { nowIso: '2026-12-07T00:00:00.000Z' });
    const text = Yad2Locations.serializeLocationsConfig(multi.nextConfig);
    expect(text.indexOf('"5000"')).toBeLessThan(text.indexOf('"8600"'));
    expect(text.indexOf('"235"')).toBeLessThan(text.indexOf('"1477"'));
    expect(text.endsWith('\n')).toBe(true);
  });

  it('Extracts location records from diverse Yad2 autocomplete payloads and handles pathSlug URLs', () => {
    const payloads = [
      {
        data: {
          cities: [{ cityId: 6300, cityText: 'גבעתיים', areaSlug: 'tel-aviv-area', hoods: [{ hoodId: 501, hoodText: 'בורוכוב' }] }],
          suggestions: [
            { type: 'neighborhood', id: 502, city_id: 6300, text: 'גבעת רמבם' },
            { neighborhoodId: 503, cityCode: 6300, neighborhoodText: 'קריית יוסף' }
          ]
        }
      }
    ];
    const records = Yad2Locations.extractLocationsFromAutocompletePayloads(payloads, { fallbackCityCode: 6300, fallbackCityName: 'גבעתיים' });
    expect(records.map((r) => r.yad2Id).sort((a, b) => a - b)).toEqual([501, 502, 503]);
    expect(records.find((r) => r.yad2Id === 501)?.pathSlug).toBe('tel-aviv-area');

    expect(Yad2Parser.extractPathSlugFromUrl('https://www.yad2.co.il/realestate/forsale/tel-aviv-area?multiCity=8600')).toBe('tel-aviv-area');
    expect(Yad2Parser.extractPathSlugFromUrl('https://www.yad2.co.il/realestate/item/abc123')).toBe('');
    expect(Yad2Locations.sanitizePathSlug('cc4dd95b')).toBe('');
    expect(Yad2Locations.sanitizePathSlug('tel-aviv-area')).toBe('tel-aviv-area');
    expect(Yad2Parser.buildAreaSearchUrl({ cityCode: 6300, neighbourhoodIds: [501], pathSlug: 'tel-aviv-area' }))
      .toBe('https://www.yad2.co.il/realestate/forsale/tel-aviv-area?property=1&multiCity=6300&multiNeighborhood=501&priceOnly=1&sort=price-asc');
  });

  it('Extracts Yad2 v2 autocomplete hoods[].fullTitleText (simple & compound), skips streets, and isolates city metadata', () => {
    const v2Payloads = [
      {
        hoods: [
          {
            fullTitleText: 'שכונת גפן, רמת גן',
            cityId: '8600',
            hoodId: '235',
            areaId: '3',
            topAreaId: '2',
            regionId: '3'
          },
          {
            fullTitleText: 'שכונת חשמונאים, מרכז העיר א, רמת גן',
            cityId: '8600',
            hoodId: '1477'
          },
          {
            fullTitleText: 'שינקין, גבעתיים',
            cityId: '6300',
            hoodId: '1481'
          }
        ],
        cities: [],
        areas: [],
        topAreas: [],
        streets: [
          {
            fullTitleText: 'הגפן, רמת גן',
            streetId: '0305',
            cityId: '8600'
          }
        ],
        regions: []
      },
      {
        hoodId: '236',
        cityId: '8600',
        fullTitleText: 'תל בנימין, רמת גן'
      }
    ];

    const records = Yad2Locations.extractLocationsFromAutocompletePayloads(v2Payloads, {
      fallbackCityCode: 8600,
      fallbackCityName: 'רמת גן',
      pathSlug: 'tel-aviv-area'
    });

    const ids = records.map((r) => `${r.cityCode}:${r.yad2Id}`).sort();
    expect(ids).toEqual(['6300:1481', '8600:1477', '8600:235', '8600:236']);

    const gefen = records.find((r) => r.yad2Id === 235);
    expect(gefen).toMatchObject({
      cityCode: 8600,
      cityName: 'רמת גן',
      pathSlug: 'tel-aviv-area',
      name: 'שכונת גפן',
      source: 'autocomplete'
    });

    const compound = records.find((r) => r.yad2Id === 1477);
    expect(compound).toMatchObject({
      cityCode: 8600,
      name: 'שכונת חשמונאים, מרכז העיר א',
      cityName: 'רמת גן',
      source: 'autocomplete'
    });

    // Neighboring city parsed from its own fullTitleText must NOT inherit Ramat Gan's fallbackSlug
    const givatayim = records.find((r) => r.cityCode === 6300 && r.yad2Id === 1481);
    expect(givatayim).toMatchObject({
      cityCode: 6300,
      cityName: 'גבעתיים',
      pathSlug: '',
      name: 'שינקין'
    });

    // Direct top-level hood object fallback
    const telBinyamin = records.find((r) => r.yad2Id === 236);
    expect(telBinyamin?.name).toBe('תל בנימין');
  });

  it('Persists, serializes, prunes, and computes coverage for unmappedOverNames with zero churn', () => {
    const m1 = Yad2Locations.mergeLocationRecords(Yad2Locations.DEFAULT_SEED_LOCATIONS, [
      { cityCode: 8600, cityName: 'רמת גן', yad2Id: 235, name: 'שכונת גפן', aliases: ['הגפן'], source: 'autocomplete' }
    ], {
      nowIso: '2026-12-08T00:00:00.000Z',
      markCitySyncedCode: 8600,
      replaceUnmappedOverNames: { cityCode: 8600, names: ['איצטדיון', 'הגפן', 'תל השומר', 'תל השומר'] }
    });
    expect(m1.changed).toBe(true);
    // 'הגפן' already mapped as alias on 235 so it is filtered out; duplicates removed and sorted
    expect(Yad2Locations.getCityUnmappedOverNames(m1.nextConfig, 8600)).toEqual(['איצטדיון', 'תל השומר']);
    expect(Yad2Locations.isOverNameKnownUnmapped(m1.nextConfig, 8600, 'תל השומר')).toBe(true);
    expect(Yad2Locations.isOverNameKnownUnmapped(m1.nextConfig, 8600, 'הגפן')).toBe(false);

    // Deterministic serialization includes unmappedOverNames only when non-empty
    const jsonWithUnmapped = Yad2Locations.serializeLocationsConfig(m1.nextConfig);
    expect(jsonWithUnmapped).toContain('"unmappedOverNames"');

    // Identical re-merge must be zero-churn
    const idem = Yad2Locations.mergeLocationRecords(m1.nextConfig, [], {
      nowIso: '2026-12-09T00:00:00.000Z',
      markCitySyncedCode: 8600,
      replaceUnmappedOverNames: { cityCode: 8600, names: ['תל השומר', 'איצטדיון'] }
    });
    expect(idem.changed).toBe(false);

    // Legacy synced city (syncedAt set, empty unmappedOverNames, pending overNames) stays pending (allResolvedOrChecked === false)
    const legacyCfg = Yad2Locations.sanitizeLocationsConfig({
      schemaVersion: 1,
      cities: {
        '8600': {
          name: 'רמת גן',
          pathSlug: 'tel-aviv-area',
          syncedAt: '2026-12-07T21:39:02.356Z',
          neighborhoods: { '235': { name: 'שכונת גפן', aliases: ['הגפן'], source: 'listing', verifiedAt: '2026-12-07T21:39:02.356Z' } }
        }
      }
    });
    const legacyStatus = Yad2Locations.getCitySyncStatus(legacyCfg, 8600, ['הגפן', 'איצטדיון']);
    expect(legacyStatus).toMatchObject({
      synced: true,
      totalOverCount: 2,
      mappedCount: 1,
      unmappedCount: 0,
      pendingCount: 1,
      allResolvedOrChecked: false
    });

    // Sync status when all over.org.il names are mapped or confirmed unmapped
    const doneStatus = Yad2Locations.getCitySyncStatus(m1.nextConfig, 8600, ['הגפן', 'מרכז העיר א', 'איצטדיון', 'תל השומר']);
    expect(doneStatus).toMatchObject({
      synced: true,
      totalOverCount: 4,
      mappedCount: 2,
      unmappedCount: 2,
      pendingCount: 0,
      allResolvedOrChecked: true
    });

    // Discovering a new Yad2 ID/alias later automatically prunes it from unmappedOverNames and omits key when empty
    const m2 = Yad2Locations.mergeLocationRecords(m1.nextConfig, [
      { cityCode: 8600, yad2Id: 901, name: 'איצטדיון', source: 'listing' },
      { cityCode: 8600, yad2Id: 902, name: 'תל השומר', source: 'listing' }
    ], { nowIso: '2026-12-10T00:00:00.000Z' });
    expect(m2.changed).toBe(true);
    expect(Yad2Locations.getCityUnmappedOverNames(m2.nextConfig, 8600)).toEqual([]);
    expect(Yad2Locations.serializeLocationsConfig(m2.nextConfig)).not.toContain('"unmappedOverNames"');
  });

  it('Validates LLM alias reconciliation strictly against hallucinated IDs and low confidence', async () => {
    const validIds = new Set([501, 502]);
    const checked = Yad2Locations.normalizeAliasReconciliationResult({
      matches: [
        { overName: 'שכונת בורוכוב', yad2Id: 501, confidence: 0.94, reason: 'prefix match' },
        { overName: 'שקר כלשהו', yad2Id: 999999, confidence: 0.99, reason: 'invented ID' },
        { overName: 'לא בטוח', yad2Id: 502, confidence: 0.4, reason: 'low conf' }
      ]
    }, validIds, 0.75);
    expect(checked.matches).toHaveLength(1);
    expect(checked.matches[0]).toMatchObject({ overName: 'שכונת בורוכוב', yad2Id: 501 });
    expect(checked.rejectedCount).toBe(2);

    const dir = makeTempDir();
    const fakeBin = path.join(dir, 'fake-agy');
    fs.writeFileSync(fakeBin, '#!/bin/sh\necho \'{"structured_output":{"matches":[{"overName":"קרית יוסף","yad2Id":502,"confidence":0.91,"reason":"variant"}]}}\'\n', { mode: 0o755 });
    const reconciler = createAgyLocationReconciler({ rootDir: dir, agyBin: fakeBin });
    const res = await reconciler.reconcileCityAliases({
      cityName: 'גבעתיים',
      cityCode: 6300,
      overNames: ['שכונת גבעת רמבם'],
      yad2Entries: [{ yad2Id: 502, name: 'גבעת רמבם', aliases: [] }]
    });
    // Already matched after normalization -> skipped without even invoking LLM
    expect(res.skipped).toBe(true);

    const res2 = await reconciler.reconcileCityAliases({
      cityName: 'גבעתיים',
      cityCode: 6300,
      overNames: ['קרית יוסף'],
      yad2Entries: [{ yad2Id: 502, name: 'קריית יוסף', aliases: [] }]
    });
    expect(res2.ok).toBe(true);
    expect(res2.skipped).toBe(false);
    expect(res2.matches).toHaveLength(1);
    expect(res2.matches[0].overName).toBe('קרית יוסף');
  });
});

describe('Yad2LocationStore — Isolated Git Auto-Commit & Hot Restart Exclusion', () => {
  function runGit(cwd, args) {
    return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  }

  it('Auto-commits ONLY config/yad2-locations.json, leaves dirty working tree untouched, skips Hot Restart on self-commit, and preserves pending code updates', () => {
    const repo = makeTempDir();
    runGit(repo, ['init']);
    runGit(repo, ['config', 'user.email', 'test@example.com']);
    runGit(repo, ['config', 'user.name', 'Test User']);

    fs.mkdirSync(path.join(repo, 'config'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'config/yad2-locations.json'),
      Yad2Locations.serializeLocationsConfig(Yad2Locations.DEFAULT_SEED_LOCATIONS),
      'utf8'
    );
    fs.writeFileSync(path.join(repo, 'unrelated.txt'), 'initial\n', 'utf8');
    runGit(repo, ['add', '.']);
    runGit(repo, ['commit', '-m', 'Initial commit']);

    // Modify an unrelated file in working tree + stage nothing
    fs.writeFileSync(path.join(repo, 'unrelated.txt'), 'dirty working tree edit\n', 'utf8');

    const gitInspector = createGitInspector({ rootDir: repo });
    expect(gitInspector.getStatus().updateAvailable).toBe(false);

    const store = createYad2LocationStore({
      rootDir: repo,
      gitInspector,
      autoGitCommit: true
    });

    // 1. Merge new city/neighborhood -> commits ONLY config/yad2-locations.json and keeps updateAvailable === false
    const res1 = store.mergeRecords([
      { cityCode: 6300, cityName: 'גבעתיים', pathSlug: 'tel-aviv-area', yad2Id: 501, name: 'בורוכוב', source: 'autocomplete' }
    ], { markCitySyncedCode: 6300 });
    expect(res1.changed).toBe(true);
    expect(res1.gitCommitted).toBe(true);
    expect(res1.commitSha).toBeTruthy();

    const committedFiles = runGit(repo, ['show', '--name-only', '--pretty=format:', res1.commitSha]).split(/\r?\n/).filter(Boolean);
    expect(committedFiles).toEqual(['config/yad2-locations.json']);
    expect(runGit(repo, ['status', '--porcelain'])).toContain('M unrelated.txt');
    expect(gitInspector.getStatus().updateAvailable).toBe(false);

    // 2. Identical re-merge -> zero new commits
    const headBefore = runGit(repo, ['rev-parse', 'HEAD']);
    const res2 = store.mergeRecords([
      { cityCode: 6300, cityName: 'גבעתיים', pathSlug: 'tel-aviv-area', yad2Id: 501, name: 'בורוכוב', source: 'autocomplete' }
    ], { markCitySyncedCode: 6300 });
    expect(res2.changed).toBe(false);
    expect(res2.gitCommitted).toBe(false);
    expect(runGit(repo, ['rev-parse', 'HEAD'])).toBe(headBefore);

    // 3. External real code commit advances HEAD -> updateAvailable becomes true, and remains true even after a subsequent config commit!
    fs.writeFileSync(path.join(repo, 'unrelated.txt'), 'real code feature\n', 'utf8');
    runGit(repo, ['commit', '--only', '-m', 'feat: real code commit', '--', 'unrelated.txt']);
    expect(gitInspector.getStatus().updateAvailable).toBe(true);

    const res3 = store.mergeRecords([
      { cityCode: 6300, yad2Id: 502, name: 'גבעת רמבם', source: 'autocomplete' }
    ]);
    expect(res3.gitCommitted).toBe(true);
    expect(gitInspector.getStatus().updateAvailable).toBe(true);
  });
});
