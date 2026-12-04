// Planner (0.51.0): one calendar per team. A line per person (and, from 0.55.0, per workshop place: lifts / bays); their
// work orders laid out over the working day, one after another, with breaks (hatched) and absences. Drag a job to move
// it (time and line), drag its right edge to change the estimate, drag a job from "Not planned" onto a line, or tap an
// empty spot. Everyone in the team can change it.
// 0.55.0 (the user's request, with a photo of their old booking system): the board fills the width of the screen, a
// month calendar to pick the day (coloured by how full it is), a chart of the next 7 working days, job types with
// colours (fill) + status marks (left edge, icons), a legend, and "Open in its own window" (#/planner?full=1: no top
// bar, refreshes itself every minute).
// Server: routers/planner.py; jobs are saved through PATCH /work-orders/{id}.
import {
  api, append, busy, canOpen, dateInput, debounce, fmtDate, h, nameInput, openDialog, osloTodayIso, session, showError, timeInput, toast,
} from '../ui.js';
import { lang } from '../i18n.js';
import { fmtDuration } from './hours.js';
import { jobTypeName, jobTypes, newWorkOrderDialog, partsReadyBar, placeClashWarning, woBadge } from './workorders.js';
import { mapWithPin, optText } from './deliveries.js';
import { lookupUrl } from './recalls.js';
import { prepTooLate } from './pdi.js';

const GAP = 14;          // between days
const SNAP = 15;         // minutes
const MIN_PX = 0.55;     // pixels per minute: below this the board scrolls sideways
const MAX_PX = 4;
const NAMES_W = 152;     // the names column (.pl-names)
const ROW_H = 52;        // one stacked row of jobs on a line
const ABSENCE = { holiday: 'Holiday', away: 'Away', course: 'Course', other: 'Other' };
const STATUS_MARK = { open: 'Open', in_progress: 'In progress', done: 'Done', invoiced: 'Invoiced' };
const DAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

const pad = (n) => String(n).padStart(2, '0');
const hhmm = (min) => `${pad(Math.floor(min / 60))}:${pad(min % 60)}`;
const isoNo = (iso) => iso.split('-').reverse().join('.');
const addDays = (iso, n) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const weekday = (iso) => new Date(`${iso}T12:00:00Z`).getUTCDay();
/** A Saturday / Sunday that isn't a working day (`ww` = the server's weekend_work {sat, sun}, System → Work hours). */
const offWeekend = (iso, ww) => { const d = weekday(iso); return (d === 6 && !ww?.sat) || (d === 0 && !ww?.sun); };
/** "2026-11-25T11:30" → minutes after midnight. */
const minOf = (local) => Number(local.slice(11, 13)) * 60 + Number(local.slice(14, 16));
const hoursNo = (sec) => String(Math.round((sec / 3600) * 10) / 10).replace('.', ',');
const locale = () => (lang === 'no' ? 'nb-NO' : 'en-GB');
// Public holidays (0.71.0): [{country, en, no}] per day from the server; a name shared by several countries once.
const holidayText = (list) => {
  const by = new Map();
  (list || []).forEach((x) => { const n = lang === 'no' ? x.no : x.en; by.set(n, [...(by.get(n) || []), x.country]); });
  return [...by].map(([n, cs]) => `${n} (${cs.join(', ')})`).join(' · ');
};
/** Short weekday in the user's language ("ons." / "Wed"). */
const shortDay = (iso) => new Intl.DateTimeFormat(locale(), { weekday: 'short', timeZone: 'UTC' }).format(new Date(`${iso}T12:00:00Z`));
/** Dark or light text on a job type colour. */
const textOn = (hex) => {
  const n = parseInt(String(hex).slice(1), 16);
  return (0.299 * (n >> 16) + 0.587 * ((n >> 8) & 255) + 0.114 * (n & 255)) / 255 > 0.58 ? '#111' : '#fff';
};
/** How full a day is: '' (no working time), free, good (< 85 %), warn (85–100 %), bad (over). */
const level = (d) => {
  if (!d || !d.available) return d && d.planned ? 'bad' : '';
  const r = d.planned / d.available;
  return r > 1.001 ? 'bad' : r >= 0.85 ? 'warn' : d.planned > 0 ? 'good' : 'free';
};
const pct = (d) => (d && d.available ? Math.round((d.planned / d.available) * 100) : null);

// The page redraws itself on a resize (the board follows the width) and every minute (others' changes), but never
// while a dialog is open or a job is being dragged. One set of listeners for the whole app.
let current = null;
const onPlanner = () => location.hash.startsWith('#/planner');
const busyNow = () => document.querySelector('dialog[open], .pl-job.dragging, .pl-ghost, .pl-legend-pop:not([hidden]), .pl-un-search:focus');
let hooked = false;
function hookOnce() {
  if (hooked) return;
  hooked = true;
  let t = null;
  let lastW = window.innerWidth;
  window.addEventListener('resize', () => {
    clearTimeout(t);
    t = setTimeout(() => {
      if (Math.abs(window.innerWidth - lastW) < 40) return;
      lastW = window.innerWidth;
      if (onPlanner() && !busyNow()) current?.();
    }, 300);
  });
  setInterval(() => {
    if (onPlanner() && document.visibilityState === 'visible' && !busyNow()) current?.();
  }, 60 * 1000);
  window.addEventListener('hashchange', () => {
    if (!onPlanner()) document.body.classList.remove('planner-wide', 'planner-full');
  });
}

export async function plannerView(el, _params, host = el) {
  hookOnce();
  const saved = new URLSearchParams(location.hash.split('?')[1] || '');
  const full = saved.get('full') === '1';
  document.body.classList.add('planner-wide');
  document.body.classList.toggle('planner-full', full);
  const teams = await api.get('/planner/teams');
  if (!teams.length) {
    append(el, h('h1', {}, 'Planner'),
      h('div', { class: 'card notice warn' }, 'You are not in a team. A system admin puts people in teams on the System page.'));
    return;
  }
  const teamId = Number(saved.get('team')) || (teams.find((t) => t.id === session.me?.team_id) || teams[0]).id;
  const days = Number(saved.get('days')) || 1;
  let start = saved.get('start') || osloTodayIso();
  if (days >= 5) start = addDays(start, -((weekday(start) + 6) % 7)); // the week view starts on Monday
  // 0.71.1: Saturday and Sunday can be hidden on the board (Options). The one / three day views then show that many
  // weekdays: a weekend start moves on to Monday, and enough calendar days are fetched. 0.72.0: a Saturday / Sunday
  // turned on as a working day (System → Work hours) is never hidden. 0.86.9: the options belong to the team, set by
  // admins (was per browser).
  const team = teams.find((t) => t.id === teamId) || {};
  const options = { legend: team.legend ?? null, show_weekends: team.show_weekends ?? true };
  const noWeekends = !options.show_weekends;
  const short = noWeekends && days < 7;
  const data = await api.get(`/planner?team_id=${teamId}&start=${start}&days=${short ? days + 4 : days}`);
  data.options = options;
  const isWeekend = (iso) => offWeekend(iso, data.weekend_work);
  if (noWeekends) {
    let shown = data.days.filter((d) => !isWeekend(String(d)));
    if (short) shown = shown.slice(0, days);
    if (shown.length) {
      data.days = shown;
      if (short) start = String(shown[0]);
    }
  }

  // Pixels per minute: the board fills the width; a narrow screen scrolls sideways instead of squeezing the jobs.
  const [ws, we] = data.window;
  const n = data.days.length;
  const avail = (host.clientWidth || window.innerWidth) - NAMES_W - 36 - (n - 1) * GAP;
  data.px = Math.min(MAX_PX, Math.max(MIN_PX, avail / (n * (we - ws))));

  const go = (changes) => {
    const q = new URLSearchParams({ team: teamId, start, days, ...(full ? { full: 1 } : {}), ...changes });
    location.hash = `#/planner?${q}`;
  };
  // 0.60.1 (the user's report: the page jumped on every refresh): the new page is built off-screen and only swapped in
  // once the calendar and the chart have their numbers, and the scroll positions (page, board, Not planned, legend)
  // are put back, so a refresh doesn't move anything.
  const rerender = async () => {
    try {
      const fresh = h('div');
      await plannerView(fresh, [], host);
      if (document.querySelector('.pl-job.dragging, .pl-ghost')) return;   // a drag started while it loaded
      const keep =['.pl-scroll', '.pl-unplanned', '.pl-legend-strip']
        .map((sel) => [sel, host.querySelector(sel)?.scrollLeft || 0]);
      const y = window.scrollY;
      host.replaceChildren(...fresh.childNodes);
      keep.forEach(([sel, x]) => { const n = host.querySelector(sel); if (n && x) n.scrollLeft = x; });
      window.scrollTo(window.scrollX, y);
    } catch (e) { showError(e); }
  };
  current = rerender;

  const teamSel = h('select', { 'aria-label': 'Team' }, teams.map((t) => h('option', { value: t.id, selected: t.id === teamId, translate: 'no' }, t.name)));
  teamSel.addEventListener('change', () => go({ team: teamSel.value }));
  const daySel = h('select', { 'aria-label': 'Days' },
    [[1, 'One day'], [3, 'Three days'], [7, 'One week']].map(([v, t]) => h('option', { value: v, selected: v === days }, t)));
  daySel.addEventListener('change', () => go({ days: daySel.value }));
  const dateIn = dateInput({ value: start });
  dateIn.addEventListener('change', () => dateIn.value && go({ start: dateIn.value }));
  const step = days >= 7 ? 7 : days;
  // ◀ / ▶: without weekends, `days` weekdays back / on (the forward start lands on a weekday by the rule above).
  const earlier = () => {
    if (!short) return addDays(start, -step);
    let d = start;
    for (let left = days; left > 0;) { d = addDays(d, -1); if (!isWeekend(d)) left -= 1; }
    return d;
  };
  const later = () => (short ? addDays(String(data.days[data.days.length - 1]), 1) : addDays(start, step));

  const openWindow = () => {
    const q = new URLSearchParams({ team: teamId, start, days, full: 1 });
    const w = window.open(`${location.pathname}#/planner?${q}`, 'carbonara-planner', 'popup=yes,width=1600,height=950');
    if (!w) toast('The browser blocked the new window. Allow pop-ups for Carbonara.', 'error');
  };
  const fullscreen = () => {
    if (document.fullscreenElement) document.exitFullscreen?.();
    else document.documentElement.requestFullscreen?.().catch(() => {});
  };

  // 0.59.7 (the user's request, to fit more of the board): no help text or "+ Absence" in the head (tapping an empty spot
  // offers it); Lines and Job types live in the "Options" popup with the legend; "Open in its own window" at the bottom.
  // 0.86.9: the team's options; only admins change them (for everyone on this team's planner).
  const weekendBox = h('input', { type: 'checkbox', checked: !noWeekends, disabled: !data.is_admin });
  weekendBox.addEventListener('change', async () => {
    try {
      await saveOptions(teamId, { ...options, show_weekends: weekendBox.checked });
      rerender();
    } catch (e) { weekendBox.checked = !weekendBox.checked; showError(e); }
  });
  const key = legend(data, [
    ['Lines', () => linesDialog(data, rerender)],
    data.is_admin && data.wo_access ? ['Job types', () => jobTypesDialog(rerender)] : null,
    data.is_admin ? ['Shown on this planner', () => visibilityDialog(data, rerender)] : null,
    ['Booking types', () => bookingTypesDialog(data, rerender)],
  ].filter(Boolean),h('label', { class: 'pl-pop-check' }, weekendBox, h('span', {}, 'Show Saturday and Sunday')));
  // 0.59.8: no "Planner" heading (the menu says where you are); "Not planned" in the top row; Full screen in the toolbar.
  const cal = calendarBox(teamId, start, go, data);
  const chart = loadChart(teamId, start, go, data.weekend_work);
  append(el,
    // 0.73.0: without work order access there is nothing to plan from "Not planned".
    // 0.74.2: every team gets "Not planned" (PDI preps); work orders in it only with work order access.
    h('div', { class: 'pl-top' }, cal, unplannedCard(data, rerender), chart),
    // 0.59.9: Options first; the pinned legend in two rows right after the days dropdown.
    h('div', { class: 'toolbar planner-toolbar' },
      key.button,
      teams.length > 1 ? teamSel : h('strong', { translate: 'no' }, data.team.name),
      h('button', { class: 'btn', type: 'button', 'aria-label': 'Earlier', onClick: () => go({ start: earlier() }) }, '◀'),
      dateIn,
      h('button', { class: 'btn', type: 'button', 'aria-label': 'Later', onClick: () => go({ start: later() }) }, '▶'),
      h('button', { class: 'link', type: 'button', onClick: () => go({ start: osloTodayIso() }) }, 'Today'),
      daySel,
      key.strip,
      full ? h('button', { class: 'btn', type: 'button', onClick: fullscreen }, '⛶ Full screen') : null),
    data.rows.length ? board(data, rerender) : h('div', { class: 'card notice' }, 'No lines yet. Use "Lines" to add people or places.'),
    full ? null : h('div', { class: 'pl-foot' }, h('button', { class: 'btn', type: 'button', onClick: openWindow }, '⧉ Open in its own window')));
  // Finished only when the calendar and the chart are filled in (0.60.1), so a refresh swaps in a complete page.
  await Promise.all([cal.ready, chart.ready].map((p) => Promise.resolve(p).catch(() => {})));
}

