import { lang } from './i18n.js';

// Small DOM + API helpers shared by all views. No framework, no build step.

export class ApiError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

async function request(method, path, body) {
  const opts = { method, headers: {} };
  if (body instanceof FormData) {
    opts.body = body;
  } else if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch('/api' + path, opts);
  } catch {
    throw new ApiError(0, 'Cannot reach the server. Check the network connection.');
  }
  if (res.status === 401 && !path.startsWith('/auth/')) {
    // Session expired or logged out elsewhere: show the login screen.
    window.dispatchEvent(new CustomEvent('carbonara:logged-out'));
  }
  if (!res.ok) {
    let msg = res.statusText || `Error ${res.status}`;
    try {
      const j = await res.json();
      if (typeof j.detail === 'string') msg = j.detail;
      else if (Array.isArray(j.detail)) msg = j.detail.map((d) => `${d.loc?.slice(-1)[0] ?? ''}: ${d.msg}`).join('; ');
    } catch { /* not JSON */ }
    throw new ApiError(res.status, msg);
  }
  return res.status === 204 ? null : res.json();
}

/** The logged-in staff member ({id, name, is_admin, …}); set by app.js. */
export const session = { me: null };

/** Does the user's team give them this top menu item? (server: auth.menu_for; Today and private messages always.)
 *  Only hides menu items and blocks pages in the app; the server doesn't lock the data. */
export const canSee = (nav) => !session.me || nav === 'today' || nav === 'messages' || nav === 'notes'
  || nav === 'hours' // #/hours: admins see everyone's work hours, others their own (0.80.8; not a menu item)
  || (session.me.menu ?? []).includes(nav);

export const api = {
  get: (p) => request('GET', p),
  post: (p, b) => request('POST', p, b ?? {}),
  postForm: (p, fd) => request('POST', p, fd),
  patch: (p, b) => request('PATCH', p, b),
  put: (p, b) => request('PUT', p, b),
  del: (p) => request('DELETE', p),
};

// ---------------------------------------------------------------- DOM helpers

function setProps(el, props) {
  for (const [k, v] of Object.entries(props || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.setAttribute('class', v);
    else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === 'value' && 'value' in el && !(el instanceof SVGElement)) el.value = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else el.setAttribute(k, v === true ? '' : v);
  }
}

function addChildren(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
}

/** Like el.append(), but skips null/false and unpacks arrays (the DOM's own
 *  append()/replaceChildren() would print them as "null" / "[object …]"). */
export function append(el, ...children) {
  addChildren(el, children);
  return el;
}

/** h('div', {class: 'x', onClick}, ...children) */
export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  addChildren(el, children); // children first so <select value> works
  setProps(el, props);
  return el;
}

/** SVG variant of h() */
export function s(tag, props, ...children) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  addChildren(el, children);
  setProps(el, props);
  return el;
}

// ---------------------------------------------------------------- feedback

/** 0.88.5 (the user's report): an open dialog (showModal) sits in the browser's top layer, above any z-index, so toasts
 *  were drawn under its dark backdrop. The toast box is a popover now (also top layer), shown again for every toast so
 *  it is the newest, topmost layer; browsers without popovers get the box moved into the open dialog instead. */
const POPOVER = typeof HTMLElement !== 'undefined' && 'popover' in HTMLElement.prototype;
function toastBox() {
  let box = document.getElementById('toasts');
  if (!box) {
    box = h('div', { id: 'toasts', 'aria-live': 'polite' });
    if (POPOVER) box.popover = 'manual';
    document.body.append(box);
  }
  if (POPOVER) {
    try {
      if (box.matches(':popover-open')) box.hidePopover();
      box.showPopover();
    } catch { /* not connected / not supported: shown in place */ }
  } else {
    const host = [...document.querySelectorAll('dialog[open]')].pop() || document.body;
    if (box.parentNode !== host) host.append(box);
  }
  return box;
}

export function toast(message, type = 'info') {
  const box = toastBox();
  const t = h('div', { class: `toast ${type}` }, message);
  box.append(t);
  setTimeout(() => t.classList.add('out'), type === 'error' ? 6000 : 2500);
  setTimeout(() => {
    t.remove();
    if (POPOVER && !box.childElementCount) { try { box.hidePopover(); } catch { /* already hidden */ } }
  }, type === 'error' ? 6500 : 3000);
}

export function showError(err) {
  console.error(err);
  toast(err?.message || String(err), 'error');
}

/** Run an async action with a busy state on a button. */
export async function busy(button, fn) {
  const label = button.textContent;
  button.disabled = true;
  button.classList.add('busy');
  try {
    return await fn();
  } catch (err) {
    showError(err);
  } finally {
    button.disabled = false;
    button.classList.remove('busy');
    button.textContent = label;
  }
}

