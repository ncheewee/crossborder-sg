/**
 * Woodlands Checkpoint Logger — Apps Script
 * =========================================
 * Runs on Google's servers as ncheewee.backend@gmail.com. Independent of your
 * Mac being awake or Claude being open, and costs no Claude tokens.
 *
 * THREE PROVIDERS, THREE TABS — kept side by side so you can see whether they
 * agree on the SHAPE of the day before trusting any single one:
 *
 *   Tab "GMaps Scraped"  A: slot key | B–H: durations, POSTed to the doPost()
 *                        web app by the Claude Chrome scraping task
 *                        I–K: LTA camera image links — CURRENTLY PAUSED, see
 *                        CAMS_ENABLED. Existing images and links are retained.
 *
 *   Tab "Road Minutes"   A: slot key | B–H: Google-equivalent minutes, mapped
 *                        from the average of TomTom and Mapbox (one provider
 *                        if the other is missing). This is the live road input.
 *
 *   Tab "Crossborder"    A–H: Parameters intercept/slope on Road Minutes.
 *                        Same checkpoint-style estimate as before, for Telegram
 *                        and the site. Jam columns stay values, in that row order.
 *
 *   Tab "TomTom API"     A: slot key | B–H: live traffic-aware minutes
 *                        I–O: free-flow minutes (true no-traffic baseline)
 *
 *   Tab "Mapbox API"     A: slot key | B–H: live minutes (driving-traffic)
 *                        I–O: baseline minutes (driving profile)
 *
 * Rows in all three tabs share the same slot key, so they join on column A.
 *
 * Note the baselines are NOT equivalent: TomTom's noTrafficTravelTime is true
 * free-flow, while Mapbox's `driving` profile uses typical/historical speeds.
 * Mapbox baselines will read slower. Don't compare the two baselines directly.
 *
 * SETUP
 *   1. Open the sheet → Extensions → Apps Script, replace Code.gs with this
 *   2. Project Settings → Script Properties → add:
 *        TOMTOM_API_KEY     <key from developer.tomtom.com>
 *        MAPBOX_TOKEN       <public pk. token from console.mapbox.com>
 *        INGEST_SECRET      <long random string, matches the scheduled task>
 *      Kept out of the code so no key sits in a file or in git.
 *      The Mapbox token must have NO URL restrictions — UrlFetchApp sends no
 *      Referer header, so any restriction returns 403.
 *
 *   ROUTE SOURCES: TomTom is primary for route minutes and jam length
 *   (calculateRoute, sectionType=traffic). Mapbox (driving-traffic, congestion)
 *   is the backup, called only when TomTom fails. Both are mapped to Google-
 *   equivalent minutes (ROAD_MAPPING). Google Routes is no longer called.
 *   Hard daily caps per provider live in script properties (CALLS_*).
 *   3. Run  setupSheets()   — renames Sheet1, creates provider tabs, headers
 *   4. Run  testProviders() — prints all routes from both APIs side by side so
 *                             you can sanity check cross-border routing
 *   5. Run  testRun()       — one full logging cycle, bypasses the time gate
 *   6. Run  setupTrigger()  — installs the 15-minute polling trigger
 *
 * logHour every 15 min: TomTom (Mapbox only if TomTom fails), one Road Minutes row,
 * Checkpoint if that slot is empty. Jam probes run at :00 and :30 via TomTom
 * traffic sections (Mapbox congestion as backup); other quarters are guesses.
 * Already ran setup for TomTom only? Just re-run setupSheets() — it is
 * idempotent and will add the Mapbox tab without touching existing data.
 */

// ─── Config ────────────────────────────────────────────────────────────────

const SHEET_ID      = '1BMiLAjo9n-suZ080HRHtLGV2gNjcBJDidr_ZD8ruubo';
const SHEET_GMAPS       = 'GMaps Scraped';
const SHEET_SHADOW      = 'Crossborder';
const SHEET_SHADOW_LEGACY = 'Shadow Fit';
const SHEET_SHADOW_LEGACY_2 = 'GMaps Adjusted';
const SHEET_PARAMETERS  = 'Parameters';
const SHEET_TOMTOM      = 'TomTom API';
const SHEET_MAPBOX      = 'Mapbox API';
const SHEET_CHECKPOINT  = 'Checkpoint.sg';
const SHEET_ROAD        = 'Road Minutes';

// Keep in sync with config/crossing-calibration.json and lib/shadow-fit.js.
const SHADOW_CALIBRATION = {
  displayOffsetMinutes: -5,
  minimumMinutes: 15,
  maximumMinutes: 180,
  biasHoldHours: 3,
  biasHalfLifeHours: 3,
  directions: {
    'sg-my': { intercept: 8, slope: 1.5, alpha: 0.25 },
    'my-sg': { intercept: 2, slope: 1.7, alpha: 0.65 },
  },
};
const CHECKPOINT_API    = 'https://crossborder-sg-api.ncheewee.workers.dev/api/monitor/checkpoint?hours=4';
const CHECKPOINT_MAX_AGE_MINUTES = 90;

// Which tab receives the camera links. They belong to neither provider — they
// are independent observations — so when the scraper is retired, change this
// one line to SHEET_TOMTOM and the images follow.
const SHEET_CAMS    = SHEET_GMAPS;

const ROOT_FOLDER   = 'Woodlands Checkpoint Cams';
const TZ            = 'Asia/Singapore';
const FEED_URL      = 'https://api.data.gov.sg/v1/transport/traffic-images';

// Camera capture is PAUSED. Set back to true to resume — nothing else needs
// changing, existing images and the I/J/K columns are left untouched.
const CAMS_ENABLED = false;

// Days to keep images before moving them to Drive trash. 0 = keep forever.
// At ~0.5 MB/hour this archive grows ~4.4 GB/year, so consider 180 or 365.
const RETENTION_DAYS = 0;

// The trigger polls every 15 min but real work happens once an hour, in the
// run-up to the hour mark, so each row is complete before that hour arrives.
// Apps Script gives no control over where in the hour a trigger lands, so
// polling and gating is the only way to hit a window. Keep this >= 45 so
// exactly one firing per hour qualifies.
const TARGET_MINUTE = 45;

// Watchdog: alert if TomTom (the primary source) has written nothing for this
// many hours. Mapbox is backup-only, so a quiet Mapbox tab is normal.
const STALE_HOURS   = 3;
const ALERT_EMAIL   = 'ncheewee@gmail.com';
// Minimum gap between alert emails, so a long outage sends one message a day
// rather than one an hour.
const ALERT_COOLDOWN_HOURS = 12;

const CAMS = [
  { id: '2701', label: 'causeway'   },  // → col I
  { id: '2702', label: 'checkpoint' },  // → col J
  { id: '2704', label: 'bke'        }   // → col K
];

// Column order here defines B–H on both tabs. Do not reorder without also
// updating the Chrome scraping task, which writes B–H positionally.
const ROUTES = [
  { col: 'B', name: 'SG-JB A | BKE Flyover',        from: '1.429984,103.769289',  to: '1.466582,103.768091'   },
  { col: 'C', name: 'SG-JB B | BKE Junction',       from: '1.429984,103.769289',  to: '1.466582,103.768091'   },
  { col: 'D', name: 'SG-JB C | Woodlands Rd',       from: '1.428949,103.761972',  to: '1.466582,103.768091'   },
  { col: 'E', name: 'JB-SG A | Lingkaran Dalam S',  from: '1.472085,103.7651',    to: '1.4430746,103.7683229' },
  { col: 'F', name: 'JB-SG B | AH2',                from: '1.482406,103.7832',    to: '1.4430746,103.7683229' },
  { col: 'G', name: 'JB-SG C | Bukit Chagar',       from: '1.467340,103.7658',    to: '1.4430746,103.7683229' },
  { col: 'H', name: 'JB-SG D | Lingkaran Dalam N',  from: '1.465356,103.7702',    to: '1.4430746,103.7683229' }
];

const COL_TIMESTAMP = 1;   // A
const COL_ROUTE_1   = 2;   // B
const COL_FREEFLOW_1= 9;   // I on the TomTom/Mapbox tabs
const COL_CAM_1     = 9;   // I on the cams tab

// Crossborder extra columns after the seven route durations.
const COL_JAM_SGJB_KM  = 9;  // I  SG-JB A
const COL_JAM_SGJB_MIN = 10; // J  SG-JB A
const COL_JAM_C_KM     = 11; // K  SG-JB C
const COL_JAM_C_MIN    = 12; // L  SG-JB C
const COL_JAM_JBSG_KM  = 13; // M  JB-SG (To Singapore)
const COL_JAM_JBSG_MIN = 14; // N
const COL_JAM_SGJB_START = 15; // O
const COL_JAM_C_START    = 16; // P
const COL_JAM_JBSG_START = 17; // Q
const COL_JAM_JBSG_A_KM    = 18; // R
const COL_JAM_JBSG_A_START = 19; // S
const COL_JAM_JBSG_C_KM    = 20; // T
const COL_JAM_JBSG_C_START = 21; // U
const COL_JAM_JBSG_D_KM    = 22; // V
const COL_JAM_JBSG_D_START = 23; // W
const COL_JAM_SGJB_B_KM    = 24; // X  SG-JB B (same pin as A)
const COL_JAM_SGJB_B_MIN   = 25; // Y
const COL_JAM_SGJB_B_START = 26; // Z
const COL_JAM_SOURCE       = 27; // AA  API vs guess
const JAM_COL_COUNT    = 18;
const COLOR_JAM_API    = '#0f766e';
const COLOR_JAM_GUESS  = '#94a3b8';

// Plaza refs: 0 km when the tail is at that checkpoint. SG-JB uses Woodlands
// plaza; JB-SG uses the Malaysia-side jam_ref so the queue is not measured
// from Singapore CIQ.
const JAM_REF_SG = { lat: 1.443307, lng: 103.767903 };
const JAM_REF_JB = { lat: 1.465698, lng: 103.768511 };
const JAM_REF = JAM_REF_SG;
const JAM_PROBES = [
  // SG-JB jam-start must stay on Woodlands Rd (~103.768). Route C feeds in from
  // Ave 3 to the west; first-SLOW on that feeder is free-flowing in Maps.
  { key: 'sg_jb', from: '1.429984,103.769289', to: '1.466582,103.768091', kmCol: COL_JAM_SGJB_KM, minCol: COL_JAM_SGJB_MIN, startCol: COL_JAM_SGJB_START, jamRef: JAM_REF_SG, maxLngDelta: 0.0035 },
  { key: 'sg_jb_c', from: '1.428949,103.761972', to: '1.466582,103.768091', kmCol: COL_JAM_C_KM, minCol: COL_JAM_C_MIN, startCol: COL_JAM_C_START, jamRef: JAM_REF_SG, maxLngDelta: 0.0035 },
  { key: 'jb_sg_b', from: '1.482406,103.7832', to: '1.4430746,103.7683229', kmCol: COL_JAM_JBSG_KM, minCol: COL_JAM_JBSG_MIN, startCol: COL_JAM_JBSG_START, jamRef: JAM_REF_JB, maxLngDelta: 0.0035 },
];

// L on the GMaps tab: one Source label for the whole row — Mi6, Mac, or API.
const COL_GMAPS_SOURCE = 12; // L
const SRC_MI6       = 'Mi6';
const SRC_MAC       = 'Mac';
const SRC_API       = 'API';

// ─── Main hourly job ───────────────────────────────────────────────────────

function logHour() {
  ensureFifteenMinutePoll();

  const now = new Date();
  const minute = Number(Utilities.formatDate(now, TZ, 'm'));
  const hourSlot = Utilities.formatDate(roundToHour(now), TZ, 'yyyy-MM-dd HH:00');
  const quarter = floorToQuarter(now);
  const quarterStr = Utilities.formatDate(quarter, TZ, 'yyyy-MM-dd HH:mm');
  var wrote = false;

  if (logHour.force) {
    Logger.log('GMaps source columns — ' + collapseGmapsSourceColumns());
    paintExistingGmapsSources();
    paintExistingCheckpointSources();
  }

  const checkpointSheet = SpreadsheetApp.openById(SHEET_ID).getSheetByName(SHEET_CHECKPOINT);
  if (checkpointSheet && checkpointNeedsCleanup(checkpointSheet)) {
    Logger.log('Checkpoint.sg cleanup — ' + cleanupCheckpointSheet());
  }

  if (logHour.force || !checkpointSlotFilled(quarterStr)) {
    const cp = logCheckpoint();
    Logger.log('Checkpoint.sg — ' + cp);
    if (/appended:|upgraded:/.test(String(cp))) wrote = true;
  } else {
    Logger.log('Checkpoint.sg — already filled ' + quarterStr);
  }

  // TomTom is primary. Mapbox is only asked for routes TomTom could not give.
  if (logHour.force || !providerSlotFilled(SHEET_TOMTOM, quarterStr)) {
    const tomtom = logTomTom(quarterStr);
    Logger.log('Slot ' + quarterStr + ' | TomTom: ' + tomtom);
    wrote = true;
  } else {
    Logger.log('Slot ' + quarterStr + ' | TomTom already filled');
  }
  const mapboxResult = logMapboxFallback(quarterStr);
  Logger.log('Mapbox fallback ' + quarterStr + ' — ' + mapboxResult);
  if (/^fallback /.test(mapboxResult)) wrote = true;
  if (CAMS_ENABLED && (minute >= TARGET_MINUTE || logHour.force)) {
    Logger.log('cams — ' + logCameras(roundToHour(now), hourSlot));
  }

  const road = writeRoadMinuteSlot(quarterStr);
  Logger.log('Road minutes — ' + road);
  if (road.indexOf('created') !== -1) wrote = true;
  if (road.indexOf('→ row') !== -1) SpreadsheetApp.flush();

  if (logHour.force || minute >= 45) {
    Logger.log('Watchdog — ' + watchdog());
  }

  try {
    const jam = logJamLengths(quarterStr);
    Logger.log('Jam lengths — ' + jam);
    if (/logged jam|guessed jam|\([1-9]\/\d+\)/.test(String(jam))) wrote = true;
  } catch (jamErr) {
    Logger.log('Jam lengths crashed — ' + jamErr);
  }

  if (wrote || logHour.force) {
    SpreadsheetApp.flush();
    Logger.log('Crossborder — ' + rebuildShadowFit());
  } else {
    Logger.log('Crossborder — skipped (nothing new)');
  }
}

// ─── Ingest endpoint for the Google Maps scraper ───────────────────────────

/**
 * Web app POST endpoint. Lets the Chrome scraping task hand over its seven
 * durations in a single HTTP call instead of driving the spreadsheet UI.
 *
 * That UI driving was the source of three separate bugs: a hardcoded Name Box
 * coordinate that broke when the window resized, timestamps silently coerced
 * from text to datetime, and fragile last-row detection. All of it disappears
 * here — row placement and type handling happen in one place, server-side.
 *
 * DEPLOY: Extensions → Deploy → New deployment → type "Web app"
 *   Execute as:      Me (ncheewee.backend@gmail.com)
 *   Who has access:  Anyone
 * Copy the /exec URL. "Anyone" is required because the caller is an unauth'd
 * curl; the shared secret below is what actually gates writes.
 *
 * SECRET: Script Properties → INGEST_SECRET → a long random string.
 * Requests without a matching secret are rejected and logged.
 *
 * Expected body (JSON):
 *   { "secret": "...", "slot": "2026-07-30 17:00", "values": [28,24,21,40,41,40,38] }
 *
 * Values may be integers or the string "ERR". Exactly 7 are required.
 */