// ---------------------------------------------------------------- calendar, 7-day chart, legend (popup)

let calKeep = null;
/** A month to pick the day from; each day coloured by how full the team's people are. */
function calendarBox(teamId, start, go, data) {
  const box = h('section', { class: 'card pl-cal' });
  // The month browsed to with ‹ › survives the page's own refresh (0.60.1); a new day picked starts on its month.
  let month = calKeep?.start === start ? calKeep.month : start.slice(0, 7);
  const draw = async () => {
    const first = `${month}-01`;
    const gridStart = addDays(first, -((weekday(first) + 6) % 7));
    const load = {};
    try {
      (await api.get(`/planner/load?team_id=${teamId}&start=${gridStart}&days=42`)).forEach((d) => { load[String(d.date)] = d; });
    } catch { /* the calendar still works without colours */ }
    const [y, m] = month.split('-').map(Number);
    const title = new Intl.DateTimeFormat(locale(), { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(y, m - 1, 15)));
    const shift = (k) => {
      const d = new Date(Date.UTC(y, m - 1 + k, 15));
      month = d.toISOString().slice(0, 7);
      calKeep = { start, month };
      draw();
    };
    const heads = [0, 1, 2, 3, 4, 5, 6].map((i) => h('span', { class: 'pl-cal-dow' },
      new Intl.DateTimeFormat(locale(), { weekday: 'narrow', timeZone: 'UTC' }).format(new Date(`${addDays(gridStart, i)}T12:00:00Z`))));
    const cells = Array.from({ length: 42 }, (_, i) => {
      const iso = addDays(gridStart, i);
      const d = load[iso];
      const p = pct(d);
      const cls = ['pl-cal-day', iso.slice(0, 7) !== month ? 'other' : '', offWeekend(iso, data.weekend_work) || d?.holidays?.length ? 'weekend' : '',
        iso === String(data.today) ? 'today' : '', iso === start ? 'on' : '', level(d) ? `lv-${level(d)}` : ''].filter(Boolean).join(' ');
      return h('button', {
        class: cls, type: 'button', onClick: () => go({ start: iso }),
        title: `${isoNo(iso)}${d?.holidays?.length ? ` · ${holidayText(d.holidays)}` : ''}${p != null ? ` · ${p} % · ${hoursNo(d.planned)} / ${hoursNo(d.available)} h` : ''}`,
      }, String(Number(iso.slice(8))));
    });
    box.replaceChildren(
      h('div', { class: 'pl-cal-head' },
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Earlier', onClick: () => shift(-1) }, '‹'),
        h('strong', { translate: 'no' }, title),
        h('button', { class: 'icon-btn', type: 'button', 'aria-label': 'Later', onClick: () => shift(1) }, '›')),
      h('div', { class: 'pl-cal-grid' }, heads, cells));
  };
  box.ready = draw();   // the page waits for it before it is swapped in (0.60.1: no jump)
  return box;
}

/** How full the next 7 working days are (from the day shown): planned / available hours of the people lines. */
function loadChart(teamId, start, go, ww) {
  const box = h('section', { class: 'card pl-chart' }, h('h3', {}, 'Booked, next 7 working days'));
  box.ready = api.get(`/planner/load?team_id=${teamId}&start=${start}&days=16`).then((list) => {
    const work = list.filter((d) => !offWeekend(String(d.date), ww) && !d.holidays?.length).slice(0, 7);
    const bars = work.map((d) => {
      const iso = String(d.date);
      const p = pct(d);
      const lv = level(d) || 'free';
      return h('button', {
        class: `pl-bar lv-${lv}`, type: 'button', onClick: () => go({ start: iso }),
        title: `${isoNo(iso)}: ${hoursNo(d.planned)} / ${hoursNo(d.available)} h`,
      },
      h('span', { class: 'pl-bar-pct' }, p != null ? `${p} %` : '–'),
      h('span', { class: 'pl-bar-track' },
        h('span', { class: 'pl-bar-full' }),
        h('span', { class: 'pl-bar-fill', style: `height:${Math.min(p ?? 0, 120) / 1.2}%` })),
      h('span', { class: 'pl-bar-day', translate: 'no' }, `${shortDay(iso)} ${isoNo(iso).slice(0, 5)}`),
      h('span', { class: 'pl-bar-h' }, `${hoursNo(d.planned)}/${hoursNo(d.available)} h`));
    });
    box.append(h('div', { class: 'pl-bars' }, bars),
      h('p', { class: 'muted small' }, h('span', {}, 'The line marks 100 % (all available hours booked).')));
  }).catch(() => box.append(h('p', { class: 'muted small' }, 'Could not load the overview.')));
  return box;
}

// Legend (0.59.5, the user's request): everything in a "Legend" popup; ticked items are always visible in a line above
// the board. 0.86.9: the choice belongs to the team (set by admins, kept on the server); default: the job types.
const ICONS = [['recall', '⚠️', 'Check for recalls'], ['approval', '✍', 'Approval missing'], ['arrived', '🔑', 'Car arrived'], ['clock', '⏱', 'Clock running'],
  ['parts', '📦', 'Waiting for parts'], ['ready', '✅', 'Parts arrived and ready']];

/** Every legend entry, grouped: { title, items: [{ key, marker, label, raw }] }. */
function legendGroups(data) {
  const types = data.job_types.filter((t) => t.active);
  const btypes = (data.booking_types || []).filter((t) => t.active);
  return [
    btypes.length ? { title: 'Booking types', items: btypes.map((t) => ({
      key: `bt:${t.id}`, marker: () => h('span', { class: 'pl-swatch', style: `background:${t.color}` }), label: jobTypeName(t), raw: true })) } : null,
    { title: 'Job types', items: types.map((t) => ({
      key: `type:${t.id}`, marker: () => h('span', { class: 'pl-swatch', style: `background:${t.color}` }), label: jobTypeName(t), raw: true })) },
    { title: 'Status', items: [
      ...Object.entries(STATUS_MARK).map(([k, t]) => ({ key: `st:${k}`, marker: () => h('span', { class: `pl-edge st-${k}` }), label: t })),
      ...ICONS.map(([k, icon, t]) => ({ key: `ic:${k}`, marker: () => h('span', { class: 'pl-icon' }, icon), label: t })),
    ] },
    { title: 'Absence', items: [
      ...Object.entries(ABSENCE).map(([k, t]) => ({ key: `abs:${k}`, marker: () => h('span', { class: `pl-swatch abs-${k}` }), label: t })),
      { key: 'break', marker: () => h('span', { class: 'pl-swatch pl-key-break' }), label: 'Break' },
    ] },
  ].filter(Boolean);
}

/** The legend items always visible: the team's choice (0.86.9), else the job types. */
function pinnedKeys(data) {
  if (Array.isArray(data.options?.legend)) return new Set(data.options.legend);
  return new Set(data.job_types.filter((t) => t.active).map((t) => `type:${t.id}`));
}

/** Save the team's planner options (admins; 0.86.9). */
async function saveOptions(teamId, options) {
  const saved = await api.put(`/planner/${teamId}/options`, { legend: options.legend, show_weekends: options.show_weekends });
  return saved;
}

/** A plain mouse wheel scrolls a sideways-only box sideways (0.59.13: its scroll bar is hidden). Only while it can
 *  still move that way, so the page scrolls on at either end. */
function wheelSideways(el) {
  el.addEventListener('wheel', (e) => {
    if (e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY) || el.scrollWidth <= el.clientWidth) return;
    const max = el.scrollWidth - el.clientWidth;
    if ((e.deltaY < 0 && el.scrollLeft <= 0) || (e.deltaY > 0 && el.scrollLeft >= max - 1)) return;
    e.preventDefault();
    el.scrollLeft += e.deltaY;
  }, { passive: false });
  return el;
}

const legendItem = (it) => h('li', {}, it.marker(), h('span', it.raw ? { translate: 'no' } : {}, it.label));

/** The "Options" button (0.59.7; "Legend" in 0.59.5) with its popup: the actions (Lines, Job types) and the legend; plus
 *  the line of pinned items (returned separately, placed above the board). */
function legend(data, actions = [], extra = null) {
  const pinned = pinnedKeys(data);
  const groups = legendGroups(data);
  const strip = wheelSideways(h('ul', { class: 'pl-legend-list pl-legend-strip' }));
  const drawStrip = () => {
    const items = groups.flatMap((g) => g.items).filter((it) => pinned.has(it.key));
    strip.replaceChildren(...items.map(legendItem));
    strip.hidden = !items.length;
  };
  drawStrip();

  const panel = h('div', { class: 'pl-legend-pop', hidden: true, role: 'dialog', 'aria-label': 'Options' },
    actions.length ? h('div', { class: 'pl-pop-actions' }, actions.map(([label, fn]) => h('button', {
      class: 'btn', type: 'button', onClick: () => { close(); fn(); },
    }, label))) : null,
    extra,
    h('h3', { class: 'pl-pop-title' }, 'Legend'),
    h('p', { class: 'muted small' }, data.is_admin ? 'Tick what should always be visible on this team’s planner (for everyone on the team).'
      : 'An admin chooses what is always visible on this team’s planner.'),
    groups.map((g) => [
      h('h3', {}, g.title),
      g.items.length ? h('ul', { class: 'pl-legend-list pl-legend-pick' }, g.items.map((it) => {
        const box = h('input', { type: 'checkbox', checked: pinned.has(it.key), 'aria-label': 'Always visible', disabled: !data.is_admin });
        box.addEventListener('change', async () => {
          if (box.checked) pinned.add(it.key); else pinned.delete(it.key);
          drawStrip();
          try {
            data.options.legend = [...pinned];
            await saveOptions(data.team.id, data.options);
          } catch (e) {   // not saved: put the tick back
            if (box.checked) pinned.delete(it.key); else pinned.add(it.key);
            box.checked = !box.checked;
            data.options.legend = [...pinned];
            drawStrip();
            showError(e);
          }
        });
        return h('li', {}, h('label', {}, box, it.marker(), h('span', it.raw ? { translate: 'no' } : {}, it.label)));
      })) : h('p', { class: 'muted small' }, 'No job types.'),
    ]).flat());

  const btn = h('button', { class: 'btn', type: 'button', 'aria-expanded': 'false' }, 'Options ▾');
  const close = () => {
    panel.hidden = true;
    btn.setAttribute('aria-expanded', 'false');
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', esc, true);
  };
  const outside = (e) => { if (!wrap.contains(e.target)) close(); };
  const esc = (e) => { if (e.key === 'Escape') close(); };
  btn.addEventListener('click', () => {
    if (!panel.hidden) { close(); return; }
    panel.hidden = false;
    btn.setAttribute('aria-expanded', 'true');
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('keydown', esc, true);
  });
  const wrap = h('div', { class: 'pl-legend-wrap' }, btn, panel);
  return { button: wrap, strip };
}