/** Modal dialog. Returns {dialog, close}. */
/** `doc: true` for a printable document: its title bar is left off the printout. */
export function openDialog(title, body, { wide = false, doc = false } = {}) {
  const dialog = h('dialog', { class: [wide ? 'wide' : '', doc ? 'doc-dialog' : ''].filter(Boolean).join(' ') },
    h('div', { class: 'dialog-head' },
      h('h2', {}, title),
      h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Close', onClick: () => close() }, '✕')),
    body);
  const close = () => { dialog.close(); dialog.remove(); };
  dialog.addEventListener('cancel', (e) => { e.preventDefault(); close(); });
  document.body.append(dialog);
  dialog.showModal();
  return { dialog, close };
}

/** "Correct VIN" (0.86.0, the user's rule): a VIN is the car's identity and is never typed over. A VIN typed wrong is
 *  replaced only by the one Statens vegvesen has for the registration number typed here (the car must be registered;
 *  the server checks it is the car's own reg. no. and that the VINs differ by a typing error, not a different car).
 *  `url` = the car's …/vin-correction; onDone gets the server's answer. */
export function vinCorrectionDialog(url, car, onDone) {
  const reg = upperInput({ placeholder: car.registration_number || 'AB12345', maxlength: 12, required: true });
  const result = h('div');
  const look = h('button', { class: 'btn primary', type: 'submit' }, 'Look up at Statens vegvesen');
  const form = h('form', {},
    h('p', { class: 'muted' }, 'The VIN is the car\'s identity and can\'t be changed. If it was typed wrong, the right VIN is '
      + 'taken from Statens vegvesen by the car\'s registration number (only once the car is registered).'),
    h('div', { class: 'field' }, h('span', { class: 'muted small' }, 'VIN now'), h('div', { class: 'vin mono' }, car.vin || '–')),
    h('label', { class: 'field' }, h('span', {}, 'Registration number *'), reg),
    result,
    h('div', { class: 'actions' }, look));
  const { close } = openDialog('Correct VIN', form);
  reg.focus();
  reg.addEventListener('input', () => { result.replaceChildren(); look.hidden = false; });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    busy(look, async () => {
      const found = await api.post(url, { registration_number: reg.value, confirm: false });
      const use = h('button', { class: 'btn primary', type: 'button' }, 'Use this VIN');
      use.addEventListener('click', () => busy(use, async () => {
        const answer = await api.post(url, { registration_number: reg.value, confirm: true });
        close();
        toast('VIN corrected', 'success');
        if (onDone) await onDone(answer);
      }));
      look.hidden = true;
      result.replaceChildren(h('div', { class: 'notice info' },
        h('div', {}, h('strong', {}, 'Statens vegvesen'), ' · ', h('span', { class: 'mono' }, found.registration_number),
          found.make || found.model ? h('span', { translate: 'no' }, ` · ${[found.make, found.model].filter(Boolean).join(' ')}`) : null),
        h('div', {}, h('span', { class: 'muted small' }, 'VIN now: '), h('span', { class: 'vin mono' }, found.old_vin || '–')),
        h('div', {}, h('span', { class: 'muted small' }, 'Correct VIN: '), h('strong', { class: 'vin mono' }, found.vin))),
      h('div', { class: 'actions' }, use));
    });
  });
}

/** "ⓘ Description" (0.86.6–0.88.1): a button for a list page's head and a panel (full width under the head) that
 *  explains every badge the list can show. `groups` = [[title, [[sample, text], …]], …]; `note` = a line at the end.
 *  Used on Work orders, Parts orders and Cars in stock. Returns {button, panel}. */
export function descriptionGuide(groups, note = null) {
  const panel = h('div', { class: 'card bg-panel no-print', hidden: true },
    groups.map(([title, rows]) => [h('h3', {}, title), h('ul', { class: 'bg-list' }, rows.map(([sample, text]) =>
      h('li', {}, h('span', { class: 'bg-sample' }, sample), h('span', { class: 'bg-text' }, text))))]),
    note ? h('p', { class: 'muted small' }, note) : null);
  const button = h('button', { class: 'btn bg-button no-print', type: 'button', 'aria-expanded': 'false' }, 'ⓘ Description');
  button.addEventListener('click', () => {
    panel.hidden = !panel.hidden;
    button.setAttribute('aria-expanded', String(!panel.hidden));
    button.classList.toggle('active', !panel.hidden);
  });
  return { button, panel };
}

/** Hidden <input type=file> that opens the camera on phones/tablets. */
export function cameraPicker(onFile) {
  const input = h('input', {
    type: 'file', accept: 'image/*', capture: 'environment', hidden: true,
    onChange: () => { const f = input.files[0]; input.value = ''; if (f) onFile(f); },
  });
  document.body.append(input);
  return { open: () => input.click(), remove: () => input.remove() };
}

export const photoUrl = (id, variant = 'thumb') => `/api/photos/${id}/${variant}`;

export function viewPhoto(id, title = 'Photo') {
  openDialog(title, h('div', { class: 'photo-view' },
    h('img', { src: photoUrl(id, 'display'), alt: title }),
    h('a', { href: photoUrl(id, 'original'), target: '_blank', rel: 'noopener', class: 'muted' }, 'Open original')),
  { wide: true });
}

// ---------------------------------------------------------------- formatting

// All dates/times are shown in Norwegian standard, 24-hour, Oslo time,
// regardless of the device's language settings: "08.11.2026 00:48".
// (The header clock: the weekday in the user's language, then dd.mm.yyyy and the time, 0.52.2.)
const TZ = 'Europe/Oslo';
const fmtTime = new Intl.DateTimeFormat('nb-NO', { timeZone: TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
const fmtWeekday = new Intl.DateTimeFormat(lang === 'no' ? 'nb-NO' : 'en-GB', { timeZone: TZ, weekday: 'long' });
const fmtParts = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, day: '2-digit', month: '2-digit', year: 'numeric' });

