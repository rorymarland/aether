# Aether

Self-hosted, multi-model weather forecasting. Aether pulls in every free public forecast source it can reach, scores each one against real observations, and blends them into a single probabilistic forecast that is designed to beat any individual source. The weather is shown mostly on a map, with an expandable panel for the detail.

![Aether map view](docs/screenshot.png)

## Why a blend beats a single model

No single weather model is best everywhere, for every variable, at every lead time. A weighted consensus of independent models, corrected for each model's known biases, is consistently more accurate than its members on average. This is the idea behind the Met Office's IMPROVER and the US National Blend of Models. Aether does a smaller, self-hosted version of the same thing, and proves it with its own scoreboard.

For every hour and variable:

1. **Gather.** Around 17 raw NWP models from Open-Meteo, plus MET Norway, plus Met Office Global Spot (optional key), plus 140+ ensemble members (ECMWF ENS, MOGREPS-G, MOGREPS-UK, ICON-EPS, GEFS).
2. **Verify.** Every few hours Aether fetches what each model *previously* forecast for the past few days (Open-Meteo's Previous Runs API) and compares it with METAR observations from nearby airfields. Sources without an archive (MET Norway, Met Office, and Aether itself) are snapshotted and scored when the time arrives. On first start it bootstraps from the last 10 days, so weights are meaningful from the first hour.
3. **Correct.** Each model's rolling bias per variable and lead day is subtracted, using a station-local bias when the point is near a verifying station.
4. **Weight.** Each model gets weight 1/RMSE², with RMSE shrunk towards a sensible prior when samples are few (empirical Bayes), and errors decaying with a 10-day half-life so models that have a bad spell lose weight quickly. Models from the same family (UKV inside UKMO Global, ICON-D2 inside ICON) share weight so correlated models don't double-count.
5. **Blend.** The weighted pool is treated as a Gaussian mixture (Bayesian Model Averaging style), giving a mean plus 10/25/50/75/90th percentiles. Rain and cloud use weighted empirical quantiles. Ensembles widen the distribution without swamping the mean.
6. **Derive.** Rain probability is the weighted wet fraction of the pool. The weather icon is derived from the blended numbers, so it never contradicts them.

## Radar and the next two hours

The **Radar** layer is built from the Met Office's own 1 km UK rain-rate composite, published as open data on AWS every 15 minutes. These are real rain rates in mm/h, not coloured map tiles, so Aether can do maths on them:

- **Motion.** Consecutive scans are compared block by block (64 km blocks, ±40 km search, sub-kilometre refinement) to estimate how the rain is moving. The vectors are cleaned, gap-filled and smoothed into a motion field.
- **Smooth history.** Frames between scans are motion-interpolated every 5 minutes, so showers glide across the map instead of blinking.
- **Nowcast.** Every pixel traces its trajectory back through the motion field and takes the rain it finds there: semi-Lagrangian extrapolation, the same core as pySTEPS and the Met Office's STEPS. Small-scale detail is progressively smoothed with lead time because it's the least predictable part.
- **Probabilities.** For a point, nine perturbed motions (speed ±20%, direction ±15°) are sampled over a neighbourhood that widens with lead time. That gives a chance of rain every 5 minutes, which is what the "next two hours" card in the panel shows, Dark Sky style.

The timeline runs from two hours ago, through now, to the end of the nowcast, then continues with the blended model rain for the next day. The rail is coloured by source: observed, nowcast and model. Radar extrapolation can't create new showers, only move existing ones, so trust it most in the first hour.

The **Accuracy** tab shows mean absolute error by source and lead day, with Aether ranked against every model. If the blend ever stops winning, you'll see it.

An honest caveat: beating any *raw* model is the expected outcome. Beating the Met Office's own post-processed site forecast is a much higher bar, which is why it's included as a source and scored alongside everything else.

## Sources

| Source | What | Key | Notes |
|---|---|---|---|
| [Open-Meteo](https://open-meteo.com/) | ~17 deterministic models, 5 ensembles, previous runs, geocoding | None | Free for non-commercial use, ~10,000 calls/day. CC BY 4.0 |
| [MET Norway Locationforecast](https://api.met.no/) | Post-processed global forecast with own probabilities | None | Requires an identifying User-Agent. CC BY 4.0 |
| [Met Office DataHub](https://datahub.metoffice.gov.uk/) Global Spot | Post-processed site forecast | Free key | 360 calls/day; used for saved locations |
| Met Office DataHub land observations | Hourly obs, ~150 UK sites | Free key | Optional extra ground truth |
| [NOAA Aviation Weather Center](https://aviationweather.gov/data/api/) | METAR observations | None | Default verification truth |
| Met Office warnings RSS | National Severe Weather Warnings | None | Shown in the panel |
| [Met Office UK radar](https://registry.opendata.aws/met-office-uk-radar-observations/) (AWS Open Data) | 1 km rain-rate composite every 15 min | None | CC BY-SA 4.0. Drives the radar layer and nowcast |
| [EUMETSAT EUMETView](https://view.eumetsat.int/) | Meteosat Third Generation imagery (infrared, GeoColour), every 10 min | None | Public WMS, no fees. Proxied and cached by Aether |
| [Open-Meteo Marine](https://open-meteo.com/en/docs/marine-weather-api) | Waves, swell, sea temperature, currents, modelled sea level | None | Counts against the Open-Meteo budget. Not for navigation |
| [ADMIRALTY UK Tidal API](https://developer.admiralty.co.uk/) (Discovery) | High and low water for 600+ UK ports | Free key | Optional; otherwise tides are estimated from modelled sea level |
| [OpenFreeMap](https://openfreemap.org/) | Basemap | None | Falls back to a bundled Natural Earth coastline |

Models currently requested: Met Office UKV and Global, ECMWF IFS and AIFS, DWD ICON-D2/EU/Global, KNMI and DMI HARMONIE, Météo-France ARPEGE and AROME HD, NOAA GFS, GraphCast, CMC GEM, JMA GSM, BOM ACCESS-G, CMA GRAPES. Models outside their domain for a point are dropped automatically, and any model id Open-Meteo retires is skipped rather than breaking the request.

## Running it on a NAS

Only `docker-compose.yml` and `.env` are needed locally; the app comes from the published image.

```bash
mkdir aether && cd aether
curl -O https://raw.githubusercontent.com/rorymarland/aether/main/docker-compose.yml
curl -o .env https://raw.githubusercontent.com/rorymarland/aether/main/.env.example
# edit .env: home location, User-Agent contact, optional Met Office keys
docker compose up -d
```

Open `http://<nas>:3080`. The first start takes a minute or two: Aether builds the map grid, fetches observations, and bootstraps verification from the last 10 days. Everything persists in `./data` (a single SQLite file).

To update: `docker compose pull && docker compose up -d`.

The container starts as root only long enough to make `./data` writable, then runs as `PUID:PGID` (default `1000:1000`). Set those in `.env` if your share is owned by a different user.

Put it behind your reverse proxy as usual; it's a plain HTTP app on port 3000 inside the container.

### Mock mode

`AETHER_MOCK=1` runs the whole pipeline on a synthetic atmosphere: a travelling Atlantic low sampled by fake models with different skill, and fake observations. Useful for UI work without network access, and as an end-to-end test: the verification loop should rediscover which fake models are good.

## Configuration

All settings are environment variables; see [`.env.example`](.env.example) for the full list with comments. The important ones:

| Variable | Default | Meaning |
|---|---|---|
| `AETHER_HOME_NAME/LAT/LON` | Edinburgh | Seeded home location |
| `AETHER_USER_AGENT` | Aether/0.1 | Include a contact for MET Norway |
| `METOFFICE_SPOT_API_KEY` | | Enables Met Office Global Spot |
| `AETHER_GRID_BBOX` | `-11,49.5,2.5,61` | Map field region (UK & Ireland) |
| `AETHER_GRID_STEP` | `0.5` | Grid spacing in degrees; cost scales with point count |
| `AETHER_GRID_MODELS` | UKMO Global, ECMWF IFS | Models blended for map fields |
| `AETHER_WIDE_ENABLED` | `1` | Coarse outer grid (ECMWF, 2°) about 1,000 miles around the UK, drawn under the UK field |
| `AETHER_WIDE_BBOX` | `-30,40,24,70` | Outer grid region |
| `ADMIRALTY_API_KEY` | | Official tide times in the sea panel |
| `AETHER_VERIFY_ICAO` | nearest to saved locations | Explicit METAR stations for scoring |
| `OPEN_METEO_DAILY_BUDGET` | 9000 | Soft cap; the grid skips a refresh rather than exceed it |

The **Sources** tab shows today's estimated API usage against these budgets and the health of every feed.

## API

| Endpoint | Returns |
|---|---|
| `GET /api/point?lat=&lon=` | Blended hourly and daily forecast with percentiles, per-model series, weights |
| `GET /api/grid/{temp,precip,windSpeed,gust,cloud,pressure,windU,windV,spread}[?domain=wide]` | Blended map field, int16 base64; `domain=wide` for the outer grid |
| `GET /api/marine?lat=&lon=` | Waves, swell, sea temperature, currents and tide times for a coastal or sea point |
| `GET /api/sat` | Latest Meteosat image times; tiles at `/api/sat/tile/{ir,colour}/{t}/{z}/{x}/{y}` |
| `GET /api/obs` | Latest METAR observations |
| `GET /api/skill` | Verification statistics by model, variable and lead day |
| `GET /api/status` | Source health, API usage, counts |
| `GET/POST/DELETE /api/locations` | Saved locations |
| `GET /api/warnings` | Active Met Office warnings |
| `GET /api/radar` | Radar timeline (observed, interpolated, nowcast frames) and motion |
| `GET /api/radar/point?lat=&lon=` | Rain history and 5-minute probabilistic nowcast for a point |

Handy for Home Assistant: a REST sensor on `/api/point` for your home gives you the blended temperature and rain probability.

## Development

```bash
npm install
AETHER_MOCK=1 npm run dev     # synthetic data, no network needed
npm test                      # blending, skill and parser tests
npm run check                 # type check
```

Stack: SvelteKit 3 + TypeScript, better-sqlite3, h5wasm, proj4, MapLibre GL, d3-contour. Server code is in `src/lib/server` (sources, verification, blender, scheduler); the map and panel are in `src/lib/client` and `src/routes`.

## Licence and attribution

Source code: [PolyForm Noncommercial 1.0.0](LICENSE). Weather data remains under its providers' terms: Open-Meteo and MET Norway data are CC BY 4.0; Met Office data under the DataHub terms; radar contains Met Office data © Crown copyright, CC BY-SA 4.0 (Aether's derived radar frames are under the same licence); satellite imagery contains modified EUMETSAT Meteosat data; tide predictions © Crown copyright, UK Hydrographic Office (when the ADMIRALTY key is used); basemap © OpenFreeMap, © OpenStreetMap contributors; coastline from Natural Earth (public domain).
