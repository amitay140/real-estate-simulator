#!/usr/bin/env node
/**
 * scripts/build-macos-app.js
 * Builds `~/Applications/RE-Equity-Simulator.app` (LSUIElement macOS bundle)
 * baking the absolute Node 24 LTS binary path, PATH, LANG, and REPO_ROOT,
 * with health-checked detached server startup and a 1.5s Chrome tab-focus
 * AppleScript with `open -a "Google Chrome"` fallback.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

function xmlEscape(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function shQuote(str) {
  return `'${String(str ?? '').replace(/'/g, `'\\''`)}'`;
}

export function buildInfoPlistXml() {
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
    '<plist version="1.0">',
    '<dict>',
    '  <key>CFBundleDevelopmentRegion</key>',
    '  <string>he</string>',
    '  <key>CFBundleExecutable</key>',
    '  <string>re-equity-launcher</string>',
    '  <key>CFBundleIdentifier</key>',
    '  <string>com.amitayshaer.re-equity-simulator</string>',
    '  <key>CFBundleInfoDictionaryVersion</key>',
    '  <string>6.0</string>',
    '  <key>CFBundleName</key>',
    '  <string>RE Equity Simulator</string>',
    '  <key>CFBundleDisplayName</key>',
    '  <string>RE / EQUITY Simulator</string>',
    '  <key>CFBundlePackageType</key>',
    '  <string>APPL</string>',
    '  <key>CFBundleShortVersionString</key>',
    '  <string>2.0.0</string>',
    '  <key>CFBundleVersion</key>',
    '  <string>2.0.0</string>',
    '  <key>LSMinimumSystemVersion</key>',
    '  <string>13.0</string>',
    '  <key>LSUIElement</key>',
    '  <true/>',
    '  <key>NSAppleEventsUsageDescription</key>',
    '  <string>' + xmlEscape('RE / EQUITY Simulator focuses or opens http://127.0.0.1:8787/ in Google Chrome when launched.') + '</string>',
    '  <key>NSHighResolutionCapable</key>',
    '  <true/>',
    '</dict>',
    '</plist>',
    ''
  ].join('\n');
}

export function buildLauncherScript({ nodeBin, repoRoot, port = 8787 }) {
  const nodeDir = path.dirname(nodeBin);
  const url = `http://127.0.0.1:${port}/`;
  const healthUrl = `http://127.0.0.1:${port}/api/health`;
  return `#!/bin/zsh
set -uo pipefail

export LANG="en_US.UTF-8"
NODE_BIN=${shQuote(nodeBin)}
NODE_DIR=${shQuote(nodeDir)}
REPO_ROOT=${shQuote(repoRoot)}
PORT=${shQuote(String(port))}
APP_URL=${shQuote(url)}
HEALTH_URL=${shQuote(healthUrl)}
export PATH="$NODE_DIR:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin:\${PATH:-}"

if ! /usr/bin/curl -sf --max-time 1 "$HEALTH_URL" >/dev/null 2>&1; then
  /bin/mkdir -p "$REPO_ROOT/data/logs"
  cd "$REPO_ROOT" || exit 1
  nohup "$NODE_BIN" --disable-warning=ExperimentalWarning "$REPO_ROOT/scripts/start-supervised.js" >> "$REPO_ROOT/data/logs/app-launcher.log" 2>&1 </dev/null &!
  for i in {1..30}; do
    if /usr/bin/curl -sf --max-time 1 "$HEALTH_URL" >/dev/null 2>&1; then
      break
    fi
    /bin/sleep 0.5
  done
fi

focus_chrome_tab() {
  exec /usr/bin/osascript - "$APP_URL" <<'APPLESCRIPT'
on run argv
  set targetUrl to item 1 of argv
  if application "Google Chrome" is not running then
    return "not_running"
  end if
  tell application "Google Chrome"
    activate
    repeat with w in windows
      set tabIdx to 0
      repeat with t in tabs of w
        set tabIdx to tabIdx + 1
        set tabUrl to URL of t
        if (tabUrl starts with "http://127.0.0.1:${port}/") or (tabUrl is "http://127.0.0.1:${port}") or (tabUrl starts with "http://localhost:${port}/") then
          set active tab index of w to tabIdx
          set index of w to 1
          return "focused"
        end if
      end repeat
    end repeat
    if (count of windows) > 0 then
      make new tab at end of tabs of front window with properties {URL:targetUrl}
      set index of front window to 1
    else
      open location targetUrl
    end if
  end tell
  return "opened"
end run
APPLESCRIPT
}

OUT_FILE=$(/usr/bin/mktemp /tmp/re_equity_chrome.XXXXXX)
( focus_chrome_tab > "$OUT_FILE" 2>/dev/null ) &
OSA_PID=$!
WAITED=0
while kill -0 "$OSA_PID" 2>/dev/null; do
  if [ "$WAITED" -ge 15 ]; then
    kill "$OSA_PID" 2>/dev/null || true
    break
  fi
  /bin/sleep 0.1
  WAITED=$((WAITED + 1))
done
wait "$OSA_PID" 2>/dev/null || true
OSA_RES=$(/bin/cat "$OUT_FILE" 2>/dev/null || echo "")
/bin/rm -f "$OUT_FILE"

if [ "$OSA_RES" != "focused" ] && [ "$OSA_RES" != "opened" ]; then
  /usr/bin/open -a "Google Chrome" "$APP_URL" 2>/dev/null || /usr/bin/open "$APP_URL"
fi
exit 0
`;
}

export function buildMacosApp(options = {}) {
  const opts = options || {};
  const repoRoot = path.resolve(opts.repoRoot || DEFAULT_REPO_ROOT);
  const appPath = path.resolve(opts.appPath || path.join(os.homedir(), 'Applications', 'RE-Equity-Simulator.app'));
  const nodeBin = path.resolve(opts.nodeBin || process.execPath);
  const port = Number(opts.port) || 8787;

  const contentsDir = path.join(appPath, 'Contents');
  const macOsDir = path.join(contentsDir, 'MacOS');
  const plistPath = path.join(contentsDir, 'Info.plist');
  const launcherPath = path.join(macOsDir, 're-equity-launcher');

  fs.mkdirSync(macOsDir, { recursive: true });
  fs.writeFileSync(plistPath, buildInfoPlistXml(), 'utf8');
  fs.writeFileSync(launcherPath, buildLauncherScript({ nodeBin, repoRoot, port }), 'utf8');
  fs.chmodSync(launcherPath, 0o755);

  let plistValid = null;
  if (process.platform === 'darwin' && opts.validatePlist !== false) {
    execFileSync('/usr/bin/plutil', ['-lint', plistPath], { encoding: 'utf8' });
    plistValid = true;
  }

  return {
    ok: true,
    appPath,
    plistPath,
    launcherPath,
    nodeBin,
    repoRoot,
    plistValid
  };
}

const isDirect = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (isDirect) {
  const args = process.argv.slice(2);
  const outIdx = args.indexOf('--out');
  const appPath = outIdx >= 0 && args[outIdx + 1] ? args[outIdx + 1] : undefined;
  const res = buildMacosApp({ appPath });
  console.log(`Built macOS app bundle: ${res.appPath} (Node: ${res.nodeBin})`);
}

export default buildMacosApp;