function doPost(e) {
  try {
    const expected = PropertiesService.getScriptProperties().getProperty('INGEST_SECRET');
    if (!expected) return jsonOut({ ok: false, error: 'INGEST_SECRET not configured' });

    const body = JSON.parse(e.postData.contents);

    if (body.secret !== expected) {
      Logger.log('Rejected ingest: bad secret');
      return jsonOut({ ok: false, error: 'unauthorized' });
    }
    if (body.type === 'setup-monitor-key') {
      if (!body.key) return jsonOut({ ok: false, error: 'key required' });
      PropertiesService.getScriptProperties().setProperty('MONITOR_API_KEY', String(body.key));
      return jsonOut({ ok: true, setup: 'MONITOR_API_KEY' });
    }
    if (body.type === 'logger-health') {
      return jsonOut({ ok: true, health: loggerHealth() });
    }
    if (body.type === 'provider-usage') {
      return jsonOut({ ok: true, usage: providerUsage() });
    }
    if (body.type === 'provider-correlation') {
      return jsonOut({ ok: true, correlation: providerCorrelation(body.from, body.to) });
    }
    if (body.type === 'road-rebuild') {
      const result = rebuildRoadMinutes();
      return jsonOut({ ok: !result.error, result: result });
    }
    if (body.type === 'log-hour') {
      logHour.force = !!body.force;
      try {
        logHour();
        SpreadsheetApp.flush();
      } finally {
        logHour.force = false;
      }
      return jsonOut({ ok: true, ran: true });
    }
    if (body.type === 'checkpoint-sync') {
      const result = logCheckpoint();
      rebuildShadowFit();
      return jsonOut({ ok: true, result: result });
    }
    if (body.type === 'checkpoint-cleanup') {
      return jsonOut({ ok: true, result: cleanupCheckpointSheet() });
    }
    if (body.type === 'shadow-rebuild') {
      return jsonOut({ ok: true, result: rebuildShadowFit() });
    }
    if (body.type === 'parameters-sync') {
      return jsonOut({ ok: true, result: writeParametersSheet() });
    }
    if (body.type === 'jam-log') {
      const slot = body.slot || Utilities.formatDate(floorToQuarter(new Date()), TZ, 'yyyy-MM-dd HH:mm');
      logJamLengths.force = !!body.force;
      const jam = logJamLengths(slot);
      logJamLengths.force = false;
      const rebuilt = rebuildShadowFit();
      return jsonOut({ ok: true, result: jam + '; ' + rebuilt });
    }
    if (body.type === 'checkpoint-capture') {
      const readings = body.readings && body.readings.woodlands;
      const jb = readings && readings.towardsJb;
      const sg = readings && readings.towardsSg;
      if (!validCheckpointRange(jb) || !validCheckpointRange(sg)) {
        return jsonOut({ ok: false, error: 'woodlands towardsJb and towardsSg ranges required' });
      }
      const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(SHEET_CHECKPOINT);
      if (!sh) return jsonOut({ ok: false, error: 'tab "' + SHEET_CHECKPOINT + '" not found' });
      const capturedAt = body.capturedAt ? new Date(body.capturedAt) : new Date();
      const slot = Utilities.formatDate(floorToQuarter(isNaN(capturedAt.getTime()) ? new Date() : capturedAt), TZ, 'yyyy-MM-dd HH:mm');
      const result = appendCheckpointRow(sh, [
        slot,
        jb[0], jb[1], midpoint(jb),
        sg[0], sg[1], midpoint(sg),
        'mi6-macrodroid',
        'OK: Mi6 sheet ingest (no Neon).',
      ]);
      rebuildShadowFit();
      return jsonOut({ ok: true, result: result });
    }
    if (body.type === 'checkpoint') {
      if (!Array.isArray(body.row) || body.row.length !== 9) {
        return jsonOut({ ok: false, error: 'row must be 9 cells' });
      }
      const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(SHEET_CHECKPOINT);
      if (!sh) return jsonOut({ ok: false, error: 'tab "' + SHEET_CHECKPOINT + '" not found' });
      const result = appendCheckpointRow(sh, body.row);
      rebuildShadowFit();
      return jsonOut({ ok: true, result: result });
    }
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(String(body.slot || ''))) {
      return jsonOut({ ok: false, error: 'slot must be "YYYY-MM-DD HH:MM"' });
    }
    body.slot = quarterSlot(body.slot);
    if (!Array.isArray(body.values) || body.values.length !== ROUTES.length) {
      return jsonOut({ ok: false, error: 'values must be an array of ' + ROUTES.length });
    }

    // Coerce to integers, preserving ERR and treating anything unparseable as
    // missing rather than as zero.
    let row = body.values.map(function (v) {
      if (v === 'ERR' || v === null || v === '') return 'ERR';
      const n = Number(v);
      return isFinite(n) ? Math.round(n) : 'ERR';
    });

    const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(SHEET_GMAPS);
    if (!sh) return jsonOut({ ok: false, error: 'tab "' + SHEET_GMAPS + '" not found' });

    if (body.source === 'mi6-maps') {
      row = row.map(function (v) { return typeof v === 'number' && v < 5 ? 'ERR' : v; });
      const good = row.filter(function (v) { return v !== 'ERR'; }).length;
      if (good < 5) {
        return jsonOut({ ok: false, error: 'mi6-maps row looks implausible; not overwriting' });
      }
    }

    const r = findOrCreateRow(sh, body.slot);
    sh.getRange(r, COL_ROUTE_1, 1, row.length).setValues([row]);

    const landed = row.some(function (v) { return v !== 'ERR'; });
    writeGmapsSource(sh, r, landed ? (body.source === 'mi6-maps' ? SRC_MI6 : SRC_MAC) : '');

    Logger.log('Ingest ' + body.slot + ' → row ' + r + ' : ' + row.join('/'));
    rebuildShadowFit();
    return jsonOut({ ok: true, slot: body.slot, row: r, values: row });

  } catch (err) {
    Logger.log('Ingest failed: ' + err);
    return jsonOut({ ok: false, error: String(err) });
  }
}

/** Health check — open the /exec URL in a browser to confirm the deployment. */
function doGet() {
  return jsonOut({ ok: true, service: 'woodlands-logger', tab: SHEET_GMAPS });
}

function jsonOut(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj))
                       .setMimeType(ContentService.MimeType.JSON);
}

// ─── TomTom routing ────────────────────────────────────────────────────────

/**
 * Fetches live and free-flow travel times for all 7 routes and writes them to
 * the TomTom tab. Returns a short status string for the log.
 */
function logTomTom(slotStr) {
  const key = PropertiesService.getScriptProperties().getProperty('TOMTOM_API_KEY');
  if (!key) {
    Logger.log('TOMTOM_API_KEY script property not set — skipping TomTom leg.');
    return 'no key';
  }

  const live = [];
  const free = [];
  var ok = 0;

  ROUTES.forEach(function (r) {
    const res = fetchTomTomRoute(r, key);
    live.push(res.live);
    free.push(res.free);
    if (res.live !== 'ERR') ok++;
  });

  return writeProviderRow(SHEET_TOMTOM, slotStr, live, free, ok);
}

/**
 * One TomTom calculateRoute call.
 *
 * traffic=true makes travelTimeInSeconds live-traffic-aware.
 * computeTravelTimeFor=all additionally returns noTrafficTravelTimeInSeconds,
 * which is the free-flow baseline — subtract to get pure congestion.
 *
 * Returns minutes as integers, or 'ERR' on any failure. Never throws: one bad
 * route must not cost us the other six or the camera images.
 */
function fetchTomTomRoute(route, key) {
  if (!reserveProviderCall('tomtom')) {
    Logger.log(route.name + ': TomTom daily cap reached');
    return { live: 'ERR', free: 'ERR' };
  }
  const url = 'https://api.tomtom.com/routing/1/calculateRoute/'
            + encodeURIComponent(route.from) + ':' + encodeURIComponent(route.to)
            + '/json'
            + '?key=' + encodeURIComponent(key)
            + '&traffic=true'
            + '&routeType=fastest'
            + '&travelMode=car'
            + '&computeTravelTimeFor=all';

  try {
    const resp = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    if (resp.getResponseCode() !== 200) {
      Logger.log(route.name + ': HTTP ' + resp.getResponseCode() + ' — '
                 + resp.getContentText().slice(0, 200));
      return { live: 'ERR', free: 'ERR' };
    }

    const s = JSON.parse(resp.getContentText()).routes[0].summary;
    return {
      live: Math.round(s.travelTimeInSeconds / 60),
      free: s.noTrafficTravelTimeInSeconds
              ? Math.round(s.noTrafficTravelTimeInSeconds / 60)
              : ''
    };
  } catch (e) {
    Logger.log(route.name + ' failed: ' + e);
    return { live: 'ERR', free: 'ERR' };
  }
}

// ─── GMaps tab source labels ───────────────────────────────────────────────

function displayGmapsSource(raw) {
  const text = String(raw || '').trim();
  const lower = text.toLowerCase();
  if (lower === 'mi6' || lower.includes('mi6')) return SRC_MI6;
  if (lower === 'mac' || lower.includes('scrape')) return SRC_MAC;
  if (lower === 'api' || lower.includes('routes')) return SRC_API;
  return text;
}

function summarizeGmapsSources(marks) {
  const unique = [];
  (marks || []).forEach(function (mark) {
    const value = displayGmapsSource(mark);
    if (value && unique.indexOf(value) === -1) unique.push(value);
  });
  return unique.join(' + ');
}

const COLOR_SYNTHETIC = '#FDE68A'; // amber — API / emulator
const COLOR_REAL = '#FFFFFF';

function isSyntheticGmapsLabel(label) {
  return String(label || '').toLowerCase().indexOf('api') !== -1;
}

function paintGmapsRow(sh, row, label) {
  const fill = isSyntheticGmapsLabel(label) ? COLOR_SYNTHETIC : COLOR_REAL;
  sh.getRange(row, COL_ROUTE_1, 1, ROUTES.length).setBackground(fill);
  sh.getRange(row, COL_GMAPS_SOURCE).setBackground(fill);
}

function writeGmapsSource(sh, row, label) {
  if (String(sh.getRange(1, COL_GMAPS_SOURCE).getDisplayValue()).trim() !== 'Source') {
    sh.getRange(1, COL_GMAPS_SOURCE).setValue('Source').setFontWeight('bold');
  }
  sh.getRange(row, COL_GMAPS_SOURCE).setValue(label || '');
  paintGmapsRow(sh, row, label);
}

function collapseGmapsSourceColumns() {
  const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(SHEET_GMAPS);
  if (!sh) return 'GMaps tab missing';
  const lastCol = sh.getLastColumn();
  const headerL = String(sh.getRange(1, COL_GMAPS_SOURCE).getDisplayValue()).trim();
  if (headerL === 'Source' && lastCol <= COL_GMAPS_SOURCE) return 'already collapsed';

  const lastRow = sh.getLastRow();
  const width = Math.max(1, lastCol - COL_GMAPS_SOURCE + 1);
  if (lastRow >= 2) {
    const block = sh.getRange(2, COL_GMAPS_SOURCE, lastRow - 1, width).getDisplayValues();
    const summaries = block.map(function (row) { return [summarizeGmapsSources(row)]; });
    sh.getRange(2, COL_GMAPS_SOURCE, lastRow - 1, width).clearContent();
    sh.getRange(2, COL_GMAPS_SOURCE, summaries.length, 1).setValues(summaries);
    for (var i = 0; i < summaries.length; i++) {
      paintGmapsRow(sh, i + 2, summaries[i][0]);
    }
  }
  if (width > 1) {
    sh.getRange(1, COL_GMAPS_SOURCE, 1, width).clearContent();
  }
  sh.getRange(1, COL_GMAPS_SOURCE).setValue('Source').setFontWeight('bold');
  return 'collapsed ' + Math.max(0, lastRow - 1) + ' rows';
}

// ─── Watchdog ──────────────────────────────────────────────────────────────

/**
 * Emails if the live sources have gone quiet. TomTom is the primary feed, so
 * a stale TomTom tab always alerts. Mapbox is backup-only: a quiet Mapbox tab
 * is normal, and it only alerts when it was needed as a fallback and also
 * failed, or when TomTom and Mapbox are both stale. Google / GMaps Scraped
 * and Checkpoint.sg are not watched (Google was retired; Checkpoint.sg has
 * been dead since 7 Nov 2026).
 *
 * Throttled via a Script Property so a long outage sends one mail a day.
 * Pass { dryRun: true } or set watchdog.dryRun to inspect without sending.
 */