/** dd.mm.yyyy in Oslo time, built from parts so no locale can change the order. */
function fmtDay(d) {
  const p = Object.fromEntries(fmtParts.formatToParts(d).map(({ type, value }) => [type, value]));
  return `${p.day}.${p.month}.${p.year}`;
}

/** With time: "08.11.2026 00:48". Date only: "08.11.2026". */
export function fmtDate(iso, withTime = true) {
  if (!iso) return '–';
  // A bare date ("2027-03-27") is a calendar day, not a moment: format it as-is.
  if (typeof iso === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(iso)) {
    const [y, m, d] = iso.split('-');
    return `${d}.${m}.${y}`;
  }
  const d = iso instanceof Date ? iso : new Date(iso);
  if (Number.isNaN(d.getTime())) return String(iso);
  return withTime ? `${fmtDay(d)} ${fmtTime.format(d)}` : fmtDay(d);
}

// ---------------------------------------------------------------- date / time inputs
// The browser's own <input type=date/time> follow the device language (e.g.
// mm/dd/yyyy and AM/PM on an English phone). These always show dd.mm.yyyy and
// 24-hour HH:MM. `.value` is ISO (YYYY-MM-DD / HH:MM) like the native inputs,
// and `.id`, `.disabled`, change/input events work the same.

const pad2 = (n) => String(n).padStart(2, '0');

/** "9.11.2026", "09112026", "9/11/2026", "2026-11-09" -> "2026-11-09"; '' if empty; null if invalid. */
export function parseDate(text) {
  const s = String(text ?? '').trim();
  if (!s) return '';
  let d, m, y;
  let r;
  if ((r = s.match(/^(\d{4})-(\d{1,2})-(\d{1,2})$/))) [, y, m, d] = r;
  else if ((r = s.match(/^(\d{1,2})[.\/\-\s](\d{1,2})[.\/\-\s](\d{2}|\d{4})$/))) [, d, m, y] = r;
  else if ((r = s.match(/^(\d{2})(\d{2})(\d{4})$/))) [, d, m, y] = r;
  else return null;
  y = Number(y.length === 2 ? `20${y}` : y);
  const dt = new Date(Date.UTC(y, Number(m) - 1, Number(d)));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== Number(m) - 1 || dt.getUTCDate() !== Number(d)) return null;
  return `${y}-${pad2(m)}-${pad2(d)}`;
}

/** "8", "800", "0800", "8:00", "8.00", "14:30" -> "08:00"/"14:30"; '' if empty; null if invalid. */
export function parseTime(text) {
  const s = String(text ?? '').trim();
  if (!s) return '';
  const r = s.match(/^(\d{1,2})(?:[:.\s]?(\d{2}))?$/);
  if (!r) return null;
  const hh = Number(r[1]);
  const mm = Number(r[2] ?? 0);
  return hh <= 23 && mm <= 59 ? `${pad2(hh)}:${pad2(mm)}` : null;
}

const isoToNo = (iso) => (iso ? iso.split('-').reverse().join('.') : '');

/** Wraps a visible text field so it behaves like a native input with an ISO `.value`. */
function wrapField(wrap, text, controls, toIso, fromIso) {
  Object.defineProperty(wrap, 'value', {
    get: () => { const v = toIso(text.value); return v ?? text.value; },
    set: (v) => { text.value = fromIso(v ?? ''); text.setCustomValidity(''); },
  });
  Object.defineProperty(wrap, 'id', { get: () => text.id, set: (v) => { text.id = v; } });
  Object.defineProperty(wrap, 'disabled', {
    get: () => text.disabled,
    set: (v) => { text.disabled = !!v; controls.forEach((c) => { c.disabled = !!v; }); },
  });
  wrap.focus = () => text.focus();
  return wrap;
}

/** Date field: dd.mm.yyyy, with a 📅 button that opens the device's calendar. */
export function dateInput({ value = '', min, max, required = false, id } = {}) {
  const text = h('input', {
    type: 'text', class: 'dt-text', inputmode: 'numeric', autocomplete: 'off', maxlength: 10,
    placeholder: 'dd.mm.yyyy', required, id, value: isoToNo(value),
  });
  const picker = h('input', { type: 'date', class: 'dt-native', tabindex: '-1', 'aria-hidden': 'true', min, max, value });
  const btn = h('button', {
    class: 'dt-btn', type: 'button', 'aria-label': 'Open calendar', title: 'Calendar',
    onClick: () => {
      picker.value = parseDate(text.value) || '';
      try { picker.showPicker(); } catch { picker.focus(); picker.click(); }
    },
  }, '📅');
  const check = () => {
    const iso = parseDate(text.value);
    let msg = '';
    if (iso === null) msg = 'Use the format dd.mm.yyyy';
    else if (iso && min && iso < min) msg = `Not before ${isoToNo(min)}`;
    else if (iso && max && iso > max) msg = `Not after ${isoToNo(max)}`;
    text.setCustomValidity(msg);
    if (iso) text.value = isoToNo(iso);
    return !msg;
  };
  // Runs before listeners on the wrapper: an invalid date never reaches them.
  text.addEventListener('change', (e) => { if (!check()) { e.stopPropagation(); text.reportValidity(); } });
  picker.addEventListener('change', (e) => {
    e.stopPropagation();
    text.value = isoToNo(picker.value);
    text.dispatchEvent(new Event('input', { bubbles: true }));
    text.dispatchEvent(new Event('change', { bubbles: true }));
  });
  const wrap = h('span', { class: 'dt-field' }, text, btn, picker);
  return wrapField(wrap, text, [btn], parseDate, isoToNo);
}

