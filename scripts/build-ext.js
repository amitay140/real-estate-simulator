/**
 * scripts/build-ext.js
 * Bundles src/core/yad2-parser.js into chrome-extension/parser.js (classic MV3 IIFE)
 * exposing window.Yad2PassiveParser / globalThis.Yad2PassiveParser with zero ESM syntax.
 */
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

export async function buildExtensionParser(options = {}) {
  const rootDir = options.rootDir || ROOT_DIR;
  const outFile = options.outfile || path.join(rootDir, 'chrome-extension', 'parser.js');

  const entryCode = [
    "import * as Yad2ParserModule from './src/core/yad2-parser.js';",
    'const api = Object.assign({}, Yad2ParserModule.default || {}, Yad2ParserModule);',
    'delete api.default;',
    "if (typeof globalThis !== 'undefined') globalThis.Yad2PassiveParser = api;",
    "if (typeof window !== 'undefined') window.Yad2PassiveParser = api;"
  ].join('\n');

  const result = await esbuild.build({
    stdin: {
      contents: entryCode,
      resolveDir: rootDir,
      loader: 'js'
    },
    bundle: true,
    format: 'iife',
    platform: 'browser',
    target: ['chrome114'],
    outfile: outFile,
    banner: {
      js: '/* AUTO-GENERATED from src/core/yad2-parser.js via scripts/build-ext.js */'
    },
    write: true
  });

  return { outfile: outFile, errors: result.errors, warnings: result.warnings };
}

const isDirectRun = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isDirectRun) {
  buildExtensionParser()
    .then((res) => {
      console.log('Built extension parser:', res.outfile);
    })
    .catch((err) => {
      console.error('Failed to build extension parser:', err);
      process.exit(1);
    });
}
