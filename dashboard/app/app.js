// Verkada Audit Log Insights.
// A small runtime (params, calcs, draws) plus data loading from /api/events. The calcs and draws below
// it are the same as the approved preview.
'use strict';

// ---- Viewer settings (⚙): time zone and business hours, saved in this browser ----
// Every time shown on the page, the hour-of-day chart and "after hours" use the chosen time zone.
const SETTINGS = (() => {
  const KEY = 'vk-settings';
  const browserTz = (() => { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC'; } catch (e) { return 'UTC'; } })();
  const defaults = {tz: '', dayStart: 7, dayEnd: 19, weekendsAfterHours: true};   // tz '' = this browser's
  const validTz = (tz) => { if (!tz) return true; try { new Intl.DateTimeFormat('en', {timeZone: tz}); return true; } catch (e) { return false; } };
  let s = {...defaults};
  try { s = {...defaults, ...JSON.parse(localStorage.getItem(KEY) || '{}')}; } catch (e) { /* storage unavailable */ }
  if (!validTz(s.tz)) s.tz = '';
  const listeners = [];
  return {
    get: () => ({...s}),
    tz: () => s.tz || browserTz,
    browserTz, defaults, validTz,
    save(next) {
      s = {...s, ...next};
      if (!validTz(s.tz)) s.tz = '';
      try { localStorage.setItem(KEY, JSON.stringify(s)); } catch (e) { /* kept for this visit only */ }
      listeners.forEach((f) => f());
    },
    onChange(f) { listeners.push(f); },
  };
})();

// Time-zone helpers: formatters, UTC offset, and wall-clock <-> instant conversion in the chosen zone.
const ZONE = (() => {
  const cache = new Map();
  const fmt = (opts) => {
    const key = SETTINGS.tz() + JSON.stringify(opts);
    if (!cache.has(key)) cache.set(key, new Intl.DateTimeFormat(undefined, {...opts, timeZone: SETTINGS.tz()}));
    return cache.get(key);
  };
  const partsFmt = () => {
    const key = SETTINGS.tz() + '#parts';
    if (!cache.has(key)) cache.set(key, new Intl.DateTimeFormat('en-US', {timeZone: SETTINGS.tz(), hourCycle: 'h23',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit'}));
    return cache.get(key);
  };
  const wall = (t) => {
    const o = {};
    for (const p of partsFmt().formatToParts(new Date(t))) if (p.type !== 'literal') o[p.type] = Number(p.value);
    return o;
  };
  // milliseconds to add to UTC to get wall-clock time in the zone
  const offset = (t) => {
    const w = wall(t);
    return Date.UTC(w.year, w.month - 1, w.day, w.hour % 24, w.minute, w.second) - Math.floor(t / 1000) * 1000;
  };
  const z2 = (n) => String(n).padStart(2, '0');
  return {
    fmt, offset, wall,
    shift: (t) => t + offset(t),                              // instant -> "zone wall clock as UTC" (for charts)
    unshift: (w) => { const g = w - offset(w); return w - offset(g); },
    label: (t = Date.now()) => { const m = Math.round(offset(t) / 6e4); return `UTC${m >= 0 ? '+' : '-'}${z2(Math.floor(Math.abs(m) / 60))}:${z2(Math.abs(m) % 60)}`; },
    toInput: (t) => { const w = wall(t); return `${w.year}-${z2(w.month)}-${z2(w.day)}T${z2(w.hour % 24)}:${z2(w.minute)}`; },
    fromInput: (v) => {
      const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(v || '');
      if (!m) return NaN;
      const w = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5]);
      const g = w - offset(w);
      return w - offset(g);
    },
    name: () => SETTINGS.tz(),
  };
})();
SETTINGS.onChange(() => {});

const dash = (() => {
  const DAY = 864e5;
  const MAX_DAYS = 365;
  // Preset ranges, like Datadog's time picker. A preset is relative: it slides with the clock on refresh.
  const RANGES = {
    '15m': [15 * 6e4, 'Past 15 Minutes'], '1h': [36e5, 'Past 1 Hour'], '4h': [4 * 36e5, 'Past 4 Hours'],
    '1d': [DAY, 'Past 1 Day'], '2d': [2 * DAY, 'Past 2 Days'], '3d': [3 * DAY, 'Past 3 Days'],
    '1w': [7 * DAY, 'Past 7 Days'], '15d': [15 * DAY, 'Past 15 Days'], '1mo': [30 * DAY, 'Past 1 Month'],
  };
  const DEFAULT_RANGE = '1w';
  const KEYS = ['range', 'start', 'end', 'user', 'event', 'camera', 'site', 'ip', 'hour', 'fx'];
  const defaults = () => slide({range: DEFAULT_RANGE, start: '', end: '', user: '', event: '', camera: '', site: '', ip: '', hour: '', fx: {}});
  // For a preset, start/end follow the clock; a custom range (calendar, drag, back/forward) keeps its own.
  function slide(p) {
    if (p.range && RANGES[p.range]) {
      const now = Date.now();
      return {...p, start: new Date(now - RANGES[p.range][0]).toISOString(), end: new Date(now).toISOString()};
    }
    return {...p, range: ''};
  }
  const calcs = {}, draws = {}, dataCallbacks = [];
  let P = defaults(), rows = null, state = 'loading', cache = {}, loaded = null, requestId = 0;

  // Filters live in the address bar, so a link or a reload keeps them.
  const readHash = () => {
    const h = new URLSearchParams(location.hash.slice(1));
    if (![...h.keys()].length) return;
    const p = {...defaults(), range: '', start: '', end: ''};
    KEYS.forEach((k) => { if (h.has(k)) p[k] = k === 'hour' && h.get(k) !== '' ? Number(h.get(k)) : h.get(k); });
    // Facet filters: {field: {in: [...]}} (only these) or {field: {ex: [...]}} (all but these).
    try { p.fx = h.has('fx') ? JSON.parse(h.get('fx')) || {} : {}; } catch (e) { p.fx = {}; }
    if (typeof p.fx !== 'object' || Array.isArray(p.fx)) p.fx = {};
    if (!p.range && !p.start) p.range = DEFAULT_RANGE;
    P = slide(p);
  };
  const writeHash = () => {
    const h = new URLSearchParams();
    KEYS.forEach((k) => {
      if (P.range && (k === 'start' || k === 'end')) return;     // a preset is saved as e.g. range=1h
      if (k === 'fx') { if (P.fx && Object.keys(P.fx).length) h.set('fx', JSON.stringify(P.fx)); return; }
      if (P[k] !== '' && P[k] != null) h.set(k, P[k]);
    });
    history.replaceState(null, '', `${location.pathname}${location.search}#${h}`);
  };

  const run = (name) => {
    const el = document.querySelector(`[data-draw="${name}"]`);
    if (!el || !draws[name]) return;
    try { draws[name](el); } catch (e) { console.error(`draw ${name}`, e); }
  };
  const render = () => {
    cache = {};
    Object.keys(draws).forEach(run);
    dataCallbacks.forEach((cb) => { try { cb(); } catch (e) { console.error(e); } });
  };

  const statusEl = () => document.getElementById('vk-status');
  const setStatus = (text, kind = '') => {
    const el = statusEl(); if (!el) return;
    // Only warnings and errors are shown (row cap reached, API unreachable); routine "loaded" text isn't.
    el.hidden = !kind;
    el.textContent = kind ? text : ''; el.className = 'vk-status' + (kind ? ` is-${kind}` : '');
  };
  const nf = new Intl.NumberFormat();
  const tf = {format: (t) => ZONE.fmt({day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit'}).format(t)};

  async function load(force = false) {
    if (force && P.range) { P = slide(P); render(); }   // a preset moves forward to "now" on refresh
    const needFrom = P.start ? Date.parse(P.start) : Date.now() - MAX_DAYS * DAY;
    const needTo = P.end ? Date.parse(P.end) : null;
    if (!force && loaded && needFrom >= loaded.asked && (!needTo || needTo <= loaded.to)) return;
    const id = ++requestId;
    const from = Math.max(needFrom, Date.now() - MAX_DAYS * DAY);
    const to = needTo ? Math.max(needTo, loaded ? loaded.to : 0, Date.now()) : Date.now();
    setStatus('Loading audit logs…');
    document.getElementById('vk-refresh')?.classList.add('is-loading');
    let res;
    try {
      res = await fetch(`/api/events?start=${encodeURIComponent(new Date(from).toISOString())}&end=${encodeURIComponent(new Date(to).toISOString())}`,
        {credentials: 'same-origin', headers: {Accept: 'application/json'}});
    } catch (e) {
      if (id !== requestId) return;
      document.getElementById('vk-refresh')?.classList.remove('is-loading');
      fail('Couldn’t reach the dashboard API. Check your connection, then use Refresh data.'); return;
    }
    if (id !== requestId) return;                       // a newer request is on its way
    document.getElementById('vk-refresh')?.classList.remove('is-loading');
    if (res.status === 401) { location.href = `/.auth/login/aad?post_login_redirect_uri=${encodeURIComponent(location.pathname + location.hash)}`; return; }
    if (res.status === 403) { location.href = '/denied.html'; return; }
    let body = null;
    try { body = await res.json(); } catch (e) { /* not JSON */ }
    if (!res.ok || !body || !Array.isArray(body.rows)) { fail((body && body.error) || `The API answered ${res.status}. Try Refresh data.`); return; }
    const f = body.fields;
    rows = body.rows.map((a) => { const o = {}; f.forEach((k, i) => { o[k] = a[i]; }); return o; });
    loaded = {asked: from, from: Date.parse(body.from), to: Date.parse(body.to), at: Date.now()};
    state = 'ok';
    const updated = ZONE.fmt({hour: '2-digit', minute: '2-digit'}).format(new Date());
    if (body.partial) setStatus(`More than ${nf.format(body.max_rows)} events in one week: showing a sample of ${nf.format(rows.length)}. Narrow the date range for exact counts. Updated ${updated}.`, 'warn');
    else if (body.truncated) setStatus(`Showing the newest ${nf.format(rows.length)} events (${tf.format(loaded.from)} onwards). Older events in your range weren’t loaded: narrow the date range to see them. Updated ${updated}.`, 'warn');
    else setStatus(`${nf.format(rows.length)} events loaded, ${tf.format(loaded.from)} to ${tf.format(loaded.to)}. Updated ${updated}.`);
    render();
  }
  function fail(text) {
    if (!rows) state = 'error';
    setStatus(text, 'bad');
    render();
  }

  return {
    colors: ['var(--vk-accent)'],
    calc(name, spec) { calcs[name] = spec.fn; },
    draw(name, fn) { if (fn) draws[name] = fn; else run(name); },
    data(name) {
      if (state !== 'ok') return {status: state};
      if (!(name in cache)) {
        try { cache[name] = {status: 'ok', data: calcs[name](rows)}; }
        catch (e) { console.error(`calc ${name}`, e); cache[name] = {status: 'error'}; }
      }
      return cache[name];
    },
    params: () => P,
    redraw: () => render(),
    setParams(o) {
      // Setting start/end directly makes it a custom range unless a preset is given too.
      const custom = ('start' in o || 'end' in o) && !('range' in o);
      P = slide({...P, ...o, ...(custom ? {range: ''} : {})});
      writeHash(); render(); load();
    },
    ranges: RANGES,
    resetParams() { P = defaults(); writeHash(); render(); load(); },
    onData(cb) { dataCallbacks.push(cb); },
    start() {
      readHash(); writeHash(); render(); load();
      document.getElementById('vk-refresh')?.addEventListener('click', () => load(true));
      // Pick up new events while the page is open (ingestion runs every 15 minutes).
      setInterval(() => { if (document.visibilityState === 'visible') load(true); }, 15 * 60e3);
      fetch('/.auth/me', {credentials: 'same-origin'}).then((r) => r.json()).then((j) => {
        const u = j && j.clientPrincipal;
        if (u) document.getElementById('vk-user').textContent = `Signed in as ${u.userDetails}`;
      }).catch(() => {});
    },
  };
})();

// ---- Calculations (same rules as the preview) ----
  // Shared rules for every count on the page. The thresholds are fixed references, set once here.
  window.VK = (() => {
    // Time zone and business hours come from ⚙ Settings (default: this browser's zone, 07:00-19:00 weekdays).
    const LONG_VIEW_SEC = 600;              // a live view of 10 minutes or more is "long"
    const OLD_FOOTAGE_DAYS = 7;             // history footage from more than 7 days before the view
    const VIEW_EVENTS = ['Live Stream Started', 'Video History Streamed'];
    const EXPORT_EVENTS = ['Archive Action Taken'];
    const PEOPLE_EVENTS = ['People List Action', 'Profile Viewed'];
    const localHour = (ts) => ZONE.wall(Date.parse(ts)).hour % 24;
    const weekdayOf = (ts) => new Date(ZONE.shift(Date.parse(ts))).getUTCDay();   // 0 = Sunday
    const isAfterHours = (ts) => {
      const st = SETTINGS.get(), h = localHour(ts), wd = weekdayOf(ts);
      return h < st.dayStart || h >= st.dayEnd || (st.weekendsAfterHours && (wd === 0 || wd === 6));
    };
    const isView = (r) => VIEW_EVENTS.includes(r.event_name);
    const isOldFootage = (r) => r.event_name === 'Video History Streamed' && r.footage_start &&
      Date.parse(r.timestamp) - Date.parse(r.footage_start) > OLD_FOOTAGE_DAYS * 864e5;
    // Every filter on the page; `skip` leaves out a box's own filter so it still shows all its bars.
    const filter = (rows, p, skip = []) => {
      const s = p.start ? Date.parse(p.start) : null, e = p.end ? Date.parse(p.end) : null;
      return rows.filter((r) => {
        const t = Date.parse(r.timestamp);
        if (!skip.includes('time') && ((s !== null && t < s) || (e !== null && t >= e))) return false;
        if (p.user && !skip.includes('user') && r.user_label !== p.user) return false;
        if (p.event && !skip.includes('event') && r.event_name !== p.event) return false;
        if (p.camera && !skip.includes('camera') && r.device_name !== p.camera) return false;
        if (p.site && !skip.includes('site') && r.device_site_name !== p.site) return false;
        if (p.ip && !skip.includes('ip') && r.ip_address !== p.ip) return false;
        if (p.hour !== '' && p.hour != null && !skip.includes('hour') && localHour(r.timestamp) !== Number(p.hour)) return false;
        for (const f in p.fx || {}) {
          if (skip.includes(`f:${f}`)) continue;
          const sel = p.fx[f], v = String(r[f]);
          if (sel.in && !sel.in.includes(v)) return false;
          if (sel.ex && sel.ex.includes(v)) return false;
        }
        return true;
      });
    };
    const count = (rows, key) => d3.rollups(rows, (v) => v.length, (r) => r[key])
      .map(([k, n]) => ({[key]: k, n}))
      .sort((a, b) => b.n - a.n || String(a[key]).localeCompare(String(b[key])));
    return {get TZ() { return SETTINGS.tz(); }, get DAY_START() { return SETTINGS.get().dayStart; }, get DAY_END() { return SETTINGS.get().dayEnd; }, LONG_VIEW_SEC, OLD_FOOTAGE_DAYS, VIEW_EVENTS, EXPORT_EVENTS, PEOPLE_EVENTS,
      localHour, isAfterHours, isView, isOldFootage, filter, count};
  })();

  dash.calc('by_user', {inputs: ['events'], title: 'Events per user',
    description: 'Events per "name (email)", with every filter except the user filter.',
    fn: (events) => VK.count(VK.filter(events, dash.params(), ['user']), 'user_label')});
  // Live-stream watch time: "Live Stream Started" events only, summing details.duration (seconds; missing counts as 0).
  // Watch time per user: live streams (blue) plus recorded footage (orange), both from details.duration.
  const isLive = (r) => r.event_name === 'Live Stream Started';
  const isHistory = (r) => r.event_name === 'Video History Streamed';
  dash.calc('by_watch_user', {inputs: ['events'], title: 'Watch time per user',
    description: 'Sum of details.duration (seconds) per user: "Live Stream Started" (live) plus "Video History Streamed" (recorded footage), with every filter except the user filter.',
    fn: (events) => d3.rollups(VK.filter(events, dash.params(), ['user']).filter((r) => isLive(r) || isHistory(r)),
      (v) => {
        const live = v.filter(isLive), hist = v.filter(isHistory);
        const live_seconds = d3.sum(live, (r) => r.duration_sec || 0), history_seconds = d3.sum(hist, (r) => r.duration_sec || 0);
        return {live_seconds, history_seconds, watch_seconds: live_seconds + history_seconds, views: live.length, history_views: hist.length};
      }, (r) => r.user_label)
      .map(([user_label, x]) => ({user_label, ...x}))
      .sort((a, b) => b.watch_seconds - a.watch_seconds || (b.views + b.history_views) - (a.views + a.history_views))});
  dash.calc('by_watch_camera', {inputs: ['events'], title: 'Live watch time per camera',
    description: 'Sum of details.duration (seconds) on "Live Stream Started" events per camera, labelled "device_name (details.name)", with every filter except the device filter.',
    fn: (events) => d3.rollups(VK.filter(events, dash.params(), ['camera']).filter((r) => r.event_name === 'Live Stream Started'),
      (v) => ({device_name: v[0].device_name, watch_seconds: d3.sum(v, (r) => r.duration_sec || 0), views: v.length}), (r) => r.device_label)
      .map(([device_label, x]) => ({device_label, ...x}))
      .sort((a, b) => b.watch_seconds - a.watch_seconds || b.views - a.views)});
  dash.calc('by_watch_site', {inputs: ['events'], title: 'Live watch time per site',
    description: 'Sum of details.duration (seconds) on "Live Stream Started" events per site (device_site_name), with every filter except the site filter.',
    fn: (events) => d3.rollups(VK.filter(events, dash.params(), ['site']).filter((r) => r.event_name === 'Live Stream Started'),
      (v) => ({watch_seconds: d3.sum(v, (r) => r.duration_sec || 0), views: v.length}), (r) => r.device_site_name)
      .map(([device_site_name, x]) => ({device_site_name, ...x}))
      .sort((a, b) => b.watch_seconds - a.watch_seconds || b.views - a.views)});
  // ---- Auditor boxes ----
  // Changes: event types whose name says something was created, changed, removed or granted.
  const CHANGE_RE = /(creat|add(ed)?\b|delet|remov|updat|chang|edit|modif|renam|grant|revok|assign|enabl|disabl|reset|invit|permission|role|setting|polic|api key|token|password|config)/i;
  VK.isChange = (r) => r.event_name !== 'unknown' && CHANGE_RE.test(r.event_name) && !VK.isView(r);
  dash.calc('by_change_user', {inputs: ['events'], title: 'Settings and access changes per user',
    description: 'Events whose type says something was created, updated, deleted, granted or revoked (users, roles, devices, settings, keys), per user.',
    fn: (events) => d3.rollups(VK.filter(events, dash.params(), ['user']).filter(VK.isChange),
      (v) => ({n: v.length, types: d3.rollups(v, (w) => w.length, (r) => r.event_name).sort((a, b) => b[1] - a[1])}), (r) => r.user_label)
      .map(([user_label, x]) => ({user_label, ...x}))
      .sort((a, b) => b.n - a.n || a.user_label.localeCompare(b.user_label))});
  // Look-back: how old the footage was when it was watched (view time minus footage start), deepest per user.
  dash.calc('by_lookback_user', {inputs: ['events'], title: 'Furthest look-back per user',
    description: 'For history views with a footage start time: the oldest footage each user watched, measured from when they watched it.',
    fn: (events) => d3.rollups(VK.filter(events, dash.params(), ['user']).filter((r) => r.footage_start),
      (v) => {
        const ages = v.map((r) => Math.max(0, (Date.parse(r.timestamp) - Date.parse(r.footage_start)) / 1e3));
        return {max_age: d3.max(ages), views: v.length, old: ages.filter((s) => s > VK.OLD_FOOTAGE_DAYS * 86400).length};
      }, (r) => r.user_label)
      .map(([user_label, x]) => ({user_label, ...x}))
      .sort((a, b) => b.max_age - a.max_age)});
  // Spread: how many different IP addresses each user worked from (Verkada's own 127.0.0.1 and unknown left out).
  dash.calc('by_ip_spread', {inputs: ['events'], title: 'IP addresses per user',
    description: 'Distinct source IP addresses per user, leaving out unknown and 127.0.0.1 (Verkada\'s own system).',
    fn: (events) => d3.rollups(VK.filter(events, dash.params(), ['user']).filter((r) => r.ip_address !== 'unknown' && r.ip_address !== '127.0.0.1'),
      (v) => { const ips = d3.rollups(v, (w) => w.length, (r) => r.ip_address).sort((a, b) => b[1] - a[1]); return {n: ips.length, ips}; },
      (r) => r.user_label)
      .map(([user_label, x]) => ({user_label, ...x}))
      .sort((a, b) => b.n - a.n || a.user_label.localeCompare(b.user_label))});

  // Facet panel (Datadog style): each field's values with counts, every filter applied except that facet's own.
  VK.FACETS = [['user_label', 'User'], ['event_name', 'Event type'], ['device_site_name', 'Site'], ['device_label', 'Camera'], ['ip_address', 'IP address']];
  dash.calc('facets', {inputs: ['events'], title: 'Facet values',
    description: 'For each facet field, events per value with every filter except that facet\'s own selection.',
    fn: (events) => Object.fromEntries(VK.FACETS.map(([f]) => [f, VK.count(VK.filter(events, dash.params(), [`f:${f}`]), f)]))});
  dash.calc('by_event', {inputs: ['events'], title: 'Events per type',
    description: 'Events per event type (pk), with every filter except the event filter.',
    fn: (events) => VK.count(VK.filter(events, dash.params(), ['event']), 'event_name')});
  dash.calc('by_site', {inputs: ['events'], title: 'Events per site',
    description: 'Events tied to a device, per site, with every filter except the site filter.',
    fn: (events) => VK.count(VK.filter(events, dash.params(), ['site']).filter((r) => r.device_site_name !== 'unknown'), 'device_site_name')});
  dash.calc('by_ip', {inputs: ['events'], title: 'Events per IP address',
    description: 'Events per source IP address, with every filter except the IP filter.',
    fn: (events) => VK.count(VK.filter(events, dash.params(), ['ip']), 'ip_address')});
  dash.calc('by_hour', {inputs: ['events'], title: 'Views per hour of day',
    description: 'Live and history views per hour of the day in the dashboard time zone (⚙ Settings), with every filter except the hour filter.',
    fn: (events) => {
      const r = VK.filter(events, dash.params(), ['hour']).filter(VK.isView);
      const counts = d3.rollup(r, (v) => v.length, (x) => VK.localHour(x.timestamp));
      return d3.range(24).map((h) => ({hour: h, n: counts.get(h) || 0, after_hours: h < VK.DAY_START || h >= VK.DAY_END}));
    }});
  // Timeline buckets, Datadog style: the interval is the smallest "nice" step that gives at most ~150
  // bars across the selected range, so the chart keeps about the same number of bars at any zoom.
  const NICE_STEPS = [1, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600, 7200, 10800, 14400, 21600, 43200, 86400, 172800, 604800].map((s) => s * 1e3);
  const MAX_BARS = 150;
  const floorTo = (t, step) => ZONE.unshift(Math.floor(ZONE.shift(t) / step) * step);   // align to the zone's clock
  VK.timeGrid = (p) => {
    const to = p.end ? Date.parse(p.end) : Date.now();
    const from = p.start ? Date.parse(p.start) : to - 7 * 864e5;
    const span = Math.max(to - from, 1e3);
    const step = NICE_STEPS.find((s) => span / s <= MAX_BARS) || NICE_STEPS[NICE_STEPS.length - 1];
    return {from, to, step, first: floorTo(from, step)};
  };
  dash.calc('by_time', {inputs: ['events'], title: 'Timeline',
    description: 'Events per interval across the selected time range, with every other filter applied.',
    fn: (events) => {
      const p = dash.params();
      const g = VK.timeGrid(p);
      const r = VK.filter(events, p, []);
      const counts = d3.rollup(r, (v) => v.length, (x) => Math.floor((Date.parse(x.timestamp) - g.first) / g.step));
      const n = Math.ceil((g.to - g.first) / g.step);
      return {...g, bars: d3.range(n).map((i) => ({t0: g.first + i * g.step, t1: g.first + (i + 1) * g.step, n: counts.get(i) || 0}))};
    }});
  dash.calc('review', {inputs: ['events'], title: 'Review signals per user',
    description: 'Per user: camera and footage views, and the patterns that can point to misuse. Score = 2 x after-hours views + long live views + 2 x old footage + 3 x exports + people lookups.',
    fn: (events) => {
      const r = VK.filter(events, dash.params(), ['user']);
      return d3.rollups(r, (v) => {
        const views = v.filter(VK.isView);
        const row = {
          views: views.length,
          after_hours_views: views.filter((x) => VK.isAfterHours(x.timestamp)).length,
          long_views: views.filter((x) => x.event_name === 'Live Stream Started' && x.duration_sec >= VK.LONG_VIEW_SEC).length,
          old_footage: v.filter(VK.isOldFootage).length,
          exports: v.filter((x) => VK.EXPORT_EVENTS.includes(x.event_name)).length,
          cameras: new Set(views.map((x) => x.device_name).filter((d) => d !== 'unknown')).size,
          people_lookups: v.filter((x) => VK.PEOPLE_EVENTS.includes(x.event_name)).length,
        };
        row.score = 2 * row.after_hours_views + row.long_views + 2 * row.old_footage + 3 * row.exports + row.people_lookups;
        return row;
      }, (x) => x.user_label)
        .map(([user_label, row]) => ({user_label, ...row}))
        .filter((x) => x.views || x.exports || x.people_lookups)
        .sort((a, b) => b.score - a.score || b.views - a.views);
    }});

// ---- Drawing ----
  const fmt = d3.format(',');
  const enc = (s) => String(s).replace(/%/g, '%25').replace(/&/g, '%26').replace(/=/g, '%3D');
  const ready = (el, d) => {
    if (d.status !== 'loading') el.classList.remove('dash-skeleton');
    return d.status === 'ok';
  };
  const note = (text) => { const p = document.createElement('div'); p.className = 'vk-empty'; p.textContent = text; return p; };
  const failText = (d) => d.status === 'error' ? 'Couldn’t load this part of the page.' : '—';
  const searchOf = (name) => {
    const el = document.querySelector(`[data-for="${name}"]`);
    return el ? el.value.trim().toLowerCase() : '';
  };
  const timeFmt = {format: (t) => ZONE.fmt({day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'}).format(t)};
  const PARAM_LABELS = {user: 'User', event: 'Event', camera: 'Device', site: 'Site', ip: 'IP', hour: 'Hour'};

  // Active filter chips
  dash.draw('chips', (el) => {
    const p = dash.params();
    const chips = Object.keys(PARAM_LABELS).filter((k) => p[k] !== '' && p[k] != null).map((k) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'vk-chip';
      b.textContent = `${PARAM_LABELS[k]}: ${k === 'hour' ? String(p[k]).padStart(2, '0') + ':00' : p[k]}  ✕`;
      b.setAttribute('aria-label', `Remove filter ${PARAM_LABELS[k]}`);
      b.addEventListener('click', () => dash.setParams({[k]: ''}));
      return b;
    });
    const names = Object.fromEntries(VK.FACETS);
    Object.entries(p.fx || {}).forEach(([f, sel]) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'vk-chip';
      const vals = sel.in || sel.ex || [];
      b.textContent = `${names[f] || f}${sel.ex ? ' is not' : ''}: ${vals.slice(0, 3).join(', ')}${vals.length > 3 ? ` +${vals.length - 3}` : ''}  ✕`;
      b.title = vals.join(', ');
      b.setAttribute('aria-label', `Remove ${names[f] || f} facet filter`);
      b.addEventListener('click', () => setFacet(f, null));
      chips.push(b);
    });
    el.replaceChildren(...chips);
  });

  // ---- Facet panel ----
  // Checked = shown. Untick a value to exclude it; click a value's name to show only it (click again for all).
  const setFacet = (f, sel) => {
    const fx = {...(dash.params().fx || {})};
    if (!sel || !(sel.in || sel.ex || []).length) delete fx[f]; else fx[f] = sel;
    dash.setParams({fx});
  };
  const toggleValue = (f, v) => {
    const sel = (dash.params().fx || {})[f];
    if (!sel) return setFacet(f, {ex: [v]});
    const k = sel.in ? 'in' : 'ex', list = sel[k];
    setFacet(f, {[k]: list.includes(v) ? list.filter((x) => x !== v) : [...list, v]});
  };
  const onlyValue = (f, v) => {
    const sel = (dash.params().fx || {})[f];
    setFacet(f, sel && sel.in && sel.in.length === 1 && sel.in[0] === v ? null : {in: [v]});
  };
  const FACET_SHOW = 8;
  const facetOpen = {}, facetMore = {};
  dash.draw('facets', (el) => {
    const d = dash.data('facets');
    if (!ready(el, d)) { el.replaceChildren(note(failText(d))); return; }
    const q = (document.getElementById('vk-facet-search')?.value || '').trim().toLowerCase();
    const fx = dash.params().fx || {};
    const groups = VK.FACETS.map(([f, name]) => {
      const sel = fx[f];
      const checked = (v) => !sel || (sel.in ? sel.in.includes(v) : !sel.ex.includes(v));
      let vals = d.data[f].map((r) => ({v: String(r[f]), n: r.n}));
      // keep chosen values listed even when nothing matches them now
      (sel ? sel.in || sel.ex : []).forEach((v) => { if (!vals.some((x) => x.v === v)) vals.push({v, n: 0}); });
      if (q) vals = vals.filter((x) => x.v.toLowerCase().includes(q));
      if (q && !vals.length) return null;
      const g = document.createElement('div'); g.className = 'vk-facet';
      const head = document.createElement('div'); head.className = 'vk-facet-head';
      const open = q ? true : facetOpen[f] !== false;
      const tog = document.createElement('button'); tog.type = 'button'; tog.className = 'vk-facet-toggle';
      tog.setAttribute('aria-expanded', String(open));
      const caret = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
      caret.setAttribute('viewBox', '0 0 16 16'); caret.setAttribute('class', 'vk-facet-caret'); caret.setAttribute('aria-hidden', 'true');
      caret.innerHTML = '<path d="M6 3.5 10.5 8 6 12.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/>';
      tog.append(caret, document.createTextNode(name));
      tog.addEventListener('click', () => { facetOpen[f] = !open; dash.draw('facets'); });
      head.append(tog);
      if (sel) {
        const reset = document.createElement('button'); reset.type = 'button'; reset.className = 'vk-facet-reset'; reset.textContent = 'Reset';
        reset.setAttribute('aria-label', `Show all ${name} values`);
        reset.addEventListener('click', () => setFacet(f, null));
        head.append(reset);
      }
      g.append(head);
      if (open) {
        const list = document.createElement('div'); list.className = 'vk-facet-list';
        const all = q || facetMore[f];
        // chosen values first among the shown ones, so they never hide behind "Show more"
        const ordered = sel ? [...vals.filter((x) => !checked(x.v) || sel.in), ...vals.filter((x) => !(!checked(x.v) || sel.in))] : vals;
        (all ? ordered : ordered.slice(0, FACET_SHOW)).forEach(({v, n}) => {
          const row = document.createElement('div'); row.className = 'vk-facet-row' + (checked(v) ? '' : ' is-off');
          const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = checked(v);
          cb.setAttribute('aria-label', `${checked(v) ? 'Exclude' : 'Include'} ${name} ${v}`);
          cb.addEventListener('change', () => toggleValue(f, v));
          const lab = document.createElement('button'); lab.type = 'button'; lab.className = 'vk-facet-val'; lab.textContent = v;
          lab.title = `Show only ${v}`;
          lab.addEventListener('click', () => onlyValue(f, v));
          const cnt = Object.assign(document.createElement('span'), {className: 'vk-facet-n', textContent: n ? fmt(n) : '–'});
          row.append(cb, lab, cnt);
          list.append(row);
        });
        if (!vals.length) list.append(note('No values in this range.'));
        if (!q && vals.length > FACET_SHOW) {
          const more = document.createElement('button'); more.type = 'button'; more.className = 'vk-facet-more';
          more.textContent = facetMore[f] ? 'Show less' : `Show all ${fmt(vals.length)}`;
          more.addEventListener('click', () => { facetMore[f] = !facetMore[f]; dash.draw('facets'); });
          list.append(more);
        }
        g.append(list);
      }
      return g;
    }).filter(Boolean);
    el.replaceChildren(...(groups.length ? groups : [note('No filter values match.')]));
  });
  document.getElementById('vk-facet-search')?.addEventListener('input', () => dash.draw('facets'));
  // Hide / show the panel; the choice is remembered in this browser.
  (() => {
    const layout = document.getElementById('vk-layout'), btn = document.getElementById('vk-facets-btn');
    if (!layout || !btn) return;
    let open = window.matchMedia('(min-width: 900px)').matches;
    try { const saved = localStorage.getItem('vk-facets-open'); if (saved !== null) open = saved === '1'; } catch (e) { /* storage unavailable */ }
    const apply = () => {
      layout.classList.toggle('is-facets-hidden', !open);
      btn.setAttribute('aria-expanded', String(open));
      btn.title = open ? 'Hide filters' : 'Show filters';
    };
    apply();
    btn.addEventListener('click', () => {
      open = !open; apply();
      try { localStorage.setItem('vk-facets-open', open ? '1' : '0'); } catch (e) { /* kept for this visit */ }
      dash.redraw();                                      // charts take the new width
    });
  })();

  // Bar list boxes: label, bar, count. Clicking a bar filters the whole page.
  const dur = (s) => {
    const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60), sec = Math.round(s % 60);
    return h ? `${h}h ${m}m` : m ? `${m}m ${sec}s` : `${sec}s`;
  };
  // stack: optional [[field, colour], ...] drawn side by side in one bar; the bar's length and number use `value` (the total).
  const bars = (name, {calc, key, param, empty, value = 'n', show = fmt, filterKey = key, extra, stack}) => dash.draw(name, (el) => {
    const d = dash.data(calc);
    if (!ready(el, d)) { el.replaceChildren(note(failText(d))); return; }
    const q = searchOf(name);
    const sel = dash.params()[param] || '';
    const max = d3.max(d.data, (r) => r[value]) || 1;
    const rows = d.data.filter((r) => !q || String(r[key]).toLowerCase().includes(q));
    if (!rows.length) { el.replaceChildren(note(q ? 'No matches for that search.' : empty)); return; }
    el.replaceChildren(...rows.map((r) => {
      const label = String(r[key]), pick = String(r[filterKey]);
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'vk-bar' + (sel === pick ? ' is-sel' : '') + (sel && sel !== pick ? ' is-dim' : '');
      b.setAttribute('aria-pressed', sel === pick ? 'true' : 'false');
      const lab = document.createElement('span'); lab.className = 'vk-lab'; lab.textContent = label;
      lab.title = extra ? `${label}: ${extra(r)}` : label;
      const track = document.createElement('span'); track.className = 'vk-track';
      const unknown = label === 'unknown' || label.startsWith('unknown (');
      for (const [field, colour] of stack || [[value, dash.colors[0]]]) {
        const fill = document.createElement('span'); fill.className = 'vk-fill';
        fill.style.width = `${((r[field] || 0) / max) * 100}%`; fill.style.display = 'block';
        fill.style.background = unknown && field === (stack ? stack[0][0] : value) ? 'var(--cds-chart-muted)' : colour;
        track.append(fill);
      }
      const n = document.createElement('span'); n.className = 'vk-n'; n.textContent = show(r[value]);
      n.setAttribute('data-source', calc); n.setAttribute('data-field', value); n.setAttribute('data-where', `${key}=${enc(label)}`);
      b.append(lab, track, n);
      b.addEventListener('click', () => dash.setParams({[param]: sel === pick ? '' : pick}));
      return b;
    }));
  });
  bars('bars-users', {calc: 'by_user', key: 'user_label', param: 'user', empty: 'No events in this range.'});
  bars('bars-watch-users', {calc: 'by_watch_user', key: 'user_label', param: 'user', value: 'watch_seconds', show: dur,
    stack: [['live_seconds', dash.colors[0]], ['history_seconds', 'var(--color-warn)']],
    extra: (r) => `live ${dur(r.live_seconds)} (${fmt(r.views)} stream${r.views === 1 ? '' : 's'}) + history ${dur(r.history_seconds)} (${fmt(r.history_views)} view${r.history_views === 1 ? '' : 's'}) = ${dur(r.watch_seconds)}`,
    empty: 'No live or recorded viewing in this range.'});
  bars('bars-watch-cameras', {calc: 'by_watch_camera', key: 'device_label', filterKey: 'device_name', param: 'camera', value: 'watch_seconds', show: dur,
    extra: (r) => `${fmt(r.views)} live streams`, empty: 'No live streams in this range.'});
  bars('bars-watch-sites', {calc: 'by_watch_site', key: 'device_site_name', param: 'site', value: 'watch_seconds', show: dur,
    extra: (r) => `${fmt(r.views)} live streams`, empty: 'No live streams in this range.'});
  bars('bars-events', {calc: 'by_event', key: 'event_name', param: 'event', empty: 'No events in this range.'});
  bars('bars-sites', {calc: 'by_site', key: 'device_site_name', param: 'site', empty: 'No device events in this range.'});
  bars('bars-ips', {calc: 'by_ip', key: 'ip_address', param: 'ip', empty: 'No events in this range.'});
  const age = (s) => s >= 86400 ? `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h` : s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : `${Math.round(s / 60)}m`;
  bars('bars-changes', {calc: 'by_change_user', key: 'user_label', param: 'user',
    extra: (r) => r.types.slice(0, 6).map(([t, n]) => `${t} ×${fmt(n)}`).join(', ') + (r.types.length > 6 ? ', …' : ''),
    empty: 'No settings or access changes in this range.'});
  bars('bars-lookback', {calc: 'by_lookback_user', key: 'user_label', param: 'user', value: 'max_age', show: age,
    extra: (r) => `${fmt(r.views)} history views, ${fmt(r.old)} of footage older than ${VK.OLD_FOOTAGE_DAYS} days`,
    empty: 'No recorded footage viewed in this range.'});
  bars('bars-ip-spread', {calc: 'by_ip_spread', key: 'user_label', param: 'user', show: (n) => `${fmt(n)} IP${n === 1 ? '' : 's'}`,
    extra: (r) => r.ips.slice(0, 5).map(([ip, n]) => `${ip} (${fmt(n)})`).join(', ') + (r.ips.length > 5 ? ', …' : ''),
    empty: 'No IP addresses in this range.'});

  // Timeline: thin bars at a fixed grid; hover for counts, drag across to zoom in, click a bar to zoom to it.
  const stepText = (ms) => ms < 6e4 ? `${ms / 1e3}s` : ms < 36e5 ? `${ms / 6e4}m` : ms < 864e5 ? `${ms / 36e5}h` : `${ms / 864e5}d`;
  // Charts draw on "zone wall-clock" time (ZONE.shift) with UTC scales, so ticks and labels follow ⚙ Settings.
  const uhm = d3.utcFormat('%H:%M'), uhms = d3.utcFormat('%H:%M:%S'), umd = d3.utcFormat('%b %-d'), umdhm = d3.utcFormat('%b %-d, %H:%M');
  const hm = (t) => uhm(new Date(ZONE.shift(+t))), hms = (t) => uhms(new Date(ZONE.shift(+t)));
  const md = (t) => umd(new Date(ZONE.shift(+t))), mdhm = (t) => umdhm(new Date(ZONE.shift(+t)));
  const axisFmt = (d) => d.getUTCSeconds() ? uhms(d) : (d.getUTCHours() || d.getUTCMinutes()) ? uhm(d) : umd(d);
  dash.draw('timeline', (el) => {
    const d = dash.data('by_time');
    if (!ready(el, d)) { el.replaceChildren(note(failText(d))); return; }
    const g = d.data, bars = g.bars;
    const W = Math.max(el.clientWidth, 280), H = 150, m = {t: 12, r: 8, b: 24, l: 40};
    const xs = d3.scaleUtc().domain([ZONE.shift(g.from), ZONE.shift(g.to)]).range([m.l, W - m.r]);
    const x = (t) => xs(ZONE.shift(+t));
    x.invert = (px) => ZONE.unshift(+xs.invert(px));
    const top = d3.max(bars, (r) => r.n) || 0;
    const y = d3.scaleLinear().domain([0, top || 1]).nice(2).range([H - m.b, m.t]);
    const svg = d3.create('svg').attr('viewBox', `0 0 ${W} ${H}`).attr('height', H).attr('role', 'img')
      .attr('aria-label', `Events per ${stepText(g.step)}, ${md(new Date(g.from))} to ${md(new Date(g.to))}`);
    // y axis: just 0 and the top value, like Datadog
    svg.append('g').attr('transform', `translate(${m.l},0)`)
      .call(d3.axisLeft(y).tickValues([0, y.domain()[1]]).tickSize(-(W - m.l - m.r)).tickFormat(d3.format('~s')))
      .call((a) => { a.select('.domain').remove(); a.selectAll('line').attr('stroke', 'var(--cds-chart-grid)'); });
    svg.append('g').attr('transform', `translate(0,${H - m.b})`)
      .call(d3.axisBottom(xs).ticks(Math.max(2, Math.floor((W - m.l) / 90))).tickFormat(axisFmt).tickSizeOuter(0))
      .call((a) => a.selectAll('line,path').attr('stroke', 'var(--cds-chart-axis)'));
    const bw = Math.max(1, x(g.first + g.step) - x(g.first));
    const gap = bw > 4 ? Math.min(2, bw * 0.2) : 0;
    const clip = `vk-clip-${Math.random().toString(36).slice(2)}`;
    svg.append('clipPath').attr('id', clip).append('rect').attr('x', m.l).attr('y', 0).attr('width', W - m.l - m.r).attr('height', H);
    const rects = svg.append('g').attr('clip-path', `url(#${clip})`).selectAll('rect').data(bars).join('rect').attr('class', 'vk-tl-bar')
      .attr('x', (r) => x(r.t0) + gap / 2).attr('width', Math.max(1, bw - gap))
      .attr('y', (r) => y(r.n)).attr('height', (r) => y(0) - y(r.n));
    const brush = svg.append('rect').attr('class', 'vk-tl-brush').attr('y', m.t).attr('height', H - m.b - m.t).attr('width', 0);
    const hit = svg.append('rect').attr('class', 'vk-tl-hit').attr('x', m.l).attr('y', 0).attr('width', W - m.l - m.r).attr('height', H - m.b);
    const tip = document.createElement('div'); tip.className = 'vk-tip'; tip.hidden = true;
    const barAt = (px) => bars[Math.floor((x.invert(px) - g.first) / g.step)];
    const svgX = (event) => d3.pointer(event, svg.node())[0] * (W / svg.node().getBoundingClientRect().width || 1);
    let dragFrom = null;
    const MIN_SPAN = 6e4;
    const zoomTo = (a, b2) => {                       // at least 1 minute, centred on the choice, not past now
      if (b2 - a < MIN_SPAN) { const c = (a + b2) / 2; a = c - MIN_SPAN / 2; b2 = c + MIN_SPAN / 2; }
      if (b2 > Date.now()) { a -= b2 - Date.now(); b2 = Date.now(); }
      dash.setParams({start: new Date(a).toISOString(), end: new Date(b2).toISOString()});
    };
    hit.on('pointermove', (event) => {
      const px = svgX(event);
      if (dragFrom !== null) {
        brush.attr('x', Math.min(dragFrom, px)).attr('width', Math.abs(px - dragFrom));
        tip.hidden = false;
        const a = x.invert(Math.min(dragFrom, px)), b2 = x.invert(Math.max(dragFrom, px));   // instants
        tip.replaceChildren(document.createTextNode('Zoom to '), Object.assign(document.createElement('span'), {textContent: `${mdhm(a)} – ${mdhm(b2)}`}));
      } else {
        const r = barAt(px);
        rects.classed('is-hover', (q) => q === r);
        if (!r) { tip.hidden = true; return; }
        tip.hidden = false;
        tip.replaceChildren(document.createTextNode(`${fmt(r.n)} event${r.n === 1 ? '' : 's'} `),
          Object.assign(document.createElement('span'), {textContent: `${g.step < 6e4 ? hms(new Date(r.t0)) : mdhm(new Date(r.t0))} – ${g.step < 6e4 ? hms(new Date(r.t1)) : hm(new Date(r.t1))}`}));
      }
      const [mx, my] = d3.pointer(event, el);
      tip.style.left = `${Math.min(mx + 12, el.clientWidth - 230)}px`; tip.style.top = `${Math.max(my - 34, 0)}px`;
    })
      .on('pointerdown', (event) => { dragFrom = svgX(event); hit.node().setPointerCapture(event.pointerId); brush.attr('x', dragFrom).attr('width', 0); })
      .on('pointerup', (event) => {
        if (dragFrom === null) return;
        const px = svgX(event), a = Math.min(dragFrom, px), b2 = Math.max(dragFrom, px);
        dragFrom = null; brush.attr('width', 0); tip.hidden = true;
        if (b2 - a > 4) {                                   // drag: zoom to the selected stretch
          zoomTo(x.invert(a), x.invert(b2));
        } else {                                            // click: zoom to that bar's interval
          const r = barAt(px);
          if (r) zoomTo(Math.max(r.t0, g.from), Math.min(r.t1, g.to));
        }
      })
      .on('pointerleave', () => { if (dragFrom === null) { tip.hidden = true; rects.classed('is-hover', false); } });
    const caption = Object.assign(document.createElement('p'), {className: 'vk-tl-caption',
      textContent: `${fmt(d3.sum(bars, (r) => r.n))} events`});
    el.replaceChildren(svg.node(), tip, caption);
  });

  // Time picker (Datadog style): preset list, calendar, back/forward and zoom out.
  const pickFmt = {format: (t) => ZONE.fmt({month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit'}).format(t)};
  const pickFmtS = {format: (t) => ZONE.fmt({month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit', second: '2-digit'}).format(t)};
  const spanText = (ms) => ms < 6e4 ? `${Math.round(ms / 1e3)}s` : ms < 36e5 ? `${Math.round(ms / 6e4)}m` : ms < 864e5 ? `${+(ms / 36e5).toFixed(1)}h` : `${+(ms / 864e5).toFixed(1)}d`;
  const toLocal = (t) => ZONE.toInput(t);
  const picker = document.getElementById('vk-picker'), menu = document.getElementById('vk-picker-menu');
  const presetList = document.getElementById('vk-presets'), cal = document.getElementById('vk-calendar');
  const tzLabel = document.getElementById('vk-tz');
  const showTz = () => { if (tzLabel) { tzLabel.textContent = ZONE.label(); tzLabel.title = ZONE.name(); } };
  showTz(); dash.onData(showTz);
  Object.entries(dash.ranges).forEach(([code, [, label]]) => {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'vk-pick-row'; b.setAttribute('role', 'menuitemradio'); b.dataset.range = code;
    b.append(Object.assign(document.createElement('span'), {className: 'vk-pick-chip', textContent: code}), document.createTextNode(label));
    b.addEventListener('click', () => { closeMenu(); dash.setParams({range: code}); });
    presetList.append(b);
  });
  const openMenu = () => { menu.hidden = false; picker.setAttribute('aria-expanded', 'true'); cal.hidden = true;
    (menu.querySelector('.vk-pick-row[aria-checked="true"]') || menu.querySelector('.vk-pick-row')).focus(); };
  const closeMenu = () => { menu.hidden = true; picker.setAttribute('aria-expanded', 'false'); };
  picker.addEventListener('click', () => (menu.hidden ? openMenu() : closeMenu()));
  document.addEventListener('pointerdown', (e) => { if (!menu.hidden && !menu.contains(e.target) && !picker.contains(e.target)) closeMenu(); });
  menu.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { closeMenu(); picker.focus(); }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      const items = [...menu.querySelectorAll('.vk-pick-row:not([hidden])')];
      const i = items.indexOf(document.activeElement);
      items[(i + (e.key === 'ArrowDown' ? 1 : items.length - 1)) % items.length]?.focus(); e.preventDefault();
    }
  });
  document.getElementById('vk-open-calendar').addEventListener('click', () => {
    const p = dash.params();
    cal.hidden = false;
    document.getElementById('vk-cal-start').value = toLocal(Date.parse(p.start));
    document.getElementById('vk-cal-end').value = toLocal(p.end ? Date.parse(p.end) : Date.now());
    document.getElementById('vk-cal-start').focus();
  });
  cal.addEventListener('submit', (e) => {
    e.preventDefault();
    const a = ZONE.fromInput(document.getElementById('vk-cal-start').value), b2 = ZONE.fromInput(document.getElementById('vk-cal-end').value);
    const err = document.getElementById('vk-cal-error');
    if (!Number.isFinite(a) || !Number.isFinite(b2) || a >= b2) { err.textContent = 'Pick a start before the end.'; return; }
    err.textContent = ''; closeMenu();
    dash.setParams({start: new Date(a).toISOString(), end: new Date(b2).toISOString()});
  });
  const shift = (dir) => {
    const p = dash.params(), a = Date.parse(p.start), b2 = p.end ? Date.parse(p.end) : Date.now(), span = b2 - a;
    let na = a + dir * span, nb = b2 + dir * span;
    if (nb > Date.now()) { nb = Date.now(); na = nb - span; }
    dash.setParams({start: new Date(na).toISOString(), end: new Date(nb).toISOString()});
  };
  document.getElementById('vk-back').addEventListener('click', () => shift(-1));
  document.getElementById('vk-forward').addEventListener('click', () => shift(1));
  document.getElementById('vk-zoom-out').addEventListener('click', () => {
    const p = dash.params(), a = Date.parse(p.start), b2 = p.end ? Date.parse(p.end) : Date.now(), span = b2 - a;
    let nb = Math.min(Date.now(), b2 + span / 2), na = nb - span * 2;
    na = Math.max(na, Date.now() - 365 * 864e5);
    dash.setParams({start: new Date(na).toISOString(), end: new Date(nb).toISOString()});
  });
  dash.onData(() => {
    const p = dash.params(), a = Date.parse(p.start), b2 = p.end ? Date.parse(p.end) : Date.now();
    document.getElementById('vk-pick-chip').textContent = p.range || spanText(b2 - a);
    const pf = b2 - a < 6e5 ? pickFmtS : pickFmt;
    document.getElementById('vk-pick-label').textContent = p.range ? dash.ranges[p.range][1] : `${pf.format(a)} – ${pf.format(b2)}`;
    picker.title = `${pf.format(a)} – ${pf.format(b2)}`;
    menu.querySelectorAll('.vk-pick-row[data-range]').forEach((r) => r.setAttribute('aria-checked', String(r.dataset.range === p.range)));
    document.getElementById('vk-forward').disabled = !!p.range || b2 >= Date.now() - 1e3;
  });

  // Hour of day: views per hour in the dashboard time zone; after-hours bars stand out.
  dash.draw('hours', (el) => {
    const d = dash.data('by_hour');
    if (!ready(el, d)) { el.replaceChildren(note(failText(d))); return; }
    const sel = dash.params().hour;
    const W = Math.max(el.clientWidth, 240), H = 170, m = {t: 8, r: 4, b: 22, l: 26};
    const x = d3.scaleBand().domain(d3.range(24)).range([m.l, W - m.r]).padding(0.12);
    const y = d3.scaleLinear().domain([0, d3.max(d.data, (r) => r.n) || 1]).nice().range([H - m.b, m.t]);
    const svg = d3.create('svg').attr('viewBox', `0 0 ${W} ${H}`).attr('height', H).attr('role', 'img').attr('aria-label', `Views per hour of day, ${ZONE.name()} time`);
    svg.append('g').attr('transform', `translate(${m.l},0)`)
      .call(d3.axisLeft(y).ticks(3).tickSize(-(W - m.l - m.r)).tickFormat(d3.format('~s')))
      .call((g) => { g.select('.domain').remove(); g.selectAll('line').attr('stroke', 'var(--cds-chart-grid)'); });
    svg.append('g').attr('transform', `translate(0,${H - m.b})`)
      .call(d3.axisBottom(x).tickValues([0, 6, 12, 18]).tickFormat((h) => `${String(h).padStart(2, '0')}:00`).tickSizeOuter(0))
      .call((g) => g.selectAll('line,path').attr('stroke', 'var(--cds-chart-axis)'));
    const tip = document.createElement('div'); tip.className = 'vk-tip'; tip.hidden = true;
    svg.append('g').selectAll('rect').data(d.data).join('rect').attr('class', 'b')
      .attr('x', (r) => x(r.hour)).attr('width', x.bandwidth())
      .attr('y', (r) => y(r.n)).attr('height', (r) => Math.max(0, y(0) - y(r.n)))
      .style('fill', (r) => r.after_hours ? 'var(--color-warn)' : 'var(--cds-chart-muted)')
      .style('opacity', (r) => sel === '' || sel == null || Number(sel) === r.hour ? 1 : 0.3)
      .on('mousemove', (event, r) => {
        tip.hidden = false;
        tip.replaceChildren(document.createTextNode(`${fmt(r.n)} views `), Object.assign(document.createElement('span'), {textContent: `${String(r.hour).padStart(2, '0')}:00–${String(r.hour).padStart(2, '0')}:59${r.after_hours ? ', after hours' : ''}`}));
        const [mx, my] = d3.pointer(event, el);
        tip.style.left = `${Math.min(mx + 12, el.clientWidth - 190)}px`; tip.style.top = `${Math.max(my - 30, 0)}px`;
      })
      .on('mouseleave', () => { tip.hidden = true; })
      .on('click', (event, r) => dash.setParams({hour: Number(sel) === r.hour && sel !== '' ? '' : r.hour}));
    el.replaceChildren(svg.node(), tip);
  });

  // Review signals table
  dash.draw('review-rows', (el) => {
    const d = dash.data('review');
    const cols = ['score', 'views', 'after_hours_views', 'long_views', 'old_footage', 'exports', 'cameras', 'people_lookups'];
    const row1 = (text) => { const tr = document.createElement('tr'); const td = document.createElement('td'); td.colSpan = 9; td.className = 'vk-empty'; td.textContent = text; tr.append(td); return tr; };
    if (d.status !== 'ok') { el.replaceChildren(row1(failText(d))); return; }
    const q = searchOf('review-rows');
    const sel = dash.params().user || '';
    const rows = d.data.filter((r) => !q || r.user_label.toLowerCase().includes(q));
    if (!rows.length) { el.replaceChildren(row1(q ? 'No matches for that search.' : 'No camera views, exports or people lookups in this range.')); return; }
    el.replaceChildren(...rows.map((r) => {
      const tr = document.createElement('tr');
      tr.className = 'vk-click' + (sel === r.user_label ? ' is-sel' : '');
      tr.dataset.key = enc(r.user_label);
      const name = document.createElement('td'); name.textContent = r.user_label; tr.append(name);
      cols.forEach((c) => {
        const td = document.createElement('td'); td.className = 'num' + (c !== 'views' && c !== 'cameras' && r[c] > 0 ? ' hot' : '');
        td.textContent = fmt(r[c]); tr.append(td);
      });
      tr.addEventListener('click', () => dash.setParams({user: sel === r.user_label ? '' : r.user_label}));
      return tr;
    }));
  });
  dash.draw('rules', (el) => {
    const items = [
      `After hours: a live or history view outside ${String(VK.DAY_START).padStart(2, '0')}:00–${String(VK.DAY_END).padStart(2, '0')}:00${SETTINGS.get().weekendsAfterHours ? ' or on a weekend' : ''}, ${ZONE.name()} time (⚙ Settings).`,
      `Long live views: a live stream watched for ${VK.LONG_VIEW_SEC / 60} minutes or more.`,
      `Old footage: history footage from more than ${VK.OLD_FOOTAGE_DAYS} days before it was watched.`,
      `Exports: "${VK.EXPORT_EVENTS.join('", "')}" events (saving footage out of Verkada).`,
      `People lookups: "${VK.PEOPLE_EVENTS.join('", "')}" events.`,
      'Score = 2 × after hours + long live views + 2 × old footage + 3 × exports + people lookups. Only users with views, exports or lookups are listed.',
    ];
    el.replaceChildren(...items.map((t) => Object.assign(document.createElement('li'), {textContent: t})));
  });

  // Controls: search boxes, date range, quick ranges, reset. Scripts here only listen and set values.
  document.querySelectorAll('.vk-search').forEach((inp) => inp.addEventListener('input', () => {
    const name = inp.getAttribute('data-for');
    if (name) dash.draw(name);
  }));
// ---- ⚙ Settings dialog ----
(() => {
  const dlg = document.getElementById('vk-settings');
  const btn = document.getElementById('vk-settings-btn');
  const tzSel = document.getElementById('vk-set-tz'), startSel = document.getElementById('vk-set-start'), endSel = document.getElementById('vk-set-end');
  const wkd = document.getElementById('vk-set-weekends'), preview = document.getElementById('vk-set-preview'), err = document.getElementById('vk-set-error');
  if (!dlg || !btn) return;
  const z2 = (n) => String(n).padStart(2, '0');
  let zones = [];
  try { zones = Intl.supportedValuesOf('timeZone'); } catch (e) { zones = ['UTC', 'Australia/Sydney', 'Australia/Perth', 'Pacific/Auckland', 'Asia/Tokyo', 'Asia/Singapore', 'Europe/London', 'Europe/Berlin', 'America/New_York', 'America/Chicago', 'America/Denver', 'America/Los_Angeles']; }
  const browserOpt = Object.assign(document.createElement('option'), {value: '', textContent: `This browser's time zone (${SETTINGS.browserTz})`});
  tzSel.append(browserOpt, ...zones.map((z) => Object.assign(document.createElement('option'), {value: z, textContent: z.replace(/_/g, ' ')})));
  for (let h = 0; h <= 23; h++) startSel.append(Object.assign(document.createElement('option'), {value: String(h), textContent: `${z2(h)}:00`}));
  for (let h = 1; h <= 24; h++) endSel.append(Object.assign(document.createElement('option'), {value: String(h), textContent: `${z2(h)}:00`}));
  const showPreview = () => {
    const tz = tzSel.value || SETTINGS.browserTz;
    try {
      const now = new Intl.DateTimeFormat(undefined, {timeZone: tz, weekday: 'short', hour: 'numeric', minute: '2-digit', timeZoneName: 'shortOffset'}).format(new Date());
      preview.textContent = `Now in ${tz.replace(/_/g, ' ')}: ${now}`;
    } catch (e) { preview.textContent = ''; }
  };
  const fill = (st) => { tzSel.value = st.tz; startSel.value = String(st.dayStart); endSel.value = String(st.dayEnd); wkd.checked = !!st.weekendsAfterHours; err.textContent = ''; showPreview(); };
  btn.addEventListener('click', () => { fill(SETTINGS.get()); dlg.showModal(); tzSel.focus(); });
  tzSel.addEventListener('change', showPreview);
  document.getElementById('vk-set-reset').addEventListener('click', () => fill(SETTINGS.defaults));
  document.getElementById('vk-set-cancel').addEventListener('click', () => dlg.close());
  dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });   // click outside the panel
  document.getElementById('vk-settings-form').addEventListener('submit', (e) => {
    e.preventDefault();
    const st = {tz: tzSel.value, dayStart: Number(startSel.value), dayEnd: Number(endSel.value), weekendsAfterHours: wkd.checked};
    if (st.dayStart >= st.dayEnd) { err.textContent = 'Business hours must start before they end.'; return; }
    SETTINGS.save(st);
    dlg.close();
    dash.redraw();
  });
})();

dash.start();