/** Time field: 24-hour HH:MM (typing "800" or "8" gives 08:00). */
export function timeInput({ value = '', required = false, id } = {}) {
  const text = h('input', {
    type: 'text', class: 'dt-text dt-time', inputmode: 'numeric', autocomplete: 'off', maxlength: 5,
    placeholder: 'hh:mm', required, id, value: value ? value.slice(0, 5) : '',
  });
  text.addEventListener('change', (e) => {
    const t = parseTime(text.value);
    text.setCustomValidity(t === null ? 'Use 24-hour time, e.g. 08:00 or 14:30' : '');
    if (t === null) { e.stopPropagation(); text.reportValidity(); } else text.value = t;
  });
  const wrap = h('span', { class: 'dt-field' }, text);
  return wrapField(wrap, text, [], parseTime, (v) => (v || '').slice(0, 5));
}

/** Today's date in Oslo as YYYY-MM-DD (not UTC: right also just after midnight). */
export function osloTodayIso() {
  return new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date());
}

/** Today's date in Oslo as [year, month, day]. */
export function osloToday() {
  const [y, m, d] = new Intl.DateTimeFormat('en-CA', { timeZone: TZ }).format(new Date()).split('-').map(Number);
  return [y, m, d];
}

// ---------------------------------------------------------------- status badges

const EU_WARN_DAYS = 60; // amber from this many days before the deadline
const EU_RED_DAYS = 1;   // red from this many days before the deadline
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Whole days from today (Oslo) until an ISO date; negative when passed. */
export function daysUntil(iso) {
  if (!iso) return null;
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  const [ty, tm, td] = osloToday();
  return Math.round((Date.UTC(y, m - 1, d) - Date.UTC(ty, tm - 1, td)) / 86400000);
}

/** EU-kontroll: red within EU_RED_DAYS or passed, amber within EU_WARN_DAYS, green otherwise. */
export function euStatus(due) {
  const days = daysUntil(due);
  if (days == null) return null;
  if (days < 0) return { cls: 'bad', days, text: `Overdue by ${plural(-days, 'day')}` };
  if (days <= EU_RED_DAYS) {
    return { cls: 'bad', days, text: days === 0 ? 'Due today' : days === 1 ? 'Due tomorrow' : `Due in ${days} days` };
  }
  if (days <= EU_WARN_DAYS) return { cls: 'warn', days, text: `Due in ${plural(days, 'day')}` };
  return { cls: 'good', days, text: 'Valid' };
}

/** Summer / winter wheels on a car (vehicles.wheels, rental_cars.wheels). */
export const WHEELS = { summer: 'Summer wheels', winter: 'Winter wheels' };

/** The server's tyre_warning ({level, kind, date}) as one sentence (one string, so it translates). */
export function tyreText(w) {
  if (!w) return '';
  const d = fmtDate(w.date, false);
  if (w.kind === 'summer_in_season') return `Summer wheels – studded tyre season since ${d}`;
  if (w.kind === 'summer_soon') return `Summer wheels – studded tyre season starts ${d}`;
  return `Winter wheels – studded tyre season ended ${d}`;
}

/** Red / amber badge for summer wheels, a plain (neutral) one for winter wheels after the season.
 *  Short (0.85.5, the user's rule): "On summer wheels" / "On winter wheels"; the full sentence on hover. */
export const tyreBadge = (w) => (w
  ? h('span', { class: `badge ${w.level === 'info' ? '' : w.level}`.trim(), title: tyreText(w) },
    String(w.kind).startsWith('summer') ? 'On summer wheels' : 'On winter wheels') : null);

/** "Not recorded / Summer wheels / Winter wheels"; onChange gets 'summer', 'winter' or null. */
export function wheelsSelect(value, onChange, attrs = {}) {
  const sel = h('select', attrs, h('option', { value: '' }, 'Not recorded'),
    Object.entries(WHEELS).map(([k, l]) => h('option', { value: k }, l)));
  sel.value = value ?? '';
  if (onChange) sel.addEventListener('change', () => onChange(sel.value || null));
  return sel;
}

/** Registration: amber when not registered, red when Vegvesen says anything
 *  other than registered (deregistered, scrapped…), green when registered. */
export function regStatus(markedAt, code, name) {
  if (!markedAt) return { cls: 'warn', text: 'Not registered' };
  if (!code) return { cls: '', text: 'Registered · awaiting data' };
  if (code === 'REGISTRERT') {
    return { cls: 'good', text: 'Registered' }; // 0.85.5: no "(Påregistrert)" etc. (the user's rule)
  }
  return { cls: 'bad', text: name || code };
}

/** Yearly service, "± a month": green until a month before the due date, amber
 *  from a month before to a month after, red after that. */
const SERVICE_WINDOW_DAYS = 31;
export function serviceStatus(service) {
  const days = daysUntil(service?.due);
  if (days == null) return null;
  if (days < -SERVICE_WINDOW_DAYS) return { cls: 'bad', days, text: `Service overdue by ${plural(-days, 'day')}` };
  if (days < 0) return { cls: 'warn', days, text: `Service due (${plural(-days, 'day')} ago)` };
  if (days <= SERVICE_WINDOW_DAYS) return { cls: 'warn', days, text: days === 0 ? 'Service due today' : `Service due in ${plural(days, 'day')}` };
  return { cls: 'good', days, text: 'Service OK' };
}