// ---------------------------------------------------------------- the board

const ordersOn = (data, r) => data.orders.filter((o) => (r.kind === 'place' ? o.place_id === r.place_id : o.assigned_to === r.staff_id));
const bookingsOn = (data, r) => (data.bookings || []).filter((b) => (r.kind === 'place' ? b.place_id === r.place_id : b.staff_id === r.staff_id));
/** A booking is changed by whoever can plan its team (0.73.0); a booking from another team's planner is read-only. */
// 0.88.0: every team only for system admins (all_teams); an admin plans their own teams and the ones granted to them.
const canEditBooking = (data, b) => data.all_teams || (data.my_teams || []).includes(b.team_id);
const PDI_PREP_COLOR = '#F8BBD0';   // a PDI preparation (no booking type): pink like PDI work orders
const bookingType = (data, b) => (data.booking_types || []).find((t) => t.id === b.type_id) || null;
const carText = (b) => [b.registration_number, [b.make, b.model].filter(Boolean).join(' ')].filter(Boolean).join(' · ');
/** What dropping a job on a line changes: the mechanic (a person's line) or the place. */
const lineTarget = (lane) => (lane.dataset.kind === 'place' ? { place_id: Number(lane.dataset.id) } : { assigned_to: Number(lane.dataset.id) });

function board(data, rerender) {
  const PX = data.px;
  const [ws, we] = data.window;
  const dayW = (we - ws) * PX;
  const days = data.days.map(String);
  const holidays = data.holidays || {};   // public holidays (0.71.0): drawn like weekends, the name in the day head
  const width = days.length * dayW + (days.length - 1) * GAP;
  const xOf = (local) => {
    const i = days.indexOf(local.slice(0, 10));
    const m = Math.min(Math.max(minOf(local), ws), we);
    return i < 0 ? null : i * (dayW + GAP) + (m - ws) * PX;
  };
  /** x in a lane → { day, minutes } snapped to 15 minutes (null in the gap between days). */
  const timeAt = (x) => {
    const i = Math.floor(x / (dayW + GAP));
    if (i < 0 || i >= days.length) return null;
    const within = x - i * (dayW + GAP);
    if (within > dayW) return null;
    const m = Math.round((ws + within / PX) / SNAP) * SNAP;
    return { day: days[i], min: Math.min(Math.max(m, ws), we - SNAP) };
  };
  data.timeAt = timeAt;

  // Header: the days and the hours (half hours too when there is room).
  const half = PX >= 1.6;
  const head = h('div', { class: 'pl-head', style: `width:${width}px` },
    days.map((d, i) => {
      const left = i * (dayW + GAP);
      const ticks = [];
      for (let m = Math.ceil(ws / 30) * 30; m < we; m += 30) {
        if (m % 60 && !half) continue;
        ticks.push(h('span', { class: `pl-tick${m % 60 ? ' half' : ''}`, style: `left:${(m - ws) * PX}px` }, m % 60 ? '' : pad(m / 60)));
      }
      const today = d === String(data.today);
      return h('div', { class: `pl-day-head${today ? ' today' : ''}`, style: `left:${left}px;width:${dayW}px` },
        h('div', { class: 'pl-day-title' }, h('span', {}, DAY_NAMES[weekday(d)]), ` ${isoNo(d)}`,
          holidays[d] ? h('span', { class: 'pl-holiday', translate: 'no', title: holidayText(holidays[d]) },
            ` · ${holidayText(holidays[d])}`) : null),
        h('div', { class: 'pl-ticks' }, ticks));
    }));

  const breakStripes = () => days.flatMap((d, i) => (offWeekend(d, data.weekend_work) || holidays[d] ? [h('div', {
    class: 'pl-weekend', style: `left:${i * (dayW + GAP)}px;width:${dayW}px`,
  })] : data.breaks.map((b) => {
    const [a, z] = b.split('-').map((t) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5)));
    if (z <= ws || a >= we) return null;
    const l = i * (dayW + GAP) + (Math.max(a, ws) - ws) * PX;
    return h('div', { class: 'pl-break', style: `left:${l}px;width:${(Math.min(z, we) - Math.max(a, ws)) * PX}px` });
  }).filter(Boolean)));

  // Hour and half-hour lines, placed from the same minutes as the header ticks (0.59.3: the old
  // fixed 96 px background didn't follow the zoom). One layer per day; it never takes clicks.
  const hourOff = (Math.ceil(ws / 60) * 60 - ws) * PX;
  const halfOff = (((Math.ceil(ws / 30) * 30 - ws) * PX) + (Math.ceil(ws / 60) * 60 === Math.ceil(ws / 30) * 30 ? 30 * PX : 0));
  const gridLines = () => days.map((d, i) => h('div', {
    class: 'pl-grid',
    style: `left:${i * (dayW + GAP)}px;width:${dayW}px;background-size:${60 * PX}px 100%,${60 * PX}px 100%;`
      + `background-position:${hourOff}px 0,${halfOff}px 0`,
  }));

  // "Now" line.
  const nowLocal = `${osloTodayIso()}T${new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Oslo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date())}`;
  const nowX = days.includes(nowLocal.slice(0, 10)) && minOf(nowLocal) >= ws && minOf(nowLocal) <= we ? xOf(nowLocal) : null;

  let placesStarted = false;
  const lanes = data.rows.map((r) => {
    // Pieces: a job is drawn per day from its first to its last piece of working time that day.
    const pieces = [];
    ordersOn(data, r).forEach((o) => {
      const byDay = {};
      o.segments.forEach(([s, e]) => { const d = s.slice(0, 10); (byDay[d] ||= []).push([s, e]); });
      Object.keys(byDay).sort().forEach((d, k) => {
        const segs = byDay[d];
        const x1 = xOf(segs[0][0]);
        const x2 = xOf(segs[segs.length - 1][1]);
        if (x1 == null || x2 == null) return;
        pieces.push({ o, x1, x2: Math.max(x2, x1 + 12), last: segs[segs.length - 1][1] === o.end_local, cont: k > 0 });
      });
    });
    // Bookings (0.73.0): at their clock time, cut to the day shown (like absences).
    bookingsOn(data, r).forEach((b) => {
      days.forEach((d) => {
        const dayEnd = `${d}T${hhmm(we)}`;
        const s = b.start > `${d}T${hhmm(ws)}` ? b.start : `${d}T${hhmm(ws)}`;
        const e = b.end < dayEnd ? b.end : dayEnd;
        if (s >= e) return;
        const x1 = xOf(s);
        const x2 = xOf(e);
        if (x1 == null || x2 == null) return;
        pieces.push({ b, x1, x2: Math.max(x2, x1 + 12), last: b.end <= dayEnd, cont: s !== b.start });
      });
    });
    const absences = [];
    if (r.kind === 'staff') {
      data.absences.filter((a) => a.staff_id === r.staff_id).forEach((a) => {
        days.forEach((d) => {
          const s = a.start > `${d}T${hhmm(ws)}` ? a.start : `${d}T${hhmm(ws)}`;
          const e = a.end < `${d}T${hhmm(we)}` ? a.end : `${d}T${hhmm(we)}`;
          if (s < e) absences.push({ a, x1: xOf(s), x2: xOf(e) });
        });
      });
    }
    // Jobs that overlap on one line are stacked.
    pieces.sort((p, q) => p.x1 - q.x1);
    const ends = [];
    pieces.forEach((p) => {
      let i = ends.findIndex((x) => x <= p.x1 + 1);
      if (i < 0) { i = ends.length; ends.push(0); }
      ends[i] = p.x2;
      p.row = i;
    });
    const laneH = 12 + Math.max(1, ends.length) * ROW_H;
    const id = r.kind === 'place' ? r.place_id : r.staff_id;
    const lane = h('div', { class: `pl-lane${r.kind === 'place' ? ' place' : ''}`, style: `width:${width}px;height:${laneH}px`, 'data-kind': r.kind, 'data-id': id },
      gridLines(),
      breakStripes(),
      absences.map(({ a, x1, x2 }) => h('button', {
        class: `pl-absence abs-${a.kind}`, type: 'button', style: `left:${x1}px;width:${Math.max(x2 - x1, 8)}px`,
        title: a.note || '', onClick: (e) => { e.stopPropagation(); absenceDialog(a, data, rerender); },
      }, h('span', {}, ABSENCE[a.kind]), a.note ? h('span', { class: 'pl-abs-note', translate: 'no' }, ` · ${a.note}`) : null)),
      pieces.map((p) => (p.b ? bookingBar(p, data, rerender) : jobBar(p, data, rerender))),
      nowX != null ? h('div', { class: 'pl-now', style: `left:${nowX}px` }) : null);
    lane.addEventListener('click', (e) => {
      if (e.target !== lane && !e.target.classList.contains('pl-break')) return;
      const t = timeAt(e.clientX - lane.getBoundingClientRect().left);
      if (t) slotDialog(r, t, data, rerender);
    });
    const cap = days.reduce((acc, d) => {
      const c = data.capacity[`${r.key}:${d}`] || { available: 0, planned: 0 };
      return { available: acc.available + c.available, planned: acc.planned + c.planned };
    }, { available: 0, planned: 0 });
    const over = cap.available && cap.planned > cap.available;
    const first = r.kind === 'place' && !placesStarted;
    if (r.kind === 'place') placesStarted = true;
    const name = h('div', { class: `pl-name${r.kind === 'place' ? ' place' : ''}${first ? ' first-place' : ''}`, style: `height:${laneH}px` },
      h('strong', { translate: 'no' }, r.kind === 'place' ? `🔧 ${r.name}` : r.name),
      h('span', { class: `small ${over ? 'bad-text' : 'muted'}` }, `${hoursNo(cap.planned)} / ${hoursNo(cap.available)} h`));
    if (first) lane.classList.add('first-place');
    return { name, lane };
  });

  return h('section', { class: 'card planner' },
    h('div', { class: 'pl-wrap' },
      h('div', { class: 'pl-names' }, h('div', { class: 'pl-corner' }), lanes.map((l) => l.name)),
      h('div', { class: 'pl-scroll' }, head, lanes.map((l) => l.lane))));
}