function lastPopulatedStamp(sh) {
  if (!sh) return { error: 'tab missing' };
  const last = sh.getLastRow();
  if (last < 2) return { error: 'no data rows at all' };

  const scan = Math.min(48, last - 1);
  const vals = sh.getRange(last - scan + 1, COL_TIMESTAMP, scan, 1 + ROUTES.length).getValues();
  for (var i = vals.length - 1; i >= 0; i--) {
    const hasData = vals[i].slice(1).some(function (v) {
      return v !== '' && v !== null && v !== 'ERR';
    });
    if (!hasData) continue;
    const newest = String(vals[i][0]);
    const m = newest.match(/(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/);
    if (!m) return { error: 'unparseable timestamp "' + newest + '"' };
    const ts = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    return { stamp: newest, ageHours: (Date.now() - ts.getTime()) / 3600000 };
  }
  return { error: 'no populated row in the last ' + scan + ' rows' };
}

function describeStampProblem(name, tab, info) {
  if (info.error === 'tab missing') return name + ': tab "' + tab + '" is missing';
  return name + ': ' + info.error;
}

/** Slots in the last `hours` hours where TomTom was missing a route and Mapbox did not fill it. */
function mapboxFallbackFailedSlots(ss, hours) {
  const tt = ss.getSheetByName(SHEET_TOMTOM);
  const mb = ss.getSheetByName(SHEET_MAPBOX);
  if (!tt || !mb) return [];
  const last = tt.getLastRow();
  if (last < 2) return [];
  const scan = Math.min(48, last - 1);
  const vals = tt.getRange(last - scan + 1, COL_TIMESTAMP, scan, 1 + ROUTES.length).getValues();
  const cutoff = Date.now() - hours * 3600000;
  const failed = [];
  for (var i = 0; i < vals.length; i++) {
    const stamp = String(vals[i][0] || '');
    const m = stamp.match(/(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2})/);
    if (!m) continue;
    const ts = new Date(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
    if (ts.getTime() < cutoff) continue;
    const missing = [];
    for (var c = 1; c <= ROUTES.length; c++) {
      const v = vals[i][c];
      if (v === '' || v === null || v === 'ERR') missing.push(c);
    }
    if (!missing.length) continue;
    const mbRow = findDisplayRow(mb, stamp);
    if (!mbRow) { failed.push(stamp); continue; }
    const mbVals = mb.getRange(mbRow, COL_ROUTE_1, 1, ROUTES.length).getValues()[0];
    const stillMissing = missing.some(function (c) {
      const v = mbVals[c - 1];
      return v === '' || v === null || v === 'ERR';
    });
    if (stillMissing) failed.push(stamp);
  }
  return failed;
}

function watchdog(opts) {
  const dry = !!(opts && opts.dryRun) || !!watchdog.dryRun;
  const ss  = SpreadsheetApp.openById(SHEET_ID);
  const now = Date.now();
  const problems = [];

  const tomtom = lastPopulatedStamp(ss.getSheetByName(SHEET_TOMTOM));
  var tomtomStale = false;
  if (tomtom.error) {
    problems.push(describeStampProblem('TomTom', SHEET_TOMTOM, tomtom));
    tomtomStale = true;
  } else if (tomtom.ageHours > STALE_HOURS) {
    problems.push('TomTom: last data ' + tomtom.stamp + ' (' + tomtom.ageHours.toFixed(1) + 'h ago)');
    tomtomStale = true;
  }

  const mapbox = lastPopulatedStamp(ss.getSheetByName(SHEET_MAPBOX));
  if (tomtomStale) {
    if (mapbox.error) {
      problems.push(describeStampProblem('Mapbox (backup)', SHEET_MAPBOX, mapbox));
    } else if (mapbox.ageHours > STALE_HOURS) {
      problems.push('Mapbox (backup): last data ' + mapbox.stamp + ' (' + mapbox.ageHours.toFixed(1) + 'h ago)');
    }
  } else {
    const failed = mapboxFallbackFailedSlots(ss, STALE_HOURS);
    if (failed.length) {
      problems.push('Mapbox: needed as fallback but failed for ' + failed.length
        + ' slot(s), last ' + failed[failed.length - 1]);
    }
  }

  if (!problems.length) return 'all sources fresh';

  if (dry) return 'DRY stale: ' + problems.join('; ');

  const props = PropertiesService.getScriptProperties();
  const lastAlert = Number(props.getProperty('LAST_ALERT_MS') || 0);
  if (now - lastAlert < ALERT_COOLDOWN_HOURS * 3600000) {
    return 'stale but within cooldown: ' + problems.join('; ');
  }

  try {
    MailApp.sendEmail(ALERT_EMAIL,
      'Woodlands logger: ' + problems.length + ' source(s) stale',
      'The Woodlands checkpoint logger has sources that have stopped writing.\n\n'
      + problems.map(function (p) { return '  • ' + p; }).join('\n')
      + '\n\nThreshold: ' + STALE_HOURS + ' hours.\n'
      + 'Sheet: https://docs.google.com/spreadsheets/d/' + SHEET_ID + '/edit\n\n'
      + 'TomTom is the primary source. Mapbox is only a backup, so a quiet Mapbox\n'
      + 'tab is expected when TomTom is covering every route. A Mapbox alert means\n'
      + 'the backup was needed and also failed, or both providers are stale.\n');
    props.setProperty('LAST_ALERT_MS', String(now));
    return 'ALERTED: ' + problems.join('; ');
  } catch (e) {
    return 'alert failed: ' + e + ' | ' + problems.join('; ');
  }
}

/** Run by hand to see watchdog status without sending mail. */
function testWatchdog() {
  const result = watchdog({ dryRun: true });
  Logger.log(result);
  return result;
}

// ─── Mapbox routing ────────────────────────────────────────────────────────

/**
 * Mapbox is the backup. It is only called for routes where TomTom has no usable
 * minutes for this slot. One driving-traffic call per such route, no baseline.
 * Cells for routes TomTom covered stay empty on the Mapbox tab.
 */
function logMapboxFallback(slotStr) {
  const token = PropertiesService.getScriptProperties().getProperty('MAPBOX_TOKEN');
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const tt = readProviderSlot(ss, SHEET_TOMTOM, slotStr);
  const mb = readProviderSlot(ss, SHEET_MAPBOX, slotStr) || [];
  const need = [];
  for (var i = 0; i < ROUTES.length; i++) {
    const t = tt ? tt[i] : null;
    const have = typeof t === 'number' && isFinite(t) && t > 0;
    const got = typeof mb[i] === 'number' && isFinite(mb[i]) && mb[i] > 0;
    if (!have && !got) need.push(i);
  }
  if (!need.length) return 'not needed (TomTom covered all routes)';
  if (!token) return 'needed for ' + need.length + ' route(s) but MAPBOX_TOKEN not set';
  const sh = ss.getSheetByName(SHEET_MAPBOX);
  if (!sh) return 'Mapbox tab missing';
  const row = findOrCreateRow(sh, slotStr);
  var ok = 0;
  need.forEach(function (i) {
    const v = fetchMapboxRoute(ROUTES[i], token, 'driving-traffic');
    sh.getRange(row, COL_ROUTE_1 + i).setValue(v);
    if (v !== 'ERR') ok++;
  });
  return 'fallback ' + ok + '/' + need.length + ' route(s) → row ' + row;
}

/**
 * Writes one provider's live + baseline values to its tab.
 *
 * Returns a status string rather than throwing on a missing tab. This matters:
 * logHour() calls the providers before the cameras, so an exception here would
 * silently kill the camera archive for that hour. A missing tab is a setup
 * omission, not a reason to lose data.
 */
function writeProviderRow(tabName, slotStr, live, baseline, ok) {
  const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(tabName);
  if (!sh) {
    Logger.log('Tab "' + tabName + '" not found — run setupSheets(). Skipping.');
    return 'tab missing';
  }
  const row = findOrCreateRow(sh, slotStr);
  sh.getRange(row, COL_ROUTE_1,    1, live.length).setValues([live]);
  sh.getRange(row, COL_FREEFLOW_1, 1, baseline.length).setValues([baseline]);
  return ok + '/' + ROUTES.length + ' routes → row ' + row;
}

/**
 * One Mapbox Directions call. Returns minutes as an integer, or 'ERR'.
 *
 * profile: 'driving-traffic' for live conditions, 'driving' for the baseline.
 *
 * WATCH THE COORDINATE ORDER. Mapbox takes lon,lat — the reverse of TomTom and
 * of how ROUTES stores them. Getting this backwards does not error; it silently
 * routes somewhere in the Indian Ocean and returns a plausible-looking number.
 */
function fetchMapboxRoute(route, token, profile) {
  if (!reserveProviderCall('mapbox')) {
    Logger.log('Mapbox ' + route.name + ': daily/monthly cap reached');
    return 'ERR';
  }
  const url = 'https://api.mapbox.com/directions/v5/mapbox/' + profile + '/'
            + toLonLat(route.from) + ';' + toLonLat(route.to)
            + '?access_token=' + encodeURIComponent(token)
            + '&overview=false&alternatives=false&geometries=geojson';

  try {
    const resp = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    if (resp.getResponseCode() !== 200) {
      Logger.log('Mapbox ' + profile + ' ' + route.name + ': HTTP '
                 + resp.getResponseCode() + ' — ' + resp.getContentText().slice(0, 200));
      return 'ERR';
    }
    const body = JSON.parse(resp.getContentText());
    if (!body.routes || !body.routes.length) {
      Logger.log('Mapbox ' + profile + ' ' + route.name + ': no route returned');
      return 'ERR';
    }
    return Math.round(body.routes[0].duration / 60);
  } catch (e) {
    Logger.log('Mapbox ' + profile + ' ' + route.name + ' failed: ' + e);
    return 'ERR';
  }
}

/** "1.439328,103.768422" (lat,lng) → "103.768422,1.439328" (lon,lat). */
function toLonLat(latLng) {
  const p = latLng.split(',');
  return p[1].trim() + ',' + p[0].trim();
}

// ─── Provider call caps (script properties) ───────────────────────────────
// TomTom free tier is about 2,500 requests a day; Mapbox is 100,000 a month.
// These hard caps sit well under both. Normal use is ~816 TomTom a day (7 routes
// x 96 slots + 3 jam probes x 48) and a few Mapbox calls, only when TomTom fails.
const TOMTOM_DAILY_CAP = 1800;
const MAPBOX_DAILY_CAP = 1500;
const MAPBOX_MONTHLY_CAP = 70000;

function reserveProviderCall(provider) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(10000)) return false;
  try {
    const props = PropertiesService.getScriptProperties();
    const day = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd');
    const dayKey = 'CALLS_' + provider + '_DAY';
    const dayN = 'CALLS_' + provider + '_DAY_N';
    if (props.getProperty(dayKey) !== day) {
      props.setProperty(dayKey, day);
      props.setProperty(dayN, '0');
    }
    const used = Number(props.getProperty(dayN) || '0');
    const cap = provider === 'tomtom' ? TOMTOM_DAILY_CAP : MAPBOX_DAILY_CAP;
    if (used >= cap) return false;
    if (provider === 'mapbox') {
      const month = day.slice(0, 7);
      if (props.getProperty('CALLS_mapbox_MONTH') !== month) {
        props.setProperty('CALLS_mapbox_MONTH', month);
        props.setProperty('CALLS_mapbox_MONTH_N', '0');
      }
      const m = Number(props.getProperty('CALLS_mapbox_MONTH_N') || '0');
      if (m >= MAPBOX_MONTHLY_CAP) return false;
      props.setProperty('CALLS_mapbox_MONTH_N', String(m + 1));
    }
    props.setProperty(dayN, String(used + 1));
    return true;
  } finally {
    lock.releaseLock();
  }
}

function providerUsage() {
  const props = PropertiesService.getScriptProperties();
  return {
    tomtom: { day: props.getProperty('CALLS_tomtom_DAY') || '', used: Number(props.getProperty('CALLS_tomtom_DAY_N') || 0), dailyCap: TOMTOM_DAILY_CAP },
    mapbox: {
      day: props.getProperty('CALLS_mapbox_DAY') || '', used: Number(props.getProperty('CALLS_mapbox_DAY_N') || 0), dailyCap: MAPBOX_DAILY_CAP,
      month: props.getProperty('CALLS_mapbox_MONTH') || '', monthUsed: Number(props.getProperty('CALLS_mapbox_MONTH_N') || 0), monthlyCap: MAPBOX_MONTHLY_CAP,
    },
  };
}

function slotHour(slotStr) {
  return Number(String(slotStr || '').slice(11, 13));
}

function slotMinute(slotStr) {
  return Number(String(slotStr || '').slice(-2));
}

// ─── Google-equivalent mapping ─────────────────────────────────────────────
// Fitted against the Google logger data (30 Jul – 17 Nov 2026): google = a*x + b
// per route, per SGT hour band (00-06, 06-11, 11-16, 16-21, 21-24).
// Source: /workspace/crossborder-mapping/fit_mapping.py. Order matches ROUTES.
const ROAD_MAPPING = {"tomtom":[[[0.8951,2.29],[1.2814,-0.216],[1.2256,1.524],[1.5837,-0.737],[1.1434,2.735]],[[0.8912,2.4],[1.2711,0.184],[1.2002,2.498],[1.6513,-1.747],[1.1484,2.932]],[[0.856,2.657],[1.4162,-1.742],[1.1209,5.407],[1.0422,7.934],[0.8426,8.431]],[[1.0888,3.693],[0.9278,9.734],[1.0444,9.003],[0.9836,12.464],[1.0804,7.109]],[[1.0512,3.84],[0.9462,9.316],[1.0419,8.637],[0.9603,12.699],[1.0537,7.379]],[[1.0561,3.104],[0.9938,8.135],[1.0483,7.885],[0.9942,10.598],[0.9828,7.815]],[[1.0558,4.449],[0.9298,9.998],[1.0408,9.179],[0.9378,13.66],[0.9915,9.107]]],"mapbox":[[[1.3128,2.178],[1.4092,1.628],[1.3991,5.258],[1.5149,6.755],[1.2502,6.133]],[[1.2564,2.721],[1.3923,2.188],[1.3794,5.795],[1.4971,7.093],[1.2186,6.65]],[[1.2414,2.795],[1.7026,-1.653],[1.4908,4.848],[1.3722,8.348],[1.0876,7.805]],[[2.0817,-1.182],[1.6345,4.504],[1.8114,3.481],[1.6556,7.047],[1.9988,0.886]],[[2.0071,-2.28],[1.6935,2.677],[1.8342,1.408],[1.6425,5.005],[1.8671,0.104]],[[1.9967,-0.843],[1.7843,2.637],[1.8529,2.626],[1.6376,6.645],[1.8241,2.613]],[[1.9927,0.787],[1.6099,5.692],[1.6923,6.187],[1.5216,10.311],[1.7869,5.128]]]};

function mapBand(hour) {
  return hour < 6 ? 0 : hour < 11 ? 1 : hour < 16 ? 2 : hour < 21 ? 3 : 4;
}

function mapProviderMinute(provider, index, x, hour) {
  const fit = ROAD_MAPPING[provider][index][mapBand(hour)];
  return Math.max(1, Math.min(180, Math.round(fit[0] * x + fit[1])));
}

function jamSrcLabel(prevSrc) {
  const v = String(prevSrc || '').toLowerCase();
  if (v.indexOf('tomtom') !== -1 && v.indexOf('mapbox') !== -1) return 'TomTom+Mapbox';
  if (v.indexOf('tomtom') !== -1) return 'TomTom';
  if (v.indexOf('mapbox') !== -1) return 'Mapbox';
  return 'API';
}

// ─── Jam probe: TomTom (traffic sections) with Mapbox (congestion) backup ──

function routeIndexForProbe(probe) {
  for (var i = 0; i < ROUTES.length; i++) {
    if (ROUTES[i].from === probe.from && ROUTES[i].to === probe.to) return i;
  }
  return 0;
}

/** Returns { live, stat, points, speeds, source } in Google-equivalent minutes, or null. */
function fetchJamProbe(probe, hour) {
  const idx = routeIndexForProbe(probe);
  const props = PropertiesService.getScriptProperties();
  const ttKey = props.getProperty('TOMTOM_API_KEY');
  if (ttKey && reserveProviderCall('tomtom')) {
    const r = fetchTomTomJam(probe, ttKey, idx, hour);
    if (r) return r;
  }
  const mbToken = props.getProperty('MAPBOX_TOKEN');
  if (mbToken && reserveProviderCall('mapbox')) {
    const r = fetchMapboxJam(probe, mbToken, idx, hour);
    if (r) return r;
  }
  return null;
}

function fetchTomTomJam(probe, key, idx, hour) {
  const url = 'https://api.tomtom.com/routing/1/calculateRoute/'
            + encodeURIComponent(probe.from) + ':' + encodeURIComponent(probe.to) + '/json'
            + '?key=' + encodeURIComponent(key)
            + '&traffic=true&routeType=fastest&travelMode=car&computeTravelTimeFor=all'
            + '&sectionType=traffic&routeRepresentation=polyline';
  try {
    const resp = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    if (resp.getResponseCode() !== 200) {
      Logger.log('TomTom jam ' + probe.key + ': HTTP ' + resp.getResponseCode() + ' — ' + resp.getContentText().slice(0, 200));
      return null;
    }
    const route = JSON.parse(resp.getContentText()).routes[0];
    const points = [];
    (route.legs || []).forEach(function (leg) {
      (leg.points || []).forEach(function (p) { points.push({ lat: p.latitude, lng: p.longitude }); });
    });
    if (points.length < 2) return null;
    const speeds = [];
    for (var i = 0; i < points.length; i++) speeds.push('NORMAL');
    (route.sections || []).forEach(function (sec) {
      if (sec.sectionType !== 'TRAFFIC' || sec.simpleCategory !== 'JAM') return;
      const from = Math.max(0, Number(sec.startPointIndex || 0));
      const to = Math.min(points.length - 1, Number(sec.endPointIndex || from));
      for (var k = from; k <= to; k++) speeds[k] = 'TRAFFIC_JAM';
    });
    const liveRaw = route.summary.travelTimeInSeconds / 60;
    const freeRaw = route.summary.noTrafficTravelTimeInSeconds ? route.summary.noTrafficTravelTimeInSeconds / 60 : liveRaw;
    const live = mapProviderMinute('tomtom', idx, liveRaw, hour);
    const stat = Math.max(1, Math.round(freeRaw * live / Math.max(liveRaw, 0.5)));
    return { live: live, stat: stat, points: points, speeds: speeds, source: 'tomtom' };
  } catch (e) {
    Logger.log('TomTom jam ' + probe.key + ' failed: ' + e);
    return null;
  }
}

function fetchMapboxJam(probe, token, idx, hour) {
  const url = 'https://api.mapbox.com/directions/v5/mapbox/driving-traffic/'
            + toLonLat(probe.from) + ';' + toLonLat(probe.to)
            + '?access_token=' + encodeURIComponent(token)
            + '&overview=full&geometries=geojson&annotations=congestion&alternatives=false';
  try {
    const resp = UrlFetchApp.fetch(url, { muteHttpExceptions: true });
    if (resp.getResponseCode() !== 200) {
      Logger.log('Mapbox jam ' + probe.key + ': HTTP ' + resp.getResponseCode() + ' — ' + resp.getContentText().slice(0, 200));
      return null;
    }
    const route = JSON.parse(resp.getContentText()).routes[0];
    const coords = route.geometry.coordinates;
    if (!coords || coords.length < 2) return null;
    const points = coords.map(function (c) { return { lat: c[1], lng: c[0] }; });
    const cong = (route.legs[0].annotation && route.legs[0].annotation.congestion) || [];
    const speeds = [];
    for (var i = 0; i < points.length; i++) {
      const level = cong[Math.min(i, cong.length - 1)];
      speeds.push(level === 'heavy' || level === 'severe' ? 'TRAFFIC_JAM' : 'NORMAL');
    }
    const live = mapProviderMinute('mapbox', idx, route.duration / 60, hour);
    return { live: live, stat: live, points: points, speeds: speeds, source: 'mapbox' };
  } catch (e) {
    Logger.log('Mapbox jam ' + probe.key + ' failed: ' + e);
    return null;
  }
}