export const CONDITION = { new: 'New from factory', used: 'Used' };

/** The car's ad on finn.no (FINN redirects old ad URLs to this one too). */
export const finnUrl = (code) => `https://www.finn.no/mobility/item/${encodeURIComponent(code)}`;
export const finnLink = (code, text = 'Available on finn.no ↗') =>
  h('a', { class: 'finn-link', href: finnUrl(code), target: '_blank', rel: 'noopener noreferrer' }, text);

/** VIN in monospace, with the character at `pos` (1-based) highlighted. */
export function vinWithDiff(vin, pos = null) {
  if (!pos) return h('span', { class: 'mono' }, vin);
  return h('span', { class: 'mono' }, vin.slice(0, pos - 1), h('mark', { class: 'vin-diff' }, vin[pos - 1]), vin.slice(pos));
}

/** Warning for cars that may be this same car (same reg. no, or a VIN one
 *  character away). Never blocks; `onUseVin(vin)` adds a "Use this VIN" button. */
export function duplicateNotice(list, { onUseVin = null } = {}) {
  if (!list?.length) return null;
  const link = (d) => h('a', { href: `#/vehicles/${d.id}` }, vehicleTitle(d));
  return h('div', { class: 'card notice warn dup-notice' },
    h('strong', {}, list.length === 1 ? 'Possible duplicate' : 'Possible duplicates'),
    h('ul', { class: 'plain' }, list.map((d) => h('li', {},
      d.reason === 'same_reg'
        ? [`Reg. no ${d.registration_number} is already on `, link(d), ' (VIN ', vinWithDiff(d.vin), '). Same car with a mistyped VIN?']
        : ['Almost the same VIN is already in Carbonara: ', vinWithDiff(d.vin, d.diff_pos), ' on ', link(d),
          d.diff_pos ? ` — only character ${d.diff_pos} differs.` : '.',
          onUseVin ? h('button', { class: 'link', type: 'button', onClick: () => onUseVin(d.vin) }, ' Use this VIN') : null]))));
}

export const badge = (st, prefix = '') => st && h('span', { class: `badge ${st.cls}` }, prefix + st.text);

const capFirst = (s) => s.charAt(0).toUpperCase() + s.slice(1);

/** Live clock: keeps `el` showing the current time, weekday and date, updated on the minute. */
export function startClock(el) {
  const tick = () => {
    const now = new Date();
    el.replaceChildren(
      // Weekday and dd.mm.yyyy, then the time on the right (0.52.2, the user's request).
      h('span', { class: 'clock-date' }, `${capFirst(fmtWeekday.format(now))} ${fmtDate(now, false)}`),
      h('span', { class: 'clock-time' }, fmtTime.format(now)));
    setTimeout(tick, 60000 - (now.getSeconds() * 1000 + now.getMilliseconds()) + 50);
  };
  tick();
}

// Norwegian number format: 119 782 km (space as thousands separator).
export const fmtKm = (n) => (n == null ? '–' : `${Number(n).toLocaleString('nb-NO')} km`);
/** Kroner in Norwegian format: 289900 -> "289 900 kr". */
export const fmtKr = (n) => (n == null ? '–' : `${Number(n).toLocaleString('nb-NO')} kr`);

export const STATUS = {
  intake: 'Arrival inspection',
  in_storage: 'In storage',
  off_site: 'Off site',
  in_progress: 'In progress',
  completed: 'Completed',
  cancelled: 'Cancelled',
};

/** "BRUKTBILREKKE — Front row (12/20)" for spot pickers. */
export const spotLabel = (l) => `${l.code}${l.description ? ` — ${l.description}` : ''}`
  + ` (${l.vehicle_count ?? 0}${l.capacity ? `/${l.capacity}` : ''} ${(l.vehicle_count === 1 && !l.capacity) ? 'car' : 'cars'})`;

export const FUEL_TYPES = ['Petrol', 'Diesel', 'Hybrid', 'Plug-in hybrid', 'Electric', 'LPG', 'CNG', 'Hydrogen'];

export const pill = (status) => h('span', { class: `pill st-${status}` }, STATUS[status] ?? status);

export const vehicleTitle = (v) =>
  [v.make, v.model, v.model_year && `(${v.model_year})`].filter(Boolean).join(' ') || 'Unknown vehicle';

/** PDI done and the car hasn't left (server: common.READY_SQL). */
export const readyBadge = (v) => (v.ready_for_delivery
  ? h('span', { class: 'badge good' }, '✓ Ready for registration and delivery') : null);

/** 'anne-lise berg' -> 'Anne-Lise Berg' (the server does the same). The rest is kept as typed. */
export const capName = (s) => String(s ?? '').replace(/(^|[\s-])(\p{Ll})/gu, (_, sep, ch) => sep + ch.toUpperCase());

/** A text input for a person's name that capitalizes as you type (first letter, and after a space or "-").
 *  Phone/tablet keyboards (Gboard etc.) "compose" the word being typed and overwrite a value changed
 *  meanwhile, so the fix waits for the word to be finished (compositionend), and runs again on blur. */
