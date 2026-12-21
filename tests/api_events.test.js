// Tests for dashboard/api/events against a fake Cosmos DB that checks the request signature.
// Run: node --test tests/
'use strict';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const crypto = require('node:crypto');
const path = require('node:path');
const fs = require('node:fs');

const KEY = crypto.randomBytes(64).toString('base64');
const SRC = path.join(__dirname, '..', 'dashboard', 'api', 'events', 'index.js');
const now = Date.now();
const iso = (t) => new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z');

// Documents shaped like what the collector stores.
const docs = [];
for (let i = 0; i < 2600; i++) {
  docs.push({
    timestamp: iso(now - i * 3.7 * 36e5),
    event_name: i % 3 === 0 ? 'Live Stream Started' : 'Video History Streamed',
    pk: 'x', user_name: i % 4 ? 'Ana Ruiz' : null, user_email: i % 4 ? 'ana@example.com' : 'unknown user email',
    ip_address: '203.0.113.7',
    details: i % 3 === 0 ? { duration: 60 } : { start_time: Math.floor((now - i * 3.7 * 36e5 - 864e5) / 1000) },
    devices: i % 5 ? [{ device_name: 'Cam', device_site_name: 'Site', details: { name: 'CD62' } }] : [],
  });
}
docs.push({ timestamp: iso(now - 3600e3), pk: 'Door Opened' });

let calls = 0, badSignatures = 0;
const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', () => {
    calls++;
    const text = `post\ndocs\ndbs/verkada/colls/audit_logs\n${req.headers['x-ms-date'].toLowerCase()}\n\n`;
    const sig = crypto.createHmac('sha256', Buffer.from(KEY, 'base64')).update(text).digest('base64');
    if (decodeURIComponent(req.headers.authorization) !== `type=master&ver=1.0&sig=${sig}`) {
      badSignatures++; res.writeHead(401); res.end('{}'); return;
    }
    if (calls === 2) { res.writeHead(429, { 'x-ms-retry-after-ms': '5' }); res.end('{}'); return; }
    const q = JSON.parse(body);
    const p = Object.fromEntries(q.parameters.map((x) => [x.name, x.value]));
    const hits = docs.filter((d) => d.timestamp >= p['@from'] && d.timestamp < p['@to']);
    const off = Number(req.headers['x-ms-continuation'] || 0);
    const page = hits.slice(off, off + 1000).map((c) => ({
      ts: c.timestamp, ev: c.event_name, pk: c.pk, un: c.user_name, ue: c.user_email, ip: c.ip_address,
      dur: c.details && c.details.duration, fst: c.details && c.details.start_time,
      dn: c.devices && c.devices[0] && c.devices[0].device_name, ds: c.devices && c.devices[0] && c.devices[0].device_site_name,
      ddn: c.devices && c.devices[0] && c.devices[0].details.name, nd: c.devices ? c.devices.length : undefined,
    }));
    const headers = { 'Content-Type': 'application/json' };
    if (off + 1000 < hits.length) headers['x-ms-continuation'] = String(off + 1000);
    res.writeHead(200, headers);
    res.end(JSON.stringify({ Documents: JSON.parse(JSON.stringify(page)) }));
  });
});

const principal = (roles) => Buffer.from(JSON.stringify({ identityProvider: 'aad', userDetails: 'a@example.com', userRoles: roles })).toString('base64');
async function call(fn, query, roles) {
  const ctx = { log: Object.assign(() => {}, { error: () => {} }) };
  await fn(ctx, { headers: roles ? { 'x-ms-client-principal': principal(roles) } : {}, query });
  return { status: ctx.res.status, body: JSON.parse(ctx.res.body) };
}

test('dashboard API', async (t) => {
  await new Promise((r) => server.listen(0, r));
  process.env.COSMOS_ENDPOINT = `http://127.0.0.1:${server.address().port}`;
  process.env.COSMOS_READONLY_KEY = KEY;
  const fn = require(SRC);
  t.after(() => server.close());

  await t.test('refuses callers without the reviewer role, before reading any data', async () => {
    assert.equal((await call(fn, {}, null)).status, 401);
    assert.equal((await call(fn, {}, ['anonymous', 'authenticated'])).status, 403);
    assert.equal(calls, 0);
  });

  await t.test('rejects bad times', async () => {
    assert.equal((await call(fn, { start: 'nope' }, ['reviewer'])).status, 400);
  });

  await t.test('returns every event in range, signed correctly, with unknowns cleaned', async () => {
    const r = await call(fn, { start: new Date(now - 365 * 864e5).toISOString() }, ['reviewer']);
    assert.equal(r.status, 200);
    assert.equal(r.body.rows.length, docs.filter((d) => Date.parse(d.timestamp) >= now - 365 * 864e5).length);
    assert.equal(badSignatures, 0);
    const labels = new Set(r.body.rows.map((a) => a[2]));
    assert.ok(labels.has('unknown (unknown)'));
    assert.ok(r.body.rows.some((a) => a[1] === 'Door Opened' && a[4] === 'unknown'));
  });

  await t.test('a capped answer is complete for the range it reports', async () => {
    const src = fs.readFileSync(SRC, 'utf8').replace('const MAX_ROWS = 20000', 'const MAX_ROWS = 300');
    const tmp = path.join(require('node:os').tmpdir(), `capped-${process.pid}.js`);
    fs.writeFileSync(tmp, src);
    const capped = require(tmp);
    const r = await call(capped, { start: new Date(now - 365 * 864e5).toISOString() }, ['reviewer']);
    assert.equal(r.body.truncated, true);
    assert.equal(r.body.rows.length, docs.filter((d) => d.timestamp >= r.body.from && d.timestamp < r.body.to).length);
    fs.unlinkSync(tmp);
  });
});