// ─── LTA cameras → Drive ───────────────────────────────────────────────────

function logCameras(slot, slotStr) {
  const fnDate  = Utilities.formatDate(slot, TZ, 'yyyy-MM-dd');
  const fnTime  = Utilities.formatDate(slot, TZ, 'HHmm');
  const fnMonth = Utilities.formatDate(slot, TZ, 'yyyy-MM');

  const folder = getOrCreateFolder(
    getOrCreateFolder(DriveApp.getRootFolder(), ROOT_FOLDER), fnMonth);

  let feed = {};
  try {
    const resp = UrlFetchApp.fetch(FEED_URL, { muteHttpExceptions: true });
    if (resp.getResponseCode() !== 200) throw new Error('HTTP ' + resp.getResponseCode());
    JSON.parse(resp.getContentText()).items[0].cameras.forEach(function (c) {
      feed[c.camera_id] = c;
    });
  } catch (e) {
    Logger.log('Camera feed fetch failed: ' + e);
  }

  const links = CAMS.map(function (cam) {
    const c = feed[cam.id];
    if (!c) return 'ERR';
    try {
      // WDL_2026-07-28_2300_cam2702_checkpoint.jpg
      // The date+time segment is the SLOT KEY, byte-identical to column A, so
      // images join to timings on a plain string match. True capture time goes
      // in the file description — it drifts a few minutes from the slot.
      const name = ['WDL', fnDate, fnTime, 'cam' + cam.id, cam.label].join('_') + '.jpg';

      // Overwrite rather than duplicate: Drive happily allows two files with
      // the same name, which would make the archive ambiguous if a run repeats.
      const dupes = folder.getFilesByName(name);
      while (dupes.hasNext()) dupes.next().setTrashed(true);

      const file = folder.createFile(UrlFetchApp.fetch(c.image).getBlob().setName(name));
      file.setDescription([
        'slot='      + slotStr,
        'camera_ts=' + c.timestamp,
        'camera_id=' + cam.id,
        'location='  + cam.label,
        'lat='       + c.location.latitude,
        'lng='       + c.location.longitude,
        'source='    + c.image
      ].join(' | '));
      return file.getUrl();
    } catch (e) {
      Logger.log('Camera ' + cam.id + ' save failed: ' + e);
      return 'ERR';
    }
  });

  const sh  = SpreadsheetApp.openById(SHEET_ID).getSheetByName(SHEET_CAMS);
  const row = findOrCreateRow(sh, slotStr);
  sh.getRange(row, COL_CAM_1, 1, links.length).setValues([links]);

  return links.filter(function (l) { return l !== 'ERR'; }).length + '/3 → row ' + row;
}

// ─── Checkpoint.sg from the Worker ─────────────────────────────────────────

/**
 * Reads complete Woodlands captures from the Worker and upserts one A:I row
 * per SGT 15-minute slot. Idempotent on the slot. No Mac file involved.
 */
function logCheckpoint() {
  const key = PropertiesService.getScriptProperties().getProperty('MONITOR_API_KEY');
  if (!key) return 'no MONITOR_API_KEY — skipping';

  const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(SHEET_CHECKPOINT);
  if (!sh) return 'tab "' + SHEET_CHECKPOINT + '" missing';

  try {
    var resp = null;
    var lastStatus = '';
    for (var attempt = 1; attempt <= 4; attempt++) {
      resp = UrlFetchApp.fetch(CHECKPOINT_API, {
        headers: {
          'X-Monitor-Key': key,
          'Authorization': 'Bearer ' + key,
        },
        muteHttpExceptions: true,
        followRedirects: true,
      });
      if (resp.getResponseCode() === 200) break;
      lastStatus = 'Worker HTTP ' + resp.getResponseCode() + ' ' + resp.getContentText().slice(0, 160);
      Utilities.sleep(1500 * attempt);
    }
    if (!resp || resp.getResponseCode() !== 200) return lastStatus;
    const captures = JSON.parse(resp.getContentText()).captures || [];
    const complete = completeWoodlandsInWindow(captures);
    if (!complete.length) return 'no fresh complete capture';
    return complete.map(function (capture) {
      const woodlands = capture.readings.woodlands;
      const source = capture.source || 'mi6-macrodroid';
      const capturedAt = new Date(capture.captured_at || capture.capturedAt);
      return appendCheckpointRow(sh, [
        Utilities.formatDate(floorToQuarter(capturedAt), TZ, 'yyyy-MM-dd HH:mm'),
        woodlands.towardsJb[0], woodlands.towardsJb[1], midpoint(woodlands.towardsJb),
        woodlands.towardsSg[0], woodlands.towardsSg[1], midpoint(woodlands.towardsSg),
        source,
        source === 'android-emulator'
          ? 'Worker source: android-emulator'
          : 'OK: complete Mi6 capture from Worker.',
      ]);
    }).join('; ');
  } catch (e) {
    return 'failed: ' + e;
  }
}

function completeWoodlandsInWindow(captures) {
  const now = Date.now();
  const out = [];
  for (var i = 0; i < captures.length; i++) {
    const capture = captures[i];
    const capturedAt = new Date(capture.captured_at || capture.capturedAt);
    if (isNaN(capturedAt.getTime())) continue;
    if (now - capturedAt.getTime() > CHECKPOINT_MAX_AGE_MINUTES * 60000) continue;
    const woodlands = capture.readings && capture.readings.woodlands;
    if (validCheckpointRange(woodlands && woodlands.towardsJb)
        && validCheckpointRange(woodlands && woodlands.towardsSg)) {
      out.push(capture);
    }
  }
  return out;
}

function latestCompleteWoodlands(captures) {
  const complete = completeWoodlandsInWindow(captures);
  return complete.length ? complete[complete.length - 1] : null;
}

function validCheckpointRange(value) {
  return Object.prototype.toString.call(value) === '[object Array]'
    && value.length === 2
    && typeof value[0] === 'number' && value[0] > 0
    && typeof value[1] === 'number' && value[1] >= value[0] && value[1] <= 240;
}

function midpoint(range) {
  return Math.round((Number(range[0]) + Number(range[1])) / 2);
}

function quarterSlot(stamp) {
  const match = String(stamp || '').trim().match(/^(\d{4}-\d{2}-\d{2}) (\d{2}):(\d{2})/);
  if (!match) return String(stamp || '').trim();
  const minute = Math.floor(Number(match[3]) / 15) * 15;
  return match[1] + ' ' + match[2] + ':' + ('0' + minute).slice(-2);
}

function checkpointSourceRank(source) {
  const value = String(source || '').trim();
  if (value === 'mi6-macrodroid') return 2;
  if (value && value !== 'unavailable') return 1;
  return 0;
}

function paintExistingGmapsSources() {
  const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(SHEET_GMAPS);
  if (!sh) return;
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return;
  const labels = sh.getRange(2, COL_GMAPS_SOURCE, lastRow - 1, 1).getDisplayValues();
  for (var i = 0; i < labels.length; i++) paintGmapsRow(sh, i + 2, labels[i][0]);
}

function paintExistingCheckpointSources() {
  const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(SHEET_CHECKPOINT);
  if (!sh) return;
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return;
  const sources = sh.getRange(2, 8, lastRow - 1, 1).getDisplayValues();
  for (var i = 0; i < sources.length; i++) paintCheckpointRow(sh, i + 2, sources[i][0]);
}

function paintCheckpointRow(sh, row, source) {
  const fill = String(source || '').indexOf('emulator') !== -1 ? COLOR_SYNTHETIC : COLOR_REAL;
  sh.getRange(row, 1, 1, 9).setBackground(fill);
}

function appendCheckpointRow(sh, row) {
  if (!row || row.length !== 9) return 'bad row';
  const source = String(row[7] || '').trim();
  const hasNums = String(row[1] || '').trim() !== '' && String(row[4] || '').trim() !== '';
  if (!hasNums || source === 'unavailable') return 'skipped empty';

  row = row.slice();
  row[0] = quarterSlot(row[0]);

  const lastRow = Math.max(1, sh.getLastRow());
  const stamps = sh.getRange(1, COL_TIMESTAMP, lastRow, 1).getDisplayValues();
  for (var i = 0; i < stamps.length; i++) {
    if (quarterSlot(stamps[i][0]) !== row[0]) continue;
    const existing = sh.getRange(i + 1, 1, 1, 9).getDisplayValues()[0];
    if (checkpointSourceRank(source) > checkpointSourceRank(existing[7])) {
      sh.getRange(i + 1, 1, 1, 9).setValues([row]);
      paintCheckpointRow(sh, i + 1, source);
      return 'upgraded:' + row[0];
    }
    return 'exists:' + row[0];
  }
  const dest = lastRow + 1;
  sh.getRange(dest, COL_TIMESTAMP).setNumberFormat('@').setValue(row[0]);
  sh.getRange(dest, 2, 1, 8).setValues([row.slice(1)]);
  paintCheckpointRow(sh, dest, source);
  return 'appended:' + row[0];
}

function checkpointNeedsCleanup(sh) {
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return false;
  const start = Math.max(2, lastRow - 80);
  const rows = sh.getRange(start, 1, lastRow - start + 1, 8).getDisplayValues();
  for (var i = 0; i < rows.length; i++) {
    const stamp = String(rows[i][0] || '').trim();
    const source = String(rows[i][7] || '').trim();
    if (source === 'unavailable') return true;
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(stamp)
        && Number(stamp.slice(-2)) % 15 !== 0) return true;
  }
  return false;
}

/** Drop empty rows, snap stamps to :00/:15/:30/:45, keep one row per slot (Mi6 wins). */
function cleanupCheckpointSheet() {
  const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(SHEET_CHECKPOINT);
  if (!sh) return 'tab "' + SHEET_CHECKPOINT + '" missing';
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return 'empty';

  const values = sh.getRange(2, 1, lastRow - 1, 9).getDisplayValues();
  const best = {};
  for (var i = 0; i < values.length; i++) {
    const row = values[i].slice();
    const source = String(row[7] || '').trim();
    const hasNums = String(row[1] || '').trim() !== '' && String(row[4] || '').trim() !== '';
    if (!hasNums || source === 'unavailable') continue;
    const slot = quarterSlot(row[0]);
    if (!slot) continue;
    row[0] = slot;
    if (!best[slot] || checkpointSourceRank(source) > checkpointSourceRank(best[slot][7])) {
      best[slot] = row;
    }
  }

  const slots = Object.keys(best).sort();
  const cleaned = slots.map(function (slot) { return best[slot]; });
  if (lastRow > 1) sh.getRange(2, 1, lastRow - 1, 9).clearContent();
  if (cleaned.length) {
    sh.getRange(2, 1, cleaned.length, 1).setNumberFormat('@');
    sh.getRange(2, 1, cleaned.length, 9).setValues(cleaned);
    for (var c = 0; c < cleaned.length; c++) {
      paintCheckpointRow(sh, c + 2, cleaned[c][7]);
    }
  }
  return 'kept ' + cleaned.length + ' quarter-hour rows, dropped ' + (values.length - cleaned.length);
}

function testCheckpoint() { Logger.log(logCheckpoint()); }

// ─── Helpers ───────────────────────────────────────────────────────────────

/**
 * Rounds to the nearest hour.
 *
 * Safe because TARGET_MINUTE pins execution to :45–:59, leaving 8+ minutes of
 * margin from the flip point — and semantically right: a reading taken at
 * 22:52 describes conditions at the 23:00 mark, not the 22:00 one. The Chrome
 * scraping task rounds identically and runs at ~:52.
 */
function roundToHour(d) {
  return new Date(Math.round(d.getTime() / 3600000) * 3600000);
}

function floorToQuarter(d) {
  return new Date(Math.floor(d.getTime() / 900000) * 900000);
}

function checkpointSlotFilled(slotStr) {
  const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(SHEET_CHECKPOINT);
  if (!sh) return false;
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return false;
  const rows = sh.getRange(2, 1, lastRow - 1, 8).getDisplayValues();
  for (var i = rows.length - 1; i >= 0; i--) {
    if (quarterSlot(rows[i][0]) !== slotStr) continue;
    if (String(rows[i][7] || '').trim() === 'unavailable') continue;
    return String(rows[i][1] || '').trim() !== '' && String(rows[i][4] || '').trim() !== '';
  }
  return false;
}

function providerSlotFilled(tabName, slotStr) {
  const sh = SpreadsheetApp.openById(SHEET_ID).getSheetByName(tabName);
  if (!sh) return false;
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return false;
  const stamps = sh.getRange(2, COL_TIMESTAMP, lastRow - 1, 1).getDisplayValues();
  for (var i = stamps.length - 1; i >= 0; i--) {
    if (String(stamps[i][0]).trim() !== slotStr) continue;
    const live = sh.getRange(i + 2, COL_ROUTE_1, 1, ROUTES.length).getValues()[0];
    return live.every(function (v) { return v !== '' && v !== null && v !== 'ERR'; });
  }
  return false;
}

/**
 * Returns the row holding this slot on the given sheet, creating it if absent.
 * Idempotent — re-running an hour updates in place rather than duplicating.
 */
function findOrCreateRow(sh, slotStr) {
  const lastRow = sh.getLastRow();
  if (lastRow >= 2) {
    const stamps = sh.getRange(2, COL_TIMESTAMP, lastRow - 1, 1).getDisplayValues();
    for (var i = stamps.length - 1; i >= 0; i--) {      // recent rows first
      if (String(stamps[i][0]).trim() === slotStr) return i + 2;
    }
  }
  const row = lastRow + 1;
  sh.getRange(row, COL_TIMESTAMP)
    .setNumberFormat('@')          // plain text, so the join key never reformats
    .setValue(slotStr);
  return row;
}

function getOrCreateFolder(parent, name) {
  const it = parent.getFoldersByName(name);
  return it.hasNext() ? it.next() : parent.createFolder(name);
}

// ─── Shadow Fit tab ────────────────────────────────────────────────────────
// Same walk as lib/shadow-fit.js and the Telegram pink line. Sequential EMA
// cannot be an ARRAYFORMULA, so this tab is rewritten as values.

function createShadowBiasState() {
  return { learnedBias: 0, lastCheckpointMs: null };
}

function shadowEffectiveBias(state, atMs, config) {
  if (state.lastCheckpointMs == null) return 0;
  const hoursSinceCheckpoint = (atMs - state.lastCheckpointMs) / 3600000;
  const decay = hoursSinceCheckpoint <= config.biasHoldHours
    ? 1
    : Math.pow(0.5, (hoursSinceCheckpoint - config.biasHoldHours) / config.biasHalfLifeHours);
  return state.learnedBias * decay;
}

function shadowMinutesForSource(gmapsMinutes, direction, effectiveBias, config) {
  const settings = config.directions[direction];
  const value = settings.intercept
    + settings.slope * gmapsMinutes
    + effectiveBias
    + config.displayOffsetMinutes;
  const floor = Math.max(config.minimumMinutes, gmapsMinutes);
  return Math.round(Math.max(floor, Math.min(config.maximumMinutes, value)));
}