export function nameInput(attrs = {}) {
  const input = h('input', { type: 'text', autocapitalize: 'words', autocomplete: 'off', ...attrs });
  const fix = () => {
    const fixed = capName(input.value);
    if (fixed === input.value) return;
    const focused = document.activeElement === input;
    const pos = input.selectionStart; // same length, so the cursor can stay put
    input.value = fixed;
    if (focused && pos != null) input.setSelectionRange(pos, pos);
  };
  input.addEventListener('input', (e) => { if (!e.isComposing) fix(); });
  input.addEventListener('compositionend', () => setTimeout(fix, 0)); // after the keyboard's own last input
  input.addEventListener('blur', fix);
  return input;
}

/** A text input that turns what is typed into capital letters (part numbers), like nameInput above. */
export function upperInput(attrs = {}) {
  const input = h('input', { type: 'text', autocapitalize: 'characters', autocomplete: 'off', spellcheck: 'false', ...attrs });
  const fix = () => {
    const fixed = input.value.toUpperCase();
    if (fixed === input.value) return;
    const focused = document.activeElement === input;
    const pos = input.selectionStart;
    input.value = fixed;
    if (focused && pos != null) input.setSelectionRange(pos, pos);
  };
  input.addEventListener('input', (e) => { if (!e.isComposing) fix(); });
  input.addEventListener('compositionend', () => setTimeout(fix, 0));
  input.addEventListener('blur', fix);
  return input;
}

/** "MG ZS EV (2020) · EB82655" */
export const carText = (c) => [vehicleTitle(c), c.registration_number].filter(Boolean).join(' · ');

// Board lists (Today page, PDI page): a card with a heading + count and rows
// of cars, each with its details on the line below.
// Can the logged-in user open this page (team menu)? app.js sets the check from its route table;
// links to pages a team can't see are shown as plain text instead (no "Not available" page).
let routeCheck = () => true;
export const setRouteCheck = (fn) => { routeCheck = fn; };
export const canOpen = (href) => !href || routeCheck(href);

/** A car in a PDI list (Today, PDI page, the 🔔 bar): its order on the PDI orders page (0.33.19, the
 *  user's rule), or the car page for teams that don't see PDI orders. */
export const pdiCarHref = (vehicleId) => (canSee('pdi_orders')
  ? `#/pdi-orders?car=${vehicleId}` : `#/vehicles/${vehicleId}`);

export function boardRow(href, title, meta, cls = '') {
  return h(href && canOpen(href) ? 'a' : 'div', { class: `today-row ${cls}`, href: href && canOpen(href) ? href : null },
    h('span', { class: 'today-title' }, title),
    h('span', { class: 'today-meta muted small' }, meta));
}

export function boardBlock(icon, title, rows, { cls = '', empty = null, more = null } = {}) {
  if (!rows.length && !empty) return null;
  return h('section', { class: `card today-block ${cls}` },
    h('h2', {}, `${icon} ${title}`, rows.length ? h('span', { class: 'count' }, rows.length) : null),
    rows.length ? h('div', { class: 'today-rows' }, rows) : h('p', { class: 'empty' }, empty),
    more);
}

// ---------------------------------------------------------------- VIN (client-side mirror of vinlib.py)

const TRANSLIT = { A: 1, B: 2, C: 3, D: 4, E: 5, F: 6, G: 7, H: 8, J: 1, K: 2, L: 3, M: 4, N: 5, P: 7, R: 9, S: 2, T: 3, U: 4, V: 5, W: 6, X: 7, Y: 8, Z: 9 };
const WEIGHTS = [8, 7, 6, 5, 4, 3, 2, 10, 0, 9, 8, 7, 6, 5, 4, 3, 2];
export const normalizeVin = (v) => (v || '').toUpperCase().replace(/[\s\-.]/g, '');
export const vinFormatOk = (v) => /^[A-HJ-NPR-Z0-9]{17}$/.test(v);
export function vinCheckDigitOk(v) {
  if (!vinFormatOk(v)) return false;
  const sum = [...v].reduce((acc, c, i) => acc + (/\d/.test(c) ? +c : TRANSLIT[c]) * WEIGHTS[i], 0);
  const r = sum % 11;
  return v[8] === (r === 10 ? 'X' : String(r));
}

// ---------------------------------------------------------------- local prefs

const INSPECTOR_KEY = 'carbonara.inspectorId';
export function getInspectorId() {
  try { return localStorage.getItem(INSPECTOR_KEY) || ''; } catch { return ''; }
}
export function setInspectorId(id) {
  try { localStorage.setItem(INSPECTOR_KEY, String(id)); } catch { /* private mode */ }
}

// Theme: 'auto' (follow the device), 'light' or 'dark'. Saved on the account
// and in localStorage, so the script in index.html can set it before the first
// paint. <html data-theme> always holds the resolved 'light' / 'dark'.
const THEME_KEY = 'carbonara.theme';
const darkQuery = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
export let theme = (() => {
  try { const t = localStorage.getItem(THEME_KEY); if (['auto', 'light', 'dark'].includes(t)) return t; } catch { /* private mode */ }
  return 'auto';
})();
function resolveTheme() {
  const dark = theme === 'dark' || (theme === 'auto' && !!darkQuery?.matches);
  document.documentElement.setAttribute('data-theme', dark ? 'dark' : 'light');
  // Phone browser bar colour = the top bar (--topbar in app.css).
  document.querySelector('meta[name=theme-color]')?.setAttribute('content', dark ? '#272522' : '#EFE8D4');
}
export function applyTheme(t) {
  theme = ['light', 'dark'].includes(t) ? t : 'auto';
  try { localStorage.setItem(THEME_KEY, theme); } catch { /* private mode */ }
  resolveTheme();
}
// "Same as device" follows the device when it switches (e.g. automatic dark mode at night).
darkQuery?.addEventListener?.('change', resolveTheme);
resolveTheme();

