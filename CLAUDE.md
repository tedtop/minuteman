# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

For setup, local dev, deploy commands, project structure, and the API endpoint
list, see `README.md` — this file only covers things Claude needs to know
that aren't already there.

## Project Overview

"Minuteman Fuel Dashboard" — a two-page web app for monitoring fuel dispatch
operations and fuel farm tank levels at KMSO. Vercel serverless functions
(`api/`) back two static frontend pages (`public/fuel_dispatch.html`,
`public/fuel_farm.html`), with Supabase (Postgres) for persistence. No
client-side framework or build step — plain HTML/CSS/JS served as static
files, each page having its own `<page>.css` alongside the shared
`common.css`.

## Architecture

- **`fuel_dispatch.html`**: polls `/api/dispatch` every 30s (`POLL_SECONDS`)
  for live QT Technologies dispatch data. The only refresh timer is the 1 s
  countdown in `public/refresh-driver.js` (never two refreshes at once, paused
  while the tab is hidden; "Refresh now" and coming back to the tab are
  `refreshNow()`). Key functions:
  `initializeSession()` (called on load — sets up session state from
  `/api/config`, no login step), `fetchDispatchData()`, `displayDispatchData()`.
- **`fuel_farm.html`**: tank level tracking (`T1`–`T7`, `LF`) backed by
  `/api/fuel_farm/tanks` and `/api/fuel_farm/tank-history`. Tank
  configuration (capacities, usable min/max) lives in
  `api/fuel_farm/tanks.js`, not the database — only readings are persisted.
- **Auth**: there is no user-facing login. `/api/config` hands the client
  `QT_COMPANY_LOCATION_ID`/`QT_USER_ID`, and `api/dispatch.js` uses those to
  call QT's `GetDispatchDetail` directly — confirmed to work without a QT
  session cookie. `api/dispatch.js` does maintain its own server-side QT
  session (cached in the `qt_session` Supabase table) for the cases where QT
  does demand one; see the comments in that file for the login/cookie flow.
  `api/login.js` is unused dead code, deliberately kept on disk in case QT's
  behavior reverts.
- **Shared weather**: `public/weather-widget.js` renders the
  temperature/METAR panel on both pages and dispatches a `weather:update`
  window event; `fuel_dispatch.html` listens for it to drive the fuel
  density estimate.

## Arrival Tracking / Live ADS-B ETA (added October 2026)

Dispatch cards show Arrival as well as Departure, a live countdown to arrival
for `Planned` flights, and time-on-ground plus a departure countdown for `In`
flights. QT's `TimeOnGround` field is the *scheduled* turn
(`DepartureDate − ArrivalDate`, present on Planned flights too), not elapsed
time, so elapsed is computed client-side from `ArrivalDate`. Inbound ETAs are
enriched by `/api/flight_track` using adsb.lol — chosen over airplanes.live
(its API is now gated behind emailing them for access) and FlightRadar24
(the real API is a separate paid product from the personal subscription
already in use).

The specific ICAO equipment type (e.g. `B39M`) is looked up per dispatched tail
in `/api/flight_track` and cached in memory (24h hit / 1h miss): first adsbdb
(`api.adsbdb.com/v0/aircraft/<tail>`, same source as fbo-manager), then, for US
tails adsbdb doesn't know, the FAA registry (`api/_faa.js`), whose
manufacturer/model strings are mapped to a designator with the
`icao-aircraft-types` package (ICAO Doc 8643; on npm, sources at
`github.com/tedtop/icao-aircraft-types`). When both come up empty the card keeps
QT's generic `AircraftType`. Flightradar24 was ruled out: it sits behind a
Cloudflare challenge. There is deliberately no equipment table in Supabase.
Tests: `npm test` (`test/faa.test.js`).