function learnShadowBias(state, gmapsMean, checkpointMid, direction, atMs, effectiveBias, config) {
  if (!isFinite(checkpointMid) || !isFinite(gmapsMean) || gmapsMean <= 0) return state;
  const settings = config.directions[direction];
  const base = settings.intercept + settings.slope * gmapsMean;
  return {
    learnedBias: settings.alpha * (checkpointMid - base) + (1 - settings.alpha) * effectiveBias,
    lastCheckpointMs: atMs,
  };
}

function sgtStampToMs(stamp) {
  const match = String(stamp || '').match(/^(\d{4})-(\d{2})-(\d{2})\s+(\d{1,2}):(\d{2})/);
  if (!match) return null;
  const hour = ('0' + match[4]).slice(-2);
  const parsed = Utilities.parseDate(
    match[1] + '-' + match[2] + '-' + match[3] + ' ' + hour + ':' + match[5] + ':00',
    TZ,
    'yyyy-MM-dd HH:mm:ss'
  );
  return parsed ? parsed.getTime() : null;
}

function shadowMeanPositive(values) {
  const finite = values.filter(function (value) { return typeof value === 'number' && isFinite(value) && value > 0; });
  if (!finite.length) return NaN;
  return finite.reduce(function (sum, value) { return sum + value; }, 0) / finite.length;
}

function parseGmapsMinutes(value) {
  if (value === '' || value === 'ERR' || value == null) return null;
  const number = Number(value);
  return isFinite(number) && number > 0 ? number : null;
}

function ensureShadowFitTab(ss) {
  let sh = ss.getSheetByName(SHEET_SHADOW);
  if (!sh) {
    const legacy = ss.getSheetByName(SHEET_SHADOW_LEGACY) || ss.getSheetByName(SHEET_SHADOW_LEGACY_2);
    if (legacy) {
      legacy.setName(SHEET_SHADOW);
      sh = legacy;
      Logger.log('Renamed to "' + SHEET_SHADOW + '"');
    }
  }
  if (!sh) {
    sh = ss.insertSheet(SHEET_SHADOW);
    Logger.log('Created tab "' + SHEET_SHADOW + '"');
  }
  const headers = ['Timestamp (SGT)']
    .concat(ROUTES.map(function (route) { return route.name; }))
    .concat([
      'SG-JB A jam km', 'SG-JB A jam-start min', 'SG-JB C jam km', 'SG-JB C jam-start min',
      'JB-SG jam km', 'JB-SG jam-start min',
      'SG-JB A jam start', 'SG-JB C jam start', 'JB-SG jam start',
      'JB-SG A jam km', 'JB-SG A jam start', 'JB-SG C jam km', 'JB-SG C jam start', 'JB-SG D jam km', 'JB-SG D jam start',
      'SG-JB B jam km', 'SG-JB B jam-start min', 'SG-JB B jam start',
      'Jam src',
    ]);
  sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
  sh.setFrozenRows(1);
  sh.getRange(1, 1).setNote(
    'A–H are formulas: Road Minutes × Parameters intercept/slope, never below the road minute or minimum_minutes. '
    + 'Jam km is the plaza-road queue to 1.443307, 103.767903 (0 if none).'
  );
  return sh;
}

function paramCell(key) {
  return 'INDEX(Parameters!$B:$B,MATCH("' + key + '",Parameters!$A:$A,0))';
}

function crossborderTimeFormula(sourceCol, interceptKey, slopeKey, sourceSheet) {
  const src = "'" + sourceSheet + "'!" + sourceCol + '2:' + sourceCol;
  const g = 'N(' + src + ')';
  const raw = paramCell(interceptKey) + '+' + paramCell(slopeKey) + '*' + g;
  const mn = paramCell('minimum_minutes');
  const mx = paramCell('maximum_minutes');
  return '=ARRAYFORMULA(IF(' + src + '="","",IFERROR(ROUND(IF(IF(' + raw + '<' + g + ',' + g + ',' + raw + ')<' + mn + ',' + mn
    + ',IF(IF(' + raw + '<' + g + ',' + g + ',' + raw + ')>' + mx + ',' + mx + ',IF(' + raw + '<' + g + ',' + g + ',' + raw + ')))),)))';
}

function installCrossborderTimeFormulas(shadow, sourceSheet, sourceLast) {
  const a2 = String(shadow.getRange(2, 1).getFormula() || '');
  const b2 = String(shadow.getRange(2, 2).getFormula() || '');
  const hasFormula = b2.indexOf('ARRAYFORMULA') !== -1 && b2.indexOf('Parameters') !== -1;
  if (hasFormula && a2.indexOf("'" + sourceSheet + "'") !== -1) return 'formulas present';
  const last = Math.max(2, shadow.getLastRow(), sourceLast || 2);
  shadow.getRange(2, 1, last - 1, 8).clearContent();
  shadow.getRange(2, 1).setFormula(
    '=ARRAYFORMULA(IF(\'' + sourceSheet + '\'!A2:A="","",\'' + sourceSheet + '\'!A2:A))'
  );
  ['B', 'C', 'D'].forEach(function (col) {
    shadow.getRange(col + '2').setFormula(crossborderTimeFormula(col, 'sg_jb_intercept_min', 'sg_jb_slope', sourceSheet));
  });
  ['E', 'F', 'G', 'H'].forEach(function (col) {
    shadow.getRange(col + '2').setFormula(crossborderTimeFormula(col, 'jb_sg_intercept_min', 'jb_sg_slope', sourceSheet));
  });
  shadow.getRange(2, 2).setNote('ARRAYFORMULA lives in row 2. Click B2 and look at the formula bar — rows below are that formula spilling, so they look like values.');
  return 'installed time formulas on ' + sourceSheet;
}

function findDisplayRow(sh, slotStr) {
  const lastRow = sh.getLastRow();
  if (lastRow < 2) return 0;
  const stamps = sh.getRange(2, COL_TIMESTAMP, lastRow - 1, 1).getDisplayValues();
  for (var i = stamps.length - 1; i >= 0; i--) {
    if (String(stamps[i][0]).trim() === slotStr) return i + 2;
  }
  return 0;
}

// Crossborder timestamps are a spill of Road Minutes. The road row is the same
// index, so a jam write can land before that spill has recalculated.
function crossborderRowForSlot(slotStr) {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const shadow = ss.getSheetByName(SHEET_SHADOW);
  const fromShadow = shadow ? findDisplayRow(shadow, slotStr) : 0;
  if (fromShadow) return fromShadow;
  if (PropertiesService.getScriptProperties().getProperty('ROAD_SPINE') !== 'road') return 0;
  const road = ss.getSheetByName(SHEET_ROAD);
  return road ? findDisplayRow(road, slotStr) : 0;
}

/** Jam values only. A–H stay as Road Minutes × Parameters formulas once the spine is on. */
function rebuildShadowFit(duringRebuild) {
  if (!duringRebuild && roadRebuildBusy()) return 'paused for road rebuild';
  const ss = SpreadsheetApp.openById(SHEET_ID);
  var spine = null;
  if (duringRebuild) {
    spine = ss.getSheetByName(SHEET_ROAD);
    if (!spine || spine.getLastRow() < 500) return 'road rebuild did not land';
  } else {
    spine = durationSpineSheet(ss);
  }
  if (!spine) return 'duration tab missing';
  if (!ss.getSheetByName(SHEET_PARAMETERS)) writeParametersSheet();
  const shadow = ensureShadowFitTab(ss);

  const gLast = spine.getLastRow();
  if (gLast < 2) return 'no duration rows';
  // Read jam while column A still has the previous timestamps. Installing the
  // new formula clears A–H, and a later read would lose the jam map.
  const jamByStamp = readJamByStamp(shadow);
  const jamSrcByStamp = readJamSrcByStamp(shadow);
  const formulas = installCrossborderTimeFormulas(shadow, spine.getName(), gLast);
  const gValues = spine.getRange(2, COL_TIMESTAMP, gLast - 1, 8).getDisplayValues();
  const minutesByStamp = {};
  gValues.forEach(function (row) {
    minutesByStamp[row[0]] = row.slice(1, 8).map(parseGmapsMinutes);
  });

  const jamOut = [];
  for (var i = 0; i < gValues.length; i++) {
    const stamp = gValues[i][0];
    const minutes = minutesByStamp[stamp] || [];
    var jam = (jamByStamp[stamp] || []).slice();
    while (jam.length < JAM_COL_COUNT) jam.push('');
    if (jam.length > JAM_COL_COUNT) jam.length = JAM_COL_COUNT;
    const prevSrc = String(jamSrcByStamp[stamp] || '').toLowerCase();
    jam = carryJamGuess(jam, stamp, minutes, jamByStamp, minutesByStamp);
    var jamSrc = '';
    if (jamHasMeasured(jam)) {
      jamSrc = !isJamProbeSlot(stamp) || prevSrc === 'guess' ? 'guess' : jamSrcLabel(prevSrc);
      // Keep this guess visible to later quarters in the same pass. Without
      // it, a rebuild only carries two hours past the last saved jam.
      jamByStamp[stamp] = jam;
    }
    jamOut.push(jam.concat([jamSrc]));
  }

  SpreadsheetApp.flush();
  shadow.getRange(2, COL_JAM_SGJB_KM, jamOut.length, JAM_COL_COUNT + 1).setValues(jamOut);
  const leftover = shadow.getLastRow() - (jamOut.length + 1);
  if (leftover > 0) {
    shadow.getRange(jamOut.length + 2, COL_JAM_SGJB_KM, leftover, JAM_COL_COUNT + 1).clearContent();
  }
  paintJamFonts(shadow, jamOut.length + 1);
  return formulas + '; jam ' + jamOut.length + ' rows from ' + spine.getName();
}

function recenterFittedOnJam(fitted, indexes, jamMin, bias, direction) {
  if (!(isFinite(jamMin) && jamMin > 0)) return;
  const jamFitted = shadowMinutesForSource(jamMin, direction, bias, SHADOW_CALIBRATION);
  const present = [];
  indexes.forEach(function (idx) {
    const value = Number(fitted[idx]);
    if (isFinite(value) && value > 0) present.push(value);
  });
  if (!present.length) {
    indexes.forEach(function (idx) { fitted[idx] = jamFitted; });
    return;
  }
  const mean = present.reduce(function (sum, value) { return sum + value; }, 0) / present.length;
  indexes.forEach(function (idx) {
    const value = Number(fitted[idx]);
    if (!isFinite(value) || value <= 0) {
      fitted[idx] = jamFitted;
      return;
    }
    fitted[idx] = Math.max(
      SHADOW_CALIBRATION.minimumMinutes,
      Math.round(jamFitted + (value - mean)),
    );
  });
}

function readJamByStamp(shadow) {
  const map = {};
  const last = shadow.getLastRow();
  if (last < 2) return map;
  const block = shadow.getRange(2, COL_TIMESTAMP, last - 1, 8 + JAM_COL_COUNT).getDisplayValues();
  block.forEach(function (row) {
    if (!row[0]) return;
    map[row[0]] = row.slice(8, 8 + JAM_COL_COUNT);
  });
  return map;
}

function readJamSrcByStamp(shadow) {
  const map = {};
  const last = shadow.getLastRow();
  if (last < 2 || shadow.getLastColumn() < COL_JAM_SOURCE) return map;
  const stamps = shadow.getRange(2, COL_TIMESTAMP, last - 1, 1).getDisplayValues();
  const src = shadow.getRange(2, COL_JAM_SOURCE, last - 1, 1).getDisplayValues();
  for (var i = 0; i < stamps.length; i++) {
    if (stamps[i][0]) map[String(stamps[i][0]).trim()] = String(src[i][0] || '').trim();
  }
  return map;
}

function paintJamFonts(sh, lastRow) {
  if (lastRow < 2) return;
  const n = lastRow - 1;
  const src = sh.getRange(2, COL_JAM_SOURCE, n, 1).getDisplayValues();
  const apiA1 = [];
  const guessA1 = [];
  for (var i = 0; i < src.length; i++) {
    const row = i + 2;
    const value = String(src[i][0] || '').toLowerCase();
    const range = 'I' + row + ':AA' + row;
    if (value === 'api' || value.indexOf('tomtom') === 0 || value.indexOf('mapbox') === 0) apiA1.push(range);
    else if (value === 'guess') guessA1.push(range);
  }
  function colorRanges(a1, color) {
    for (var i = 0; i < a1.length; i += 80) {
      sh.getRangeList(a1.slice(i, i + 80)).setFontColor(color);
    }
  }
  colorRanges(apiA1, COLOR_JAM_API);
  colorRanges(guessA1, COLOR_JAM_GUESS);
}