// ---------------------------------------------------------------- sortable list tables (0.80.13)

const collator = new Intl.Collator('nb-NO', { numeric: true, sensitivity: 'base' });
/** Compare two sort values: numbers as numbers, the rest as text (Norwegian order, "10" after "9"). */
const sortCmp = (a, b) => (typeof a === 'number' && typeof b === 'number' ? a - b : collator.compare(String(a), String(b)));

/** Makes a list table sortable (the user's request: newest on top, and the list can be flipped and sorted on other
 *  columns). `items` = the row objects, `renderRow(item)` = its <tr>, `keys[i]` = the sort value of column i
 *  (a function, or { v: function, first: 'asc' | 'desc' } for the direction of the first click; null = not
 *  sortable). Click a heading to sort by it, again to flip it; empty values always go last. The choice is remembered
 *  per list (`store`) in this browser. `initial` = [column, direction] before anything is chosen. */
export function sortTable(table, items, renderRow, keys, { store, initial = [0, 'desc'], server = null } = {}) {
  const tbody = table.querySelector('tbody');
  const ths = [...table.querySelectorAll('thead th')];
  // `server` (paged lists): { sort, dir, onSort(name, dir) }. The server sorts the whole list; `keys[i].name` is the
  // column's name there. The rows are drawn as they come.
  const fn = (k) => (server ? (k?.name ? () => 0 : null) : (typeof k === 'function' ? k : k?.v));
  let [col, dir] = initial;
  if (server) {
    col = keys.findIndex((k) => k?.name === server.sort);
    dir = server.dir || 'desc';
  } else {
    try {
      const saved = JSON.parse(localStorage.getItem(`carbonara.sort.${store}`) || 'null');
      if (Array.isArray(saved) && fn(keys[saved[0]])) [col, dir] = saved;
    } catch { /* nothing saved */ }
  }
  const draw = () => {
    const k = server ? null : fn(keys[col]);
    const list = k ? [...items].sort((a, b) => {
      const x = k(a); const y = k(b);
      const ex = x == null || x === ''; const ey = y == null || y === '';
      if (ex || ey) return ex === ey ? 0 : ex ? 1 : -1;
      return dir === 'asc' ? sortCmp(x, y) : sortCmp(y, x);
    }) : items;
    tbody.replaceChildren(...list.map(renderRow));
    ths.forEach((th, i) => {
      th.classList.toggle('sorted', i === col);
      if (fn(keys[i])) th.setAttribute('aria-sort', i === col ? (dir === 'asc' ? 'ascending' : 'descending') : 'none');
      th.dataset.arrow = i === col ? (dir === 'asc' ? '▲' : '▼') : '';
    });
  };
  ths.forEach((th, i) => {
    if (!fn(keys[i])) return;
    th.classList.add('sortable');
    th.tabIndex = 0;
    th.title = 'Sort';
    const pick = () => {
      if (col === i) dir = dir === 'asc' ? 'desc' : 'asc';
      else { col = i; dir = keys[i]?.first || 'asc'; }
      if (server) { server.onSort(keys[i].name, dir); return; }
      try { localStorage.setItem(`carbonara.sort.${store}`, JSON.stringify([col, dir])); } catch { /* private mode */ }
      draw();
    };
    th.addEventListener('click', pick);
    th.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(); } });
  });
  draw();
  return table;
}

// ---------------------------------------------------------------- paged lists (0.80.13)

export const PAGE_SIZES = [50, 100, 200];

/** A list's page / page size / sort from the address (`saved` = its URLSearchParams); the page size is also
 *  remembered per list in this browser (`store`). */
export function listState(saved, store) {
  let size = Number(saved.get('size'));
  if (!PAGE_SIZES.includes(size)) {
    try { size = Number(localStorage.getItem(`carbonara.pagesize.${store}`)); } catch { size = 0; }
    if (!PAGE_SIZES.includes(size)) size = PAGE_SIZES[0];
  }
  return { page: Math.max(1, Number(saved.get('page')) || 1), size, sort: saved.get('sort') || '', dir: saved.get('dir') || '' };
}

/** The list state as query pairs (left out when they are the defaults, so the address stays short). */
export function listParams(st) {
  return Object.entries({ page: st.page > 1 ? st.page : '', size: st.size !== PAGE_SIZES[0] ? st.size : '', sort: st.sort, dir: st.sort ? st.dir : '' })
    .filter(([, v]) => v);
}

/** "◀ Previous · Page 2 of 7 (321) · Next ▶ · Lines per page [50]" under a list. `data` = the server's
 *  {total, page, pages, size}; `onChange({page, size})`. Nothing for a list that fits one page at the smallest size. */
