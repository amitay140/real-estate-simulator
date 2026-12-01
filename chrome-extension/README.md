# Real Estate vs. Stock Simulator - Chrome Extension (v1.4.0)

Strictly passive Chrome Manifest V3 capture extension (`activeTab` + `storage` permissions only) for syncing viewed Yad2 real-estate listings into the local Node.js simulator (`http://127.0.0.1:8787/` or `http://localhost:8787/`).

## Boundaries & Security Model
- **Strictly Passive:** Only extracts DOM/Next.js state from tabs you explicitly open in Google Chrome. Zero background crawling, zero headless fetching, zero anti-bot/CAPTCHA evasion.
- **Minimal Permissions:** Uses only `activeTab` and `chrome.storage.local`.
- **Same-Origin Protocol (`RE_SIM_PROTOCOL_V2`):** Communicates with the local simulator tab on `http://127.0.0.1/*` or `http://localhost/*` (identified by `[data-re-simulator="v2"]`) with `RE_SIM_EXTENSION_SYNC` / `RE_SIM_SYNC_ACK` handshakes and extension telemetry log forwarding.
- **Popup Quick Launch:** Includes an **Open Simulator** button pointing to `http://127.0.0.1:8787/`.

## Development & Build
`chrome-extension/parser.js` is an auto-generated IIFE bundle compiled from `src/core/yad2-parser.js` (`npm run build:ext` / `npm run build`). Do not hand-edit `chrome-extension/parser.js`.

```bash
npm run build:ext
```

## Loading in Chrome
1. Start the local simulator (`npm start` or open `~/Applications/RE-Equity-Simulator.app`).
2. Open `chrome://extensions`, enable **Developer mode**, and click **Load unpacked** -> select the `chrome-extension/` folder (or click Reload after running `npm run build:ext`).
3. Browse Yad2 search results or individual listing pages, then open `http://127.0.0.1:8787/` and switch to Workspace 3 (Deal Ranker).