/** One job on a line: drag to move (time + line), drag the right edge to change the estimate, tap to open. */
function jobBar(p, data, rerender) {
  const o = p.o;
  const type = data.job_types.find((t) => t.id === o.job_type_id);
  const who = [o.registration_number, o.customer_name].filter(Boolean).join(' · ');
  const what = [type ? jobTypeName(type) : null, o.title].filter(Boolean).join(' · ');
  const icons = [
    o.recall_due ? h('span', { title: 'Check for recalls' }, '⚠️') : null,
    o.approval_missing ? h('span', { title: 'Approval missing' }, '✍') : null,
    o.arrived_at ? h('span', { title: 'Car arrived' }, '🔑') : null,
    Number(o.clocks_running) > 0 ? h('span', { title: 'Clock running' }, '⏱') : null,
    o.parts_ready_at ? h('span', { title: 'Parts arrived and ready' }, '✅') : o.has_parts ? h('span', { title: 'Waiting for parts' }, '📦') : null,
    o.task_count ? h('span', {}, `${o.tasks_done}/${o.task_count}`) : null,
  ].filter(Boolean);
  const handle = p.last ? h('span', { class: 'pl-resize', title: 'Drag to change the time it takes' }) : null;
  const bar = h('div', {
    class: `pl-job st-${o.status}${type ? ' typed' : ''}${o.pdi_order_id ? ' pdi' : ''}${p.cont ? ' cont' : ''}${o.arrived_at ? ' arrived' : ''}`,
    style: `left:${p.x1}px;width:${p.x2 - p.x1}px;top:${6 + p.row * ROW_H}px;${type ? `background:${type.color};color:${textOn(type.color)};` : ''}`,
    title: [`#${o.number}`, who, what, STATUS_MARK[o.status]].filter(Boolean).join(' · '),
  },
  h('span', { class: 'pl-job-line' },
    h('span', { class: 'pl-job-no' }, `#${o.number}`), ' ',
    h('span', { class: 'pl-job-text', translate: 'no' }, who || '–'),
    icons.length ? h('span', { class: 'pl-job-meta' }, icons) : null),
  what ? h('span', { class: 'pl-job-line pl-job-what', translate: 'no' }, what) : null,
  handle);

  if (!data.can_edit) {
    bar.addEventListener('click', () => jobDialog(o, data, rerender));
    return bar;
  }
  const PX = data.px;
  let drag = null;
  bar.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    bar.setPointerCapture(e.pointerId);
    drag = { mode: e.target === handle ? 'resize' : 'move', x0: e.clientX, y0: e.clientY, moved: false, left: p.x1, width: p.x2 - p.x1 };
  });
  bar.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x0;
    const dy = e.clientY - drag.y0;
    if (!drag.moved && Math.hypot(dx, dy) < 6) return;
    drag.moved = true;
    bar.classList.add('dragging');
    if (drag.mode === 'resize') bar.style.width = `${Math.max(24, drag.width + dx)}px`;
    else bar.style.transform = `translate(${dx}px, ${dy}px)`;
  });
  const reset = () => { bar.style.transform = ''; bar.style.width = ''; };
  bar.addEventListener('pointerup', async (e) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    bar.classList.remove('dragging');
    if (!d.moved) { jobDialog(o, data, rerender); return; }
    const dx = e.clientX - d.x0;
    try {
      if (d.mode === 'resize') {
        const minutes = Math.max(SNAP, Math.round(((o.estimated_minutes || 60) + dx / PX) / SNAP) * SNAP);
        placeClashWarning(await api.patch(`/work-orders/${o.id}`, { estimated_minutes: minutes }));
      } else {
        bar.style.visibility = 'hidden';
        const under = document.elementFromPoint(e.clientX, e.clientY)?.closest('.pl-lane');
        bar.style.visibility = '';
        if (!under) { reset(); return; }
        const t = data.timeAt(d.left + dx);
        if (!t) { reset(); toast('Drop the job inside a working day', 'error'); return; }
        placeClashWarning(await api.patch(`/work-orders/${o.id}`, { planned_at: `${t.day}T${hhmm(t.min)}`, ...lineTarget(under) }));
      }
      await rerender();
    } catch (err) { reset(); showError(err); }
  });
  bar.addEventListener('pointercancel', () => { drag = null; reset(); bar.classList.remove('dragging'); });
  return bar;
}

/** A booking that isn't a work order (0.73.0): drag to move (time + line), drag the right edge to change its length,
 *  tap to open. Bookings from another team's planner are only opened. */
function bookingBar(p, data, rerender) {
  const b = p.b;
  const typeName = jobTypeName({ name: b.type_name, name_no: b.type_name_no });
  // A PDI preparation (0.74.2, the user's wording): "PDI Prep", reg. no. (or VIN) and the customer's name.
  const who = b.pdi_order_id ? prepText({ registration_number: b.registration_number, vin: b.vin, customer_name: b.vehicle_customer })
    : [carText(b), b.customer_name].filter(Boolean).join(' · ');
  const what = [typeName, b.title].filter(Boolean).join(' · ');
  const editable = canEditBooking(data, b);
  const handle = p.last && editable ? h('span', { class: 'pl-resize', title: 'Drag to change the time it takes' }) : null;
  const color = b.type_color || (b.pdi_order_id ? PDI_PREP_COLOR : '#B0BEC5');
  const bar = h('div', {
    class: `pl-job pl-booking${p.cont ? ' cont' : ''}`,
    style: `left:${p.x1}px;width:${p.x2 - p.x1}px;top:${6 + p.row * ROW_H}px;background:${color};color:${textOn(color)};`,
    title: [`${b.start.slice(11, 16)}–${b.end.slice(11, 16)}`, who, what].filter(Boolean).join(' · '),
  },
  h('span', { class: 'pl-job-line' },
    h('span', { class: 'pl-job-no' }, b.start.slice(11, 16)), ' ',
    h('span', { class: 'pl-job-text', translate: 'no' }, who || what || '–'),
    b.test_drive_id ? h('span', { class: 'pl-job-meta' }, h('span', { title: 'Test drive started' }, '🔑')) : null,
    b.pdi_prepared ? h('span', { class: 'pl-job-meta' }, h('span', { title: 'Prepared for the PDI' }, '✅')) : null),
  // A PDI preparation (0.74.0) has no type: its own (translated) line.
  b.pdi_order_id ? h('span', { class: 'pl-job-line pl-job-what' }, 'PDI Prep')
    : who && what ? h('span', { class: 'pl-job-line pl-job-what', translate: 'no' }, what) : null,
  handle);

  if (!editable) {
    bar.addEventListener('click', () => bookingDialog(b, data, rerender));
    return bar;
  }
  const PX = data.px;
  let drag = null;
  bar.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    e.stopPropagation();
    bar.setPointerCapture(e.pointerId);
    drag = { mode: e.target === handle ? 'resize' : 'move', x0: e.clientX, y0: e.clientY, moved: false, left: p.x1, width: p.x2 - p.x1 };
  });
  bar.addEventListener('pointermove', (e) => {
    if (!drag) return;
    const dx = e.clientX - drag.x0;
    const dy = e.clientY - drag.y0;
    if (!drag.moved && Math.hypot(dx, dy) < 6) return;
    drag.moved = true;
    bar.classList.add('dragging');
    if (drag.mode === 'resize') bar.style.width = `${Math.max(24, drag.width + dx)}px`;
    else bar.style.transform = `translate(${dx}px, ${dy}px)`;
  });
  const reset = () => { bar.style.transform = ''; bar.style.width = ''; };
  bar.addEventListener('pointerup', async (e) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    bar.classList.remove('dragging');
    if (!d.moved) { bookingDialog(b, data, rerender); return; }
    const dx = e.clientX - d.x0;
    try {
      let r;
      if (d.mode === 'resize') {
        const minutes = Math.max(SNAP, Math.round((b.minutes + dx / PX) / SNAP) * SNAP);
        r = await api.patch(`/planner/bookings/${b.id}`, { minutes });
      } else {
        bar.style.visibility = 'hidden';
        const under = document.elementFromPoint(e.clientX, e.clientY)?.closest('.pl-lane');
        bar.style.visibility = '';
        if (!under) { reset(); return; }
        const t = data.timeAt(d.left + dx);
        if (!t) { reset(); toast('Drop it inside a working day', 'error'); return; }
        const line = under.dataset.kind === 'place' ? { place_id: Number(under.dataset.id) } : { staff_id: Number(under.dataset.id) };
        r = await api.patch(`/planner/bookings/${b.id}`, { start: `${t.day}T${hhmm(t.min)}`, ...line });
      }
      showWarnings(r);
      await rerender();
    } catch (err) { reset(); showError(err); }
  });
  bar.addEventListener('pointercancel', () => { drag = null; reset(); bar.classList.remove('dragging'); });
  return bar;
}

/** The server's car warnings after saving a booking (already booked, out on a test drive, not in stock). */
const showWarnings = (r) => { if (!prepTooLate(r)) (r?.warnings || []).forEach((w) => toast(w, 'error')); };  // one each, so each is translated

// ---------------------------------------------------------------- not planned

const jobText = (o) => [o.registration_number, o.title || o.customer_name].filter(Boolean).join(' · ');

// 0.59.8 (the user's request): "Not planned" sits in the top row between the calendar and the chart, the jobs in two
// rows that scroll sideways, with a search (number, reg. no., title, customer). The search survives the page's redraws.
let unplannedQuery = '';
function unplannedCard(data, rerender) {
  const list = data.unplanned;
  const preps = data.pdi_preps || [];   // 0.74.2: "PDI Prep" for booked PDIs whose car isn't prepared
  const items = list.map((o) => {
    const el = unplannedItem(o, data, rerender);
    el.dataset.find = [o.number, o.registration_number, (o.registration_number || '').replace(/\s/g, ''), o.title,
      o.customer_name, o.make, o.model].filter(Boolean).join(' ').toLowerCase();
    return el;
  });
  items.unshift(...preps.map((p) => {   // first, by PDI date
    const el = prepItem(p, data, rerender);
    el.dataset.find = ['pdi prep', p.registration_number, p.vin, p.customer_name, p.make, p.model].filter(Boolean).join(' ').toLowerCase();
    return el;
  }));
  const count = list.length + preps.length;
  const box = wheelSideways(h('div', { class: 'pl-unplanned' }, items));
  const none = h('p', { class: 'muted small', hidden: true }, 'Nothing matches the search.');
  const search = h('input', { type: 'search', class: 'pl-un-search', placeholder: 'Search: no., reg. no., title, customer',
    'aria-label': 'Search not planned work orders', value: unplannedQuery });
  const filter = () => {
    unplannedQuery = search.value;
    const words = search.value.toLowerCase().replace(/^#/, '').split(/\s+/).filter(Boolean);
    let shown = 0;
    items.forEach((el) => {
      const hit = words.every((w) => el.dataset.find.includes(w));
      el.hidden = !hit;
      if (hit) shown += 1;
    });
    none.hidden = shown > 0 || !items.length;
  };
  search.addEventListener('input', filter);
  filter();
  return h('section', { class: 'card pl-un-card', title: 'Work orders and PDI preparations that are not on the planner yet. Drag one onto a line, or tap it.' },
    h('div', { class: 'pl-un-head' }, h('h3', {}, `Not planned (${count})`), count ? search : null),
    count ? [box, none] : h('p', { class: 'empty' }, 'Everything is planned.'));
}

/** "PDI Prep · reg. no. (or VIN) · customer" (0.74.2): the car's preparation before its PDI, for any team. */
const prepText = (p) => [p.registration_number || p.vin, p.customer_name].filter(Boolean).join(' · ');
/** Put a PDI preparation on a line of this planner (the PDI order keeps one; 1 hour by default). 0.74.4: placed so it
 *  ends after the PDI = back in Not planned, with the warning (prepTooLate). */
const putPrep = async (p, data, at, line, minutes = 60) => {
  const r = await api.put(`/pdi/${p.pdi_order_id}/prep-planner`, { team_id: data.team.id, start: at, minutes, ...line });
  prepTooLate(r);
  return r;
};
const laneLine = (lane) => (lane.dataset.kind === 'place' ? { place_id: Number(lane.dataset.id) } : { staff_id: Number(lane.dataset.id) });

function prepItem(p, data, rerender) {
  const item = h('div', { class: 'pl-un-item pl-un-prep', tabindex: '0' },
    h('span', { class: 'pl-swatch', style: `background:${PDI_PREP_COLOR}` }),
    h('strong', {}, 'PDI Prep'), ' ',
    h('span', { translate: 'no' }, prepText(p)),
    h('span', { class: 'muted small block' }, h('span', {}, 'PDI'), ` ${isoNo(p.pdi_local.slice(0, 10))} ${p.pdi_local.slice(11, 16)}`));
  let drag = null;
  item.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    item.setPointerCapture(e.pointerId);
    drag = { x0: e.clientX, y0: e.clientY, ghost: null };
  });
  item.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (!drag.ghost && Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < 6) return;
    if (!drag.ghost) {
      drag.ghost = h('div', { class: 'pl-job pl-ghost', style: `background:${PDI_PREP_COLOR};color:${textOn(PDI_PREP_COLOR)}` }, 'PDI Prep');
      document.body.append(drag.ghost);
    }
    drag.ghost.style.left = `${e.clientX + 8}px`;
    drag.ghost.style.top = `${e.clientY + 8}px`;
  });
  item.addEventListener('pointerup', async (e) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (!d.ghost) { prepPlaceDialog(p, data, rerender); return; }
    d.ghost.remove();
    const lane = document.elementFromPoint(e.clientX, e.clientY)?.closest('.pl-lane');
    if (!lane || !data.timeAt) return;
    const t = data.timeAt(e.clientX - lane.getBoundingClientRect().left);
    if (!t) { toast('Drop it inside a working day', 'error'); return; }
    try {
      await putPrep(p, data, `${t.day}T${hhmm(t.min)}`, laneLine(lane));
      await rerender();
    } catch (err) { showError(err); }
  });
  item.addEventListener('pointercancel', () => { drag?.ghost?.remove(); drag = null; });
  return item;
}