export function pager(data, store, onChange) {
  if (!data || data.total == null) return null;
  if (data.total <= PAGE_SIZES[0] && data.page <= 1) return null;
  const sizeSel = h('select', { 'aria-label': 'Lines per page' },
    PAGE_SIZES.map((n) => h('option', { value: n, selected: n === data.size }, String(n))));
  sizeSel.addEventListener('change', () => {
    const size = Number(sizeSel.value);
    try { localStorage.setItem(`carbonara.pagesize.${store}`, String(size)); } catch { /* private mode */ }
    onChange({ page: 1, size });
  });
  const first = (data.page - 1) * data.size + 1;
  const last = Math.min(data.total, data.page * data.size);
  return h('div', { class: 'pager no-print' },
    h('button', { class: 'btn small', type: 'button', disabled: data.page <= 1, onClick: () => onChange({ page: data.page - 1, size: data.size }) }, '◀ Previous'),
    h('span', {}, h('span', {}, `Page ${data.page} of ${data.pages}`), ' ', h('span', { class: 'muted small' }, `(${first}–${last} of ${data.total})`)),
    h('button', { class: 'btn small', type: 'button', disabled: data.page >= data.pages, onClick: () => onChange({ page: data.page + 1, size: data.size }) }, 'Next ▶'),
    h('label', { class: 'pager-size' }, h('span', {}, 'Lines per page'), sizeSel));
}

export function debounce(fn, ms) {
  let t;
  return (...args) => { clearTimeout(t); t = setTimeout(() => fn(...args), ms); };
}

// ---------------------------------------------------------------- folding cards (Settings, System)

/** Pages whose cards fold (0.48.5, the user's request): every card is closed until its heading is clicked, and the
 *  open ones are remembered per page in this browser, so a card stays open when the page redraws after a save.
 *  Cards without an h2 (notices) always show. Started once (app.js, after the translator), so it also covers cards
 *  drawn later and pages that redraw themselves. */
const FOLD_PAGES = ['#/settings', '#/system'];
const foldPage = () => {
  const page = (location.hash || '#/').split('?')[0];
  return FOLD_PAGES.includes(page) ? page : null;
};
const foldHead = (card) => card.querySelector(':scope > h2, :scope > .card-head h2');
// The heading's letters only ("Staff (5)" and "Staff (6)" are one card). The text is read after the translator,
// so the key is in the user's language.
const foldKey = (card) => (foldHead(card)?.textContent || '').replace(/[^\p{L} ]/gu, '').trim();
const openCards = (page) => {
  try { return new Set(JSON.parse(localStorage.getItem(`carbonara.open.${page}`) || '[]')); } catch { return new Set(); }
};

// Search on the fold pages (0.80.1, the user's request): one box under the page heading. Every word typed must be in
// a card's text (headings, labels, help texts, choices; in the user's language, since it reads the translated page).
// Matching cards open, the others are hidden; inside a card whose heading doesn't match, only the matching rows show.
const searchText = {};   // per page, so the box keeps its text when the page redraws after a save
const normText = (s) => (s || '').toLocaleLowerCase().replace(/\s+/g, ' ');
const hasAll = (text, words) => words.every((w) => text.includes(w));

function searchBox(root, page, apply) {
  let box = root.querySelector(':scope > .settings-search');
  if (box) return box;
  const input = h('input', { type: 'search', placeholder: 'Search the settings…', 'aria-label': 'Search the settings',
    autocomplete: 'off', value: searchText[page] || '' });
  input.addEventListener('input', () => { searchText[page] = input.value; apply(); });
  box = h('div', { class: 'settings-search no-print' }, input);
  const head = root.querySelector(':scope > .page-head, :scope > h1');
  if (head) head.after(box); else root.prepend(box);
  return box;
}

export function initFoldCards() {
  const root = document.getElementById('app');
  if (!root) return;
  const apply = () => {
    const page = foldPage();
    document.body.classList.toggle('fold-page', !!page);
    if (!page) return;
    // Only once the page has drawn its cards (not over the loading text or a "not allowed" notice alone).
    if (root.querySelector('section.card')) searchBox(root, page, apply);
    const words = normText(searchText[page]).split(' ').filter(Boolean);
    const open = openCards(page);
    root.querySelectorAll('section.card').forEach((card) => {
      const key = foldKey(card);
      card.classList.toggle('foldable', !!key);
      const rows = card.querySelectorAll('.sys-row, ul.rows > li');
      rows.forEach((r) => r.classList.remove('search-miss'));
      if (!words.length) {
        card.classList.remove('search-miss');
        card.classList.toggle('open', !key || open.has(key));
        return;
      }
      const hit = hasAll(normText(card.textContent), words);
      card.classList.toggle('search-miss', !hit);
      card.classList.toggle('open', hit || !key);
      if (hit && !hasAll(normText(foldHead(card)?.textContent), words)) {
        const any = [...rows].some((r) => hasAll(normText(r.textContent), words));
        if (any) rows.forEach((r) => r.classList.toggle('search-miss', !hasAll(normText(r.textContent), words)));
      }
    });
  };
  root.addEventListener('click', (e) => {
    const page = foldPage();
    const head = page && e.target.closest('section.card > h2, section.card > .card-head h2');
    if (!head) return;
    const card = head.closest('section.card');
    const key = foldKey(card);
    if (!key) return;
    const open = openCards(page);
    if (open.has(key)) open.delete(key); else open.add(key);
    try { localStorage.setItem(`carbonara.open.${page}`, JSON.stringify([...open])); } catch { /* private mode */ }
    card.classList.toggle('open', open.has(key));
  });
  new MutationObserver(apply).observe(root, { childList: true, subtree: true });
  window.addEventListener('hashchange', apply);
  apply();
}
