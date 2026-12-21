// GET /api/events?start=ISO&end=ISO
// Returns the audit-log events in [start, end) as compact rows for the dashboard.
//
// Security:
// - staticwebapp.config.json already lets only the "reviewer" role reach /api/*; this function checks
//   the signed-in user's roles again, so the data never leaves without an invited user behind it.
// - It reads Cosmos DB with the account's READ-ONLY key (app setting COSMOS_READONLY_KEY), so it can
//   never change or delete data. The key stays on the server; the browser only ever sees rows.
'use strict';
const crypto = require('crypto');

const REQUIRED_ROLE = process.env.DASHBOARD_ROLE || 'reviewer';
const MAX_ROWS = 20000;                 // keeps the response a few MB and under the 45 s function limit
const MAX_DAYS = 366;                   // longest range one request may ask for
const CHUNK_DAYS = 7;                   // newest week first, so a capped answer keeps the latest events
const FIELDS = ['timestamp', 'event_name', 'user_label', 'ip_address', 'device_name', 'device_site_name',
  'device_label', 'duration_sec', 'footage_start'];

const QUERY = 'SELECT c["timestamp"] AS ts, c.event_name AS ev, c.pk AS pk, c.user_name AS un, c.user_email AS ue, '
  + 'c.ip_address AS ip, c.details["duration"] AS dur, c.details.start_time AS fst, '
  + 'c.devices[0].device_name AS dn, c.devices[0].device_site_name AS ds, c.devices[0].details["name"] AS ddn, '
  + 'ARRAY_LENGTH(c.devices) AS nd '
  + 'FROM c WHERE c["timestamp"] >= @from AND c["timestamp"] < @to';

// ---- helpers -----------------------------------------------------------------------------------
const reply = (status, body) => ({
  status,
  headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  body: JSON.stringify(body),
});

function principal(req) {
  const raw = req.headers && (req.headers['x-ms-client-principal'] || req.headers['X-MS-CLIENT-PRINCIPAL']);
  if (!raw) return null;
  try { return JSON.parse(Buffer.from(raw, 'base64').toString('utf8')); } catch { return null; }
}

// Same rule as everywhere else: missing, empty, or anything starting "unknown" -> "unknown".
function clean(v) {
  if (v === null || v === undefined) return 'unknown';
  const s = String(v).trim();
  return s === '' || s.toLowerCase().startsWith('unknown') ? 'unknown' : s;
}

// Cosmos DB stores Verkada's timestamps as "YYYY-MM-DDTHH:MM:SSZ"; compare in exactly that form.
const isoSec = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const parseTime = (v) => { if (!v) return null; const t = Date.parse(v); return Number.isFinite(t) ? t : NaN; };

function toRow(d) {
  const hasDevice = typeof d.nd === 'number' && d.nd > 0;
  const dn = hasDevice ? clean(d.dn) : 'unknown';
  const name = clean(d.un), email = clean(d.ue);
  return [
    d.ts,
    clean(d.ev || d.pk),
    `${name} (${email})`,
    clean(d.ip),
    dn,
    hasDevice ? clean(d.ds) : 'unknown',
    hasDevice ? `${dn} (${clean(d.ddn)})` : 'unknown',
    typeof d.dur === 'number' ? d.dur : null,
    typeof d.fst === 'number' ? isoSec(d.fst * 1000) : null,
  ];
}

