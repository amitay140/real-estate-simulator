# OverAPI (`over.org.il`) & Local Proxy Reference

`src/core/over-api.js` provides a unified REST client used in both Node (`src/server/`) and the Vite browser client (`/api/over/*` SQLite-backed proxy).

## Architecture
- **Shared Proxy (`/api/over/*`):** The Node server proxies whitelisted routes to `https://over.org.il/api/v1` and persists responses inside `over_cache` in `data/simulator.db` (SQLite WAL). Repeat queries serve from cache (`x-over-cache: HIT`).
- **Retry & Resilience:** Retries HTTP `429` (honoring `Retry-After`) and `5xx` with jittered exponential backoff; never retries `404` or validation `400` responses; never throws unhandled rejections.
- **Security Validation:** `/api/over/*` validates route prefixes and rejects `..` / `\` traversal attempts.

## Endpoints & Client Methods (`src/core/over-api.js`)
| Method | Upstream Route | Purpose |
| :--- | :--- | :--- |
| `getSettlements()` | `/deals/settlements` | List supported Tax Authority settlements |
| `getAreas(settlement)` | `/deals/areas` | Neighborhoods and stat areas for a settlement |
| `searchDeals(filters, opts)` | `/deals` | Paginated Tax Authority deals search |
| `getSeries(filters)` | `/deals/series` | Historical median/volume time series |
| `lookupAddress({ city, street, number })` | `/nadlan/address` | Resolve address -> Gush/Helka + coordinates |
| `getParcelDossier(gush, helka)` | `/nadlan/parcel/{gush}/{helka}` | Building year min, dwelling count, addresses, stat area |
| `getParcelDeals(gush, helka, opts)` | `/nadlan/parcel/{gush}/{helka}/deals` | Transaction history on parcel |
| `getParcelsAroundPoint({ lat, lon, radiusMeters })` | `/nadlan/point` | Nearby cadastral parcels sorted by `distance_m` with `building_year_min` & `stat_area` |
| `getUrbanRenewalPolygons(lon, lat, opts)` | `/tables/append_gis_urban_renewal_fbc765da_a225ac29/features` | Pinui-Binui polygon check around point (`bbox`) |
| `getUrbanRenewalPolygonsInBbox(minLon, minLat, maxLon, maxLat)` | `/tables/append_gis_urban_renewal_fbc765da_a225ac29/features` | City/bbox Pinui-Binui polygons for Workspace 4 & batch GIS |
| `getUrbanRenewalTabularRows({ semelYeshuv?, city? })` | `/append/7224f67f-c7ea-467d-af2e-871c3334141a/rows` | Official Government Urban Renewal tabular registry (sanitizes trailing spaces/NBSP, caches registry, filters by `semelYeshuv` or `city`) |
| `getCadastralParcelsInBbox(minLon, minLat, maxLon, maxLat)` | `/tables/append_shape_ff3176b1/features` | Cadastral `GUSH_NUM`/`PARCEL` geometries intersecting a complex bbox |

## Proxy-Specific Path Validation
`/api/over/*` permits `/deals/*`, `/nadlan/*`, `/tables/append_gis_urban_renewal*/*`, `/tables/append_shape_ff3176b1/*`, `/append/7224f67f-c7ea-467d-af2e-871c3334141a/*`, and `/health`. Responses can be cleared via `DELETE /api/caches` (or the Debug Drawer's Cache clear action).
