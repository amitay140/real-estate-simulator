import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as LlmAdParser from '../src/core/llm-ad-parser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

describe('LlmAdParser — Schema, Hashing, Credibility & Gemini API', () => {
  it('scripts/ad_schema.json is valid strict JSON Schema matching LlmAdParser enums', () => {
    const schema = JSON.parse(fs.readFileSync(path.join(rootDir, 'scripts', 'ad_schema.json'), 'utf8'));
    const itemProps = schema.properties.results.items.properties;
    expect(schema.type).toBe('object');
    expect(schema.additionalProperties).toBe(false);
    expect(itemProps.pb_stage_claimed.enum.join(',')).toBe(LlmAdParser.VALID_PB_STAGES.join(','));
    expect(itemProps.condition.enum.join(',')).toBe(LlmAdParser.VALID_CONDITIONS.join(','));
  });

  it('normalizeLlmResult sanitizes invalid enums & evaluateCredibility flags GIS/age mismatches', () => {
    const clean = LlmAdParser.normalizeLlmResult({
      pb_stage_claimed: 'made_up_stage',
      claimed_extra_sqm: 999,
      claimed_developer: '  אזורים  ',
      condition: 'invalid',
      red_flags: ['מושכרת', '', 'חריגת בנייה'],
      summary_he: 'דירה ישנה עם פוטנציאל.'
    });
    expect(clean.pb_stage_claimed).toBe('none');
    expect(clean.claimed_extra_sqm).toBeNull();
    expect(clean.claimed_developer).toBe('אזורים');
    expect(clean.condition).toBe('unknown');
    expect(clean.red_flags).toHaveLength(2);

    const cMismatch = LlmAdParser.evaluateCredibility({
      gov: { gisStatus: 'outside', ageClass: 'verified_old' },
      llm: { pb_stage_claimed: 'permit_soon' }
    });
    expect(cMismatch.status).toBe('mismatch');
    expect(cMismatch.warning).toContain('סתירה');

    const cOk = LlmAdParser.evaluateCredibility({
      gov: { gisStatus: 'approved', ageClass: 'verified_old' },
      llm: { pb_stage_claimed: 'approved' }
    });
    expect(cOk.status).toBe('corroborated');
    expect(cOk.warning).toBeNull();
  });

  it('computeDescriptionHash produces deterministic normalized digests and handles empty text', () => {
    expect(LlmAdParser.computeDescriptionHash('')).toBe('');
    expect(LlmAdParser.computeDescriptionHash('   \n\t  ')).toBe('');
    const h1 = LlmAdParser.computeDescriptionHash('דירה   משופצת\nבמתחם   פינוי בינוי');
    const h2 = LlmAdParser.computeDescriptionHash('  דירה משופצת במתחם פינוי בינוי  ');
    const h3 = LlmAdParser.computeDescriptionHash('דירה משופצת במתחם פינוי בינוי עם יזם');
    expect(h1).toMatch(/^[0-9a-f]{16}$/);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(h3);
  });

  it('analyzeListingsWithGeminiApi parses structured JSON and handles missing key/HTTP errors', async () => {
    const noKey = await LlmAdParser.analyzeListingsWithGeminiApi(
      [{ canonicalId: 'yad2:1', description: 'בדיקה ארוכה מספיק' }],
      { apiKey: '' }
    );
    expect(noKey.ok).toBe(false);

    const mockFetchOk = async (url, init) => {
      expect(url).toContain('gemini-2.5-flash:generateContent');
      expect(init.method).toBe('POST');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          candidates: [{
            content: {
              parts: [{
                text: JSON.stringify({
                  results: [{
                    canonicalId: 'yad2:rg1',
                    pb_stage_claimed: 'signatures',
                    claimed_extra_sqm: 15,
                    claimed_developer: 'אאורה',
                    condition: 'livable',
                    red_flags: ['מושכרת'],
                    summary_he: 'בבניין יש 80% חתימות עם יזם אאורה.'
                  }]
                })
              }]
            }
          }]
        })
      };
    };

    const res = await LlmAdParser.analyzeListingsWithGeminiApi(
      [{ canonicalId: 'yad2:rg1', address: 'החשמונאים 10, רמת גן', price: 2150000, sqm: 70, rooms: 3, description: '80% חתימות עם אאורה, תוספת 15 מ"ר, מושכרת.' }],
      { apiKey: 'test-key-only', model: 'gemini-2.5-flash', fetchImpl: mockFetchOk }
    );
    expect(res.ok).toBe(true);
    expect(res.matchedCount).toBe(1);
    const llm = res.enrichedByCanonicalId['yad2:rg1'];
    expect(llm.pb_stage_claimed).toBe('signatures');
    expect(llm.claimed_extra_sqm).toBe(15);
    expect(llm.claimed_developer).toBe('אאורה');

    const resErr = await LlmAdParser.analyzeListingsWithGeminiApi(
      [{ canonicalId: 'yad2:rg1', description: 'תיאור בדיקה' }],
      { apiKey: 'test-key', fetchImpl: async () => ({ ok: false, status: 429 }) }
    );
    expect(resErr.ok).toBe(false);
    expect(resErr.error).toContain('429');
  });
});