// ---- Cosmos DB REST (master-key signature, read-only key) ------------------------------------
function authHeader(verb, resourceType, resourceLink, date, key) {
  const text = `${verb.toLowerCase()}\n${resourceType.toLowerCase()}\n${resourceLink}\n${date.toLowerCase()}\n\n`;
  const sig = crypto.createHmac('sha256', Buffer.from(key, 'base64')).update(text, 'utf8').digest('base64');
  return encodeURIComponent(`type=master&ver=1.0&sig=${sig}`);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function queryPage(cfg, fromIso, toIso, continuation) {
  const link = `dbs/${cfg.database}/colls/${cfg.container}`;
  for (let attempt = 0; ; attempt++) {
    const date = new Date().toUTCString();
    const headers = {
      'Authorization': authHeader('POST', 'docs', link, date, cfg.key),
      'x-ms-date': date,
      'x-ms-version': '2018-12-31',
      'Content-Type': 'application/query+json',
      'x-ms-documentdb-isquery': 'True',
      'x-ms-documentdb-query-enablecrosspartition': 'True',
      'x-ms-max-item-count': '1000',
    };
    if (continuation) headers['x-ms-continuation'] = continuation;
    const res = await fetch(`${cfg.endpoint}${link}/docs`, {
      method: 'POST', headers,
      body: JSON.stringify({ query: QUERY, parameters: [{ name: '@from', value: fromIso }, { name: '@to', value: toIso }] }),
    });
    if ((res.status === 429 || res.status >= 500) && attempt < 5) {
      const wait = Number(res.headers.get('x-ms-retry-after-ms')) || 500 * (attempt + 1);
      await sleep(Math.min(wait, 5000));
      continue;
    }
    if (!res.ok) {
      const text = await res.text();
      const err = new Error(`Cosmos DB answered ${res.status}`);
      err.detail = text.slice(0, 300);
      throw err;
    }
    const body = await res.json();
    return { docs: body.Documents || [], next: res.headers.get('x-ms-continuation') };
  }
}

function config() {
  const endpoint = (process.env.COSMOS_ENDPOINT || '').replace(/\/?$/, '/');
  const key = process.env.COSMOS_READONLY_KEY || '';
  if (endpoint === '/' || !key) return null;
  return { endpoint, key, database: process.env.COSMOS_DATABASE || 'verkada', container: process.env.COSMOS_CONTAINER || 'audit_logs' };
}

// ---- handler -------------------------------------------------------------------------------
module.exports = async function (context, req) {
  const user = principal(req);
  const roles = (user && user.userRoles) || [];
  if (!user) { context.res = reply(401, { error: 'Sign in first.' }); return; }
  if (!roles.map((r) => String(r).toLowerCase()).includes(REQUIRED_ROLE.toLowerCase())) {
    context.res = reply(403, { error: 'Your account has not been invited to this dashboard.' }); return;
  }

  const cfg = config();
  if (!cfg) { context.res = reply(500, { error: 'The dashboard is missing its Cosmos DB settings. Run the Deploy to Azure button again with the same resource group.' }); return; }

  const now = Date.now();
  const q = req.query || {};
  let end = parseTime(q.end), start = parseTime(q.start);
  if (Number.isNaN(end) || Number.isNaN(start)) { context.res = reply(400, { error: 'start and end must be ISO 8601 times.' }); return; }
  end = end === null ? now + 60e3 : Math.min(end, now + 60e3);
  start = start === null ? end - 7 * 864e5 : start;
  if (start >= end) { context.res = reply(400, { error: 'start must be before end.' }); return; }
  start = Math.max(start, end - MAX_DAYS * 864e5);

  const rows = [];
  let truncated = false, partial = false, coveredFrom = end;
  try {
    // Walk backwards a week at a time. Each finished week is complete, so if the row cap is hit the
    // answer holds every event from coveredFrom to end, and the newest events are the ones kept.
    for (let hi = end; hi > start; hi -= CHUNK_DAYS * 864e5) {
      const lo = Math.max(start, hi - CHUNK_DAYS * 864e5);
      const chunkStart = rows.length;
      let next = null;
      do {
        const page = await queryPage(cfg, isoSec(lo), isoSec(hi), next);
        for (const d of page.docs) rows.push(toRow(d));
        next = page.next;
      } while (next && rows.length < MAX_ROWS);
      if (rows.length >= MAX_ROWS) {
        truncated = true;
        if (chunkStart > 0) rows.length = chunkStart;     // drop the incomplete week
        else { partial = true; rows.length = Math.min(rows.length, MAX_ROWS); }  // one week alone is over the cap
        coveredFrom = hi;
        break;
      }
      coveredFrom = lo;
    }
  } catch (e) {
    context.log.error(`Cosmos DB query failed: ${e.message} ${e.detail || ''}`);
    context.res = reply(502, { error: 'Couldn’t read the audit logs from Cosmos DB. Try again in a minute.' });
    return;
  }

  rows.sort((a, b) => (a[0] < b[0] ? 1 : a[0] > b[0] ? -1 : 0));
  context.res = reply(200, {
    fields: FIELDS,
    rows,
    from: isoSec(coveredFrom),
    to: isoSec(end),
    requested_from: isoSec(start),
    truncated,
    partial,            // true only if a single week held more than max_rows events (rows are then a sample)
    max_rows: MAX_ROWS,
  });
};

module.exports._test = { clean, toRow, authHeader, isoSec, QUERY };
