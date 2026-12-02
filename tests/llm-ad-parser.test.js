import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as LlmAdParser from '../src/core/llm-ad-parser.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

describe('LlmAdParser — Schema, Hashing & Credibility', () => {
  it('src/server/schemas/ad-single.schema.json is valid strict JSON Schema matching LlmAdParser enums', () => {
    const schema = JSON.parse(fs.readFileSync(path.join(rootDir, 'src', 'server', 'schemas', 'ad-single.schema.json'), 'utf8'));
    const props = schema.properties;
    expect(schema.type).toBe('object');
    expect(schema.additionalProperties).toBe(false);
    expect(props.pb_stage_claimed.enum.join(',')).toBe(LlmAdParser.VALID_PB_STAGES.join(','));
    expect(props.condition.enum.join(',')).toBe(LlmAdParser.VALID_CONDITIONS.join(','));
  });

  it('buildSingleAdPrompt and extractSingleResultFromCliOutput handle direct and wrapped CLI envelopes', () => {
    const prompt = LlmAdParser.buildSingleAdPrompt({
      canonicalId: 'yad2:rg77',
      address: 'ביאליק 12, רמת גן',
      price: 2150000,
      sqm: 68,
      rooms: 3,
      description: 'בניין בפינוי בינוי תב"ע מאושרת, ללא דייר מוגן.'
    });
    expect(prompt).toContain('Do NOT call any tools or read any files');
    expect(prompt).toContain('דייר מוגן');
    expect(prompt).toContain('yad2:rg77');

    const wrapped = JSON.stringify({
      structured_output: {
        canonicalId: 'yad2:rg77',
        pb_stage_claimed: 'approved',
        claimed_extra_sqm: 14,
        claimed_developer: 'אזורים',
        condition: 'livable',
        red_flags: [],
        summary_he: 'תב"ע מאושרת.'
      }
    });
    const r1 = LlmAdParser.extractSingleResultFromCliOutput(wrapped, 'yad2:rg77');
    expect(r1?.canonicalId).toBe('yad2:rg77');
    expect(r1?.pb_stage_claimed).toBe('approved');
    expect(r1?.claimed_extra_sqm).toBe(14);

    const fenced = JSON.stringify({
      result: '```json\n{"canonicalId":"yad2:rg88","pb_stage_claimed":"signatures","claimed_extra_sqm":null,"claimed_developer":null,"condition":"needs_renovation","red_flags":["ללא מעלית"],"summary_he":"חתימות."}\n```'
    });
    const r2 = LlmAdParser.extractSingleResultFromCliOutput(fenced, 'yad2:rg88');
    expect(r2?.canonicalId).toBe('yad2:rg88');
    expect(r2?.pb_stage_claimed).toBe('signatures');
    expect(r2?.red_flags).toEqual(['ללא מעלית']);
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
});
