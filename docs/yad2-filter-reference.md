# Yad2 Real Estate Search URL & Filter Reference (Verified Live)

Empirical documentation of Yad2's live Next.js `/realestate/forsale` query parameter schema, optimized for **Pinui-Binui (Urban Renewal) deal sourcing**.

## Verified Live Base URL (Ramat Gan — Merkaz HaIr A)
```text
https://www.yad2.co.il/realestate/forsale/tel-aviv-area?property=1&minRooms=2.5&maxRooms=4&maxPrice=2700000&maxFloor=4&multiCity=8600&multiNeighborhood=1477&propertyCondition=2%2C3%2C5
```

## Decoded Query Parameter Dictionary
| Parameter | Syntax / Example | Meaning | Pinui-Binui Quant Reasoning |
| :--- | :--- | :--- | :--- |
| **Path slug** | `/realestate/forsale/tel-aviv-area` | Macro region | Keeps geographic routing clean |
| `multiCity` | `8600` (comma-separated `%2C`) | **Exact CBS (למ"ס) settlement code** (`8600` = Ramat Gan, `5000` = Tel Aviv) | Matches `over.org.il` settlement codes 1-to-1 |
| `multiNeighborhood` | `1477` or `1477%2C235` (comma-separated) | Yad2 internal neighborhood IDs (`1477` = *Merkaz HaIr A*, `235` = second Ramat Gan neighborhood) | Restricts sweep to 1–3 target neighborhoods in a single search |
| `priceOnly` | `1` | Hide listings without an asking price (`עם מחיר בלבד`) | Eliminates unrankable price-hidden ads before capture |
| `sort` | `price-asc` | Sort results cheapest-first (`מחיר - מהנמוך לגבוה`) | Puts 100% of Grade A/B undervalued candidates into **Pages 1–3** so you skip expensive tail pages |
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

## Area picker & neighbourhood ID learning
- The ranker "אזור חיפוש ביד2" row builds a slug-less URL: `https://www.yad2.co.il/realestate/forsale?property=1&multiCity=<CBS code>[&multiNeighborhood=<ids>]&priceOnly=1&sort=price-asc` (`buildAreaSearchUrl`). City list and codes come from over.org.il `/deals/settlements`; neighbourhood names from `/deals/areas`.
- Yad2 neighbourhood IDs have no public source. They are learned from scans (`extractNeighbourhoodIdPairs`: listing `address.neighborhood.id`, or a single-ID search whose results share one neighbourhood) and stored in app_state `yad2_neighbourhood_catalog`, exposed at `GET /api/yad2/neighbourhoods`.
- If any selected neighbourhood has no known ID, the search covers the whole city and the collector filters locally (`neighbourhoodFilter`, `matchesNeighbourhoodFilter`) before storing and queueing Pass 2. The slug-less URL has not been verified live.