function haversineKm(a, b) {
  const toRad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * toRad;
  const dLng = (b.lng - a.lng) * toRad;
  const s = Math.sin(dLat / 2) * Math.sin(dLat / 2)
    + Math.cos(a.lat * toRad) * Math.cos(b.lat * toRad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return 2 * 6371 * Math.asin(Math.min(1, Math.sqrt(s)));
}

function decodePolyline(encoded) {
  const coords = [];
  var index = 0;
  var lat = 0;
  var lng = 0;
  while (index < encoded.length) {
    for (var part = 0; part < 2; part++) {
      var shift = 0;
      var result = 0;
      var byte;
      do {
        byte = encoded.charCodeAt(index++) - 63;
        result |= (byte & 31) << shift;
        shift += 5;
      } while (byte >= 32);
      const delta = (result & 1) ? ~(result >> 1) : (result >> 1);
      if (part === 0) lat += delta;
      else lng += delta;
    }
    coords.push({ lat: lat / 1e5, lng: lng / 1e5 });
  }
  return coords;
}

function alongKm(points, fromIdx, toIdx) {
  if (fromIdx >= toIdx || fromIdx < 0 || toIdx >= points.length) return 0;
  var sum = 0;
  for (var i = fromIdx; i < toIdx; i++) sum += haversineKm(points[i], points[i + 1]);
  return sum;
}

function nearestIndex(points, ref) {
  var best = 0;
  var bestD = 1e9;
  for (var i = 0; i < points.length; i++) {
    const d = haversineKm(points[i], ref);
    if (d < bestD) {
      bestD = d;
      best = i;
    }
  }
  return best;
}

function isJamSpeed(speed) {
  return speed === 'SLOW' || speed === 'TRAFFIC_JAM';
}

function speedsAlong(points, intervals) {
  const speeds = [];
  for (var i = 0; i < points.length; i++) speeds.push('NORMAL');
  for (var n = 0; n < intervals.length; n++) {
    const interval = intervals[n];
    const start = Number(interval.startPolylinePointIndex || 0);
    const end = interval.endPolylinePointIndex == null
      ? start + 1
      : Number(interval.endPolylinePointIndex);
    const speed = String(interval.speed || 'NORMAL');
    const from = Math.max(0, start);
    const to = Math.min(points.length, Math.max(start + 1, end));
    for (var i = from; i < to; i++) speeds[i] = speed;
  }
  return speeds;
}

function analyzeJamCore(live, stat, points, speeds, probe) {
  probe = probe || {};
  if (!points || points.length < 2) return null;
  const ref = probe.jamRef || JAM_REF_SG;
  const cpIdx = nearestIndex(points, ref);
  const maxLngDelta = probe.maxLngDelta;
  const totalKm = alongKm(points, 0, points.length - 1);
  const noJam = function () {
    const remainKm = alongKm(points, cpIdx, points.length - 1);
    const remainMin = totalKm > 0 ? Math.round(stat * remainKm / totalKm) : SHADOW_CALIBRATION.minimumMinutes;
    return { jamKm: 0, jamStartMin: Math.max(SHADOW_CALIBRATION.minimumMinutes, remainMin), live: live, startLat: null, startLng: null };
  };
  const onCorridor = function (idx) {
    if (maxLngDelta == null) return true;
    return Math.abs(points[idx].lng - ref.lng) <= maxLngDelta;
  };

  // Start of the queue that actually reaches the plaza, not the first slow
  // patch on a feeder (Route C / Ave 3). Walk back from the plaza.
  var lastJam = -1;
  for (var i = 0; i < cpIdx; i++) {
    if (isJamSpeed(speeds[i]) && onCorridor(i)) lastJam = i;
  }
  if (lastJam < 0) return noJam();

  var jamIdx = lastJam;
  var cursor = lastJam;
  const gapKm = 0.25;
  while (cursor > 0) {
    cursor -= 1;
    if (!onCorridor(cursor)) break;
    if (isJamSpeed(speeds[cursor])) {
      jamIdx = cursor;
      continue;
    }
    var look = cursor;
    var found = -1;
    while (look > 0 && alongKm(points, look, jamIdx) < gapKm) {
      look -= 1;
      if (!onCorridor(look)) break;
      if (isJamSpeed(speeds[look])) {
        found = look;
        break;
      }
    }
    if (found < 0) break;
    jamIdx = found;
    cursor = found;
  }

  // Sit a little inside the queue so Maps colours the 2nd leg from the stop.
  const nudgeKm = 0.08;
  var nudged = jamIdx;
  while (nudged < lastJam && alongKm(points, jamIdx, nudged + 1) < nudgeKm) nudged += 1;
  jamIdx = nudged;

  const prefixKm = alongKm(points, 0, jamIdx);
  const jamKm = alongKm(points, jamIdx, cpIdx);
  const prefixStatic = totalKm > 0 ? stat * prefixKm / totalKm : 0;
  const jamStartMin = Math.max(SHADOW_CALIBRATION.minimumMinutes, Math.round(live - prefixStatic));
  const start = points[jamIdx] || null;
  return {
    jamKm: Math.round(jamKm * 100) / 100,
    jamStartMin: jamStartMin,
    live: live,
    startLat: start ? start.lat : null,
    startLng: start ? start.lng : null,
  };
}

function logJamLengths(slotStr) {
  try {
    return fillJamLengths(slotStr);
  } catch (e) {
    Logger.log('Jam lengths failed: ' + e + '\n' + (e.stack || ''));
    return 'jam error: ' + String(e);
  }
}

function isJamProbeSlot(slotStr) {
  const mm = Number(String(slotStr || '').slice(-2));
  return mm === 0 || mm === 30;
}

function previousQuarterStamp(slotStr) {
  const at = sgtStampToMs(slotStr);
  if (at == null) return '';
  return Utilities.formatDate(new Date(at - 15 * 60 * 1000), TZ, 'yyyy-MM-dd HH:mm');
}

function jamHasMeasured(jam) {
  if (!jam || !jam.length) return false;
  return String(jam[0] || '').trim() !== ''
    || String(jam[2] || '').trim() !== ''
    || String(jam[4] || '').trim() !== '';
}

function clampedTimeRatio(prevMinutes, minutes, indexes) {
  var sum = 0;
  var n = 0;
  indexes.forEach(function (i) {
    const a = Number(prevMinutes && prevMinutes[i]);
    const b = Number(minutes && minutes[i]);
    if (a > 0 && b > 0) {
      sum += b / a;
      n += 1;
    }
  });
  var scale = n ? sum / n : 1;
  if (!isFinite(scale) || scale <= 0) scale = 1;
  return Math.max(0.6, Math.min(1.5, scale));
}

function scaleJamCarry(prevJam, prevMinutes, minutes) {
  const out = prevJam.slice();
  while (out.length < JAM_COL_COUNT) out.push('');
  function scalePair(kmI, minI, startI, indexes) {
    const scale = clampedTimeRatio(prevMinutes, minutes, indexes);
    const km = Number(prevJam[kmI]);
    const mins = Number(prevJam[minI]);
    if (isFinite(km)) out[kmI] = Math.round(Math.max(0, km * scale) * 100) / 100;
    if (isFinite(mins) && mins > 0) out[minI] = Math.max(0, Math.round(mins * scale));
    else if (String(prevJam[minI] || '').trim() !== '') out[minI] = prevJam[minI];
    out[startI] = prevJam[startI] || '';
  }
  scalePair(0, 1, 6, [0, 1]);
  scalePair(2, 3, 7, [2]);
  scalePair(4, 5, 8, [3, 4, 5, 6]);
  out[15] = out[0];
  out[16] = out[1];
  out[17] = out[6];
  out[9] = out[4];
  out[10] = out[8];
  out[11] = out[4];
  out[12] = out[8];
  out[13] = out[4];
  out[14] = out[8];
  return out;
}

function lastMeasuredJam(stamp, jamByStamp, maxBack) {
  var s = stamp;
  for (var i = 0; i < maxBack; i++) {
    s = previousQuarterStamp(s);
    if (!s) return null;
    if (jamHasMeasured(jamByStamp[s])) return { stamp: s, jam: jamByStamp[s] };
  }
  return null;
}

function carryJamGuess(jam, stamp, minutes, jamByStamp, minutesByStamp) {
  if (jamHasMeasured(jam)) return jam;
  if (isJamProbeSlot(stamp)) return jam;
  const found = lastMeasuredJam(stamp, jamByStamp, 8);
  if (!found) return jam;
  return scaleJamCarry(found.jam, minutesByStamp[found.stamp], minutes);
}

function guessJamLengths(slotStr) {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const shadow = ensureShadowFitTab(ss);
  const spine = durationSpineSheet(ss);
  if (!spine || spine.getLastRow() < 2) return 'guess skipped — no duration rows';
  const jamByStamp = readJamByStamp(shadow);
  if (jamHasMeasured(jamByStamp[slotStr])) return 'already filled ' + slotStr;
  const gLast = spine.getLastRow();
  const gValues = spine.getRange(2, COL_TIMESTAMP, gLast - 1, 8).getDisplayValues();
  const minutesByStamp = {};
  gValues.forEach(function (row) {
    minutesByStamp[row[0]] = row.slice(1, 8).map(parseGmapsMinutes);
  });
  const guessed = carryJamGuess([], slotStr, minutesByStamp[slotStr] || [], jamByStamp, minutesByStamp);
  if (!jamHasMeasured(guessed)) return 'guess skipped — no recent jam';
  const row = crossborderRowForSlot(slotStr);
  if (!row) return 'guess skipped — no Crossborder row yet';
  shadow.getRange(row, COL_JAM_SGJB_KM, 1, JAM_COL_COUNT).setValues([guessed]);
  shadow.getRange(row, COL_JAM_SOURCE).setValue('guess');
  copySgJbAJamToB(shadow, row);
  copyJbSgBJamToACD(shadow, row);
  return 'guessed jam for ' + slotStr;
}

function fillJamLengths(slotStr) {
  if (!logJamLengths.force && !isJamProbeSlot(slotStr)) {
    return guessJamLengths(slotStr);
  }
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const sh = ensureShadowFitTab(ss);
  const row = crossborderRowForSlot(slotStr);
  if (!row) return 'no Crossborder row yet';
  var missing = 0;
  JAM_PROBES.forEach(function (probe) {
    if (String(sh.getRange(row, probe.kmCol).getDisplayValue() || '').trim() === '') missing += 1;
  });
  if (missing === 0 && !logJamLengths.force) {
    copySgJbAJamToB(sh, row);
    copyJbSgBJamToACD(sh, row);
    return 'already filled ' + slotStr;
  }
  const hour = slotHour(slotStr);
  var filled = 0;
  const used = {};
  JAM_PROBES.forEach(function (probe) {
    if (!logJamLengths.force && String(sh.getRange(row, probe.kmCol).getDisplayValue() || '').trim() !== '') {
      filled += 1;
      return;
    }
    try {
      const fetched = fetchJamProbe(probe, hour);
      if (!fetched) {
        Logger.log('Jam probe ' + probe.key + ': no TomTom or Mapbox result');
        return;
      }
      const analyzed = analyzeJamCore(fetched.live, fetched.stat, fetched.points, fetched.speeds, probe);
      if (!analyzed) {
        Logger.log('Jam probe ' + probe.key + ' returned no route');
        return;
      }
      sh.getRange(row, probe.kmCol).setValue(analyzed.jamKm);
      sh.getRange(row, probe.minCol).setValue(analyzed.jamStartMin);
      sh.getRange(row, probe.startCol).setValue(
        analyzed.startLat != null && analyzed.startLng != null
          ? analyzed.startLat + ',' + analyzed.startLng
          : ''
      );
      used[fetched.source] = true;
      filled += 1;
    } catch (probeErr) {
      Logger.log('Jam probe ' + probe.key + ' failed: ' + probeErr);
    }
    Utilities.sleep(400);
  });
  copySgJbAJamToB(sh, row);
  copyJbSgBJamToACD(sh, row);
  if (filled > 0) {
    const names = Object.keys(used).map(function (k) { return k === 'tomtom' ? 'TomTom' : 'Mapbox'; });
    sh.getRange(row, COL_JAM_SOURCE).setValue(names.length ? names.join('+') : 'TomTom');
  }
  SpreadsheetApp.flush();
  return 'logged jam for ' + slotStr + ' (' + filled + '/' + JAM_PROBES.length + ') via ' + (Object.keys(used).join('+') || 'none');
}

function copySgJbAJamToB(sh, row) {
  const km = sh.getRange(row, COL_JAM_SGJB_KM).getDisplayValue();
  if (String(km || '').trim() === '') return;
  sh.getRange(row, COL_JAM_SGJB_B_KM).setValue(sh.getRange(row, COL_JAM_SGJB_KM).getValue());
  sh.getRange(row, COL_JAM_SGJB_B_MIN).setValue(sh.getRange(row, COL_JAM_SGJB_MIN).getValue());
  sh.getRange(row, COL_JAM_SGJB_B_START).setValue(sh.getRange(row, COL_JAM_SGJB_START).getValue());
}

function copyJbSgBJamToACD(sh, row) {
  const km = sh.getRange(row, COL_JAM_JBSG_KM).getDisplayValue();
  if (String(km || '').trim() === '') return;
  const kmVal = sh.getRange(row, COL_JAM_JBSG_KM).getValue();
  const startVal = sh.getRange(row, COL_JAM_JBSG_START).getValue();
  sh.getRange(row, COL_JAM_JBSG_A_KM).setValue(kmVal);
  sh.getRange(row, COL_JAM_JBSG_A_START).setValue(startVal);
  sh.getRange(row, COL_JAM_JBSG_C_KM).setValue(kmVal);
  sh.getRange(row, COL_JAM_JBSG_C_START).setValue(startVal);
  sh.getRange(row, COL_JAM_JBSG_D_KM).setValue(kmVal);
  sh.getRange(row, COL_JAM_JBSG_D_START).setValue(startVal);
}

/** Canonical pins and shadow-fit model. Safe to re-run; replaces the tab contents. */
function writeParametersSheet() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  let sh = ss.getSheetByName(SHEET_PARAMETERS);
  if (!sh) sh = ss.insertSheet(SHEET_PARAMETERS);
  const cal = SHADOW_CALIBRATION;
  const sg = cal.directions['sg-my'];
  const my = cal.directions['my-sg'];
  const stamp = Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm');
  const rows = [
    ['Key', 'Value', 'Notes'],
    ['updated_sgt', stamp, 'Rewritten when pins or model change'],
    ['', '', ''],
    ['sg_jb_clearance', '1.466582, 103.768091', 'Past Malaysian CIQ'],
    ['sg_jb_a_origin', '1.429984, 103.769289', 'Closer BTE start so Maps keeps the intended A approach. Shared with B.'],
    ['sg_jb_b_origin', '1.429984, 103.769289', 'Same start as A. Mi6 copies A duration into B.'],
    ['sg_jb_c_origin', '1.428949, 103.761972', 'Closer Woodlands Rd start so Maps keeps the intended C approach'],
    ['jam_ref', '1.443307, 103.767903', 'SG-JB plaza. Jam km is along-route from first slow/jam to here; 0 if none.'],
    ['jam_ref_jb', '1.465698, 103.768511', 'JB-SG Malaysia-side plaza. Same walk-back as SG-JB, on the existing AH2 probe (no extra Routes call).'],
    ['crossborder_tab', 'Crossborder', 'Was Shadow Fit / GMaps Adjusted. Crossing minutes plus jam km.'],
    ['', '', ''],
    ['jb_sg_clearance', '1.4430746, 103.7683229', 'Past Singapore CIQ'],
    ['jb_sg_a_origin', '1.472085, 103.7651', 'Lingkaran Dalam S'],
    ['jb_sg_b_origin', '1.482406, 103.7832', 'AH2'],
    ['jb_sg_c_origin', '1.467340, 103.7658', 'Bukit Chagar'],
    ['jb_sg_d_origin', '1.465356, 103.7702', 'Lingkaran Dalam N'],
    ['', '', ''],
    ['sg_jb_intercept_min', String(sg.intercept), 'Booth / CIQ floor, empty road'],
    ['sg_jb_slope', String(sg.slope), 'Hidden plaza vs Maps road time'],
    ['sg_jb_alpha', String(sg.alpha), 'Currently in code; agreed not to chase Checkpoint with bias'],
    ['jb_sg_intercept_min', String(my.intercept), 'Booth / CIQ floor, empty road'],
    ['jb_sg_slope', String(my.slope), 'Hidden plaza vs Maps road time'],
    ['jb_sg_alpha', String(my.alpha), 'Currently in code; agreed not to chase Checkpoint with bias'],
    ['display_offset_min', String(cal.displayOffsetMinutes), 'Currently in code; agreed to drop the static minus-five'],
    ['bias_hold_hours', String(cal.biasHoldHours), 'How long a learned bias is held before it fades'],
    ['bias_half_life_hours', String(cal.biasHalfLifeHours), 'Fade after the hold'],
    ['minimum_minutes', String(cal.minimumMinutes), 'Clamp'],
    ['maximum_minutes', String(cal.maximumMinutes), 'Clamp'],
    ['', '', ''],
    ['method', 'far-start then jam-start', 'Ask Google for speed along the line from the far pin. First slow/jam is the queue tail. Time from there, then intercept + slope. Checkpoint.sg is the grey guide, not the teacher.'],
  ];
  sh.clear();
  sh.getRange(1, 1, rows.length, 3).setValues(rows);
  sh.getRange(1, 1, 1, 3).setFontWeight('bold');
  sh.setFrozenRows(1);
  sh.setColumnWidth(1, 220);
  sh.setColumnWidth(2, 280);
  sh.setColumnWidth(3, 520);
  return 'wrote ' + rows.length + ' rows';
}

// ─── One-time setup ────────────────────────────────────────────────────────

/** Renames the original tab, creates the TomTom tab, writes headers. Safe to re-run. */
function setupSheets() {
  const ss = SpreadsheetApp.openById(SHEET_ID);

  // Rename the legacy tab if it's still called Sheet1.
  const legacy = ss.getSheetByName('Sheet1');
  if (legacy && !ss.getSheetByName(SHEET_GMAPS)) {
    legacy.setName(SHEET_GMAPS);
    Logger.log('Renamed "Sheet1" → "' + SHEET_GMAPS + '"');
  }

  const g = ss.getSheetByName(SHEET_GMAPS);
  if (!g) throw new Error('Cannot find tab "' + SHEET_GMAPS + '" or "Sheet1".');

  // GMaps tab headers — rewritten in place, existing data untouched.
  // A–H durations, I–K cameras, L Source (Mi6 / Mac / API).
  const gHeaders = ['Timestamp (SGT)']
    .concat(ROUTES.map(function (r) { return r.name; }))
    .concat(['Cam 2701 Causeway', 'Cam 2702 Checkpoint', 'Cam 2704 BKE'])
    .concat(['Source']);
  g.getRange(1, 1, 1, gHeaders.length).setValues([gHeaders]).setFontWeight('bold');
  g.setFrozenRows(1);
  Logger.log('GMaps source columns — ' + collapseGmapsSourceColumns());

  // Provider tabs — created if missing, headers refreshed, data untouched.
  ensureProviderTab(ss, SHEET_TOMTOM, 'free-flow');
  ensureProviderTab(ss, SHEET_MAPBOX, 'baseline');
  ensureRoadTab(ss);

  ensureShadowFitTab(ss);
  Logger.log('Shadow Fit — ' + rebuildShadowFit());
  Logger.log('Parameters — ' + writeParametersSheet());

  Logger.log('Sheets ready: "' + SHEET_GMAPS + '", "' + SHEET_TOMTOM
             + '", "' + SHEET_MAPBOX + '", "' + SHEET_SHADOW + '", "' + SHEET_PARAMETERS + '"');
}

