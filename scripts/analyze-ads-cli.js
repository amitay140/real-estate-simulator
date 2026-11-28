#!/usr/bin/env node
/**
 * scripts/analyze-ads-cli.js
 * Node 24 ESM CLI replacement for analyze_ads_agy.py.
 * Runs controlled parallel single-ad `agy --print --json-schema` extraction
 * using the shared `agy-pool` engine (`gemini-3.8-flash-low` default).
 *
 * Usage:
 *   npm run analyze-ads -- ~/Downloads/shortlist-for-llm.json
 *   node scripts/analyze-ads-cli.js shortlist-for-llm.json -o shortlist-enriched.json --dry-run
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createAgyPool, DEFAULT_AGY_MODEL } from '../src/server/agy-pool.js';

function expandHome(rawPath) {
  if (!rawPath) return '';
  if (rawPath === '~') return os.homedir();
  if (rawPath.startsWith('~/')) return path.join(os.homedir(), rawPath.slice(2));
  return rawPath;
}

export function parseCliArgs(argv) {
  const args = Array.isArray(argv) ? argv : [];
  const parsed = {
    inputJson: '',
    output: '',
    model: DEFAULT_AGY_MODEL,
    timeout: 90,
    agyBin: undefined,
    concurrency: undefined,
    force: false,
    dryRun: false,
    help: false
  };

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '-h' || a === '--help') {
      parsed.help = true;
    } else if (a === '--dry-run') {
      parsed.dryRun = true;
    } else if (a === '--force') {
      parsed.force = true;
    } else if ((a === '-o' || a === '--output') && i + 1 < args.length) {
      parsed.output = args[++i];
    } else if (a === '--model' && i + 1 < args.length) {
      parsed.model = args[++i];
    } else if (a === '--timeout' && i + 1 < args.length) {
      parsed.timeout = Number(args[++i]) || 90;
    } else if (a === '--agy-bin' && i + 1 < args.length) {
      parsed.agyBin = args[++i];
    } else if (a === '--concurrency' && i + 1 < args.length) {
      parsed.concurrency = Number(args[++i]) || undefined;
    } else if (!a.startsWith('-') && !parsed.inputJson) {
      parsed.inputJson = a;
    }
  }
  return parsed;
}

export async function runAnalyzeAdsCli(argv = process.argv.slice(2), deps = {}) {
  const opts = parseCliArgs(argv);
  if (opts.help || !opts.inputJson) {
    console.log('Usage: npm run analyze-ads -- <shortlist-for-llm.json> [-o output.json] [--model gemini-3.8-flash-low] [--dry-run] [--force] [--concurrency 4]');
    return opts.help ? 0 : 1;
  }

  const inputPath = path.resolve(expandHome(opts.inputJson));
  if (!fs.existsSync(inputPath) || !fs.statSync(inputPath).isFile()) {
    console.error(`Error: Input file not found: ${inputPath}`);
    return 1;
  }

  let payload;
  try {
    payload = JSON.parse(fs.readFileSync(inputPath, 'utf8'));
  } catch (err) {
    console.error(`Error: Invalid JSON in ${inputPath}: ${err?.message || String(err)}`);
    return 1;
  }

  let listings;
  let wrapperObj = null;
  if (Array.isArray(payload)) {
    listings = payload;
  } else if (payload && typeof payload === 'object' && Array.isArray(payload.listings)) {
    listings = payload.listings;
    wrapperObj = payload;
  } else {
    console.error('Error: Expected a JSON array or an object with a "listings" array.');
    return 1;
  }

  const byId = new Map();
  const normalizedInput = listings.map((item) => {
    const cid = item.canonicalId || item.sourceId || '';
    if (cid && !item.canonicalId) item.canonicalId = cid;
    if (cid) byId.set(cid, item);
    return item;
  });

  const eligibleCount = normalizedInput.filter((l) => l && String(l.description || '').trim().length >= 5).length;
  if (eligibleCount === 0) {
    console.error('No listings with non-empty descriptions found to analyze.');
    return 0;
  }

  let mergedCount = 0;
  const memDb = {
    getListings: () => normalizedInput,
    mergeListingLlm: (cid, llmObj) => {
      const target = byId.get(cid);
      if (!target) return false;
      target.llm = llmObj;
      mergedCount++;
      return true;
    },
    savePipelineRun: () => true
  };

  const rootDir = deps.rootDir || path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const pool = createAgyPool({
    db: memDb,
    rootDir,
    agyBin: opts.agyBin,
    spawnImpl: deps.spawnImpl,
    staggerMs: deps.staggerMs,
    timeoutSec: opts.timeout
  });

  let jobInfo;
  try {
    jobInfo = pool.startJob({
      canonicalIds: normalizedInput.map((l) => l.canonicalId).filter(Boolean),
      model: opts.model,
      force: opts.force,
      dryRun: opts.dryRun,
      maxWorkers: opts.concurrency,
      timeoutSec: opts.timeout,
      listingsOverride: normalizedInput
    });
  } catch (err) {
    console.error(`Error: ${err?.message || String(err)}`);
    pool.close();
    return 2;
  }

  // Poll/wait until job reaches terminal state
  let jobSnapshot = pool.getJob(jobInfo.jobId);
  while (jobSnapshot && jobSnapshot.status === 'running') {
    await new Promise((r) => setTimeout(r, 40));
    jobSnapshot = pool.getJob(jobInfo.jobId);
  }
  pool.close();

  const parsedInput = path.parse(inputPath);
  const outputPath = opts.output
    ? path.resolve(expandHome(opts.output))
    : path.join(parsedInput.dir, `${parsedInput.name}-enriched.json`);

  const outData = wrapperObj ? { ...wrapperObj, listings } : listings;
  fs.writeFileSync(outputPath, JSON.stringify(outData, null, 2), 'utf8');

  console.log(JSON.stringify({
    ok: jobSnapshot?.status !== 'error',
    dryRun: opts.dryRun,
    model: jobInfo.model,
    input: inputPath,
    output: outputPath,
    analyzedCount: jobInfo.totalQueued,
    cachedSkipped: jobInfo.cachedSkipped,
    mergedCount,
    failedCount: jobSnapshot?.failed || 0
  }));

  return (jobSnapshot && jobSnapshot.failed > 0 && mergedCount === 0) ? 4 : 0;
}

const isDirect = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isDirect) {
  runAnalyzeAdsCli().then((code) => {
    process.exit(code);
  }).catch((err) => {
    console.error(err);
    process.exit(1);
  });
}

export default runAnalyzeAdsCli;