/** Tap on a "PDI Prep": date (suggested from the PDI date and the "working days before" setting), start, hours, line. */
function prepPlaceDialog(p, data, rerender) {
  const day = dateInput({ value: p.suggest.slice(0, 10) });
  const time = timeInput({ value: p.suggest.slice(11, 16) });
  const len = h('input', { type: 'text', inputmode: 'decimal', autocomplete: 'off', value: '1' });
  const who = personSelect(data, session.me?.id ?? null, true);
  const where = placeSelect(data, null);
  const ok = h('button', { class: 'btn primary', type: 'submit' }, 'Put on the planner');
  const form = h('form', { class: 'pl-job-dialog' },
    h('p', {}, h('strong', {}, 'PDI Prep'), ' ', h('span', { translate: 'no' }, prepText(p))),
    h('p', { class: 'muted small' }, h('span', {}, 'PDI'), ` ${isoNo(p.pdi_local.slice(0, 10))} ${p.pdi_local.slice(11, 16)}`),
    h('div', { class: 'grid' }, field('Date', day), field('Start', time), field('Hours', len)),
    h('div', { class: 'grid' }, field('Person', who), placeRows(data).length ? field('Place', where) : null),
    h('div', { class: 'actions' }, ok));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const s = len.value.trim().replace(',', '.');
    const minutes = Math.round(Number(s) * 60);
    if (!day.value || !time.value) { toast('Enter the date and time', 'error'); return; }
    if (!s || !Number.isFinite(minutes) || minutes <= 0) { toast('Check the hours', 'error'); return; }
    if (!who.value && !where.value) { toast('Choose the person or the place', 'error'); return; }
    busy(ok, async () => {
      await putPrep(p, data, `${day.value}T${time.value}`, { staff_id: numOrNull(who), place_id: numOrNull(where) }, minutes);
      close();
      await rerender();
    });
  });
  const { close } = openDialog('PDI Prep', form);
}

function unplannedItem(o, data, rerender) {
  const type = data.job_types.find((t) => t.id === o.job_type_id);
  const item = h('div', { class: 'pl-un-item', tabindex: '0' },
    type ? h('span', { class: 'pl-swatch', style: `background:${type.color}`, title: jobTypeName(type) }) : null,
    h('strong', {}, `#${o.number}`), ' ',
    h('span', { translate: 'no' }, jobText(o)),
    h('span', { class: 'muted small block' }, o.estimated_minutes ? fmtDuration(o.estimated_minutes * 60) : h('span', {}, 'No estimate'),
      o.assigned_to ? '' : [' · ', h('span', {}, 'No mechanic')]));
  if (!data.can_edit) return item;
  let drag = null;
  item.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    item.setPointerCapture(e.pointerId);
    drag = { x0: e.clientX, y0: e.clientY, ghost: null };
  });
  item.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (!drag.ghost && Math.hypot(e.clientX - drag.x0, e.clientY - drag.y0) < 6) return;
    if (!drag.ghost) {
      drag.ghost = h('div', { class: 'pl-job pl-ghost st-open', style: type ? `background:${type.color};color:${textOn(type.color)}` : '' }, `#${o.number}`);
      document.body.append(drag.ghost);
    }
    drag.ghost.style.left = `${e.clientX + 8}px`;
    drag.ghost.style.top = `${e.clientY + 8}px`;
  });
  item.addEventListener('pointerup', async (e) => {
    if (!drag) return;
    const d = drag;
    drag = null;
    if (!d.ghost) { placeDialog(o, data, rerender); return; }
    d.ghost.remove();
    const lane = document.elementFromPoint(e.clientX, e.clientY)?.closest('.pl-lane');
    if (!lane || !data.timeAt) return;
    const t = data.timeAt(e.clientX - lane.getBoundingClientRect().left);
    if (!t) { toast('Drop the job inside a working day', 'error'); return; }
    try {
      placeClashWarning(await api.patch(`/work-orders/${o.id}`, { planned_at: `${t.day}T${hhmm(t.min)}`, ...lineTarget(lane) }));
      await rerender();
    } catch (err) { showError(err); }
  });
  item.addEventListener('pointercancel', () => { drag?.ghost?.remove(); drag = null; });
  return item;
}

// ---------------------------------------------------------------- dialogs

const field = (label, input) => h('div', { class: 'field' }, h('label', {}, label), input);
const staffRows = (data) => data.rows.filter((r) => r.kind === 'staff');
const placeRows = (data) => data.rows.filter((r) => r.kind === 'place');
/** The people on this planner; `empty` adds "Nobody yet". */
const personSelect = (data, selected, empty = false) => h('select', {},
  empty ? h('option', { value: '' }, 'Nobody yet') : null,
  staffRows(data).map((r) => h('option', { value: r.staff_id, selected: r.staff_id === selected, translate: 'no' }, r.name)));
const placeSelect = (data, selected) => h('select', {}, h('option', { value: '' }, 'No place'),
  placeRows(data).map((r) => h('option', { value: r.place_id, selected: r.place_id === selected, translate: 'no' }, r.name)));
const typeSelect = (data, selected) => h('select', {}, h('option', { value: '' }, 'No type'),
  data.job_types.filter((t) => t.active || t.id === selected).map((t) => h('option', { value: t.id, selected: t.id === selected, translate: 'no' }, jobTypeName(t))));
const numOrNull = (sel) => (sel.value ? Number(sel.value) : null);

/** Tap on an empty spot: a new work order there, an absence, or a job from "Not planned". */
function slotDialog(r, t, data, rerender) {
  const at = `${t.day}T${hhmm(t.min)}`;
  const target = r.kind === 'place' ? { place_id: r.place_id } : { assigned_to: r.staff_id };
  const body = h('div', {},
    h('p', {}, h('strong', { translate: 'no' }, r.name), ` · ${isoNo(t.day)} ${hhmm(t.min)}`),
    h('div', { class: 'actions left' },
      data.can_edit ? h('button', {
        class: 'btn primary', type: 'button',
        onClick: () => {
          close();
          newWorkOrderDialog(null, { planned: at, ...target, place_name: r.kind === 'place' ? r.name : null, onDone: rerender });
        },
      }, '+ New work order here') : null,
      // 0.73.0: a booking that isn't a work order (task, test drive, meeting …: the team's booking types).
      h('button', {
        class: data.can_edit ? 'btn' : 'btn primary', type: 'button',
        onClick: () => {
          close();
          bookingDialog(null, data, rerender, { start: at, ...(r.kind === 'place' ? { place_id: r.place_id } : { staff_id: r.staff_id }) });
        },
      }, '+ Booking here'),
      r.kind === 'staff' ? h('button', { class: 'btn', type: 'button', onClick: () => { close(); absenceDialog({ staff_id: r.staff_id, start: at }, data, rerender); } }, '+ Absence') : null),
    data.can_edit && data.unplanned.length ? [h('h3', {}, 'Put a job from "Not planned" here'),
      h('ul', { class: 'rows' }, data.unplanned.slice(0, 30).map((o) => h('li', {},
        h('button', {
          class: 'link pick', type: 'button',
          onClick: async () => {
            try {
              const res = await api.patch(`/work-orders/${o.id}`, { planned_at: at, ...target });
              close();
              await rerender();
              placeClashWarning(res);
            } catch (e) { showError(e); }
          },
        }, `#${o.number} `, h('span', { translate: 'no' }, jobText(o))))))] : null,
    // 0.74.2: the PDI preparations waiting in "Not planned", for every team.
    (data.pdi_preps || []).length ? [h('h3', {}, 'Put a PDI Prep here'),
      h('ul', { class: 'rows' }, data.pdi_preps.slice(0, 30).map((p) => h('li', {},
        h('button', {
          class: 'link pick', type: 'button',
          onClick: async () => {
            try {
              await putPrep(p, data, at, r.kind === 'place' ? { place_id: r.place_id } : { staff_id: r.staff_id });
              close();
              await rerender();
            } catch (e) { showError(e); }
          },
        }, h('span', {}, 'PDI Prep'), ' ', h('span', { translate: 'no' }, prepText(p))))))] : null);
  const { close } = openDialog('Plan', body);
}

/** Where the customer parked (the pin they tapped on the kiosk map) and left the key. */
function deliveryInfo(d) {
  if (!d) return null;
  return h('div', { class: 'delivery-map pl-delivery-map' },
    d.key_place ? h('div', { class: 'small' }, 'Key: ', h('strong', { translate: 'no' }, optText(d.key_place))) : null,
    d.map_id ? [
      h('div', { class: 'small muted' }, 'Parked: ', h('span', { translate: 'no' }, optText({ name: d.map_name, name_no: d.map_name_no }))),
      mapWithPin(d.map_id, d.pin_x, d.pin_y)] : null);
}

