// Carbonara Sidekick: the recall check itself (from 1.1.0). It runs here, in the extension's background, so it keeps
// going when the small popup window closes (Chrome closes it as soon as you click anywhere else; in 1.0.0 the
// check ran in the popup and stopped half way). Progress is kept in chrome.storage.local "job"; the popup shows it.
//
// - Which cars: GET /api/recall-helper/cars (due ones, or all cars here; from 1.6.0 also cars on open work orders,
//   sent back with their work_order_id), each with its recall sources. Only cars
//   whose source address is on the portal tab's site are checked, so the tab decides the portal.
// - The portal, two kinds (probePage tells them apart). Both are asked and read inside the page (the portal's session):
//   - a campaign search page with window.url_AsyncMethods; POST AsyncMethod=CampaignByVIN returns an
//     HTML table, one row (tr.rowCampaign, data-id = campaign no.) per operation; a campaign is done on the car when
//     one of its rows has the "Utført" mark / a repair date.
//   - (1.7.0) a warranty portal app with a JSON API ("gws-api"): the Service Campaign list per VIN; done when the
//     warranty claim is settled or there is a repair end date (checkVinGws).
// - Carbonara: POST /api/recall-helper/result adds open campaigns, closes those the portal shows as done, and
//   records the check. Uses the Carbonara login in this Chrome (cookie), never its own password.
//
// Texts are keys (English) with arguments; the popup translates them.

const PAUSE_MS = 1500; // between cars: a gentle pace for the portal

class Problem extends Error {
  constructor(key, ...args) { super(key); this.key = key; this.args = args; }
}

