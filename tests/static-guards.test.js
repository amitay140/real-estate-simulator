import { describe, it, expect } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function walkJsFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkJsFiles(full));
    } else if (entry.isFile() && entry.name.endsWith('.js')) {
      out.push(full);
    }
  }
  return out;
}

describe('Phase N1 Static Integrity & Code Hygiene Guards', () => {
  const html = fs.readFileSync(path.join(rootDir, 'index.html'), 'utf8');
  const htmlIds = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
  const clientFiles = walkJsFiles(path.join(rootDir, 'src/client'));
  const allSrcFiles = walkJsFiles(path.join(rootDir, 'src'));

  it('All getElementById(...) and getEl(...) references in src/client/**/*.js match an id="..." in index.html', () => {
    const missing = [];
    for (const file of clientFiles) {
      const src = fs.readFileSync(file, 'utf8');
      const rel = path.relative(rootDir, file);
      for (const m of src.matchAll(/\b(?:getElementById|getEl)\(\s*['"]([^'"]+)['"]\s*\)/g)) {
        if (!htmlIds.has(m[1])) {
          missing.push(`${rel}:${m[1]}`);
        }
      }
    }
    expect(missing).toEqual([]);
  });

  it('index.html has zero inline <script> bodies and zero inline on*= event attributes', () => {
    const inlineScripts = [...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)].filter(
      (m) => m[2].trim().length > 0 || !/\bsrc=/.test(m[1])
    );
    expect(inlineScripts).toHaveLength(0);

    const inlineOnHandlers = html.match(/\son(?:click|input|change|submit|focus|blur|keydown|keyup|pointerdown|mousedown)=/gi) || [];
    expect(inlineOnHandlers).toHaveLength(0);
  });

  it('src/client/**/*.js emits zero inline on*= HTML attributes', () => {
    const violations = [];
    const inlineHandlerRe = /\son(?:click|input|change|submit|focus|blur|keydown|keyup|pointerdown|mousedown)=/gi;
    for (const file of clientFiles) {
      const src = fs.readFileSync(file, 'utf8');
      const hits = src.match(inlineHandlerRe);
      if (hits && hits.length > 0) {
        violations.push(`${path.relative(rootDir, file)} (${hits.length})`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('Zero silent empty catch blocks across src/**/*.js', () => {
    const emptyCatchRe = /catch\s*(?:\([^)]*\))?\s*\{\s*\}/g;
    const violations = [];
    for (const file of allSrcFiles) {
      const src = fs.readFileSync(file, 'utf8');
      const hits = src.match(emptyCatchRe);
      if (hits && hits.length > 0) {
        violations.push(`${path.relative(rootDir, file)} (${hits.length})`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('All data-action attributes in index.html and src/client/**/*.js are handled in src/client/main.js', () => {
    const actions = new Set();
    for (const m of html.matchAll(/data-action="([^"]+)"/g)) {
      actions.add(m[1]);
    }
    for (const file of clientFiles) {
      const src = fs.readFileSync(file, 'utf8');
      for (const m of src.matchAll(/data-action="([^"]+)"/g)) {
        actions.add(m[1]);
      }
    }
    const mainSrc = fs.readFileSync(path.join(rootDir, 'src/client/main.js'), 'utf8');
    const handledCases = new Set([...mainSrc.matchAll(/case\s+['"]([^'"]+)['"]\s*:/g)].map((m) => m[1]));
    const unhandled = [...actions].filter((a) => !handledCases.has(a));
    expect(unhandled).toEqual([]);
  });

  it('Zero emojis across index.html and src/**/*.js', () => {
    const emojiRe = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{2B50}\u{26A0}]/gu;
    const violations = [];

    const htmlHits = html.match(emojiRe);
    if (htmlHits && htmlHits.length > 0) violations.push(`index.html (${htmlHits.length})`);

    for (const file of allSrcFiles) {
      const src = fs.readFileSync(file, 'utf8');
      const hits = src.match(emojiRe);
      if (hits && hits.length > 0) {
        violations.push(`${path.relative(rootDir, file)} (${hits.length})`);
      }
    }
    expect(violations).toEqual([]);
  });

  it('Chrome extension and Option B/C dead code are completely removed, and Yad2 collector stays evasion-free with persistent Chrome profile', () => {
    expect(fs.existsSync(path.join(rootDir, 'chrome-extension'))).toBe(false);
    expect(fs.existsSync(path.join(rootDir, 'scripts/build-ext.js'))).toBe(false);
    expect(fs.existsSync(path.join(rootDir, 'scripts/analyze-ads-cli.js'))).toBe(false);

    const legacyBridgeRe = /RE_SIM_EXTENSION_SYNC|RE_SIM_PROTOCOL_V2|RE_SIM_SYNC_ACK|RE_SIM_CLEAR_EXTENSION_BATCH|analyzeListingsWithGeminiApi|shortlist-for-llm/;
    expect(legacyBridgeRe.test(html)).toBe(false);
    for (const file of allSrcFiles) {
      const src = fs.readFileSync(file, 'utf8');
      expect(legacyBridgeRe.test(src), `Legacy bridge found in ${path.relative(rootDir, file)}`).toBe(false);
    }

    const collectorSrc = fs.readFileSync(path.join(rootDir, 'src/server/yad2-collector.js'), 'utf8');
    expect(collectorSrc).toContain("channel: 'chrome'");
    expect(collectorSrc).toContain('headless: false');
    expect(collectorSrc).toContain('launchPersistentContext');

    expect(/puppeteer-extra|playwright-extra|AutomationControlled|--proxy-server|setExtraHTTPHeaders/i.test(collectorSrc)).toBe(false);
    expect(/\.click\s*\(/.test(collectorSrc)).toBe(false);
  });
});
