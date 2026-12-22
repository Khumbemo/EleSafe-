# HatiAlert (Python)

Elephant-incident reporting for the villages around Wokha, Nagaland.
Villagers report sightings, crop raids and injuries; forest guards verify and
respond; officers close cases, warn villages and track trends.

This is a Python rebuild of the first, React/Firebase version of HatiAlert
(since removed from the repository; it remains in the git history). It
has **no dependencies**: the server, database and password hashing all come
from the Python standard library (3.10+).

## Run it

```sh
cd hatialert-py
python -m hatialert            # http://127.0.0.1:8000
python -m hatialert --port 9000 --db /path/to/hatialert.db
python -m hatialert --no-demo  # empty database, no demo accounts
python -m hatialert --backup-dir /srv/hatialert-backups --backup-hours 24 --keep 14
python -m hatialert backup --db hatialert.db --backup-dir /srv/hatialert-backups   # one-off, e.g. from cron
python -m hatialert create-officer --db hatialert.db --phone 98XXXXXXXX --name "Full Name" --village "Wokha Town"
```

Behind a reverse proxy (needed for HTTPS), add `--trust-proxy` so rate limits
see each phone's own address.

### On a server

[`deploy/`](deploy/README.md) has everything for a real server, with a
step-by-step guide: a Docker image (standard library only, non-root, health
check), Docker Compose with Caddy for automatic HTTPS (Let's Encrypt),
settings in a git-ignored `.env`, off-server backups and restore, and a
hardened systemd unit for servers without Docker.

```sh
cd hatialert-py/deploy
cp .env.example .env            # set HATIALERT_DOMAIN and ACME_EMAIL
docker compose up -d --build
docker compose exec hatialert hatialert-entrypoint create-officer --phone 98XXXXXXXX --name "Full Name" --village "Wokha Town"
```

`create-officer` makes an officer account with a temporary password that
must be changed at the first sign-in (or makes an existing account an
officer, again with a temporary password). It is how the first officer is
made on a server started with `--no-demo`, and how an officer who is locked
out gets back in.

### On phones and tablets

The web app is built for phones first and adapts to tablets and desktops:

| Screen | Layout |
|---|---|
| Phone, portrait | one column, bottom tab bar |
| Phone, sideways (under 500 px tall) | slim side rail, header scrolls away, map fits the screen height |
| Tablet, portrait (600-959 px) | one wider column, bottom tab bar |
| Tablet, landscape / desktop (960 px +) | side navigation; cases and Home go two-column from 1180 px |

On touch screens every button, chip and link has a touch area of at least
44 x 44 px (Apple's 44 pt; Material's 48 dp is the same size on most phones),
and content stays clear of notches and the home indicator.

**Install it like an app** ("Add to Home screen" in Chrome on Android, Share >
Add to Home Screen in Safari on iPhone and iPad). It then opens full screen with
its own icon and works offline. Phones only offer this, and only allow the
camera, microphone and location, on a secure address: `https://...` (put the
server behind a reverse proxy with a certificate, and add `--trust-proxy`) or
`localhost`. On a plain `http://192.168.x.x` address the app still works in the
browser, with the phone's own camera app and recorder in place of the live
camera.

Let other devices on the same Wi-Fi reach the server with
`python -m hatialert --host 0.0.0.0`, then open `http://<computer's address>:8000`.

The home-screen icons in `hatialert/web/icons/` are rendered from the app mark by
`node tools/build_icons.cjs` (needs Playwright).

On first start it creates `hatialert.db` with three demo accounts and a month
of **sample** incidents (an officer can remove them from the Home screen):

| Role | Phone | PIN / password |
|---|---|---|
| Villager (Wozhuro) | 9000000001 | PIN 1111 |
| Forest guard (Baghty) | 9000000002 | PIN 2222 |
| Forest officer (Wokha Town) | 9000000003 | password `mango rain over doyang` |

Forest officers sign in with a password: tap "Forest officer? Sign in with
a password" on the sign-in page (or open `#/officer`).

## What it does

- **Report** in under a minute: what happened, how many elephants, nearest
  village plus distance and direction (or GPS), herd heading, damage.
  Severity is worked out on the server with the original app's rules.
- **Photos and voice notes.** "Snap a photo and report" opens the camera
  straight away; the report form takes up to 6 photos (shrunk to 1600 px
  JPEG on the phone) and 2 voice notes (up to 60 s). The reporter and forest
  staff can add more to a case later. Where the browser allows it the app
  uses a live camera and an in-app recorder; otherwise (plain-HTTP network
  addresses, embedded pages) the buttons open the phone's own camera or
  recorder. The server checks each file's real type from its first bytes,
  so a file can't pretend to be a photo.
- **Report numbers** like `HA-2610-0014` (IST year-month + id) for
  compensation claims.
- **Case workflow**: reported → verified → team responded → resolved, or
  false report. Guards can verify and respond; only officers can close.
  Every step is kept in a timeline with notes.
- **Alerts** to chosen villages. "Warn nearby villages" pre-fills every village
  within 5 km of a case. A warning stays active for 24 hours or until an
  all-clear for that village.
- **Home** shows open incidents within your alert radius with distance and
  compass direction on a topographic map of Wokha district that works
  offline (no tile server): shaded relief and 100 m contours from SRTM
  elevation, streams derived from that elevation, Census 2011 district
  boundaries, Mount Tiyi's spot height, a UTM zone 46N km grid, a scale bar
  and a true geodesic alert ring. Zoom with the buttons, mouse wheel (click
  the map first), two-finger pinch or the + / − / arrow keys.
- **Nagamese** (sign-in screen or More > Language): the whole interface,
  including server messages. The translation in
  `web-ts/src/i18n/nagamese.ts` is a draft that still needs a native
  speaker's review; edit that file and rebuild (see "Browser client" below)
  to correct it. Text people type is never translated.
- **District overview** (officers): incidents per day, hotspot villages,
  median response time, losses, CSV export.
- **Patterns: where and when** (officers, on the District overview): hotspot
  villages ranked by a severity score, a hotspot map of 2 × 2 km UTM squares,
  reports by month of the year (seasonality) and by hour of the day in IST
  with night (18:00 to 06:00) shaded, filterable by type and period. Sample
  data and false reports are left out unless asked for, and with few reports
  the page says to read the numbers as counts, not trends. Every chart has a
  table version.
- **Themes** (More > Theme): Green follows the phone's light or dark mode;
  White, Dark and Navy blue are fixed. The choice is kept on the device.
  Every text colour pair meets WCAG AA contrast (4.5:1).
- **Alerts by text message.** Each alert queues one SMS for every person in
  those villages who has text alerts on. Connect any SMS provider that takes
  an HTTP POST (settings below); until then officers see the messages under
  More › Admin › Messages with copy buttons, send them from a phone and mark
  them sent. Phones can also show alerts while the app is open or in the
  background.
- **Reports by text message** for people without a smartphone or mobile
  data: `HATI <village> [number] [what]`, e.g. `HATI WOZHURO 5 CROP`,
  `hati sanis 2`, `HATI Baghty sighted`. Letter case, extra spaces and small
  typos in the village are fine; "what" can be English or the app's Nagamese
  words (crop/kheti, house/ghar, injured/ahata, dead/mara, herd/pal,
  sighted/dekha). The text becomes a normal case at the village's position
  (severity by the usual rules, "Reported by SMS"), from the sender's
  account if the number is registered, otherwise from the bare number, which
  only forest staff see. Cases show an **SMS** badge. The sender gets a reply
  with the report number, or a short "how to" if the text couldn't be read.
  Resends of the same text within 10 minutes are ignored, and the hourly
  report limit applies per number. Needs an SMS provider that forwards
  received texts to a webhook (settings below).
- **Village sirens and lights.** A cheap device (an ESP32 with a relay and a
  12 V siren or beacon) asks the server every 30 s and sounds while its
  village has an active elephant warning. Officers add devices, get a
  one-time key, see when each was last heard from, and switch devices off or
  give them a new key under More › Admin › Devices. Wiring, safety and the
  reference program: [`devices/`](devices/README.md).
- **Works offline.** The app opens without signal (service worker), shows
  the last saved information, and reports made offline wait on the phone and
  send themselves when the connection returns (each carries an id, so a
  resend never creates a duplicate).
- **Accounts.** Weak PINs (1111, 1234…) are refused. Sign-ins end after 30
  days unused or 180 days in total; "Sign out other devices" in More. Wrong
  PINs are limited per number and per network, kept in the database: 5 per
  15 minutes from one network, 20 per day per number (an officer can
  unlock), 30 per 15 minutes per network. Forgotten PIN: with SMS set up,
  a texted code; without it, an officer resets it to a temporary PIN that
  must be changed at the next sign-in. With SMS set up, sign-up also needs
  a texted code; without it, new accounts show "Phone not verified".
- **Officer passwords.** Officers can change anyone's role, reset PINs and
  export every report, so they sign in with a password instead of a PIN
  (`hatialert/passwords.py`, following NIST SP 800-63B-4 for a password used
  on its own): at least 15 characters, up to 128, any characters including
  spaces, no "must contain a symbol" rules, and predictable ones refused
  (repeats, keyboard and number runs, your phone number, passwords made of
  the app's name, your name or words like "forest"). Wrong passwords count
  towards the same limits as wrong PINs. Making someone an officer (or no
  longer one) or resetting an officer gives a temporary password (or PIN)
  to hand over in person; officer passwords are never reset by text
  message. An officer still on a PIN (from before this change) must choose
  a password at their next sign-in before anything else.
- **Admin for officers** (More › Admin): find people, change roles, switch
  accounts off, reset PINs, unlock; correct village positions, mark them
  checked with their source, add villages or import an official list as CSV
  (`name,lat,lng,source`); village warning devices; the SMS outbox (alerts
  and replies to SMS reports); whether reports by SMS are set up and the
  webhook address; storage, backups and a log of admin actions.
- **Privacy and limits.** Photos and voice notes are visible only to the
  reporter and forest staff. Villagers can send 20 reports an hour, staff
  100; 60 MB of photos and recordings per person per day; 30 alerts an hour.
- Safety guidance, emergency numbers and compensation steps.

## Layout

```
hatialert/
  domain.py     villages, incident types, severity rules, geography (haversine, bearing)
  security.py   PBKDF2-SHA256 PIN/password hashing, session tokens
  passwords.py  officers' password rules and temporary passwords
  store.py      SQLite schema, queries, sample data
  api.py        JSON API, independent of HTTP (App.handle)
  sms.py        SMS sending (any HTTP provider) with retries
  inbound.py    reports received by SMS: settings and reading "HATI <village> 5 crop"
  geo.py        WGS 84 <-> UTM zone 46N
  server.py     http.server front end with security headers
  __main__.py   command line: serve, backup, create-officer
  web/          index.html, app.css; app.js, nagamese.js, sw.js are built from web-ts/ (committed)
web-ts/         TypeScript source of the browser client (see "Browser client")
tests/          unittest suite: python -m unittest
deploy/         Docker, Compose + Caddy (HTTPS), systemd unit, backup and restore scripts
devices/        village sirens and lights: ESP32 program, simulate.py, wiring and safety
tools/          map build (map-source/ = downloaded inputs), preview build, parity and i18n checks
preview/        built preview: the app running in the browser with Pyodide (see preview/README.md)
```

## Tests

```sh
python -m unittest             # 110 tests: rules, geography, UTM vs PROJ, map data, auth and lockout, sessions,
                               # PINs and codes, admin, villages, privacy, limits, SMS, backups, migrations, CSV,
                               # warning devices (incl. devices/simulate.py against a live server), SMS reports
node tools/parity.cjs          # the preview's JS fallback answers 109 requests exactly like api.py
node tools/check_i18n.cjs      # Nagamese patterns are valid; the browser's UTM maths (web-ts/src/geo.ts) matches PROJ
cd web-ts && npm run check     # TypeScript type check of the browser client
cd web-ts && npm run test:browser   # real browser against fresh servers (needs `npx playwright install chromium` once):
                               #   e2e (26 steps, incl. devices and an SMS report), fixes (9: admin, PIN reset, offline send-later, SMS codes),
                               #   media live + file picker (10 each), layout (no sideways scroll, 44 px touch
                               #   targets) at 7 phone, tablet and laptop sizes
```

All of these run on GitHub for every push that touches `hatialert-py/`
(`.github/workflows/web.yml`), together with a check that the committed
`hatialert/web/*.js` match the TypeScript source.

## Browser client

The browser client is written in TypeScript in `web-ts/src/` and bundled
by esbuild into plain scripts in `hatialert/web/`: `app.js`, `nagamese.js`
(the phrase book; the page loads it before `app.js`, which reads
`window.HATI_NAGAMESE`) and `sw.js` (the service worker). The built files
are committed, so running the server never needs Node; edit the TypeScript,
not the built files, which say so at the top.

```sh
cd web-ts
npm ci              # once: TypeScript and esbuild, versions pinned in package.json
npm run check       # tsc --noEmit, strict (page code and service worker)
npm run build       # writes ../hatialert/web/app.js, nagamese.js, sw.js
npm run watch       # rebuild on save
```

Output is ES2019 classic scripts (no modules, no eval, no inline styles),
so older Android Chrome runs it and it fits the server's
Content-Security-Policy. Commit the rebuilt files with the source change,
and bump `VERSION` in `src/sw.ts` when the app files change so phones
fetch the new copy.

- `main.ts` starts everything and boots; `router.ts` maps `#/page/arg` to
  `views/*.ts` (one file per screen).
- `dom.ts` is the element builder used instead of HTML strings:
  `h("button", { class: "btn", "data-ask": true }, "Text")` for HTML,
  `s(...)` for SVG. Text goes in as text nodes, so nothing needs escaping;
  neighbouring strings join into one text node so the Nagamese translator
  sees whole phrases.
- `types.ts` describes the API's JSON (from `hatialert/api.py`), `api.ts`
  calls it and keeps offline copies, `offline.ts` holds the send-later
  queue and registers the service worker, `map.ts` and `geo.ts` draw the
  map, `media.ts` handles photos and voice notes, `i18n/` the Nagamese
  phrase book and translator, `theme.ts` the colour themes.

## Hosted preview

A built copy is in `preview/`; host that folder on any static web server (for
example GitHub Pages) to try the app without installing anything.
`tools/build_preview.py` builds a single page that runs this same `hatialert`
package in the browser with [Pyodide](https://pyodide.org) on an in-memory
SQLite database, saved to the viewer's browser (IndexedDB); the
standard-library zip is embedded in the page. If a browser won't run
WebAssembly, the page switches to `tools/preview/fallback.js`, a JavaScript
copy of the API that `tools/parity.cjs` keeps in step with `api.py`. The
More screen shows which engine is running. Like the other admin screens,
Admin › Devices needs the Python engine; reports by SMS and real devices
need a server.

## Text messages (SMS)

Set these before starting the server (any provider with an HTTP API):

| Variable | Meaning |
|---|---|
| `HATIALERT_SMS_URL` | provider endpoint that receives a POST |
| `HATIALERT_SMS_AUTH` | value for the `Authorization` header, if needed |
| `HATIALERT_SMS_BODY` | JSON template with `{to}` and `{message}`, default `{"to": "{to}", "message": "{message}"}` |
| `HATIALERT_SMS_PREFIX` | put before the 10-digit number, default `+91` |
| `HATIALERT_SMS_DEBUG=1` | print messages to the console instead (testing) |

Each message is one POST with `Content-Type: application/json`; any 2xx
answer counts as sent. Failed sends are retried after 1, 5, 15 and 60
minutes, then marked failed for an officer to retry.

### Reports received by SMS

| Variable | Meaning |
|---|---|
| `HATIALERT_SMS_INBOUND_SECRET` | shared secret; reports by SMS are off (the webhook answers 404) without it |
| `HATIALERT_SMS_INBOUND_FROM` | form or JSON field with the sender's number, default `from` |
| `HATIALERT_SMS_INBOUND_TEXT` | form or JSON field with the message text, default `text` |

The provider forwards each received text as `POST /api/sms/inbound`, form
fields (`application/x-www-form-urlencoded`) or a JSON object, with the
secret in the header `X-HatiAlert-Secret` or, if it can't set headers, as
`?secret=…` on the URL (compared in constant time; the server log hides it).
The answer is JSON: `{"ok": true, "result": "report", "ref": "HA-2612-0042",
"incident_id": 42, "registered": false}`, or `result` `help` (couldn't be
read; a how-to reply was queued), `duplicate` (the same text from the same
number within 10 minutes) or `limited` (over the hourly report limit, or 3
how-to replies an hour; no reply is sent). 403 = wrong secret, 400 = no or
bad sender number (check the field names). Replies go through the normal SMS
outbox, so without an SMS provider they wait under Admin › Messages to be
texted by hand. Admin › System shows the webhook address.

### Warning devices

`GET /api/device/state` with `Authorization: Bearer <device key>` →
`{"village", "alarm", "level", "alert_id", "message", "sent_at", "until",
"poll_seconds"}`; 401 unknown key, 403 switched off, 429 + `Retry-After`
when asked within 10 s. Officers manage devices with `GET/POST /api/devices`,
`PATCH/DELETE /api/devices/<id>` and `POST /api/devices/<id>/rotate` (POST and
rotate return the key once: `{"device": {...}, "token": "hd_..."}`). See
[`devices/README.md`](devices/README.md).

**India (TRAI DLT):** under TRAI's commercial-communication rules (TCCCPR
2018), the sending organisation, its sender ID ("header") and the exact
wording of every message template must be registered on a telecom operator's
DLT platform before bulk SMS are delivered; messages that don't match a
registered template are dropped. The texts HatiAlert sends:

| When | Text |
|---|---|
| Sign-up / forgotten-PIN code | `HatiAlert code: {code}. It expires in 10 minutes. Do not share it.` |
| Alert | `HatiAlert {Elephant warning / Information / All clear} ({villages}): {message}` |
| Reply to an SMS report | `HatiAlert: report {HA-number} received for {village}. Forest staff will check. Danger? Call 112.` |
| Reply to an SMS that couldn't be read | `HatiAlert: send HATI, village, number, what. E.g. HATI {village} 5 crop or HATI {village} 2 herd. Danger? Call 112.` |

[`deploy/README.md`](deploy/README.md#6-text-messages-sms) explains the DLT
steps and how to map a provider's API onto these settings, including what to
check (field names, number format, template IDs, error replies).

## Map data

`tools/build_map.py` rebuilds `hatialert/web/map/` (needs numpy, pillow,
pyshp and contourpy for the build only):

- Elevation: NASA SRTM via AWS Terrain Tiles (zoom 12, about 34 m), resampled
  to a 40 m UTM grid. Hillshade uses Horn's method (sun 315°, 45° up).
- Streams: priority-flood depression filling, D8 flow directions and flow
  accumulation; drawn where the catchment exceeds 5 km², width by Strahler
  order. They are modelled from the terrain, not surveyed.
- Boundaries: Census of India 2011 districts (DataMeet, CC BY 2.5 India);
  boundaries are approximate at village scale.
- Projection: WGS 84 / UTM zone 46N (EPSG:32646), `hatialert/geo.py`,
  checked against PROJ to under a millimetre.

## Before real use

- **Village coordinates:** only Wokha Town is checked (GeoNames). The other
  nine come from the original app; they fall inside the district but are
  not verified, and the map draws them as dashed "not verified" points.
  Correct them in Admin › Villages, or import an official list (Survey of
  India, Census, OpenStreetMap) as CSV there; the district has many more
  villages than these ten.
- **Forest-department phone numbers** are placeholders (marked in the app).
  112, 108 and 100 are the real national numbers.
- **Compensation amounts** come from the original app. Confirm current
  Nagaland ex-gratia rates.
- **Connect an SMS provider** (see above) so alerts reach people whose app is
  closed and sign-ups prove they own the number. Until then alerts must be
  texted by hand from Admin › Messages. For reports by SMS the provider must
  also forward received texts to the webhook, and the number must be
  publicised in the villages.
- **Warning devices:** the ESP32 program has not been compiled or tested on
  hardware yet; bench-test it first (`devices/README.md`).
- **Make the first real officer:** start with `--no-demo` (the Docker setup in
  `deploy/` does) and run `python -m hatialert create-officer --phone … --name
  … --village …` once; it prints a temporary password that must be changed
  at the first sign-in. After that, officers manage roles in Admin › People. Never
  run a real server on a database that has the demo accounts.
- Run it behind HTTPS when it's on a network (`deploy/`: Caddy with
  Let's Encrypt). Browsers only allow the live camera and microphone on HTTPS
  or localhost; on plain HTTP the app falls back to the phone's camera and
  recorder apps.
- Photos and voice notes are stored inside the SQLite file, so turn on
  `--backup-dir` and copy the backups off the machine every night
  (`deploy/backup-offsite.sh`); practise a restore (`deploy/restore.sh`) once.
- The full go-live checklist is at the end of
  [`deploy/README.md`](deploy/README.md#checklist-before-real-use).