/** Creates a provider tab if absent and writes its headers. Idempotent. */
function ensureProviderTab(ss, name, baselineLabel) {
  let sh = ss.getSheetByName(name);
  if (!sh) {
    sh = ss.insertSheet(name);
    Logger.log('Created tab "' + name + '"');
  }
  const headers = ['Timestamp (SGT)']
    .concat(ROUTES.map(function (r) { return r.name + ' (live)'; }))
    .concat(ROUTES.map(function (r) { return r.name + ' (' + baselineLabel + ')'; }));
  sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
  sh.setFrozenRows(1);
  return sh;
}

function ensureFifteenMinutePoll() {
  const hasLog = ScriptApp.getProjectTriggers().some(function (t) {
    return t.getHandlerFunction() === 'logHour';
  });
  if (hasLog) {
    PropertiesService.getScriptProperties().setProperty('LOG_POLL_MINUTES', '15');
    return;
  }
  setupTrigger();
}

function loggerHealth() {
  const props = PropertiesService.getScriptProperties();
  const now = Date.now();
  const before = ScriptApp.getProjectTriggers().map(function (t) {
    return t.getHandlerFunction() + ':' + t.getEventType();
  });
  const hadLog = before.some(function (s) { return s.indexOf('logHour:') === 0; });
  if (!hadLog) setupTrigger();
  return {
    nowSgt: Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss'),
    triggers: ScriptApp.getProjectTriggers().map(function (t) {
      return t.getHandlerFunction() + ':' + t.getEventType();
    }),
    pollMinutes: props.getProperty('LOG_POLL_MINUTES'),
    providers: providerUsage(),
    googleRoutes: 'removed',
    roadSpine: props.getProperty('ROAD_SPINE') || '',
    roadRebuiltAt: props.getProperty('ROAD_REBUILT_AT') || '',
    triggerReinstalled: !hadLog,
  };
}

function tallyLabeledDays(stamps, labels, fromDay, toDay) {
  const days = {};
  for (var i = 0; i < stamps.length; i++) {
    const stamp = String(stamps[i][0] || '');
    if (stamp < fromDay || stamp > toDay + ' 23:59') continue;
    const day = stamp.slice(0, 10);
    if (!days[day]) days[day] = {};
    const label = String((labels[i] && labels[i][0]) || '').trim() || '(blank)';
    days[day][label] = (days[day][label] || 0) + 1;
  }
  return days;
}

function blankFit() {
  return { n: 0, sx: 0, sy: 0, sxx: 0, syy: 0, sxy: 0, ad: 0 };
}

function addFit(fit, x, y) {
  fit.n += 1;
  fit.sx += x;
  fit.sy += y;
  fit.sxx += x * x;
  fit.syy += y * y;
  fit.sxy += x * y;
  fit.ad += Math.abs(x - y);
}

function finishFit(fit) {
  if (!fit || fit.n < 8) return { n: fit ? fit.n : 0 };
  const n = fit.n;
  const varX = n * fit.sxx - fit.sx * fit.sx;
  const varY = n * fit.syy - fit.sy * fit.sy;
  const rDen = Math.sqrt(Math.max(0, varX * varY));
  const r = rDen ? (n * fit.sxy - fit.sx * fit.sy) / rDen : 0;
  const slope = varX ? (n * fit.sxy - fit.sx * fit.sy) / varX : 0;
  const intercept = (fit.sy - slope * fit.sx) / n;
  const sse = fit.syy + n * intercept * intercept + slope * slope * fit.sxx
    - 2 * intercept * fit.sy - 2 * slope * fit.sxy + 2 * slope * intercept * fit.sx;
  return {
    n: n,
    r: Math.round(r * 1000) / 1000,
    slope: Math.round(slope * 1000) / 1000,
    intercept: Math.round(intercept * 10) / 10,
    rmse: Math.round(Math.sqrt(Math.max(0, sse) / n) * 10) / 10,
    rawMae: Math.round((fit.ad / n) * 10) / 10,
    meanX: Math.round((fit.sx / n) * 10) / 10,
    meanY: Math.round((fit.sy / n) * 10) / 10,
  };
}

function sheetMinutesByStamp(ss, tabName) {
  const sh = ss.getSheetByName(tabName);
  const out = {};
  if (!sh || sh.getLastRow() < 2) return out;
  const values = sh.getRange(2, 1, sh.getLastRow() - 1, 8).getDisplayValues();
  values.forEach(function (row) {
    const stamp = String(row[0] || '').trim();
    if (!/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(stamp)) return;
    out[stamp] = row.slice(1, 8).map(parseGmapsMinutes);
  });
  return out;
}

function meanOf(values, indexes) {
  var sum = 0;
  var n = 0;
  indexes.forEach(function (i) {
    const v = values[i];
    if (v != null && isFinite(v) && v > 0) { sum += v; n += 1; }
  });
  return n ? sum / n : null;
}

// Sep–Oct 2026 linear map, Google minutes ≈ intercept + slope × provider.
// "both" is the average of TomTom and Mapbox and is the live choice.
// Single-provider lines are fallbacks. Do not replace these with a quadratic.
const ROAD_BASE = {
  both: [
    { slope: 1.571, intercept: -0.6 },
    { slope: 1.573, intercept: -0.6 },
    { slope: 1.675, intercept: -2.7 },
    { slope: 1.480, intercept: 3.4 },
    { slope: 1.510, intercept: 2.2 },
    { slope: 1.501, intercept: 2.6 },
    { slope: 1.445, intercept: 4.9 },
  ],
  tomtom: [
    { slope: 1.352, intercept: 0.2 },
    { slope: 1.353, intercept: 0.2 },
    { slope: 1.304, intercept: 0.3 },
    { slope: 1.081, intercept: 7 },
    { slope: 1.083, intercept: 6.9 },
    { slope: 1.090, intercept: 6 },
    { slope: 1.062, intercept: 7.8 },
  ],
  mapbox: [
    { slope: 1.504, intercept: 3.6 },
    { slope: 1.505, intercept: 3.6 },
    { slope: 1.709, intercept: 0.8 },
    { slope: 1.837, intercept: 2.4 },
    { slope: 1.844, intercept: 0.6 },
    { slope: 1.867, intercept: 2 },
    { slope: 1.772, intercept: 4.6 },
  ],
};

function roadRebuildBusy() {
  const raw = Number(PropertiesService.getScriptProperties().getProperty('ROAD_REBUILDING') || '0');
  return raw > 0 && Date.now() - raw < 10 * 60 * 1000;
}

function roadCoefs() {
  const raw = PropertiesService.getScriptProperties().getProperty('ROAD_MAP');
  if (!raw) return ROAD_BASE;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed.both || parsed.both.length !== 7) return ROAD_BASE;
    if (!parsed.tomtom || parsed.tomtom.length !== 7) return ROAD_BASE;
    if (!parsed.mapbox || parsed.mapbox.length !== 7) return ROAD_BASE;
    return parsed;
  } catch (e) {
    return ROAD_BASE;
  }
}

function mapRoadMinute(index, tomtom, mapbox, hour) {
  const t = typeof tomtom === 'number' && isFinite(tomtom) && tomtom > 0 ? tomtom : null;
  const m = typeof mapbox === 'number' && isFinite(mapbox) && mapbox > 0 ? mapbox : null;
  if (t != null) return { value: mapProviderMinute('tomtom', index, t, hour), source: 'tomtom' };
  if (m != null) return { value: mapProviderMinute('mapbox', index, m, hour), source: 'mapbox' };
  return null;
}

function roadMinuteRow(tomtom, mapbox, slotStr) {
  const hour = slotHour(slotStr);
  const minutes = [];
  const sources = [];
  for (var i = 0; i < ROUTES.length; i++) {
    const mapped = mapRoadMinute(i, tomtom ? tomtom[i] : null, mapbox ? mapbox[i] : null, hour);
    if (!mapped) {
      minutes.push('');
      continue;
    }
    minutes.push(mapped.value);
    sources.push(mapped.source);
  }
  var label = '';
  if (sources.length) {
    const unique = [];
    sources.forEach(function (source) {
      if (unique.indexOf(source) === -1) unique.push(source);
    });
    label = unique.length === 1 ? unique[0] : 'mixed';
  }
  return { minutes: minutes, label: label, filled: sources.length };
}

function ensureRoadTab(ss) {
  var sh = ss.getSheetByName(SHEET_ROAD);
  if (!sh) {
    sh = ss.insertSheet(SHEET_ROAD);
    Logger.log('Created tab "' + SHEET_ROAD + '"');
  }
  const headers = ['Timestamp (SGT)']
    .concat(ROUTES.map(function (route) { return route.name; }))
    .concat(['Mapped from']);
  sh.getRange(1, 1, 1, headers.length).setValues([headers]).setFontWeight('bold');
  sh.setFrozenRows(1);
  sh.getRange(1, 1).setNote(
    'Google-equivalent minutes. both = Sep–Oct line on the average of TomTom and Mapbox. '
    + 'tomtom or mapbox is the fallback when one side is missing. '
    + 'Crossborder still applies the Parameters intercept and slope on top. Not a Routes call.'
  );
  return sh;
}

function durationSpineSheet(ss) {
  if (PropertiesService.getScriptProperties().getProperty('ROAD_SPINE') === 'road') {
    const road = ss.getSheetByName(SHEET_ROAD);
    if (road && road.getLastRow() >= 500) return road;
  }
  return ss.getSheetByName(SHEET_GMAPS);
}

function readProviderSlot(ss, tabName, slotStr) {
  const sh = ss.getSheetByName(tabName);
  if (!sh) return null;
  const row = findDisplayRow(sh, slotStr);
  if (!row) return null;
  return sh.getRange(row, COL_ROUTE_1, 1, ROUTES.length).getDisplayValues()[0].map(parseGmapsMinutes);
}

function writeRoadMinuteSlot(slotStr) {
  if (roadRebuildBusy()) return 'paused for rebuild';
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const built = roadMinuteRow(
    readProviderSlot(ss, SHEET_TOMTOM, slotStr),
    readProviderSlot(ss, SHEET_MAPBOX, slotStr),
    slotStr
  );
  if (!built.filled) return 'nothing to map';
  const sh = ensureRoadTab(ss);
  const existing = findDisplayRow(sh, slotStr);
  const row = existing || findOrCreateRow(sh, slotStr);
  sh.getRange(row, COL_ROUTE_1, 1, ROUTES.length).setValues([built.minutes]);
  sh.getRange(row, COL_ROUTE_1 + ROUTES.length).setValue(built.label);
  return (existing ? 'updated ' : 'created ') + built.label + ' → row ' + row;
}

/** One-shot history. Live logHour only refreshes the current quarter after this. */
function rebuildRoadMinutes() {
  const props = PropertiesService.getScriptProperties();
  props.setProperty('ROAD_REBUILDING', String(Date.now()));
  try {
    const ss = SpreadsheetApp.openById(SHEET_ID);
    const tomtom = sheetMinutesByStamp(ss, SHEET_TOMTOM);
    const mapbox = sheetMinutesByStamp(ss, SHEET_MAPBOX);
    const seen = {};
    Object.keys(tomtom).forEach(function (stamp) { seen[stamp] = true; });
    Object.keys(mapbox).forEach(function (stamp) { seen[stamp] = true; });
    const rows = [];
    Object.keys(seen).sort().forEach(function (stamp) {
      const built = roadMinuteRow(tomtom[stamp], mapbox[stamp], stamp);
      if (!built.filled) return;
      rows.push([stamp].concat(built.minutes).concat([built.label]));
    });
    if (rows.length < 500) {
      return { rows: rows.length, switched: false, error: 'too few mapped rows to switch' };
    }
    const sh = ensureRoadTab(ss);
    const last = sh.getLastRow();
    if (last > 1) sh.getRange(2, 1, last - 1, 9).clearContent();
    for (var i = 0; i < rows.length; i += 1500) {
      const chunk = rows.slice(i, i + 1500);
      sh.getRange(2 + i, 1, chunk.length, 1).setNumberFormat('@');
      sh.getRange(2 + i, 1, chunk.length, 9).setValues(chunk);
    }
    SpreadsheetApp.flush();
    const shadowResult = rebuildShadowFit(true);
    const switched = String(shadowResult).indexOf(SHEET_ROAD) !== -1;
    if (switched) {
      props.setProperty('ROAD_SPINE', 'road');
      props.setProperty('ROAD_REBUILT_AT', Utilities.formatDate(new Date(), TZ, 'yyyy-MM-dd HH:mm:ss'));
    }
    const shadow = ss.getSheetByName(SHEET_SHADOW);
    const lastRow = rows[rows.length - 1];
    return {
      rows: rows.length,
      switched: switched,
      error: switched ? '' : String(shadowResult),
      first: rows[0][0],
      last: lastRow[0],
      lastMinutes: lastRow.slice(1, 8),
      lastFrom: lastRow[8],
      shadow: shadowResult,
      formulaA: shadow ? String(shadow.getRange(2, 1).getFormula() || '') : '',
      formulaB: shadow ? String(shadow.getRange(2, 2).getFormula() || '') : '',
    };
  } finally {
    props.deleteProperty('ROAD_REBUILDING');
  }
}

