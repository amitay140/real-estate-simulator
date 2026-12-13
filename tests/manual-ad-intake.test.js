import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  buildListingFromManualDraft,
  buildManualCanonicalId,
  buildManualIntakePrompt,
  dryRunManualExtract,
  extractDomainLabel,
  extractReadableTextFromHtml,
  findPotentialDuplicates,
  normalizeManualIntakeDraft,
  parseHebrewPrice
} from '../src/core/manual-ad-intake.js';
import { createAppDb } from '../src/server/db.js';
import {
  assertSafePublicUrl,
  createManualIntakeService,
  isPrivateOrReservedIp
} from '../src/server/manual-intake-service.js';
import { createAppServer } from '../src/server/index.js';

describe('Manual Single-Ad Intake Core (src/core/manual-ad-intake.js)', () => {
  it('parses Israeli price formats accurately', () => {
    expect(parseHebrewPrice('2.18 מיליון')).toBe(2180000);
    expect(parseHebrewPrice('2.3M')).toBe(2300000);
    expect(parseHebrewPrice('2,150 אלף')).toBe(2150000);
    expect(parseHebrewPrice('2,180,000 ₪')).toBe(2180000);
    expect(parseHebrewPrice(1950000)).toBe(1950000);
    expect(parseHebrewPrice('')).toBe(0);
  });

  it('extracts clean Hebrew source labels from URLs', () => {
    expect(extractDomainLabel('https://www.remax-israel.com/property/123')).toBe('רימקס');
    expect(extractDomainLabel('https://anglo-saxon.co.il/ad/9')).toBe('אנגלו-סכסון');
    expect(extractDomainLabel('https://www.yad2.co.il/realestate/item/abc123')).toBe('יד2');
    expect(extractDomainLabel('https://my-broker.co.il/apt/4')).toBe('my-broker.co.il');
    expect(extractDomainLabel('')).toBe('מתווך / ידני');
  });

  it('extracts readable text + JSON-LD + OpenGraph from clean HTML and detects anti-bot walls', () => {
    const html = `
      <html lang="he">
        <head>
          <title>דירת 3 חדרים ברחוב הרא"ה 184 רמת גן</title>
          <meta property="og:description" content="דירה מרווחת 74 מ&quot;ר בפינוי בינוי מתקדם" />
          <script type="application/ld+json">{"@type":"Apartment","numberOfRooms":3,"price":2180000}</script>
        </head>
        <body>
          <script>var secret = 1;</script>
          <main>
            <h1>למכירה בבלעדיות ברמת גן</h1>
            <p>רחוב הרא&quot;ה 184, 3 חדרים, 74 מ&quot;ר, קומה 2 ללא מעלית. מושכרת ב-5,600 ש&quot;ח. הבניין בחתימות עם אזורים (+15 מ&quot;ר). מחיר מבוקש 2,180,000 ₪.</p>
          </main>
        </body>
      </html>
    `;
    const okRes = extractReadableTextFromHtml(html, 'https://www.remax-israel.com/p/1');
    expect(okRes.ok).toBe(true);
    expect(okRes.sourceLabel).toBe('רימקס');
    expect(okRes.text).toContain('הרא"ה 184');
    expect(okRes.text).toContain('JSON-LD');
    expect(okRes.text).not.toContain('var secret');

    const cfHtml = '<html><head><title>Just a moment...</title></head><body><div>Verify you are human | Cloudflare</div></body></html>';
    const cfRes = extractReadableTextFromHtml(cfHtml, 'https://broker.example.com/1');
    expect(cfRes.ok).toBe(false);
    expect(cfRes.blockedReason).toBe('anti_bot_or_challenge');

    const emptySpa = '<html><head><title>App</title></head><body><div id="root"></div><script src="/bundle.js"></script></body></html>';
    const spaRes = extractReadableTextFromHtml(emptySpa, 'https://spa.example.com/1');
    expect(spaRes.ok).toBe(false);
    expect(spaRes.blockedReason).toBe('js_rendered_or_empty');
  });

  it('normalizes broker drafts, flags missing houseNumber, and builds deterministic IDs', () => {
    const draft = normalizeManualIntakeDraft({
      city: 'רמת-גן',
      street: 'רחוב הרא"ה',
      houseNumber: null,
      price: '2.18 מיליון',
      sqm: 74,
      rooms: 3,
      floor: 2,
      pb_stage_claimed: 'signatures',
      claimed_developer: 'אזורים',
      claimed_extra_sqm: 15,
      red_flags: ['ללא מעלית']
    });
    expect(draft.city).toBe('רמת גן');
    expect(draft.street).toBe('הרא"ה');
    expect(draft.houseNumber).toBe('');
    expect(draft.hasExactAddress).toBe(false);
    expect(draft.missingFields).toContain('houseNumber');
    expect(draft.price).toBe(2180000);
    expect(draft.llm.pb_stage_claimed).toBe('signatures');
    expect(draft.llm.claimed_developer).toBe('אזורים');

    const manualId = buildManualCanonicalId(draft);
    expect(manualId.startsWith('manual:')).toBe(true);
    expect(buildManualCanonicalId({ ...draft, canonicalId: 'manual:keep123' })).toBe('manual:keep123');
    expect(buildManualCanonicalId({ url: 'https://www.yad2.co.il/realestate/item/x9y8z7' })).toBe('yad2:x9y8z7');

    const prompt = buildManualIntakePrompt({ text: 'דירת 3 חדרים ברמת גן', defaultCity: 'רמת גן' });
    expect(prompt).toContain('pb_stage_claimed');
    expect(prompt).toContain('houseNumber');
  });

  it('detects potential duplicate listings against existing Yad2 inventory', () => {
    const existing = [
      {
        canonicalId: 'yad2:abc1',
        sourceType: 'yad2',
        sourceLabel: 'יד2',
        city: 'רמת גן',
        street: 'הרא"ה',
        houseNumber: '184',
        displayAddress: 'הרא"ה 184, רמת גן',
        price: 2050000,
        sqm: 74,
        rooms: 3
      }
    ];

    const dups = findPotentialDuplicates({
      city: 'רמת גן',
      street: 'הרא"ה',
      houseNumber: '184',
      price: 2180000,
      sqm: 74,
      rooms: 3
    }, existing);

    expect(dups).toHaveLength(1);
    expect(dups[0].canonicalId).toBe('yad2:abc1');
    expect(dups[0].matchType).toBe('same_building');
    expect(dups[0].priceDiffIls).toBe(130000);
  });

  it('supports deterministic dryRunManualExtract for offline fallback', () => {
    const res = dryRunManualExtract(
      'למכירה בבלעדיות ברמת גן! רחוב הרא"ה 184, 3 חדרים 74 מ"ר, קומה 2, מושכרת ב-5,600 ש"ח. בחתימות לפינוי בינוי (+15 מ"ר). מבקשים 2.18 מיליון.'
    );
    expect(res.city).toBe('רמת גן');
    expect(res.street).toBe('הרא"ה');
    expect(res.houseNumber).toBe('184');
    expect(res.price).toBe(2180000);
    expect(res.sqm).toBe(74);
    expect(res.rooms).toBe(3);
    expect(res.floor).toBe(2);
    expect(res.monthlyRentEstimate).toBe(5600);
    expect(res.llm.pb_stage_claimed).toBe('signatures');
    expect(res.llm.claimed_extra_sqm).toBe(15);
  });
});

