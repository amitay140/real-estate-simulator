# `over.org.il` Public API Reference (Verified Live)

`over.org.il` ("גרסאות לעם" / "נדל"ן לעם") exposes free, unauthenticated public REST endpoints with **`Access-Control-Allow-Origin: *`** (direct browser `fetch()` works even from `file://`).

> **Note:** `/api/tables/sql` requires authentication (`401`). All endpoints below are **public (`200 OK`)** and verified live.

---

## 1. Settlements & Neighborhoods
- **List settlements:** `GET https://www.over.org.il/api/deals/settlements`
- **List neighborhoods & CBS statistical areas for a city:**
  `GET https://www.over.org.il/api/deals/areas?settlement=רמת גן`
  - **Important:** Filter by Hebrew **city name** (`רמת גן`), NOT numeric code (`8600`).
  - Returns: `{ settlement, settlement_code, neighbourhoods: [{ name, parcels }], stat_areas: [...] }`.

## 2. Filtered Real Estate Deals (With Addresses Already Joined!)
- **Endpoint:** `GET https://www.over.org.il/api/deals/search`
- **Supported Query Parameters:**
  - `settlement` — Hebrew city name (required for street/neighbourhood)
  - `neighbourhood` — Neighborhood name from `/api/deals/areas` (e.g., `הלל`)
  - `gush`, `helka`, `sub_parcel` — Cadastral lookup
  - `street`, `house` — Address lookup (requires `settlement`)
  - `nature` — Deal nature (e.g., `דירה בבית קומות`)
  - `date_from`, `date_to` — `YYYY-MM-DD`
  - `min_amount`, `max_amount` — ILS
  - `min_rooms`, `max_rooms` — Room count range
  - `sort` — `date_desc` (default), `date_asc`, `amount_desc`, `amount_asc`, `area_desc`
  - `limit` (`1–200`), `offset` — Pagination
- **Sample Row Shape:**
  ```json
  {
    "date": "2026-07-08",
    "amount": 2450000,
    "declared_amount": 2450000,
    "nature": "דירה בבית קומות",
    "area_sqm": 61,
    "rooms": 3,
    "year_built": 2023,
    "portion": "1.000",
    "portion_fraction": 1.0,
    "price_per_sqm": 40164,
    "price_per_sqm_normalized": 40164,
    "sub_parcel": "000",
    "settlement": "רמת גן",
    "settlement_code": "8600",
    "gush": "6159",
    "helka": "543",
    "addresses": ["חיבת ציון 27"]
  }
  ```

## 3. Historical Price Trend Series
- **Endpoint:** `GET https://www.over.org.il/api/deals/series`
- Takes the same filter params as `/api/deals/search` (e.g., `settlement=רמת גן&neighbourhood=הלל&nature=דירה בבית קומות`).
- Returns yearly `{ year, deals, median_amount, median_area, median_ppsqm_normalized }` from 1999 to present — useful for computing historical annual appreciation.

## 4. Parcel Dossier & Address-to-Parcel Lookup (6 Gov Datasets Joined)
- **By Address:** `GET https://www.over.org.il/api/nadlan/address?city=רמת גן&street=ביאליק&number=10`
- **By Gush/Helka:** `GET https://www.over.org.il/api/nadlan/parcel/{gush}/{helka}`
- **Full Parcel Deal History:** `GET https://www.over.org.il/api/nadlan/parcel/{gush}/{helka}/deals`
- **Returned Dossier Includes:**
  - `identity`: `gush`, `helka`, `point: { lat, lon }`, `streets`, `addresses`, `zip7`
  - `sources.gazetteer.fields`: `n_dwellings`, `floors_max`, `building_year_min`, `building_year_max`
  - `stat_area`: `population`, `socio.eshkol` (CBS socio-economic cluster 1–10)
  - `deals`: summary count, `first_deal`, `last_deal`, `latest`

## 5. Urban Renewal / Pinui-Binui (Declared Zones + GIS Polygons!)
- **Tabular Registry (970 declared complexes nationwide):**
  `GET https://www.over.org.il/api/append/7224f67f-c7ea-467d-af2e-871c3334141a/rows?limit=200`
  - Columns: `MisparMitham`, `Yeshuv`, `SemelYeshuv`, `ShemMitcham`, `YachadKayam`, `YachadTosafti`, `YachadMutza`, `TaarichHachraza`, `MisparTochnit`, `KishurLatar`, `SachHeterim`, `KishurLaMapa`, `Maslul`, `ShnatMatanTokef`, `Bebitzua`, `Status`.
- **GIS GeoJSON Polygons (for Point-in-Polygon Check):**
  `GET https://www.over.org.il/api/tables/append_gis_urban_renewal_fbc765da_a225ac29/features?bbox={minLon},{minLat},{maxLon},{maxLat}`
  - Returns standard GeoJSON `FeatureCollection` with `Polygon`/`MultiPolygon` coordinates and properties:
    `ShemMitcha`, `Yeshuv`, `plan_name`, `Kishur` (direct Mavat URL), `TeurMaslul` (`פינוי בינוי`), `TeurSugMas`, `taarichTok`, `yachadKaya`, `yachadMutz`, `YachadTosa`.

## 6. Local Offline CSV Schema (`8600.csv` from `over.org.il`)
Header: `settlement_code,settlement,gush,chelka,sub_chelka,deal_date,deal_amount,declared_amount,deal_nature,portion,year_built,asset_area,room_num,scraped_at`
- `deal_date` format is `DD/MM/YYYY` (whereas `/api/deals/search` returns `YYYY-MM-DD` in `date`). Normalizer must handle both.
- Column name mapping differences: `chelka` $\leftrightarrow$ `helka`, `sub_chelka` $\leftrightarrow$ `sub_parcel`, `deal_amount` $\leftrightarrow$ `amount`, `deal_nature` $\leftrightarrow$ `nature`, `asset_area` $\leftrightarrow$ `area_sqm`, `room_num` $\leftrightarrow$ `rooms`.
