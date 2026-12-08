# Yad2 Real Estate Search URL & Filter Reference (Verified Live)

Empirical documentation of Yad2's live Next.js `/realestate/forsale` query parameter schema, optimized for **Pinui-Binui (Urban Renewal) deal sourcing**.

## Verified Live Base URL (Ramat Gan — Merkaz HaIr A)
```text
https://www.yad2.co.il/realestate/forsale/tel-aviv-area?property=1&minRooms=2.5&maxRooms=4&maxPrice=2700000&maxFloor=4&multiNeighborhood=1477&propertyCondition=2%2C3%2C5
```

## Decoded Query Parameter Dictionary
| Parameter | Syntax / Example | Meaning | Pinui-Binui Quant Reasoning |
| :--- | :--- | :--- | :--- |
| **Path slug** | `/realestate/forsale/tel-aviv-area` | Macro region | Keeps geographic routing clean |
| `multiCity` | `8600` (comma-separated `%2C`) | **Exact CBS (למ"ס) settlement code** (`8600` = Ramat Gan, `5000` = Tel Aviv). **Use only for whole-city sweeps — do NOT combine with `multiNeighborhood`!** | Matches `over.org.il` settlement codes 1-to-1; combining `multiCity` + `multiNeighborhood` produces an OR union on Yad2 |
| `multiNeighborhood` | `1477` or `1477%2C235` (comma-separated) | Globally unique Yad2 internal neighborhood IDs (`1477` = *Merkaz HaIr A*, `235` = *HaGefen*). Send **without** `multiCity` when filtering specific neighborhoods | Restricts sweep strictly to target neighborhoods without pulling whole-city ads |
| `priceOnly` | `1` | Hide listings without an asking price (`עם מחיר בלבד`) | Eliminates unrankable price-hidden ads before capture |
| `sort` | *(omitted by default)* or `price-asc` | Omit `sort` for Yad2's native chronological **"לפי תאריך"** (newest/updated first); optionally pass `price-asc` | Chronological ordering enables clean Baseline -> Seen Watermark incremental sweeps without missing larger apartments (4 rooms / 85+ m²) or better areas on later pages |
| `property` | `1` (comma-separated `%2C`) | `1` = Standard Apartment (`דירה`) | Excludes penthouses, duplexes, garden/roof units & houses that distort Standard-21 PB math |
| `propertyCondition` | `2,3,5` (`2%2C3%2C5`) | `2` = Renovated (`משופץ`), `3` = Good/Livable (`שמור`), `5` = Needs Renovation (`דרוש שיפוץ`). Excludes `1` (New from contractor) & `6` (Brand new). | Cuts out new/kablan listings; `propertyCondition=5` isolates highest-discount old units |
| `minRooms` / `maxRooms` | `2.5` / `4` | Room count bounds | Classic PB targets are 2.5–4 rooms |
| `minPrice` / `maxPrice` | `1500000` / `2700000` | Asking price bounds (ILS) | Caps search at realistic equity/budget ceiling; enables non-overlapping price slices |
| `minFloor` / `maxFloor` | `0` / `4` | Floor bounds | **High-signal PB filter:** 1950–1980 walk-ups are almost always floors 0–4; kills 90% of already-renewed towers (floors 5–30) |
| `minSquaremeter` / `maxSquaremeter` | `50` / `95` | Interior area bounds (m²) | Optional; beware some old ads omit sqm |
| `page` | `1`, `2`, ... | Pagination | Always stripped when generating fresh filter slices |

## Anti-Patterns to Avoid
1. **Do NOT filter by keyword `"פינוי בינוי"`** as your only search: the highest-IRR deals are often estate sales or tired landlords who omit PB from the ad text (our `over.org.il` GIS layer still detects them).
2. **Do NOT require elevator or Mamad (safe room):** pre-1980 PB buildings almost never have a Mamad and usually lack an elevator.

## Area picker, Git-tracked location catalog & JIT neighborhood resolution
- The canonical Yad2 location catalog lives in [`config/yad2-locations.json`](../config/yad2-locations.json) (`cities[cityCode].pathSlug`, `syncedAt`, and `neighborhoods[yad2Id] = { name, aliases, source, verifiedAt }`). Because it lives outside `src/`, updates never trigger Vite rebuilds and persist across SQLite resets.
- **Seamless Phase 0 JIT full-city sweep:** When scanning a neighborhood whose Yad2 ID is not yet in `config/yad2-locations.json` (or when clicking **"סנכרן עיר מיד2"**), the collector opens `yad2.co.il/realestate/forsale` in the same Chrome session (with the existing human gate on any CAPTCHA), sweeps Yad2's autocomplete JSON across the city's `over.org.il` neighborhoods, captures the regional `pathSlug`, and saves all discovered IDs.
- **One-time LLM alias reconciliation:** On city sync, unmatched `over.org.il` names are matched against the city's discovered Yad2 entries via `agy` (`src/server/agy-location-reconciler.js`, anti-hallucination validated against `Set<yad2Id>`) and stored under `aliases`.
- **Isolated Git auto-commit & Hot Restart exclusion:** `src/server/yad2-location-store.js` writes `config/yad2-locations.json` atomically only on real changes (zero-churn policy) and runs `git commit --only -- config/yad2-locations.json`, calling `gitInspector.acknowledgeCommit(...)` so benign config updates do not trigger false Hot Restart banners.
- **Fallback:** If autocomplete still cannot resolve a neighborhood, the search falls back to city-wide + local `neighbourhoodFilter` matching (`matchesNeighbourhoodFilter`).

## Incremental Discovery, Pass 2 Triage & Watchlist Refresh Lifecycle
- **Pass 1 (Baseline -> 40:1 Small-Sweep -> Watermark):**
  1. First run per search (`!baselineCompleted`) sweeps **all pages (`1..N`)** across all room counts, apartment sizes, and neighborhoods.
  2. Subsequent runs on focused searches (`totalPages <= smallSearchFullSweepMaxPages`, default `6`) re-sweep all `P` pages (`1..P`) because 1 Pass-1 page updates ~40 listings' prices in a single navigation, catching silent price drops and tracking full-sweep absences (`missedFullSweeps >= 2` -> `delisted`).
  3. Subsequent runs on large date-sorted searches (`totalPages > 6`) stop automatically at the **Seen Watermark** once `watermarkConsecutiveSeenPages` (default `2`) consecutive pages have `0` genuinely new non-boosted listings.
- **Pass 2 (Value-Prioritized Triage & Backfill):** After all Pass 1 pages complete, `prioritizePass2Candidates(...)` ranks new, price-changed, and previously-capped unfetched listings by normalized `askingPpsqm / localBenchmark` (+ bonuses for GIS-backed, starred, price drops, `>=65m²`, exact address), skipping obvious overpriced tail listings (`>115%` of old comps unless price-changed, starred, or GIS-backed).
- **Pass 3 (Near-Top Watchlist Refresh & Delisting Detection):** Automatically (at the tail of a scan) or on-demand via **"רענן מעקב"** (`POST /api/yad2/watchlist/refresh`), directly revisits stale (`>4 days`) starred, Grade A/B, Grade C (`irrSpreadPct >= -3%`), and GIS near-miss (`<= +15%`) listings not already seen in Pass 1/2 to detect silent price drops, description changes, and removed/404 ads (`listingStatus = 'delisted'`).