describe('Server Manual Intake Service, SSRF Protection & Collector Safety', () => {
  const openDbs = [];
  const openServers = [];

  afterEach(async () => {
    while (openServers.length > 0) {
      const s = openServers.pop();
      await s.close();
    }
    while (openDbs.length > 0) {
      const d = openDbs.pop();
      d.close();
    }
  });

  it('blocks private, loopback, cloud-metadata, and Tailscale IPs against SSRF', async () => {
    expect(isPrivateOrReservedIp('127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('10.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('172.16.5.4')).toBe(true);
    expect(isPrivateOrReservedIp('192.168.1.10')).toBe(true);
    expect(isPrivateOrReservedIp('169.254.169.254')).toBe(true);
    expect(isPrivateOrReservedIp('100.88.10.2')).toBe(true); // Tailscale CGNAT
    expect(isPrivateOrReservedIp('::1')).toBe(true);
    expect(isPrivateOrReservedIp('::ffff:127.0.0.1')).toBe(true);
    expect(isPrivateOrReservedIp('8.8.8.8')).toBe(false);

    const rLocal = await assertSafePublicUrl('http://127.0.0.1:8787/api/health');
    expect(rLocal.ok).toBe(false);
    expect(rLocal.code).toBe('ssrf_blocked');

    const rTs = await assertSafePublicUrl('https://my-laptop.taile66c1f.ts.net/api/bootstrap');
    expect(rTs.ok).toBe(false);
    expect(rTs.code).toBe('ssrf_blocked');

    const rFile = await assertSafePublicUrl('file:///etc/passwd');
    expect(rFile.ok).toBe(false);
    expect(rFile.code).toBe('unsupported_protocol');

    const rDnsPrivate = await assertSafePublicUrl('https://evil.example.com/ad', {
      lookupImpl: async () => [{ address: '100.64.1.9', family: 4 }]
    });
    expect(rDnsPrivate.ok).toBe(false);
    expect(rDnsPrivate.code).toBe('ssrf_blocked');

    const rPublic = await assertSafePublicUrl('https://broker.example.com/ad', {
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }]
    });
    expect(rPublic.ok).toBe(true);
  });

  it('handles Yad2 URLs cleanly, extracts via single Gemini call, commits + verifies, and protects from Yad2 sweeps', async () => {
    const db = createAppDb({ dbPath: ':memory:' });
    openDbs.push(db);

    // Seed an existing Yad2 listing at the same address to test duplicate detection
    db.upsertListings([{
      canonicalId: 'yad2:seed99',
      url: 'https://www.yad2.co.il/realestate/item/seed99',
      city: 'רמת גן',
      street: 'הרא"ה',
      houseNumber: '184',
      price: 2080000,
      sqm: 74,
      rooms: 3,
      sourceSearchKeys: ['search_rg']
    }]);

    const mockVerify = vi.fn(async ({ canonicalIds }) => {
      for (const cid of canonicalIds) {
        db.mergeListingGov(cid, {
          status: 'verified',
          parcelKey: '6123/45',
          buildingYearMin: 1968,
          ageClass: 'verified_old',
          gisStatus: 'approved',
          gisComplex: { name: 'מתחם הרא"ה' }
        });
      }
      return { ok: true, listings: db.getListings(), scorecard: { verified: 1, total: 1 } };
    });

    const mockGemini = {
      apiKey: 'test-key',
      defaultModel: 'gemini-2.5-flash',
      isConfigured: () => true,
      generateJson: vi.fn(async () => ({
        ok: true,
        model: 'gemini-2.5-flash',
        data: {
          city: 'רמת גן',
          neighbourhood: 'מרום נווה',
          street: 'הרא"ה',
          houseNumber: '184',
          price: 2180000,
          sqm: 74,
          rooms: 3,
          floor: 2,
          monthlyRentEstimate: 5600,
          sourceLabel: 'מתווך (רימקס)',
          cleanDescription: 'דירת 3 חדרים 74 מ"ר בחתימות לפ"ב עם אזורים.',
          pb_stage_claimed: 'signatures',
          claimed_extra_sqm: 15,
          claimed_developer: 'אזורים',
          condition: 'livable',
          red_flags: ['ללא מעלית'],
          summary_he: 'דירת 3 חדרים 74 מ"ר, טוענת לחתימות פ"ב עם אזורים.',
          missing_fields: [],
          extraction_notes_he: ''
        }
      }))
    };

    const service = createManualIntakeService({
      db,
      enrichService: { verifyListings: mockVerify },
      geminiClient: mockGemini,
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async () => new Response(
        '<html><head><title>רימקס</title></head><body><p>למכירה בבלעדיות ברמת גן רחוב הרא"ה 184 3 חדרים 74 מ"ר קומה 2 מחיר 2,180,000 ש"ח בחתימות לפינוי בינוי עם אזורים.</p></body></html>',
        { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } }
      )
    });

    // Yad2 URL returns paste guidance without hitting network
    const yad2Fetch = await service.fetchUrlReadableText('https://www.yad2.co.il/realestate/item/abc123');
    expect(yad2Fetch.ok).toBe(false);
    expect(yad2Fetch.blockedReason).toBe('yad2_requires_paste');

    // Public broker URL extracts cleanly + triggers single LLM call + detects duplicate Yad2 listing
    const extRes = await service.extractDraft({ url: 'https://www.remax-israel.com/property/184' });
    expect(extRes.ok).toBe(true);
    expect(extRes.provider).toBe('gemini-api');
    expect(mockGemini.generateJson).toHaveBeenCalledTimes(1);
    expect(extRes.draft.sourceLabel).toBe('מתווך (רימקס)');
    expect(extRes.duplicates).toHaveLength(1);
    expect(extRes.duplicates[0].canonicalId).toBe('yad2:seed99');
    expect(extRes.duplicates[0].priceDiffIls).toBe(100000);

    // Commit + single-ad verify
    const commitRes = await service.commitDraft({ draft: extRes.draft });
    expect(commitRes.ok).toBe(true);
    expect(commitRes.canonicalId.startsWith('manual:')).toBe(true);
    expect(mockVerify).toHaveBeenCalledTimes(1);
    expect(mockVerify).toHaveBeenCalledWith(expect.objectContaining({ canonicalIds: [commitRes.canonicalId] }));
    expect(commitRes.listing.sourceType).toBe('manual');
    expect(commitRes.listing.sourceLabel).toBe('מתווך (רימקס)');
    expect(commitRes.listing.gov.gisStatus).toBe('approved');
    expect(commitRes.listing.llm.claimed_developer).toBe('אזורים');

    // Re-edit price down -> records a price drop snapshot!
    const editRes = await service.commitDraft({
      draft: {
        ...extRes.draft,
        canonicalId: commitRes.canonicalId,
        price: 2090000
      }
    });
    expect(editRes.ok).toBe(true);
    expect(editRes.isEdit).toBe(true);
    expect(editRes.listing.price).toBe(2090000);
    expect(editRes.listing.snapshots.length).toBeGreaterThanOrEqual(2);

    // Yad2 full-sweep absence must NEVER delist manual listings
    db.applyFullSweepAbsence('search_rg', new Set());
    db.applyFullSweepAbsence('search_rg', new Set());
    const afterSweepManual = db.getListingById(commitRes.canonicalId);
    const afterSweepYad2 = db.getListingById('yad2:seed99');
    expect(afterSweepManual.listingStatus).toBe('active');
    expect(afterSweepYad2.listingStatus).toBe('delisted');
  });

  it('exposes intake and single-listing DELETE endpoints on the HTTP server', async () => {
    const db = createAppDb({ dbPath: ':memory:' });
    openDbs.push(db);
    const mockVerify = vi.fn(async ({ canonicalIds }) => {
      for (const cid of canonicalIds) {
        db.mergeListingGov(cid, {
          status: 'verified',
          parcelKey: '6123/12',
          buildingYearMin: 1972,
          ageClass: 'verified_old',
          gisStatus: 'outside'
        });
      }
      return { ok: true, listings: db.getListings(), scorecard: { verified: 1, total: 1 } };
    });

    const server = createAppServer({
      port: 0,
      db,
      enrichService: { verifyListings: mockVerify, getActiveJobCount: () => 0, close: () => {} },
      agyBin: null,
      geminiApiKey: ''
    });
    openServers.push(server);
    const { url } = await server.start();

    // Extract endpoint (falls back gracefully to heuristic when no LLM configured)
    const extResp = await fetch(`${url}/api/listings/intake/extract`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        text: 'למכירה ברמת גן רחוב ביאליק 30, 3 חדרים 70 מ"ר קומה 2, מחיר 2.1 מיליון'
      })
    });
    expect(extResp.status).toBe(200);
    const extJson = await extResp.json();
    expect(extJson.ok).toBe(true);
    expect(extJson.draft.city).toBe('רמת גן');
    expect(extJson.draft.houseNumber).toBe('30');

    // Commit endpoint
    const commitResp = await fetch(`${url}/api/listings/intake/commit`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ draft: extJson.draft })
    });
    expect(commitResp.status).toBe(200);
    const commitJson = await commitResp.json();
    expect(commitJson.ok).toBe(true);
    expect(commitJson.listing.gov.buildingYearMin).toBe(1972);

    // Single-listing DELETE endpoint
    const delResp = await fetch(`${url}/api/listings/${encodeURIComponent(commitJson.canonicalId)}`, {
      method: 'DELETE'
    });
    expect(delResp.status).toBe(200);
    const delJson = await delResp.json();
    expect(delJson.ok).toBe(true);
    expect(delJson.removedCount).toBe(1);
    expect(db.getListingById(commitJson.canonicalId)).toBeNull();
  });
});