/** Tap on a job: its details, change start / mechanic / place / type / time it takes, take it off the plan, open it. */
function jobDialog(o, data, rerender) {
  if (!data.wo_access) {   // 0.73.0: the planner without work order access: the block's details only
    const type = data.job_types.find((t) => t.id === o.job_type_id);
    openDialog(`Work order #${o.number}`, h('div', {},
      h('p', {}, woBadge(o.status), ' ', h('span', { translate: 'no' }, [o.registration_number, [o.make, o.model].filter(Boolean).join(' ')].filter(Boolean).join(' · '))),
      type || o.title ? h('p', { translate: 'no' }, [type ? jobTypeName(type) : null, o.title].filter(Boolean).join(' · ')) : null,
      h('p', { class: 'muted small' }, `${isoNo(o.planned_local.slice(0, 10))} ${o.planned_local.slice(11, 16)} – `,
        h('span', {}, 'Done about'), ` ${isoNo(o.end_local.slice(0, 10))} ${o.end_local.slice(11, 16)}`),
      h('p', { class: 'muted small' }, 'Work orders are planned by the workshop.')));
    return;
  }
  const day = dateInput({ value: o.planned_local.slice(0, 10) });
  const time = timeInput({ value: o.planned_local.slice(11, 16) });
  const who = personSelect(data, o.assigned_to, true);
  const where = placeSelect(data, o.place_id);
  const type = typeSelect(data, o.job_type_id);
  const est = h('input', { type: 'text', inputmode: 'decimal', autocomplete: 'off', value: o.estimated_minutes ? String(Math.round((o.estimated_minutes / 60) * 100) / 100).replace('.', ',') : '' });
  const ok = h('button', { class: 'btn primary', type: 'submit' }, 'Save');
  const off = h('button', { class: 'link danger', type: 'button' }, 'Take off the plan');
  const arrived = h('button', { class: o.arrived_at ? 'btn small' : 'btn small primary', type: 'button' },
    o.arrived_at ? 'Not arrived after all' : '🔑 The car has arrived');
  arrived.addEventListener('click', () => busy(arrived, async () => {
    await api.post(`/work-orders/${o.id}/arrived`, { arrived: !o.arrived_at });
    close();
    await rerender();
  }));
  // The planning boxes first (the user's request), then the job, parts and arrival, and the kiosk delivery folded.
  const form = h('form', { class: 'pl-job-dialog' },
    data.can_edit ? [
      h('div', { class: 'grid' }, field('Date', day), field('Start', time), field('Estimated hours', est)),
      h('div', { class: 'grid' }, field('Mechanic', who), field('Place', where), field('Job type', type)),
      h('div', { class: 'actions spread' }, off, ok)] : null,
    h('p', {}, woBadge(o.status), ' ', h('span', { translate: 'no' }, [o.registration_number, [o.make, o.model].filter(Boolean).join(' '), o.customer_name].filter(Boolean).join(' · '))),
    o.title ? h('p', { translate: 'no' }, o.title) : null,
    h('p', { class: 'muted small' }, h('span', {}, 'Done about'), ` ${isoNo(o.end_local.slice(0, 10))} ${o.end_local.slice(11, 16)}`),
    partsReadyBar(o, data.can_edit, async () => { close(); await rerender(); }),
    // Opens the recall source's website with the car filled in (0.57.1); the result is recorded on the work order.
    o.recall_due ? h('p', { class: 'row' }, o.recall_sources?.length
      ? o.recall_sources.map((s) => h('a', { class: 'btn small primary', href: lookupUrl(s, o), target: '_blank', rel: 'noopener noreferrer' },
        o.recall_sources.length > 1 ? `🔍 ${s.name}` : '🔍 Check for recalls'))
      : h('span', { class: 'badge warn' }, '⚠ Check for recalls'),
    h('a', { class: 'small', href: `#/work-orders/${o.id}`, onClick: () => close() }, 'Record the result on the work order')) : null,
    h('p', {}, o.arrived_at ? h('span', { class: 'badge good' }, h('span', {}, 'Arrived'), ` ${fmtDate(o.arrived_at)}`)
      : h('span', { class: 'badge' }, 'Not arrived yet'), ' ', data.can_edit ? arrived : null),
    h('p', {}, h('a', { href: `#/work-orders/${o.id}`, onClick: () => close() }, 'Open the work order')),
    o.delivery ? h('details', { class: 'pl-kiosk' },
      h('summary', {}, h('span', {}, 'Delivered at the kiosk'), ` ${fmtDate(o.delivery.created_at)}`),
      deliveryInfo(o.delivery)) : null);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const s = est.value.trim().replace(',', '.');
    const minutes = s ? Math.round(Number(s) * 60) : null;
    if (s && (!Number.isFinite(minutes) || minutes <= 0)) { toast('Check the estimated hours', 'error'); return; }
    if (!day.value || !time.value) { toast('Enter the date and time', 'error'); return; }
    busy(ok, async () => {
      const res = await api.patch(`/work-orders/${o.id}`, {
        planned_at: `${day.value}T${time.value}`, assigned_to: numOrNull(who), place_id: numOrNull(where),
        job_type_id: numOrNull(type), estimated_minutes: minutes,
      });
      close();
      placeClashWarning(res);
      await rerender();
    });
  });
  off.addEventListener('click', () => busy(off, async () => {
    await api.patch(`/work-orders/${o.id}`, { planned_at: null });
    close();
    await rerender();
  }));
  const { close } = openDialog(`Work order #${o.number}`, form, { wide: true });
}

/** Put a job from "Not planned" on the plan (the same as dragging it). */
function placeDialog(o, data, rerender) {
  const day = dateInput({ value: String(data.days[0]) });
  const time = timeInput({ value: hhmm(data.window[0]) });
  const who = personSelect(data, o.assigned_to, true);
  const where = placeSelect(data, o.place_id);
  const ok = h('button', { class: 'btn primary', type: 'submit' }, 'Plan');
  const form = h('form', {},
    h('p', { translate: 'no' }, jobText(o)),
    h('div', { class: 'grid' }, field('Date', day), field('Start', time)),
    h('div', { class: 'grid' }, field('Mechanic', who), field('Place', where)),
    h('p', {}, h('a', { href: `#/work-orders/${o.id}`, onClick: () => close() }, 'Open the work order')),
    h('div', { class: 'actions' }, ok));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!day.value || !time.value) { toast('Enter the date and time', 'error'); return; }
    if (!who.value && !where.value) { toast('Choose a mechanic or a place', 'error'); return; }
    busy(ok, async () => {
      const res = await api.patch(`/work-orders/${o.id}`, { planned_at: `${day.value}T${time.value}`, assigned_to: numOrNull(who), place_id: numOrNull(where) });
      close();
      placeClashWarning(res);
      await rerender();
    });
  });
  const { close } = openDialog(`Plan work order #${o.number}`, form);
}

/** Add or change an absence (holiday / away / course / other). */
function absenceDialog(a, data, rerender) {
  if (!staffRows(data).length) { toast('Add people with "Lines" first', 'error'); return; }
  const isNew = !a?.id;
  const [ws, we] = data.window;
  const startIso = a?.start || `${String(data.days[0])}T${hhmm(ws)}`;
  const endIso = a?.end || `${startIso.slice(0, 10)}T${hhmm(we)}`;
  const who = personSelect(data, a?.staff_id ?? staffRows(data)[0]?.staff_id);
  const kind = h('select', {}, Object.entries(ABSENCE).map(([k, t]) => h('option', { value: k, selected: k === (a?.kind || 'holiday') }, t)));
  const d1 = dateInput({ value: startIso.slice(0, 10) });
  const t1 = timeInput({ value: startIso.slice(11, 16) });
  const d2 = dateInput({ value: endIso.slice(0, 10) });
  const t2 = timeInput({ value: endIso.slice(11, 16) });
  const note = h('input', { type: 'text', maxlength: 200, autocomplete: 'off', value: a?.note || '' });
  const ok = h('button', { class: 'btn primary', type: 'submit' }, 'Save');
  const del = isNew ? null : h('button', { class: 'link danger', type: 'button' }, 'Delete');
  const form = h('form', {},
    h('div', { class: 'grid' }, field('Person', who), field('Kind', kind)),
    h('div', { class: 'grid' }, field('From date', d1), field('From', t1), field('To date', d2), field('To', t2)),
    field('Note', note),
    h('p', { class: 'muted small' }, 'Don’t write why someone is away (health information is not stored here).'),
    h('div', { class: 'actions spread' }, del || h('span'), ok));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!d1.value || !t1.value || !d2.value || !t2.value) { toast('Enter the dates and times', 'error'); return; }
    busy(ok, async () => {
      const body = { staff_id: Number(who.value), kind: kind.value, start: `${d1.value}T${t1.value}`, end: `${d2.value}T${t2.value}`, note: note.value.trim() || null };
      if (isNew) await api.post('/planner/absences', body);
      else await api.put(`/planner/absences/${a.id}`, body);
      close();
      await rerender();
    });
  });
  del?.addEventListener('click', () => busy(del, async () => {
    if (!confirm('Delete this absence?')) return;
    await api.del(`/planner/absences/${a.id}`);
    close();
    await rerender();
  }));
  const { close } = openDialog(isNew ? 'New absence' : 'Absence', form);
}

/** A list with ↑ ↓ and remove, drawn by `label(item, i)`. */
function orderList(list, label, redraw, emptyText) {
  return list.length ? h('ul', { class: 'rows' }, list.map((p, i) => h('li', {},
    label(p, i),
    h('span', { class: 'nowrap' },
      h('button', { class: 'link small', type: 'button', disabled: i === 0, 'aria-label': 'Up', onClick: () => { [list[i - 1], list[i]] = [list[i], list[i - 1]]; redraw(); } }, '↑'), ' ',
      h('button', { class: 'link small', type: 'button', disabled: i === list.length - 1, 'aria-label': 'Down', onClick: () => { [list[i + 1], list[i]] = [list[i], list[i + 1]]; redraw(); } }, '↓'), ' ',
      h('button', { class: 'link danger small', type: 'button', onClick: () => { list.splice(i, 1); redraw(); } }, 'remove')))))
    : h('p', { class: 'empty' }, emptyText);
}

/** The planner's lines: people (order, take off, add from any team) and workshop places (lifts / bays). */
async function linesDialog(data, rerender) {
  let people;
  let shared;   // 0.82.0: every shared place, with the planners it is on
  try {
    [people, shared] = await Promise.all([api.get(`/planner/${data.team.id}/people`), api.get('/planner/places')]);
  } catch (e) { showError(e); return; }
  const list = staffRows(data).map((r) => ({ id: r.staff_id, name: r.name }));
  const spots = placeRows(data).map((r) => ({ id: r.place_id, name: r.name }));
  const box = h('div');
  const placeBox = h('div');
  const add = h('select', { 'aria-label': 'Add a person' });
  const addShared = h('select', { 'aria-label': 'Add a place' });
  const newPlace = h('input', { type: 'text', maxlength: 60, autocomplete: 'off', placeholder: 'e.g. Lift 1, Wheel alignment, Wash bay' });
  const others = (p) => (shared.find((x) => x.place_id === p.id)?.teams || []).filter((t) => t !== data.team.name);
  const deleteEverywhere = async (p) => {
    if (!confirm(`Delete ${p.name} for every planner? Jobs that are not finished are taken off the place (they stay on their mechanic's line).`)) return;
    try {
      await api.del(`/planner/places/${p.id}`);
      spots.splice(spots.indexOf(p), 1);
      shared = shared.filter((x) => x.place_id !== p.id);
      draw();
      toast('Deleted', 'success');
    } catch (e) { showError(e); }
  };
  const draw = () => {
    box.replaceChildren(orderList(list, (p) => h('span', { translate: 'no' }, p.name), draw, 'No people.'));
    const ids = new Set(list.map((p) => p.id));
    add.replaceChildren(h('option', { value: '' }, 'Add a person…'),
      ...people.filter((p) => !ids.has(p.id)).map((p) => h('option', { value: p.id, translate: 'no' }, p.name)));
    placeBox.replaceChildren(orderList(spots, (p) => {
      const inp = h('input', { type: 'text', maxlength: 60, value: p.name, 'aria-label': 'Name of the place', class: 'pl-place-name' });
      inp.addEventListener('input', () => { p.name = inp.value; });
      const also = p.id ? others(p) : [];
      return h('span', { class: 'pl-place-row' }, inp,
        also.length ? h('span', { class: 'muted small' }, 'Also on: ', h('span', { translate: 'no' }, also.join(', '))) : null,
        data.is_admin && p.id ? h('button', { class: 'link danger small', type: 'button', onClick: () => deleteEverywhere(p) }, 'delete for every planner') : null);
    }, draw, 'No places.'));
    const onIt = new Set(spots.map((p) => p.id));
    const free = shared.filter((x) => !onIt.has(x.place_id));
    addShared.hidden = !free.length;
    addShared.replaceChildren(h('option', { value: '' }, 'Add a shared place…'),
      ...free.map((x) => h('option', { value: x.place_id, translate: 'no' },
        x.teams.length ? `${x.name} (${x.teams.join(', ')})` : x.name)));
  };
  addShared.addEventListener('change', () => {
    const x = shared.find((p) => String(p.place_id) === addShared.value);
    if (x) { spots.push({ id: x.place_id, name: x.name }); draw(); }
  });
  add.addEventListener('change', () => {
    const p = people.find((x) => String(x.id) === add.value);
    if (p) { list.push({ id: p.id, name: p.name }); draw(); }
  });
  const addPlace = () => {
    const name = newPlace.value.trim();
    if (!name) return;
    // a name that is already a shared place adds that place (no duplicate lifts); the server does the same
    const key = (t) => t.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
    const same = shared.find((x) => key(x.name) === key(name));
    if (same && spots.some((p) => p.id === same.place_id)) { newPlace.value = ''; return; }
    spots.push(same ? { id: same.place_id, name: same.name } : { id: null, name });
    newPlace.value = '';
    draw();
  };
  newPlace.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); addPlace(); } });
  draw();
  const ok = h('button', { class: 'btn primary', type: 'button' }, 'Save');
  ok.addEventListener('click', () => busy(ok, async () => {
    if (newPlace.value.trim()) addPlace();
    if (spots.some((p) => !p.name.trim())) { toast('Give the place a name', 'error'); return; }
    await api.put(`/planner/${data.team.id}/rows`, { staff_ids: list.map((p) => p.id) });
    await api.put(`/planner/${data.team.id}/places`, { places: spots.map((p) => ({ id: p.id, name: p.name.trim() })) });
    close();
    toast('Saved', 'success');
    await rerender();
  }));
  const { close } = openDialog(`Lines · ${data.team.name}`, h('div', {},
    h('h3', {}, 'People'),
    h('p', { class: 'muted small' }, 'One line per person. Team members are on it unless taken off; people from other teams can be added.'),
    box, field('Add', add),
    h('h3', {}, 'Places in the workshop'),
    h('p', { class: 'muted small' }, 'Lifts, bays and other places that can be booked. They are shared by every team: each planner picks which places it shows. A job booked on a place shows on the place’s line on every planner that has it, and on its mechanic’s line. Removing a place here only takes it off this planner; a new name applies to every planner.'),
    placeBox,
    addShared,
    h('div', { class: 'inline pl-add-place' }, newPlace, h('button', { class: 'btn', type: 'button', onClick: addPlace }, '+ New place')),
    h('div', { class: 'actions' }, ok)), { wide: true });
}