async function carbonara(base, path, body) {
  let r;
  try {
    r = await fetch(base + path, {
      method: body ? 'POST' : 'GET', credentials: 'include', cache: 'no-store',
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new Problem('Could not reach Carbonara. Check the address and that you are on the dealership network.');
  }
  if (r.status === 401) throw new Problem('Log in to Carbonara in this Chrome first, then try again.');
  if (!r.ok) {
    let detail = '';
    try { detail = (await r.json()).detail; } catch { /* no text */ }
    if (typeof detail === 'string' && detail) throw new Problem(detail); // Carbonara's reason; the popup translates it
    throw new Problem('Carbonara answered {0}.', r.status);
  }
  return r.json();
}

async function inPage(tabId, func, args = []) {
  const [res] = await chrome.scripting.executeScript({ target: { tabId }, world: 'MAIN', func, args });
  return res?.result;
}

/** In the page: which kind of portal this is (self-contained: it runs in the page).
 *  - "async": a campaign search page with window.url_AsyncMethods (HTML answers).
 *  - "gws": a warranty portal app (1.7.0) that keeps its login token in localStorage "jwt" and asks a JSON API
 *    under ".../gws-api/". The API sits on another address than the page, so it is taken from the requests the
 *    app has already made (no portal address in the code). */
function probePage() {
  // eslint-disable-next-line no-undef
  const path = typeof url_AsyncMethods === 'string' ? url_AsyncMethods : null;
  if (path) return { kind: 'async', path, search: !!document.getElementById('chassisNumber') };
  let jwt = null;
  try { jwt = localStorage.getItem('jwt'); } catch { /* storage blocked */ }
  const seen = performance.getEntriesByType('resource').map((e) => e.name).find((n) => n.includes('/gws-api/'));
  if (jwt !== null || seen) {
    return { kind: 'gws', path: seen ? seen.slice(0, seen.indexOf('gws-api/')) : null, loggedIn: !!jwt };
  }
  return { kind: null };
}

/** In the page: one VIN's service campaigns from a "gws" portal (the same request as its Service Campaign tab).
 *  Self-contained. A campaign is done on the car when its warranty claim is settled or it has a repair end date
 *  (the "Close Date" is when the campaign itself ends, not the repair). */
async function checkVinGws(base, vin) {
  const pad = (n) => String(n).padStart(2, '0');
  const localDate = () => { // the app's "Local-Date" header: 2026-11-30T08:35:00.000+0100
    const d = new Date();
    const off = -d.getTimezoneOffset();
    const sign = off >= 0 ? '+' : '-';
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:`
      + `${pad(d.getSeconds())}.000${sign}${pad(Math.floor(Math.abs(off) / 60))}${pad(Math.abs(off) % 60)}`;
  };
  const ask = async () => {
    const headers = { 'Content-Type': 'application/json;charset=UTF-8', 'Local-Date': localDate() };
    const jwt = localStorage.getItem('jwt');
    const lang = localStorage.getItem('lang');
    if (jwt) headers.Authorization = jwt;
    if (lang) headers.language = lang;
    return fetch(`${base}gws-api/wbdVehicleStatusCampaign/pageListByVin`, {
      method: 'POST', headers,
      body: JSON.stringify({ vin, campaignType: 'RECALL', page: { pageNum: 0, pageSize: 0 } }),
    });
  };
  let body;
  try {
    let r = await ask();
    if (r.status === 401) {
      let err = {};
      try { err = await r.json(); } catch { /* no body */ }
      if (err.errorCode === 2001 && err.data) { // the app's token refresh: a new token comes back; store it, ask again
        localStorage.setItem('jwt', err.data);
        r = await ask();
      } else {
        return { login: true };
      }
    }
    if (r.status === 401 || r.status === 403) return { login: true };
    if (!r.ok) return { status: r.status };
    body = await r.json();
  } catch (e) {
    return { status: String(e) };
  }
  if (!body || body.success !== true) {
    if (body && [4011, 4013].includes(body.errorCode)) return { login: true };
    return { unreadable: true }; // never record "no recalls" from an answer we don't understand
  }
  if (body.data == null) return { open: [], done: [] }; // success with no data: the app shows "No Data"
  if (!Array.isArray(body.data.list)) return { unreadable: true };
  const text = (v) => (v == null ? '' : String(v)).replace(/\s+/g, ' ').trim();
  const day = (v) => { const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(text(v)); return m ? `${m[3]}.${m[2]}.${m[1]}` : text(v); };
  const open = [];
  const done = [];
  for (const c of body.data.list) {
    const code = text(c.code);
    if (!code) continue;
    const finished = /^(y|yes|1|true)$/i.test(text(c.finished));
    if (finished || text(c.repairEndDate) || /settled/i.test(text(c.status))) { done.push(code); continue; }
    const bulletin = Array.isArray(c.attachmentList) ? c.attachmentList.map((a) => text(a?.attachmentName)).filter(Boolean) : [];
    const period = [day(c.startDate), day(c.closeDate)].filter(Boolean).join(' – ');
    const details = [text(c.recallTypeCodeName), period, text(c.status), ...bulletin].filter(Boolean).join('\n').slice(0, 2000);
    open.push({ code, title: (text(c.name) || code).slice(0, 200), details });
  }
  return { open, done };
}

/** In the page: the portal's own campaign search for one VIN, read there (self-contained: it runs in the page). */
async function checkVin(path, vin) {
  const fd = new FormData();
  fd.set('carlicensenumber', '');
  fd.set('chassisNumber', vin);
  fd.set('AsyncMethod', 'CampaignByVIN');
  let html;
  try {
    const r = await fetch(path, { method: 'POST', body: fd, credentials: 'same-origin' });
    if (!r.ok) return { status: r.status };
    html = await r.text();
  } catch (e) {
    return { status: String(e) };
  }
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const rows = [...doc.querySelectorAll('tr.rowCampaign')];
  if (!rows.length) {
    if (doc.querySelector('#login-username, input[name="LoginAction"], input[type="password"]')) return { login: true };
    if (/Antall:\s*0\b/.test(doc.body?.textContent || '')) return { open: [], done: [] };
    return { unreadable: true }; // never record "no recalls" from an answer we don't understand
  }
  const cell = (row, i) => (row.cells[i]?.textContent || '').replace(/\s+/g, ' ').trim();
  const byCode = new Map();
  for (const row of rows) {
    const code = (row.dataset.id || '').trim();
    if (!code) continue;
    const c = byCode.get(code) ?? { code, done: false, variants: [] };
    c.done = c.done || !!row.querySelector('[title="Utført"]') || !!cell(row, 8);
    c.variants.push({
      type: cell(row, 0), status: cell(row, 1), start: cell(row, 3), end: cell(row, 4), op: cell(row, 5), text: cell(row, 6),
    });
    byCode.set(code, c);
  }
  const open = [];
  const done = [];
  for (const c of byCode.values()) {
    if (c.done) { done.push(c.code); continue; }
    const first = c.variants[0];
    const title = [first.type, first.text].filter(Boolean).join(': ').slice(0, 200) || c.code;
    const details = [
      ...c.variants.map((x) => [x.op, x.text].filter(Boolean).join(' – ')),
      [first.status, first.start && `${first.start} – ${first.end}`].filter(Boolean).join(' · '),
    ].filter(Boolean).join('\n').slice(0, 2000);
    open.push({ code: c.code, title, details });
  }
  return { open, done };
}

// ---------------------------------------------------------------- progress (read by the popup)

let job = null;
const save = () => chrome.storage.local.set({ job });
const setStatus = (cls, key, ...args) => { job.status = { cls, key, args }; return save(); };
const addLine = (name, cls, parts) => { job.lines.push({ name, cls, parts }); return save(); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(tabId, origin, all) {
  const { base = '' } = await chrome.storage.local.get('base');
  job = { running: true, startedAt: Date.now(), lines: [], status: null };
  await setStatus('', 'Starting…');
  try {
    const cars = await carbonara(base, `/api/recall-helper/cars${all ? '?all=1' : ''}`);
    const onSite = (s) => { try { return !!s.url && new URL(s.url).origin === origin; } catch { return false; } };
    const mine = cars.map((c) => ({ ...c, source: c.sources.find(onSite) })).filter((c) => c.source);
    if (!mine.length) {
      await setStatus('', cars.some((c) => c.sources.some(onSite)) || !cars.length
        ? 'No cars need a recall check for this portal.'
        : 'This site is not one of Carbonara\'s recall sources (Settings → Recall sources).');
      return;
    }
    const probe = await inPage(tabId, probePage);
    if (probe?.kind === 'gws' && !probe.loggedIn) {
      await setStatus('bad', 'Stopped: log in to the portal and try again.');
      return;
    }
    if (probe?.kind === 'gws' && !probe.path) {
      await setStatus('bad', 'Reload the portal page (F5), then press "Check cars" again.');
      return;
    }
    if (!probe?.path || (probe.kind === 'async' && !probe.search)) {
      await setStatus('bad', 'This page is not the campaign search. Open the campaign page in the portal and log in.');
      return;
    }
    const check = probe.kind === 'gws' ? checkVinGws : checkVin;
    let checked = 0; let added = 0; let closed = 0;
    for (const [i, car] of mine.entries()) {
      await setStatus('', 'Checking car {0} of {1}…', i + 1, mine.length);
      const name = [car.registration_number || car.vin, [car.make, car.model].filter(Boolean).join(' ')].join(' · ');
      const answer = await inPage(tabId, check, [probe.path, car.vin]);
      if (answer?.login) {
        await addLine(name, 'bad', [{ key: 'log in to the portal first', args: [] }]);
        await setStatus('bad', 'Stopped: log in to the portal and try again.');
        return;
      }
      const error = !answer ? { key: 'portal error {0}', args: ['?'] }
        : answer.status !== undefined ? { key: 'portal error {0}', args: [answer.status] }
          : answer.unreadable ? { key: 'could not read the portal\'s answer', args: [] } : null;
      const saved = await carbonara(base, '/api/recall-helper/result', {
        vehicle_id: car.id, work_order_id: car.work_order_id ?? null, source_id: car.source.id,
        error: error ? error.key.replace('{0}', error.args[0] ?? '') : null,
        open: error ? [] : answer.open, done: error ? [] : answer.done,
      });
      if (error) {
        await addLine(name, 'bad', [error]);
      } else {
        checked += 1; added += saved.added; closed += saved.closed;
        await addLine(name, saved.open ? 'warn' : 'good', [
          saved.open ? { key: '{0} open recall(s)', args: [saved.open] } : { key: 'no open recalls', args: [] },
          saved.added ? { key: '{0} new', args: [saved.added] } : null,
          saved.closed ? { key: '{0} closed as done', args: [saved.closed] } : null,
        ].filter(Boolean));
      }
      if (i < mine.length - 1) await sleep(PAUSE_MS);
    }
    await setStatus('good', 'Done: {0} checked, {1} new recall(s), {2} closed.', checked, added, closed);
  } catch (e) {
    await setStatus('bad', e instanceof Problem ? e.key : String(e.message || e), ...(e.args || []));
  } finally {
    job.running = false;
    await save();
  }
}

chrome.runtime.onMessage.addListener((msg, _sender, reply) => {
  if (msg?.type === 'addFromAd') {
    if (adJob?.running) { reply({ started: false }); return false; }
    addFromAd(msg.car, msg.pics || []);
    reply({ started: true });
    return false;
  }
  if (msg?.type === 'photosDenied') {
    if (adJob) adJob.photosDenied = true;
    return false;
  }
  if (msg?.type !== 'run') return false;
  if (job?.running) { reply({ started: false }); return false; } // one check at a time
  run(msg.tabId, msg.origin, !!msg.all);
  reply({ started: true });
  return false;
});

// ---------------------------------------------------------------- a new car from its finn.no ad (1.5.1)
// Runs here, not in the popup: Chrome's "allow access to the photos?" question closes the popup, and in 1.5.0 that
// stopped everything before the car reached Carbonara. Progress in chrome.storage.local "adJob" (the popup shows it).

let adJob = null;
const saveAd = () => chrome.storage.local.set({ adJob });

/** Waits (up to a minute) for the person to answer Chrome's question about the photos' site. */
async function photosAllowed(origins) {
  for (let i = 0; i < 60; i += 1) {
    if (await chrome.permissions.contains({ origins })) return true;
    if (adJob.photosDenied) return false;
    await sleep(1000);
  }
  return false;
}

async function addFromAd(car, pics) {
  adJob = { code: car.finn_code, running: true, startedAt: Date.now(), status: { cls: '', key: 'Adding the car…', args: [] } };
  const { base = '' } = await chrome.storage.local.get('base');
  await saveAd();
  try {
    const created = await carbonara(base, '/api/vehicles/from-ad', car);
    adJob.id = created.id;
    let copied = 0;
    const origins = [...new Set(pics.map((u) => { try { return `${new URL(u).origin}/*`; } catch { return null; } }))].filter(Boolean);
    if (pics.length && await photosAllowed(origins)) {
      for (const [i, src] of pics.entries()) {
        adJob.status = { cls: '', key: 'Copying photo {0} of {1}…', args: [i + 1, pics.length] };
        await saveAd();
        try {
          const blob = await (await fetch(src)).blob();
          const fd = new FormData();
          fd.append('file', blob, `photo-${i + 1}.jpg`);
          fd.append('source', 'finn');
          const r = await fetch(`${base}/api/vehicles/${created.id}/photos`, { method: 'POST', credentials: 'include', body: fd });
          if (r.ok) copied += 1;
        } catch { /* skip this one */ }
      }
    }
    adJob.status = { cls: 'good', key: 'Added to Carbonara with {0} photo(s). ', args: [copied] };
  } catch (e) {
    adJob.status = { cls: 'bad', key: e instanceof Problem ? e.key : String(e.message || e), args: e.args || [] };
  } finally {
    adJob.running = false;
    await saveAd();
  }
}