/** Google (y) against TomTom and Mapbox (x). Does not call any route API. */
function providerCorrelation(fromDay, toDay) {
  fromDay = String(fromDay || '2026-09-01');
  toDay = String(toDay || '2026-11-17');
  const ss = SpreadsheetApp.openById(SHEET_ID);
  const google = sheetMinutesByStamp(ss, SHEET_GMAPS);
  const tomtom = sheetMinutesByStamp(ss, SHEET_TOMTOM);
  const mapbox = sheetMinutesByStamp(ss, SHEET_MAPBOX);
  const sg = [0, 1, 2];
  const jb = [3, 4, 5, 6];
  const names = ['all'].concat(ROUTES.map(function (r) { return r.name; }), ['SG-JB mean', 'JB-SG mean']);
  const bands = ['all', 'google<25', 'google25-45', 'google>45'];
  const splits = ['all', 'beforeNov', 'november'];
  const fits = {};
  function bucket(provider, routeName, band, split) {
    const key = provider + '|' + routeName + '|' + band + '|' + split;
    if (!fits[key]) fits[key] = blankFit();
    return fits[key];
  }
  function consider(provider, routeName, x, y, stamp) {
    if (x == null || y == null) return;
    const band = y < 25 ? 'google<25' : (y <= 45 ? 'google25-45' : 'google>45');
    const split = stamp < '2026-11-01' ? 'beforeNov' : 'november';
    addFit(bucket(provider, routeName, 'all', 'all'), x, y);
    addFit(bucket(provider, routeName, 'all', split), x, y);
    addFit(bucket(provider, routeName, band, 'all'), x, y);
  }
  Object.keys(google).forEach(function (stamp) {
    if (stamp < fromDay || stamp > toDay + ' 23:59') return;
    const g = google[stamp];
    const t = tomtom[stamp];
    const m = mapbox[stamp];
    for (var i = 0; i < ROUTES.length; i++) {
      if (t) consider('tomtom', ROUTES[i].name, t[i], g[i], stamp);
      if (m) consider('mapbox', ROUTES[i].name, m[i], g[i], stamp);
      if (t && m && t[i] != null && m[i] != null && g[i] != null) {
        consider('both', ROUTES[i].name, (t[i] + m[i]) / 2, g[i], stamp);
      }
    }
    [['SG-JB mean', sg], ['JB-SG mean', jb]].forEach(function (pair) {
      const gy = meanOf(g, pair[1]);
      if (t) consider('tomtom', pair[0], meanOf(t, pair[1]), gy, stamp);
      if (m) consider('mapbox', pair[0], meanOf(m, pair[1]), gy, stamp);
      if (t && m) {
        const tx = meanOf(t, pair[1]);
        const mx = meanOf(m, pair[1]);
        if (tx != null && mx != null) consider('both', pair[0], (tx + mx) / 2, gy, stamp);
      }
    });
  });
  const report = {};
  ['tomtom', 'mapbox', 'both'].forEach(function (provider) {
    report[provider] = {};
    names.forEach(function (name) {
      if (name === 'all') return;
      report[provider][name] = {};
      bands.forEach(function (band) {
        splits.forEach(function (split) {
          if (band !== 'all' && split !== 'all') return;
          const fit = fits[provider + '|' + name + '|' + band + '|' + split];
          if (fit) report[provider][name][band + '/' + split] = finishFit(fit);
        });
      });
    });
  });
  var paired = 0;
  var googleRows = 0;
  Object.keys(google).forEach(function (stamp) {
    if (stamp < fromDay || stamp > toDay + ' 23:59') return;
    googleRows += 1;
    if (tomtom[stamp] && mapbox[stamp]) paired += 1;
  });
  // Score the Sep–Oct line on November, and a quadratic fit, so a high
  // overall correlation is not mistaken for a good jam-time prediction.
  const trainCoef = {};
  ['tomtom', 'mapbox', 'both'].forEach(function (provider) {
    names.forEach(function (name) {
      if (name === 'all') return;
      const fit = fits[provider + '|' + name + '|all|beforeNov'];
      const done = finishFit(fit || blankFit());
      if (done.slope != null) trainCoef[provider + '|' + name] = done;
    });
  });
  const quad = {};
  function quadBucket(key) {
    if (!quad[key]) quad[key] = { n: 0, sx: 0, sx2: 0, sx3: 0, sx4: 0, sy: 0, sxy: 0, sx2y: 0 };
    return quad[key];
  }
  function addQuad(key, x, y) {
    const q = quadBucket(key);
    const x2 = x * x;
    q.n += 1;
    q.sx += x; q.sx2 += x2; q.sx3 += x2 * x; q.sx4 += x2 * x2;
    q.sy += y; q.sxy += x * y; q.sx2y += x2 * y;
  }
  function solveQuad(q) {
    if (!q || q.n < 30) return null;
    const m = [
      [q.n, q.sx, q.sx2, q.sy],
      [q.sx, q.sx2, q.sx3, q.sxy],
      [q.sx2, q.sx3, q.sx4, q.sx2y],
    ];
    for (var col = 0; col < 3; col++) {
      var pivot = col;
      for (var r = col + 1; r < 3; r++) if (Math.abs(m[r][col]) > Math.abs(m[pivot][col])) pivot = r;
      if (Math.abs(m[pivot][col]) < 1e-9) return null;
      const swap = m[col]; m[col] = m[pivot]; m[pivot] = swap;
      const div = m[col][col];
      for (var c = col; c < 4; c++) m[col][c] /= div;
      for (var r2 = 0; r2 < 3; r2++) {
        if (r2 === col) continue;
        const factor = m[r2][col];
        for (var c2 = col; c2 < 4; c2++) m[r2][c2] -= factor * m[col][c2];
      }
    }
    return { a: m[0][3], b: m[1][3], c: m[2][3] };
  }
  Object.keys(google).forEach(function (stamp) {
    if (stamp < fromDay || stamp >= '2026-11-01' || stamp > toDay + ' 23:59') return;
    const g = google[stamp];
    const t = tomtom[stamp];
    const m = mapbox[stamp];
    function put(provider, name, x, y) {
      if (x == null || y == null) return;
      addQuad(provider + '|' + name, x, y);
    }
    for (var i = 0; i < ROUTES.length; i++) {
      if (t) put('tomtom', ROUTES[i].name, t[i], g[i]);
      if (m) put('mapbox', ROUTES[i].name, m[i], g[i]);
      if (t && m && t[i] != null && m[i] != null) put('both', ROUTES[i].name, (t[i] + m[i]) / 2, g[i]);
    }
    [['SG-JB mean', sg], ['JB-SG mean', jb]].forEach(function (pair) {
      const gy = meanOf(g, pair[1]);
      if (t) put('tomtom', pair[0], meanOf(t, pair[1]), gy);
      if (m) put('mapbox', pair[0], meanOf(m, pair[1]), gy);
      if (t && m) {
        const tx = meanOf(t, pair[1]);
        const mx = meanOf(m, pair[1]);
        if (tx != null && mx != null) put('both', pair[0], (tx + mx) / 2, gy);
      }
    });
  });
  const scored = {};
  function blankScore() { return { n: 0, ae: 0, se: 0 }; }
  function addScore(bag, key, err) {
    if (!bag[key]) bag[key] = blankScore();
    bag[key].n += 1;
    bag[key].ae += Math.abs(err);
    bag[key].se += err * err;
  }
  function finishScore(bag) {
    const out = {};
    Object.keys(bag).forEach(function (key) {
      const s = bag[key];
      out[key] = {
        n: s.n,
        mae: s.n ? Math.round((s.ae / s.n) * 10) / 10 : null,
        rmse: s.n ? Math.round(Math.sqrt(s.se / s.n) * 10) / 10 : null,
      };
    });
    return out;
  }
  ['tomtom', 'mapbox', 'both'].forEach(function (provider) {
    scored[provider] = {};
    names.forEach(function (name) {
      if (name === 'all') return;
      const linear = trainCoef[provider + '|' + name];
      const curve = solveQuad(quad[provider + '|' + name]);
      if (!linear && !curve) return;
      const bag = {};
      Object.keys(google).forEach(function (stamp) {
        if (stamp < '2026-11-01' || stamp > toDay + ' 23:59') return;
        const g = google[stamp];
        const t = tomtom[stamp];
        const mb = mapbox[stamp];
        var x = null;
        var y = null;
        if (name === 'SG-JB mean' || name === 'JB-SG mean') {
          const idx = name === 'SG-JB mean' ? sg : jb;
          y = meanOf(g, idx);
          const tx = t ? meanOf(t, idx) : null;
          const mx = mb ? meanOf(mb, idx) : null;
          x = provider === 'tomtom' ? tx : provider === 'mapbox' ? mx : (tx != null && mx != null ? (tx + mx) / 2 : null);
        } else {
          const i = ROUTES.findIndex(function (r) { return r.name === name; });
          if (i < 0) return;
          y = g[i];
          const tx = t ? t[i] : null;
          const mx = mb ? mb[i] : null;
          x = provider === 'tomtom' ? tx : provider === 'mapbox' ? mx : (tx != null && mx != null ? (tx + mx) / 2 : null);
        }
        if (x == null || y == null) return;
        const band = x < 15 ? 'x<15' : (x <= 25 ? 'x15-25' : 'x>25');
        if (linear) {
          const err = linear.intercept + linear.slope * x - y;
          addScore(bag, 'linear/november', err);
          addScore(bag, 'linear/' + band, err);
        }
        if (curve) {
          const pred = curve.a + curve.b * x + curve.c * x * x;
          const err = pred - y;
          addScore(bag, 'quad/november', err);
          addScore(bag, 'quad/' + band, err);
        }
      });
      scored[provider][name] = {
        train: linear || null,
        quad: curve ? {
          a: Math.round(curve.a * 10) / 10,
          b: Math.round(curve.b * 1000) / 1000,
          c: Math.round(curve.c * 10000) / 10000,
        } : null,
        november: finishScore(bag),
      };
    });
  });
  return {
    from: fromDay,
    to: toDay,
    googleRows: googleRows,
    pairedRows: paired,
    note: 'y is Google minutes. x is the provider. Linear and quadratic maps are fit on Sep–Oct and scored on November. x-bands are the provider\'s own minutes, not Google\'s.',
    report: report,
    scored: scored,
  };
}

function setupTrigger() {
  ScriptApp.getProjectTriggers().forEach(function (t) {
    const f = t.getHandlerFunction();
    if (f === 'logHour' || f === 'purgeOld') ScriptApp.deleteTrigger(t);
  });

  ScriptApp.newTrigger('logHour').timeBased().everyMinutes(15).create();
  PropertiesService.getScriptProperties().setProperty('LOG_POLL_MINUTES', '15');
  Logger.log('Polling trigger installed: 15 min — GMaps if empty, jam probes at :00/:30, guess at :15/:45.');

  if (RETENTION_DAYS > 0) {
    ScriptApp.newTrigger('purgeOld').timeBased().everyDays(1).atHour(4).create();
    Logger.log('Daily purge trigger installed (retention ' + RETENTION_DAYS + ' days).');
  }
}

// ─── Diagnostics ───────────────────────────────────────────────────────────

/**
 * Queries both APIs for every route and logs them side by side, plus the raw
 * TomTom summary and Mapbox distance for route 1.
 *
 * Run this BEFORE trusting any of the numbers. Two specific things to check:
 *
 *  1. DISTANCE SANITY. Every one of these routes is 3–6 km. If a provider
 *     reports 20 km+, it has routed via the Second Link instead of the
 *     causeway, and that column is measuring the wrong road entirely.
 *  2. MAPBOX TRAFFIC COVERAGE. The driving-traffic profile silently falls back
 *     to plain driving where Mapbox has no traffic data. If a route's live and
 *     baseline figures are identical across several runs, that's the tell —
 *     most likely on the Johor side.
 */
function testProviders() {
  const props  = PropertiesService.getScriptProperties();
  const ttKey  = props.getProperty('TOMTOM_API_KEY');
  const mbTok  = props.getProperty('MAPBOX_TOKEN');

  if (!ttKey) Logger.log('WARNING: TOMTOM_API_KEY not set.');
  if (!mbTok) Logger.log('WARNING: MAPBOX_TOKEN not set.');

  Logger.log('route                          TT live  TT free   MB live  MB base');
  ROUTES.forEach(function (r) {
    const tt = ttKey ? fetchTomTomRoute(r, ttKey) : { live: '-', free: '-' };
    const ml = mbTok ? fetchMapboxRoute(r, mbTok, 'driving-traffic') : '-';
    const mb = mbTok ? fetchMapboxRoute(r, mbTok, 'driving')         : '-';
    Logger.log(pad(r.name, 30) + pad(tt.live, 9) + pad(tt.free, 9)
               + pad(ml, 10) + mb);
  });

  // Raw payloads for route 1, for distance checking.
  const r0 = ROUTES[0];
  if (ttKey) {
    const url = 'https://api.tomtom.com/routing/1/calculateRoute/'
              + encodeURIComponent(r0.from) + ':' + encodeURIComponent(r0.to)
              + '/json?key=' + encodeURIComponent(ttKey)
              + '&traffic=true&routeType=fastest&travelMode=car&computeTravelTimeFor=all';
    const s = JSON.parse(UrlFetchApp.fetch(url, { muteHttpExceptions: true })
                .getContentText()).routes[0].summary;
    Logger.log('TomTom route 1 summary: ' + JSON.stringify(s));
    Logger.log('  → distance ' + (s.lengthInMeters / 1000).toFixed(1) + ' km (expect ~3.6)');
  }
  if (mbTok) {
    const url = 'https://api.mapbox.com/directions/v5/mapbox/driving-traffic/'
              + toLonLat(r0.from) + ';' + toLonLat(r0.to)
              + '?access_token=' + encodeURIComponent(mbTok)
              + '&overview=false&alternatives=false';
    const b = JSON.parse(UrlFetchApp.fetch(url, { muteHttpExceptions: true }).getContentText());
    if (b.routes && b.routes.length) {
      Logger.log('Mapbox route 1: ' + (b.routes[0].distance / 1000).toFixed(1)
                 + ' km, ' + Math.round(b.routes[0].duration / 60)
                 + ' min (expect ~3.6 km)');
    } else {
      Logger.log('Mapbox route 1 returned no route: ' + JSON.stringify(b).slice(0, 300));
    }
  }
}

function pad(v, n) {
  var s = String(v);
  while (s.length < n) s += ' ';
  return s;
}

/** Overwrite this quarter's jam km/start so a detector fix is visible immediately. */
function refreshJamLengthsNow() {
  logJamLengths.force = true;
  try {
    const quarterStr = Utilities.formatDate(floorToQuarter(new Date()), TZ, 'yyyy-MM-dd HH:mm');
    const result = logJamLengths(quarterStr);
    SpreadsheetApp.flush();
    return result;
  } finally {
    logJamLengths.force = false;
  }
}

/**
 * One full logging cycle across all providers, bypassing the TARGET_MINUTE gate.
 * Writes real rows and real images. Duplicate image names are overwritten
 * rather than duplicated, so running this mid-hour is safe.
 */
function testRun() {
  logHour.force = true;
  try {
    logHour();
    SpreadsheetApp.flush();
  } finally {
    logHour.force = false;
  }
  Logger.log('Test complete — check both tabs and the Drive folder.');
}

/**
 * Repairs the join key column on every tab.
 *
 * The Chrome scraping task creates rows by TYPING the slot key into a cell,
 * and Sheets silently coerces "2026-07-30 11:00" into a datetime value. This
 * script writes the same key as plain text. Mixed types in column A are a
 * latent bug: they still render identically, so findOrCreateRow's display-value
 * match keeps working, but CSV export and any downstream parser will see two
 * different things and the tabs will fail to join.
 *
 * Run this once now, and any time you notice date-formatted cells in column A.
 * Idempotent and safe — it only rewrites column A, never the data columns.
 */
function normaliseSlotKeys() {
  const ss = SpreadsheetApp.openById(SHEET_ID);
  [SHEET_GMAPS, SHEET_TOMTOM, SHEET_MAPBOX, SHEET_SHADOW].forEach(function (name) {
    const sh = ss.getSheetByName(name);
    if (!sh) { Logger.log('Tab "' + name + '" not found — skipped.'); return; }

    const lastRow = sh.getLastRow();
    if (lastRow < 2) { Logger.log(name + ': no data rows.'); return; }

    const rng     = sh.getRange(2, COL_TIMESTAMP, lastRow - 1, 1);
    const display = rng.getDisplayValues();
    const values  = rng.getValues();
    var fixed = 0;

    const out = display.map(function (d, i) {
      const raw = values[i][0];
      if (raw instanceof Date) {
        fixed++;
        // Rebuild from the underlying Date so a mis-rendered cell can't
        // propagate a wrong string.
        //
        // Use HH:mm, NOT HH:00. An earlier version hardcoded :00 here, which
        // was a no-op for genuine hourly rows but silently rewrote the two
        // legacy 22:06 / 22:10 rows into duplicate 22:00 keys. Never let a
        // normalisation routine invent data — preserve what's there and let
        // the caller decide whether an off-hour row belongs in the series.
        return [Utilities.formatDate(raw, TZ, 'yyyy-MM-dd HH:mm')];
      }
      return [String(d[0]).trim()];
    });

    rng.setNumberFormat('@').setValues(out);
    Logger.log(name + ': ' + fixed + ' date cell(s) converted to text, '
               + out.length + ' row(s) normalised.');
  });
}

/** Moves images older than RETENTION_DAYS to Drive trash (recoverable). */
function purgeOld() {
  if (RETENTION_DAYS <= 0) return;

  const cutoff = new Date(Date.now() - RETENTION_DAYS * 86400000);
  const months = getOrCreateFolder(DriveApp.getRootFolder(), ROOT_FOLDER).getFolders();
  var n = 0;

  while (months.hasNext()) {
    const files = months.next().getFiles();
    while (files.hasNext()) {
      const f = files.next();
      if (f.getDateCreated() < cutoff) { f.setTrashed(true); n++; }
    }
  }
  Logger.log('Trashed ' + n + ' file(s) older than ' + RETENTION_DAYS + ' days.');
}