/** Admins: the job types and their colours (they fill the jobs on the planner). */
async function jobTypesDialog(rerender) {
  let types;
  try { types = (await jobTypes(true)).map((t) => ({ ...t })); } catch (e) { showError(e); return; }
  const box = h('div');
  const draw = () => {
    box.replaceChildren(types.length ? h('div', { class: 'pl-types' },
      h('div', { class: 'pl-types-row head' }, h('span', {}, 'Colour'), h('span', {}, 'Name (English)'), h('span', {}, 'Name (Norwegian)'), h('span', {}, 'In use'),
        h('span', { title: 'Warranty / recall: the customer must sign the approval, with the warranty text' }, 'Customer must sign'), h('span')),
      types.map((t, i) => {
        const color = h('input', { type: 'color', value: t.color, 'aria-label': 'Colour' });
        color.addEventListener('input', () => { t.color = color.value; });
        const en = h('input', { type: 'text', maxlength: 60, value: t.name || '', 'aria-label': 'Name (English)' });
        en.addEventListener('input', () => { t.name = en.value; });
        const no = h('input', { type: 'text', maxlength: 60, value: t.name_no || '', 'aria-label': 'Name (Norwegian)' });
        no.addEventListener('input', () => { t.name_no = no.value; });
        const on = h('input', { type: 'checkbox', checked: t.active, 'aria-label': 'In use' });
        on.addEventListener('change', () => { t.active = on.checked; });
        const warranty = h('input', { type: 'checkbox', checked: !!t.warranty, 'aria-label': 'Customer must sign' });
        warranty.addEventListener('change', () => { t.warranty = warranty.checked; });
        return h('div', { class: 'pl-types-row' }, color, en, no, on, warranty,
          h('span', { class: 'nowrap' },
            h('button', { class: 'link small', type: 'button', disabled: i === 0, 'aria-label': 'Up', onClick: () => { [types[i - 1], types[i]] = [types[i], types[i - 1]]; draw(); } }, '↑'), ' ',
            h('button', { class: 'link small', type: 'button', disabled: i === types.length - 1, 'aria-label': 'Down', onClick: () => { [types[i + 1], types[i]] = [types[i], types[i + 1]]; draw(); } }, '↓')));
      })) : h('p', { class: 'empty' }, 'No job types.'));
  };
  draw();
  const addBtn = h('button', { class: 'btn', type: 'button', onClick: () => { types.push({ id: null, name: '', name_no: '', color: '#90CAF9', active: true }); draw(); } }, '+ Add job type');
  const ok = h('button', { class: 'btn primary', type: 'button' }, 'Save');
  ok.addEventListener('click', () => busy(ok, async () => {
    if (types.some((t) => !String(t.name || '').trim())) { toast('Give the job type a name', 'error'); return; }
    await api.put('/job-types', { types: types.map((t) => ({ id: t.id, name: t.name.trim(), name_no: (t.name_no || '').trim() || null, color: t.color, active: t.active, warranty: !!t.warranty })) });
    await jobTypes(true);
    close();
    toast('Saved', 'success');
    await rerender();
  }));
  const { close } = openDialog('Job types', h('div', {},
    h('p', { class: 'muted small' }, 'The colour fills the job on the planner. A job type that is not in use is kept on old work orders.'),
    box, h('div', { class: 'actions spread' }, addBtn, ok)), { wide: true });
}

/** 0.81.0 (the user's request): admins choose which work orders this team's planner shows, by job type (also those
 *  without one) and the PDI Prep. Hidden ones still count in the booked hours. */
function visibilityDialog(data, rerender) {
  const vis = data.visibility || { hidden_types: [], hide_untyped: false, hide_pdi_prep: false };
  const hidden = new Set(vis.hidden_types);
  // types in use, and any switched-off type that is hidden here (so it can be shown again)
  const types = data.job_types.filter((t) => t.active || hidden.has(t.id));
  const box = (checked, label, swatch, raw = false) => {
    const c = h('input', { type: 'checkbox', checked });
    return [c, h('label', { class: 'pl-vis-check' }, c, swatch, h('span', raw ? { translate: 'no' } : {}, label))];
  };
  const rows = types.map((t) => [t.id, ...box(!hidden.has(t.id), jobTypeName(t), h('span', { class: 'pl-swatch', style: `background:${t.color}` }), true)]);
  const [untyped, untypedRow] = box(!vis.hide_untyped, 'Work orders without a job type', null);
  const [prep, prepRow] = box(!vis.hide_pdi_prep, "PDI Prep (the car's preparation before a PDI)", h('span', { class: 'pl-swatch', style: `background:${PDI_PREP_COLOR}` }));
  const ok = h('button', { class: 'btn primary', type: 'button' }, 'Save');
  ok.addEventListener('click', () => busy(ok, async () => {
    await api.put(`/planner/${data.team.id}/visibility`, {
      hidden_types: rows.filter(([, c]) => !c.checked).map(([id]) => id),
      hide_untyped: !untyped.checked,
      hide_pdi_prep: !prep.checked,
    });
    close();
    toast('Saved', 'success');
    await rerender();
  }));
  const { close } = openDialog(`Shown on this planner · ${data.team.name}`, h('div', {},
    h('p', { class: 'muted small' }, 'Tick what this team sees on its planner and under Not planned. Hidden work orders still count in the booked hours, so a busy person is not shown as free.'),
    h('h3', {}, 'Job types'),
    types.length ? h('div', { class: 'pl-vis-list' }, rows.map(([, , row]) => row), untypedRow) : untypedRow,
    h('h3', {}, 'PDI'),
    prepRow,
    h('div', { class: 'actions' }, ok)));
}

// ---------------------------------------------------------------- bookings that aren't work orders (0.73.0)

const hoursText = (min) => String(Math.round((min / 60) * 100) / 100).replace('.', ',');

/** Add or change a booking: type (the team's list), time + length, person / place, the car from stock and the
 *  customer when the type asks for them, a title and a note. Test drives: car warnings and "Start test drive". */