adsb.lol is free, keyless and has no SLA, and the page polls every 30s from
several clients at once, so the endpoint makes one shared 250nm point-query
around KMSO per 60s window (not per tail, not per client), cached in memory
and in the `adsb_point_cache` Supabase table across cold starts, and falls
back to stale cache or an empty result on failure. When a tail isn't in ADS-B
range (most of a flight's transit), the card just shows QT's own time with no
`live` badge.

## Dispatch History and Change Markers (November 2026)

`fuel_dispatch_history` (shared with fbo-manager) holds one row per *version*
of a QT flight, keyed `(flight_key, version)`, where `flight_key` is QT's
FlightID (QT issues a new TransactionID when a dispatch is edited, so
TransactionID can't identify a flight). Every `/api/dispatch` poll calls the
`record_fuel_dispatches(p_dispatches jsonb)` Postgres function with QT's raw
dispatch list: it adds a version for each flight whose data changed and
returns the versions of the flights that have more than one (one round trip;
a flight with a single version has no change to show). The function runs a
fixed number of statements however many flights are listed, and the API
skips the call when QT's list is identical to the last call's. QT's dates
are KMSO local time and are stored as real instants (America/Denver).

- **Change markers**: `api/_dispatch_history.js` compares consecutive
  versions (fuel, gate, arrival, departure, tail) and returns them as
  `_changes`. Cards show a ⚠ marker on the changed box for as long as the
  flight is in the feed (hover, or tap on touch screens, lists every change),
  and any change of any kind turns the card border orange for as long.
  Fuel, gate and tail changes that arrive while the page is open also get a
  banner, which a refresh clears; arrival and departure changes only get the
  marker. MEL is QT's current state, so its banner always shows. If
  the database is unavailable, `_changes` is `null` and the page diffs polls
  in memory instead (lost on refresh).
- **Trends** (`/api/dispatch-history`): each flight's latest version, bucketed
  by local date.
- Rows from before November 2026 have no FlightID and are keyed
  `legacy:<flight>:<local date>`. The migration is in `schema/migrations/`.

## Shared Fuel Sheet (December 2026)

The Fuel sheet (wing split, before/after readings, density, truck gallons, done
time) lives in `airline_fuel_sheet`, one row per `(flight_key, tail_number)`, so
this dashboard and fbo-manager show the same values. **fbo-manager owns the table
and its migration**: never create or change them here, and write only through the
`save_airline_fuel_sheet()` function (it changes just the fields it is given; null
= not entered, 0 = a real reading; per field, the last write wins).

- **`api/fuel_sheet.js`**: GET reads the sheets for the flights on screen, POST
  saves. No login, so it validates everything, sends no CORS headers, takes a save
  only for a flight and tail in `fuel_dispatch_history`, and takes the flight
  number from there. It is the 12th Vercel function; the Hobby plan allows 12.
- **`public/fuel-sheet-store.js`**: the merge rules. `pending` (typed, not saved
  yet) always wins over `values` (the database's) and is resent on the poll until
  it goes through, so the sheet also works with no signal or no database. Saves run
  one at a time. The field with the cursor is never overwritten. After a failed save
  the poll waits 30 s, 1 min, 2 min, then 5 min (with jitter) before sending again
  (typing, going online and leaving the page still send at once); a success starts
  over. A flight the server answers 404 is not asked again until its values or its
  tail change. A 404 is also retried after 5 minutes. The page polls the sheets once per dispatch refresh, also when QT failed (the sheets don't depend on it), never while hidden, and the store skips it during a backoff.
- **One-time upload**: sheets typed before this were only in each browser's
  `wingLoad.sheet.v1` / `wingLoad.adjustedWing.v1`. Each browser uploads them once
  (`fillOnly`: only fields still empty, tail from the flight's latest history row).
  Nothing writes to or prunes those keys any more.
- **Mark done** writes `fueled_at` as the moment of the tap, and needs both
  After wing readings; a center left blank is saved as 0. Shown in KMSO time.
- The sheet's "Wing max" box is not saved; only the card's arrows write `wing_lbs`.

## Database Request Budget (December 2026)

The database is shared with fbo-manager (Supabase Free plan, smallest server)
and went down on 2026-12-08 under load. Per **open, visible dispatch page**,
per hour (N = flights in QT's list; 120 = 3,600 s / 30 s):

| | Before | After |
|---|---|---|
| `/api/dispatch` refreshes | 120 (hidden tabs kept going) | at most 120, 0 while hidden, 1 on return |
| `record_fuel_dispatches` calls | 120 | one per change in QT's list, and at least every 10 min per warm instance; none for an unchanged list |
| SQL statements per call | about 2N + 2 (one SELECT per flight, one lock per flight) plus a result of every version of every flight | 4, whatever N is; result only for flights with 2 or more versions |
| `/api/fuel_sheet` reads | 120 (also after a failed refresh) | at most 120, only after a successful refresh |
| failing fuel sheet saves | one attempt per refresh (120) and per 404 flight | 30 s, 1 min, 2 min, 4 min, then every 5 min: about 15 |

A hidden tab, a hidden fuel farm tab (30 s tanks, 10 min history) and a sleeping
laptop now cost nothing. `qt_session` is read from the database only on a cold
start (cached in memory afterwards). Measured on a throwaway local Postgres for
equal results only; request rates are computed from the timers, not measured live.

## Fuel Farm Enhancements (TODO)
- **Enhanced Tank Level Visual Indicators**: color-code the tank fill zones —
  red for unusable fuel areas (below usable minimum), yellow for
  caution/overflow (above usable maximum), green for normal operating range.
  Not implemented yet; tank cards currently render as a single fill color.
- **Mobile-Friendly Level Input**: the level input is a plain
  `inputmode="decimal"` number field. Consider a dial/slider or
  increment/decrement buttons for better mobile UX.

## Known Issues / Notes

Found during an August 2026 cleanup pass, not yet acted on:

- **Unauthenticated API surface**: `/api/config` has no auth and returns
  `QT_COMPANY_LOCATION_ID`/`QT_USER_ID` to any caller; `/api/dispatch`
  accepts just those two IDs and proxies live QT dispatch data with no
  further credential. Anyone who finds the URL can `curl` live flight/fuel
  data. Likely an intentional simplicity tradeoff (the auth refactor
  explicitly dropped QT login), but worth a conscious decision — a shared
  bearer token or IP allowlist would close it cheaply if it ever matters.
- **`api/login.js` is dead code** — unused since `GetDispatchDetail` was
  found to work without a session cookie, kept on disk deliberately per its
  own header comment in case that ever changes.
- **CORS header mismatch in `api/dispatch.js`**: sends
  `Access-Control-Allow-Origin: *` together with
  `Access-Control-Allow-Credentials: true` — browsers reject that
  combination per spec, so the credentials header is silently ignored.
  Harmless today since no cookies cross the browser boundary, but worth
  cleaning up so the headers reflect what's actually true.