function bookingDialog(b, data, rerender, preset = {}) {
  if (b?.pdi_order_id) { prepBookingDialog(b, data, rerender); return; }
  const editable = !b || canEditBooking(data, b);
  const types = (data.booking_types || []).filter((t) => t.active || t.id === b?.type_id);
  if (!b && !types.length) { toast('Add booking types first: Options → Booking types', 'error'); return; }
  const startIso = b?.start || preset.start;

  if (!editable) {   // a booking from another team's planner
    openDialog('Booking', h('div', {},
      h('p', { translate: 'no' }, h('strong', {}, jobTypeName({ name: b.type_name, name_no: b.type_name_no }) || '–'),
        b.title ? ` · ${b.title}` : ''),
      h('p', { class: 'muted small' }, `${isoNo(b.start.slice(0, 10))} ${b.start.slice(11, 16)}–${b.end.slice(11, 16)}`),
      carText(b) ? h('p', { translate: 'no' }, carText(b)) : null,
      b.customer_name ? h('p', { translate: 'no' }, [b.customer_name, b.customer_phone].filter(Boolean).join(' · ')) : null,
      b.note ? h('p', { class: 'doc-body', translate: 'no' }, b.note) : null,
      h('p', { class: 'muted small' }, 'Made on another team’s planner.')));
    return;
  }

  const typeSel = h('select', {}, types.map((t) => h('option', { value: t.id, selected: t.id === b?.type_id, translate: 'no' }, jobTypeName(t))));
  const title = h('input', { type: 'text', maxlength: 120, autocomplete: 'off', value: b?.title || null });
  const day = dateInput({ value: startIso.slice(0, 10) });
  const time = timeInput({ value: startIso.slice(11, 16) });
  const len = h('input', { type: 'text', inputmode: 'decimal', autocomplete: 'off', value: hoursText(b?.minutes || 60) });
  const who = personSelect(data, b ? b.staff_id : preset.staff_id ?? null, true);
  const where = placeSelect(data, b ? b.place_id : preset.place_id ?? null);
  const note = h('textarea', { rows: 3, maxlength: 1000 }, b?.note || '');
  const cname = nameInput({ maxlength: 120, value: b?.customer_name || null });
  const cphone = h('input', { type: 'tel', maxlength: 30, inputmode: 'tel', autocomplete: 'off', placeholder: 'e.g. 912 34 567', value: b?.customer_phone || null });
  const warn = h('div');

  // The car from stock: search by reg. no., VIN or make / model.
  let car = b?.vehicle_id ? { id: b.vehicle_id, text: carText(b) || `#${b.vehicle_id}` } : null;
  const carSlot = h('div');
  const drawCar = () => {
    if (car) {
      carSlot.replaceChildren(h('div', { class: 'inline' }, h('strong', { translate: 'no' }, car.text), ' ',
        h('button', { class: 'link small', type: 'button', onClick: () => { car = null; drawCar(); checkCar(); } }, 'change')));
      return;
    }
    const q = h('input', { type: 'search', placeholder: 'Reg. no., VIN or make / model…', 'aria-label': 'Find the car', autocomplete: 'off' });
    const res = h('div');
    let seq = 0;
    q.addEventListener('input', debounce(async () => {
      const my = ++seq;
      if (q.value.trim().length < 2) { res.replaceChildren(); return; }
      try {
        const list = await api.get(`/planner/cars?q=${encodeURIComponent(q.value.trim())}`);
        if (my !== seq) return;
        res.replaceChildren(list.length
          ? h('ul', { class: 'rows pick-list', translate: 'no' }, list.map((v) => {
            const text = carText(v) || v.vin;
            return h('li', {}, h('button', { class: 'link pick', type: 'button', onClick: () => { car = { id: v.id, text }; drawCar(); checkCar(); } }, text));
          }))
          : h('p', { class: 'empty' }, 'No cars in stock match.'));
      } catch (e) { showError(e); }
    }, 250));
    carSlot.replaceChildren(q, res);
  };
  drawCar();

  const minutesOf = () => {
    const s = len.value.trim().replace(',', '.');
    const m = Math.round(Number(s) * 60);
    return s && Number.isFinite(m) && m > 0 ? m : null;
  };
  // Live warnings for the car (already booked then, out on a test drive, not in stock): warn, never block.
  let checkSeq = 0;
  const checkCar = debounce(async () => {
    const my = ++checkSeq;
    warn.replaceChildren();
    if (!car || !day.value || !time.value) return;
    try {
      const q = new URLSearchParams({ vehicle_id: car.id, start: `${day.value}T${time.value}`, minutes: minutesOf() || 60 });
      if (b) q.set('exclude', b.id);
      const r = await api.get(`/planner/bookings/check?${q}`);
      if (my !== checkSeq || !r.warnings.length) return;
      warn.replaceChildren(h('div', { class: 'notice warn' }, h('ul', { class: 'plain' }, r.warnings.map((w) => h('li', {}, w)))));
    } catch { /* only a warning */ }
  }, 300);
  [day, time].forEach((x) => x.addEventListener('change', checkCar));
  len.addEventListener('input', checkCar);

  const chosenType = () => types.find((t) => String(t.id) === typeSel.value) || null;
  const carField = h('div', { class: 'field' }, h('label', {}, 'Car from stock *'), carSlot, warn);
  const custBox = h('div', { class: 'grid' }, field('Customer’s name *', cname), field('Customer’s phone', cphone));
  const custNote = h('p', { class: 'muted small' }, 'The customer’s name and phone are deleted automatically a while after the booking.');
  const showFor = () => {
    const t = chosenType();
    const needCar = !!(t && (t.needs_car || t.test_drive));
    const needCust = !!(t && (t.needs_customer || t.test_drive));
    carField.hidden = !needCar;
    custBox.hidden = !needCust;
    custNote.hidden = !needCust;
    if (needCar) checkCar();
  };
  typeSel.addEventListener('change', showFor);
  showFor();

  const ok = h('button', { class: 'btn primary', type: 'submit' }, 'Save');
  const del = b ? h('button', { class: 'link danger', type: 'button' }, 'Delete booking') : null;
  del?.addEventListener('click', () => busy(del, async () => {
    if (!confirm('Delete this booking?')) return;
    await api.del(`/planner/bookings/${b.id}`);
    close();
    await rerender();
  }));
  // On the day: start the test drive with the car and the customer filled in (licence photo + privacy as usual).
  const startDrive = b && b.type_test_drive && b.vehicle_id && !b.test_drive_id && canOpen('#/test-drive')
    ? h('a', { class: 'btn', href: `#/test-drive/new/${b.vehicle_id}?booking=${b.id}`, onClick: () => close() }, '🔑 Start test drive')
    : null;

  const form = h('form', { class: 'pl-job-dialog' },
    h('div', { class: 'grid' }, field('Type *', typeSel), field('Title', title)),
    h('div', { class: 'grid' }, field('Date', day), field('Start', time), field('Hours', len)),
    h('div', { class: 'grid' }, field('Person', who), placeRows(data).length ? field('Place', where) : null),
    carField, custBox, custNote,
    field('Note', note),
    b?.test_drive_id ? h('p', { class: 'small' }, h('span', { class: 'badge good' }, 'Test drive started'), ' ',
      canOpen('#/test-drive') ? h('a', { href: '#/test-drive', onClick: () => close() }, 'Test drive page') : null) : null,
    h('div', { class: 'actions spread' }, del || h('span'), h('span', { class: 'row' }, startDrive, ok)));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const t = chosenType();
    const minutes = minutesOf();
    if (!t) { toast('Choose the booking type', 'error'); return; }
    if (!day.value || !time.value) { toast('Enter the date and time', 'error'); return; }
    if (!minutes) { toast('Check the hours', 'error'); len.focus(); return; }
    if (!who.value && !where.value) { toast('Choose the person or the place', 'error'); return; }
    const needCar = t.needs_car || t.test_drive;
    const needCust = t.needs_customer || t.test_drive;
    if (needCar && !car) { toast('Choose the car', 'error'); return; }
    if (needCust && !cname.value.trim()) { toast('Enter the customer’s name', 'error'); cname.focus(); return; }
    const body = {
      type_id: t.id, title: title.value.trim() || null, note: note.value.trim() || null,
      start: `${day.value}T${time.value}`, minutes, staff_id: numOrNull(who), place_id: numOrNull(where),
      vehicle_id: needCar ? car.id : null,
      customer_name: needCust ? cname.value.trim() : null, customer_phone: needCust ? cphone.value.trim() || null : null,
    };
    busy(ok, async () => {
      const r = b ? await api.patch(`/planner/bookings/${b.id}`, body)
        : await api.post('/planner/bookings', { ...body, team_id: data.team.id });
      close();
      showWarnings(r);
      await rerender();
    });
  });
  const { close } = openDialog(b ? 'Booking' : 'New booking', form, { wide: true });
}

/** The team's own booking types (0.73.0, the user's choice: a separate list per team): name EN + NO, colour, and what
 *  a booking of the type asks for. Anyone who can plan the team changes them. */
function bookingTypesDialog(data, rerender) {
  const types = (data.booking_types || []).map((t) => ({ ...t }));
  const box = h('div');
  const check = (t, key, label) => {
    const c = h('input', { type: 'checkbox', checked: !!t[key], 'aria-label': label });
    c.addEventListener('change', () => { t[key] = c.checked; });
    return c;
  };
  const draw = () => {
    box.replaceChildren(types.length ? h('div', { class: 'pl-types' },
      h('div', { class: 'pl-types-row pl-btypes-row head' }, h('span', {}, 'Colour'), h('span', {}, 'Name (English)'), h('span', {}, 'Name (Norwegian)'),
        h('span', {}, 'Car from stock'), h('span', {}, 'Customer'), h('span', { title: 'A car and a customer, double-booking warnings and "Start test drive"' }, 'Test drive'),
        h('span', {}, 'In use'), h('span')),
      types.map((t, i) => {
        const color = h('input', { type: 'color', value: t.color, 'aria-label': 'Colour' });
        color.addEventListener('input', () => { t.color = color.value; });
        const en = h('input', { type: 'text', maxlength: 60, value: t.name || '', 'aria-label': 'Name (English)' });
        en.addEventListener('input', () => { t.name = en.value; });
        const no = h('input', { type: 'text', maxlength: 60, value: t.name_no || '', 'aria-label': 'Name (Norwegian)' });
        no.addEventListener('input', () => { t.name_no = no.value; });
        return h('div', { class: 'pl-types-row pl-btypes-row' }, color, en, no,
          check(t, 'needs_car', 'Car from stock'), check(t, 'needs_customer', 'Customer'), check(t, 'test_drive', 'Test drive'),
          check(t, 'active', 'In use'),
          h('span', { class: 'nowrap' },
            h('button', { class: 'link small', type: 'button', disabled: i === 0, 'aria-label': 'Up', onClick: () => { [types[i - 1], types[i]] = [types[i], types[i - 1]]; draw(); } }, '↑'), ' ',
            h('button', { class: 'link small', type: 'button', disabled: i === types.length - 1, 'aria-label': 'Down', onClick: () => { [types[i + 1], types[i]] = [types[i], types[i + 1]]; draw(); } }, '↓')));
      })) : h('p', { class: 'empty' }, 'No booking types yet.'));
  };
  draw();
  const addBtn = h('button', {
    class: 'btn', type: 'button',
    onClick: () => { types.push({ id: null, name: '', name_no: '', color: '#B0BEC5', active: true, needs_car: false, needs_customer: false, test_drive: false }); draw(); },
  }, '+ Add booking type');
  const ok = h('button', { class: 'btn primary', type: 'button' }, 'Save');
  ok.addEventListener('click', () => busy(ok, async () => {
    if (types.some((t) => !String(t.name || '').trim())) { toast('Give the booking type a name', 'error'); return; }
    await api.put(`/planner/${data.team.id}/booking-types`, {
      types: types.map((t) => ({
        id: t.id, name: t.name.trim(), name_no: (t.name_no || '').trim() || null, color: t.color, active: !!t.active,
        needs_car: !!t.needs_car, needs_customer: !!t.needs_customer, test_drive: !!t.test_drive,
      })),
    });
    close();
    toast('Saved', 'success');
    await rerender();
  }));
  const { close } = openDialog(`Booking types · ${data.team.name}`, h('div', {},
    h('p', { class: 'muted small' }, 'Bookings that are not work orders, e.g. everyday tasks, test drives and meetings. The list belongs to this team; the colour fills the booking on the planner.'),
    box, h('div', { class: 'actions spread' }, addBtn, ok)), { wide: true });
}

/** A PDI preparation on the planner (0.74.0): time, length, person / place; the car and the order come from the PDI.
 *  Removed here or on the PDI order; it goes away with the order (cancelled, date removed). */
function prepBookingDialog(b, data, rerender) {
  let close = () => {};
  const editable = canEditBooking(data, b);
  const orderLink = canOpen('#/pdi-orders') ? h('a', { href: `#/pdi-orders?car=${b.vehicle_id}`, onClick: () => close() }, 'Open the PDI order')
    : canOpen(`#/vehicles/${b.vehicle_id}`) ? h('a', { href: `#/vehicles/${b.vehicle_id}`, onClick: () => close() }, 'Open the car') : null;
  const head = [
    h('p', {}, h('strong', {}, 'PDI Prep'), ' ', h('span', { translate: 'no' }, [carText(b), b.vehicle_customer].filter(Boolean).join(' · '))),
    b.pdi_prepared ? h('p', {}, h('span', { class: 'badge good' }, '✓ Prepared for the PDI')) : null,
  ];
  if (!editable) {
    ({ close } = openDialog('PDI Prep', h('div', {}, head,
      h('p', { class: 'muted small' }, `${isoNo(b.start.slice(0, 10))} ${b.start.slice(11, 16)}–${b.end.slice(11, 16)}`),
      orderLink ? h('p', {}, orderLink) : null)));
    return;
  }
  const day = dateInput({ value: b.start.slice(0, 10) });
  const time = timeInput({ value: b.start.slice(11, 16) });
  const len = h('input', { type: 'text', inputmode: 'decimal', autocomplete: 'off', value: hoursText(b.minutes) });
  const who = personSelect(data, b.staff_id, true);
  const where = placeSelect(data, b.place_id);
  const ok = h('button', { class: 'btn primary', type: 'submit' }, 'Save');
  const del = h('button', { class: 'link danger', type: 'button' }, 'Take off the planner');
  del.addEventListener('click', () => busy(del, async () => {
    await api.del(`/planner/bookings/${b.id}`);
    close();
    await rerender();
  }));
  const form = h('form', { class: 'pl-job-dialog' }, head,
    h('div', { class: 'grid' }, field('Date', day), field('Start', time), field('Hours', len)),
    h('div', { class: 'grid' }, field('Person', who), placeRows(data).length ? field('Place', where) : null),
    orderLink ? h('p', {}, orderLink) : null,
    h('div', { class: 'actions spread' }, del, ok));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const s = len.value.trim().replace(',', '.');
    const minutes = Math.round(Number(s) * 60);
    if (!day.value || !time.value) { toast('Enter the date and time', 'error'); return; }
    if (!s || !Number.isFinite(minutes) || minutes <= 0) { toast('Check the hours', 'error'); return; }
    if (!who.value && !where.value) { toast('Choose the person or the place', 'error'); return; }
    busy(ok, async () => {
      showWarnings(await api.patch(`/planner/bookings/${b.id}`, { start: `${day.value}T${time.value}`, minutes, staff_id: numOrNull(who), place_id: numOrNull(where) }));
      close();
      await rerender();
    });
  });
  ({ close } = openDialog('PDI Prep', form));
}
