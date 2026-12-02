// Work hours (0.49.0): the ⏱ button (start / end my day, the running work order clock) and the admins' #/hours page.
// Everyone starts and ends their own day; only admins see the hours (list, corrections, CSV export).
// Breaks (System page → Work hours) are taken off the worked time on the server (worktime.py). Server: routers/hours.py.
import {
  api, append, busy, canSee, dateInput, fmtDate, h, openDialog, osloTodayIso, session, showError, timeInput, toast,
} from '../ui.js';
import { lang } from '../i18n.js';

/** 8100 → "2 h 15 min", 2700 → "45 min". */
export function fmtDuration(seconds) {
  const m = Math.round((Number(seconds) || 0) / 60);
  if (m < 60) return `${m} min`;
  const rest = m % 60;
  return rest ? `${Math.floor(m / 60)} h ${String(rest).padStart(2, '0')} min` : `${m / 60} h`;
}

/** "2026-11-25T11:30" (local Oslo time from the server) → "25.11.2026 11:30" (no time zone shift). */
export function fmtLocal(s, withDate = true) {
  if (!s) return '–';
  const [d, t] = s.split('T');
  const [y, mo, dd] = d.split('-');
  return withDate ? `${dd}.${mo}.${y} ${t.slice(0, 5)}` : t.slice(0, 5);
}

const hhmm = (s) => (s ? s.split('T')[1].slice(0, 5) : '');
const changed = () => window.dispatchEvent(new Event('carbonara:clock-changed'));

// ---------------------------------------------------------------- ⏱ in the top bar

/** "End my day" (0.80.8, the user's rule): more than an hour after the end of working hours, ask whether ending now is
 *  right, or end at the end of working hours / another time. Resolves the new state (unchanged when closed). */
async function endDay(st) {
  if (!st.late_end) return api.post('/hours/day/end');
  const choice = await lateEndDialog(st);
  if (choice === undefined) return st;
  return api.post('/hours/day/end', choice ? { end: choice } : {});
}

/** Resolves null (end now), "hh:mm" (that time today) or undefined (closed). */
function lateEndDialog(st) {
  return new Promise((resolve) => {
    let finished = false;
    const finish = (v) => { if (finished) return; finished = true; resolve(v); close(); };
    const now = new Date().toLocaleTimeString('nb-NO', { hour: '2-digit', minute: '2-digit', timeZone: 'Europe/Oslo' });
    const other = timeInput({ value: st.period.end });
    const body = h('div', {},
      h('p', {}, h('span', {}, 'Your working hours end at'), ` ${st.period.end}. `, h('span', {}, 'It is now'), ` ${now}.`),
      h('p', { class: 'muted small' }, 'Is that right, or did you finish earlier and forget to end your day?'),
      h('div', { class: 'actions left' },
        h('button', { class: 'btn primary', type: 'button', onClick: () => finish(null) }, `Yes, end at ${now}`),
        h('button', { class: 'btn', type: 'button', onClick: () => finish(st.period.end) }, `End at ${st.period.end}`)),
      h('div', { class: 'field' }, h('label', {}, 'Another time'), h('div', { class: 'inline' }, other,
        h('button', { class: 'btn', type: 'button', onClick: () => {
          if (!other.value) { toast('Enter the time', 'error'); return; }
          finish(other.value);
        } }, 'End at this time'))));
    const { dialog, close } = openDialog('End my day', body);
    dialog.addEventListener('close', () => finish(undefined));
  });
}

/** A day not ended / a clock left running from an earlier day (0.80.8): when did the work end? Marked as changed
 *  afterwards on #/hours. `done` runs after saving. */
export function closeDialog(st, done) {
  const day = (iso) => iso.slice(0, 10).split('-').reverse().join('.');
  const c = st.stale_clock;
  const clockEnd = c ? timeInput({ value: c.suggested_end, required: true }) : null;
  const days = (st.open_days || []).map((d) => ({ d, input: timeInput({ value: d.suggested_end, required: true }) }));
  const ok = h('button', { class: 'btn primary', type: 'submit' }, 'Save');
  const form = h('form', {},
    h('p', { class: 'muted small' }, 'Choose when the work ended. It is marked as changed afterwards in the work hours.'),
    ...days.map(({ d, input }) => h('div', { class: 'field' },
      h('label', {}, h('span', {}, 'Working day'), ` ${day(d.day)}, `, h('span', {}, 'started'), ` ${hhmm(d.start)}: `,
        h('span', {}, 'when did you finish?')), input)),
    c ? h('div', { class: 'field' },
      h('label', {}, h('span', {}, 'Clock on work order'), ` #${c.number}`, c.title ? h('span', { translate: 'no' }, ` ${c.title}`) : null,
        ', ', h('span', {}, 'running since'), ` ${day(c.start)} ${hhmm(c.start)}: `, h('span', {}, 'when did the work end?')),
      clockEnd) : null,
    h('div', { class: 'actions' }, ok));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if ([clockEnd, ...days.map((x) => x.input)].some((i) => i && !i.value)) { toast('Enter the time', 'error'); return; }
    busy(ok, async () => {
      if (c) await api.post('/hours/close-clock', { id: c.id, day: c.day, end: clockEnd.value });
      for (const { d, input } of days) await api.post('/hours/close-day', { id: d.id, end: input.value });
      close();
      toast('Saved', 'success');
      changed();
      await done?.();
    });
  });
  const { close } = openDialog('When did the work end?', form);
}

/** The reminder bars over every page (0.80.8): not started within working hours, a day not ended, a clock left
 *  running. `refresh` redraws them. */
export function hoursBars(st, refresh) {
  if (!st) return [];
  const bars = [];
  if (st.open_days?.length || st.stale_clock) {
    const what = st.open_days?.length
      ? `Your working day ${st.open_days.map((d) => d.day.split('-').reverse().join('.')).join(', ')} was not ended`
      : `The clock on work order #${st.stale_clock.number} is still running from an earlier day`;
    bars.push(h('div', { class: 'notify-bar warn' }, h('span', {}, '⏱ ', what),
      h('button', { class: 'btn primary small', type: 'button', onClick: () => closeDialog(st, refresh) }, 'Set the end time')));
  }
  if (st.remind_start) {
    const b = h('button', { class: 'btn primary small', type: 'button' }, '▶ Start my day');
    b.addEventListener('click', () => busy(b, async () => { await api.post('/hours/day/start'); changed(); await refresh(); }));
    bars.push(h('div', { class: 'notify-bar' },
      h('span', {}, '⏱ ', `You haven't started your working day (working hours ${st.period.start}–${st.period.end})`), b));
  }
  return bars;
}

/** The ⏱ panel: my day and my running clock. */
export async function clockPanel() {
  let st;
  try { st = await api.get('/hours/me'); } catch (e) { showError(e); return; }
  const body = h('div');
  const { close } = openDialog('Work hours', body);
  const act = (label, cls, run) => {
    const b = h('button', { class: cls, type: 'button' }, label);
    b.addEventListener('click', () => busy(b, async () => {
      st = await run();
      changed();
      draw();
    }));
    return b;
  };
  const post = (path) => () => api.post(path);
  const draw = () => {
    const day = st.day;
    const r = st.running;
    body.replaceChildren(...[
      !st.enabled ? h('div', { class: 'notice' }, 'Work hours are switched off (System page).') : null,
      st.enabled && (st.open_days?.length || st.stale_clock) ? h('div', { class: 'notice warn' },
        h('span', {}, 'An earlier working day or clock was not ended.'), ' ',
        h('button', { class: 'link', type: 'button', onClick: () => { close(); closeDialog(st, () => changed()); } }, 'Set the end time')) : null,
      st.enabled ? h('section', { class: 'clock-box' },
        h('h3', {}, 'My working day'),
        !day ? h('p', { class: 'muted' }, 'Not started today.')
          : day.end ? h('p', {}, h('span', {}, 'Started'), ` ${hhmm(day.start)} · `, h('span', {}, 'ended'), ` ${hhmm(day.end)}`)
            : h('p', {}, h('span', {}, 'Started at'), ` ${hhmm(day.start)}`),
        st.period ? h('p', { class: 'muted small' }, h('span', {}, 'Working hours:'), ` ${st.period.start}–${st.period.end}`) : null,
        day?.breaks?.length ? h('p', { class: 'muted small' }, h('span', {}, 'Breaks today:'), ` ${day.breaks.join(', ')}`) : null,
        h('div', { class: 'actions left' },
          !day ? act('▶ Start my day', 'btn primary', post('/hours/day/start'))
            : day.end ? act('▶ Start again', 'btn', post('/hours/day/start'))
              : act('■ End my day', 'btn danger', () => endDay(st)))) : null,
      h('section', { class: 'clock-box' },
        h('h3', {}, 'Work order clock'),
        r ? h('p', {},
          h('a', { href: `#/work-orders/${r.work_order_id}`, onClick: () => close() }, `#${r.number}`), ' ',
          h('span', { translate: 'no' }, [r.title, [r.make, r.model].filter(Boolean).join(' '), r.registration_number].filter(Boolean).join(' · ')),
          h('span', { class: 'muted small block' }, h('span', {}, 'Running since'), ` ${hhmm(r.start)}`))
          : h('p', { class: 'muted' }, 'No clock running. Start it on a work order.'),
        r ? h('div', { class: 'actions left' }, act('■ Stop clock', 'btn', post('/hours/clock/stop'))) : null),
      h('div', { class: 'actions left' },
        canSee('work_orders') ? h('a', { class: 'btn', href: '#/work-orders', onClick: () => close() }, 'Work orders') : null,
        h('a', { class: 'btn', href: '#/hours', onClick: () => close() }, session.me?.is_admin ? 'All work hours' : 'My work hours')),
    ].filter(Boolean));
  };
  draw();
}
// ---------------------------------------------------------------- #/hours (admins: everyone; others: their own, 0.80.8)

const addDays = (iso, n) => {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};
const mondayOf = (iso) => {
  const d = new Date(`${iso}T12:00:00Z`);
  return addDays(iso, -((d.getUTCDay() + 6) % 7));
};
const isoNo = (iso) => iso.split('-').reverse().join('.');

// Day / Week / Month / Year (0.80.9, the user's request: "make it easy to select one day, week, month and year").
// The period is kept in the address (`p`), ◀ ▶ step one period, "Today" jumps to the one with today in it.
const PERIODS = { day: 'Day', week: 'Week', month: 'Month', year: 'Year' };
const ymd = (y, m, d) => new Date(Date.UTC(y, m - 1, d, 12)).toISOString().slice(0, 10);
/** [start, end] of the period that holds `iso`. */
function periodRange(p, iso) {
  const [y, m] = iso.split('-').map(Number);
  if (p === 'day') return [iso, iso];
  if (p === 'month') return [ymd(y, m, 1), ymd(y, m + 1, 0)];
  if (p === 'year') return [ymd(y, 1, 1), ymd(y, 12, 31)];
  const mon = mondayOf(iso);
  return [mon, addDays(mon, 6)];
}
/** The period `n` steps from the one starting at `start`. */
function stepPeriod(p, start, n) {
  const [y, m] = start.split('-').map(Number);
  if (p === 'day') return periodRange(p, addDays(start, n));
  if (p === 'week') return periodRange(p, addDays(start, 7 * n));
  if (p === 'month') return periodRange(p, ymd(y, m + n, 1));
  return periodRange(p, ymd(y + n, 1, 1));
}
/** ISO week number (weeks start on Monday; week 1 holds 4 January). */
function isoWeek(iso) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7) + 3);
  const firstThursday = new Date(Date.UTC(d.getUTCFullYear(), 0, 4));
  return 1 + Math.round(((d - firstThursday) / 86400000 - 3 + ((firstThursday.getUTCDay() + 6) % 7)) / 7);
}
/** "Week 49 · 30.11.2026 – 06.12.2026", "December 2026", "2026", "02.12.2026" (month names in the user's language). */
function periodLabel(p, start, end) {
  if (p === 'day') return isoNo(start);
  if (p === 'year') return start.slice(0, 4);
  if (p === 'month') {
    return new Date(`${start}T12:00:00Z`).toLocaleDateString(lang === 'no' ? 'nb-NO' : 'en-GB',
      { month: 'long', year: 'numeric', timeZone: 'UTC' });
  }
  if (p === 'week') return `${lang === 'no' ? 'Uke' : 'Week'} ${isoWeek(start)} · ${isoNo(start)} – ${isoNo(end)}`;
  return `${isoNo(start)} – ${isoNo(end)}`;
}

export async function hoursView(el, _params, host = el) {
  const saved = new URLSearchParams(location.hash.split('?')[1] || '');
  const period = (PERIODS[saved.get('p')] || saved.get('p') === 'custom') ? saved.get('p') : (saved.get('start') ? 'custom' : 'week');
  const [defStart, defEnd] = periodRange(period === 'custom' ? 'week' : period, osloTodayIso());
  const start = saved.get('start') || defStart;
  const end = saved.get('end') || (saved.get('start') && period !== 'custom' ? periodRange(period, start)[1] : defEnd);
  const who = saved.get('staff') || '';
  const q = `start=${start}&end=${end}${who ? `&staff_id=${who}` : ''}`;
  const [data, stats] = await Promise.all([api.get(`/hours?${q}`), api.get(`/hours/stats?${q}`).catch(() => null)]);
  const go = (s, e, p = who, per = period) => {
    const q = new URLSearchParams({ p: per, start: s, end: e, ...(p ? { staff: p } : {}) }).toString();
    location.hash = `#/hours?${q}`;
  };
  const pick = (per) => { const [s, e] = periodRange(per, data.start); go(s, e, who, per); };
  const step = (n) => {
    if (period === 'custom') { const len = (Date.parse(data.end) - Date.parse(data.start)) / 86400000 + 1; go(addDays(data.start, n * len), addDays(data.end, n * len)); return; }
    const [s, e] = stepPeriod(period, data.start, n);
    go(s, e);
  };
  const today = () => { const per = period === 'custom' ? 'week' : period; const [s, e] = periodRange(per, osloTodayIso()); go(s, e, who, per); };
  const rerender = async () => {
    try {
      const fresh = h('div');
      await hoursView(fresh, [], host);
      host.replaceChildren(...fresh.childNodes);
    } catch (e) { showError(e); }
  };
  const from = dateInput({ value: data.start });
  const to = dateInput({ value: data.end });
  const admin = !!data.admin;
  const person = !admin ? null : h('select', { 'aria-label': 'Person' }, h('option', { value: '' }, 'Everyone'),
    data.staff.map((s) => h('option', { value: s.id, selected: String(s.id) === who, translate: 'no' }, s.name)));
  // Typed dates = a period of your own ("custom").
  from.addEventListener('change', () => from.value && go(from.value, to.value || from.value, who, 'custom'));
  to.addEventListener('change', () => to.value && go(from.value || to.value, to.value, who, 'custom'));
  person?.addEventListener('change', () => go(data.start, data.end, person.value));
  const periodButtons = h('div', { class: 'seg hours-periods' }, Object.entries(PERIODS).map(([k, label]) =>
    h('button', { class: `btn small${k === period ? ' primary' : ''}`, type: 'button', 'aria-pressed': String(k === period), onClick: () => pick(k) }, label)));
  // Long periods: the days fold under each person (the totals and work orders stay visible).
  const longPeriod = (Date.parse(data.end) - Date.parse(data.start)) / 86400000 + 1 > 7;
  const exportHref = `/api/hours/export?start=${data.start}&end=${data.end}${who ? `&staff_id=${who}` : ''}`;

  append(el,
    h('div', { class: 'page-head' },
      h('div', {}, h('h1', {}, admin ? 'Work hours' : 'My work hours'),
        h('div', { class: 'muted' }, admin
          ? 'Start and end of each person’s day and the time on work orders. Breaks are taken off. Only administrators see everyone’s hours.'
          : 'Your working days and the time you worked on work orders. Breaks are taken off. Ask an administrator to correct something.')),
      h('div', { class: 'row-actions' },
        h('a', { class: 'btn', href: exportHref }, '⬇ Export (CSV)'),
        admin ? h('button', { class: 'btn primary', type: 'button', onClick: () => dayDialog(null, data, rerender) }, '+ Add a day') : null)),
    !data.enabled ? h('div', { class: 'card notice' }, 'Work hours are switched off on the System page: nobody can start their day now.') : null,
    h('div', { class: 'toolbar hours-toolbar' },
      periodButtons,
      h('button', { class: 'btn', type: 'button', 'aria-label': 'Previous', onClick: () => step(-1) }, '◀'),
      h('strong', { class: 'hours-period-label', translate: 'no' }, periodLabel(period, data.start, data.end)),
      h('button', { class: 'btn', type: 'button', 'aria-label': 'Next', onClick: () => step(1) }, '▶'),
      h('button', { class: 'link', type: 'button', onClick: today }, 'Today'),
      person),
    h('details', { class: 'hours-custom no-print' }, h('summary', { class: 'small' }, 'Choose dates'),
      h('div', { class: 'toolbar' }, from, h('span', {}, '–'), to)),
    keyFiguresCard(stats),
    h('p', { class: 'muted small' }, h('span', {}, 'Breaks (System page):'), ` ${data.default_breaks.join(', ') || '–'}`,
      ' · ', h('span', {}, '* = changed afterwards (hover for who and when)')),
    data.people.length ? data.people.map((p) => personCard(p, data, rerender, admin, longPeriod,
      stats?.people.find((s) => s.staff_id === p.staff_id)))
      : h('p', { class: 'empty' }, `No hours ${isoNo(data.start)} – ${isoNo(data.end)}.`));
}

/** * after a day or a time on a work order that was changed afterwards (0.80.8, the user's request): by an admin, or by
 *  the person answering when the work ended. */
const editedMark = (x) => (x.edited_at ? h('span', {
  class: 'edited-mark', title: `Changed afterwards ${fmtDate(x.edited_at)}${x.edited_by_name ? ` · ${x.edited_by_name}` : ''}`,
}, '*') : null);

// ---------------------------------------------------------------- key figures (0.80.10)

const hrs = (s) => `${(Math.round((Number(s) || 0) / 36) / 100).toLocaleString('nb-NO', { minimumFractionDigits: 1, maximumFractionDigits: 2 })} h`;
const pct = (a, b) => (b > 0 ? `${Math.round((a / b) * 100)} %` : '–');
const kr = (x) => `${Math.round(Number(x) || 0).toLocaleString('nb-NO')} kr`;
/** Efficiency colour: at or over 100 % good, 85–99 % plain, below that a warning. */
const effBadge = (a, b) => (b > 0 ? h('span', { class: `badge ${a / b >= 1 ? 'good' : a / b >= 0.85 ? '' : 'warn'}` }, pct(a, b)) : '–');

/** Key figures for the period (the user's request: efficiency and other stats from the work hours). Per person, and
 *  a total row when there are several. How each figure is worked out is folded under the table. */
function keyFiguresCard(stats) {
  if (!stats || !stats.people.length) return null;
  const admin = stats.admin;
  const head = ['Person', 'Expected', 'At work', 'On work orders', 'Utilisation', 'Invoiced hours', 'Efficiency',
    'Paid by customer', 'Not invoiced yet', ...(admin ? ['Labour revenue'] : [])];
  const row = (s, cls = '') => h('tr', { class: cls },
    h('td', { translate: 'no' }, s.name),
    h('td', { class: 'num' }, hrs(s.expected_seconds)),
    h('td', { class: 'num' }, hrs(s.worked_seconds), s.expected_seconds ? h('span', { class: 'muted small block' }, pct(s.worked_seconds, s.expected_seconds)) : null),
    h('td', { class: 'num' }, hrs(s.on_orders_seconds)),
    h('td', { class: 'num' }, pct(s.on_orders_seconds, s.worked_seconds)),
    h('td', { class: 'num' }, hrs(s.invoiced_seconds)),
    h('td', { class: 'num' }, effBadge(s.invoiced_seconds, s.invoiced_clocked_seconds)),
    h('td', { class: 'num' }, hrs(s.paid_seconds)),
    h('td', { class: 'num' }, hrs(s.not_invoiced_seconds)),
    admin ? h('td', { class: 'num' }, kr(s.revenue)) : null);
  const absence = (s) => Object.entries(s.absence_seconds || {}).filter(([, v]) => v > 0);
  const away = stats.people.filter((s) => absence(s).length);
  const ABS = { holiday: 'Holiday', away: 'Away', course: 'Course', other: 'Other' };
  return h('section', { class: 'card key-figures' },
    h('h2', {}, 'Key figures'),
    h('div', { class: 'table-wrap' }, h('table', { class: 'price-table' },
      h('thead', {}, h('tr', {}, head.map((x, i) => h('th', { class: i ? 'num' : '' }, x)))),
      h('tbody', {}, stats.people.map((s) => row(s)),
        stats.people.length > 1 ? row({ ...stats.total, name: 'Total', absence_seconds: {} }, 'total-row') : null))),
    away.length ? h('p', { class: 'muted small' }, h('span', {}, 'Absence (taken off the expected hours):'), ' ',
      away.map((s, i) => h('span', {}, i ? ' · ' : '', h('span', { translate: 'no' }, s.name), ': ',
        absence(s).map(([k, v], j) => [j ? ', ' : '', h('span', {}, ABS[k] || k), ` ${hrs(v)}`])))) : null,
    h('details', { class: 'small' }, h('summary', {}, 'How these are worked out'),
      h('ul', {},
        h('li', {}, 'Expected: working days × working hours (your own work period, else the System page), minus breaks and absences in the planner, up to today.'),
        h('li', {}, 'At work: from “Start my day” to “End my day”, minus breaks. The % is of the expected hours.'),
        h('li', {}, 'On work orders: the clock on work orders. Utilisation = on work orders ÷ at work.'),
        h('li', {}, 'Invoiced hours: the labour hours on the work orders’ invoices, shared out by who clocked the time on each work order.'),
        h('li', {}, 'Efficiency = invoiced hours ÷ the clocked hours on those invoiced work orders. Over 100 % = the job took less time than was invoiced.'),
        h('li', {}, 'Paid by customer: invoiced hours on invoices marked as paid. Not invoiced yet: clocked on work orders without an invoice (cancelled ones not counted).'),
        admin ? h('li', {}, 'Labour revenue: the invoices’ labour lines in kr ex VAT, after discounts, shared out the same way.') : null)));
}

function personCard(p, data, rerender, admin, longPeriod = false, stat = null) {
  const rows = p.days.map((d) => [
    h('tr', { class: d.end || !d.start ? '' : 'open-day' },
      h('td', { class: 'nowrap' }, isoNo(String(d.day)), editedMark(d)),
      h('td', {}, d.start ? hhmm(d.start) : h('span', { class: 'muted' }, '–')),
      h('td', {}, d.end ? hhmm(d.end) : d.start ? h('span', { class: 'badge warn' }, 'Not ended') : '–'),
      h('td', { class: 'small' }, d.breaks.join(', ') || '–'),
      h('td', { class: 'num' }, d.start ? fmtDuration(d.worked_seconds) : '–'),
      h('td', { class: 'num' }, d.order_seconds ? fmtDuration(d.order_seconds) : '–'),
      h('td', { class: 'no-print nowrap' }, !admin ? null
        : d.id ? h('button', { class: 'link small', type: 'button', onClick: () => dayDialog({ ...d, staff_id: p.staff_id, name: p.name }, data, rerender) }, 'change')
          : h('button', { class: 'link small', type: 'button', onClick: () => dayDialog({ new_for: p.staff_id, day: String(d.day) }, data, rerender) }, '+ day'))),
    d.note ? h('tr', { class: 'sub-row' }, h('td'), h('td', { colspan: 6, class: 'muted small pre-line', translate: 'no' }, d.note)) : null,
    ...d.entries.map((t) => h('tr', { class: 'sub-row' },
      h('td'),
      h('td', { colspan: 3, class: 'small' },
        h('a', { href: `#/work-orders/${t.work_order_id}` }, `#${t.number}`), ' ',
        t.title ? h('span', { translate: 'no' }, t.title) : null, ' ',
        h('span', { class: 'muted' }, `${hhmm(t.start)}–${t.end ? hhmm(t.end) : ''}`),
        editedMark(t),
        t.running ? [' ', h('span', { class: 'badge good' }, 'Running')] : null),
      h('td'),
      h('td', { class: 'num small' }, fmtDuration(t.seconds)),
      h('td', { class: 'no-print' }, t.running || !admin ? null
        : h('button', { class: 'link small', type: 'button', onClick: () => entryDialog({ ...t, staff_id: p.staff_id }, rerender) }, 'change')))),
  ]);
  return h('section', { class: 'card' },
    h('div', { class: 'card-head' }, h('h2', { translate: 'no' }, p.name),
      h('span', { class: 'muted' }, h('span', {}, 'Worked:'), ` ${fmtDuration(p.worked_seconds)} · `,
        h('span', {}, 'on work orders:'), ` ${fmtDuration(p.order_seconds)}`)),
    (() => {
      const table = h('div', { class: 'table-wrap' }, h('table', { class: 'price-table hours-table' },
        h('thead', {}, h('tr', {}, h('th', {}, 'Date'), h('th', {}, 'Start'), h('th', {}, 'End'), h('th', {}, 'Breaks'),
          h('th', { class: 'num' }, 'Worked'), h('th', { class: 'num' }, 'Work orders'), h('th', { class: 'no-print' }))),
        h('tbody', {}, rows.flat().filter(Boolean))));
      // Month / year (0.80.9): the days fold, so a long period shows the totals first.
      return longPeriod ? h('details', { class: 'hours-days' }, h('summary', {}, `Days (${p.days.length})`), table) : table;
    })(),
    workOrderSummary(p, stat));
}

/** The work orders worked on in the period, with the time on each (0.80.8: everyone's own work order history), and
 *  from 0.80.10 the estimate and the invoiced hours (their share) when the key figures are there. */
function workOrderSummary(p, stat = null) {
  const by = new Map();
  p.days.forEach((d) => d.entries.forEach((t) => {
    const w = by.get(t.work_order_id) || { id: t.work_order_id, number: t.number, title: t.title, seconds: 0 };
    w.seconds += t.seconds;
    by.set(t.work_order_id, w);
  }));
  if (!by.size) return null;
  const extra = new Map((stat?.orders || []).map((o) => [o.id, o]));
  const list = [...by.values()].sort((a, b) => b.number - a.number);
  return h('details', { class: 'hours-orders' },
    h('summary', {}, `Work orders in this period (${list.length})`),
    h('ul', { class: 'rows' }, list.map((w) => {
      const o = extra.get(w.id);
      return h('li', {},
        h('span', {}, h('a', { href: `#/work-orders/${w.id}` }, `#${w.number}`), ' ',
          w.title ? h('span', { translate: 'no' }, w.title) : null,
          o ? h('span', { class: 'muted small block' },
            o.estimated_minutes ? [h('span', {}, `Estimate ${fmtDuration(o.estimated_minutes * 60)}`), ' · '] : null,
            o.invoiced ? [h('span', {}, `Invoiced ${hrs(o.invoiced_seconds)}`), o.paid ? [' · ', h('span', {}, 'paid')] : null]
              : h('span', {}, o.status === 'cancelled' ? 'Cancelled' : 'Not invoiced yet')) : null),
        h('span', { class: 'nowrap' }, fmtDuration(w.seconds)));
    })));
}

const fieldEl = (label, input, hint) => h('div', { class: 'field' }, h('label', {}, label), input,
  hint ? h('div', { class: 'muted small' }, hint) : null);

/** Add or change one person's day: start, end, that day's breaks, note. */
function dayDialog(d, data, done) {
  const isNew = !d?.id;
  const person = isNew ? h('select', {}, data.staff.map((s) => h('option', {
    value: s.id, selected: String(s.id) === String(d?.new_for ?? ''), translate: 'no',
  }, s.name))) : null;
  const day = isNew ? dateInput({ value: d?.day || osloTodayIso(), required: true }) : null;
  const start = timeInput({ value: d?.start ? hhmm(d.start) : '', required: true });
  const end = timeInput({ value: d?.end ? hhmm(d.end) : '' });
  const breaks = h('input', { type: 'text', autocomplete: 'off', value: (d?.breaks ?? data.default_breaks).join(', '), placeholder: '11:30-12:00, 14:00-14:15' });
  const note = h('textarea', { rows: 2, maxlength: 500 }, d?.note || '');
  const ok = h('button', { class: 'btn primary', type: 'submit' }, 'Save');
  const del = isNew ? null : h('button', { class: 'link danger', type: 'button' }, 'Delete the day');
  const form = h('form', {},
    !isNew ? h('p', {}, h('strong', { translate: 'no' }, d.name), ` · ${isoNo(String(d.day))}`) : null,
    isNew ? h('div', { class: 'grid' }, fieldEl('Person', person), fieldEl('Date', day)) : null,
    h('div', { class: 'grid' }, fieldEl('Start *', start), fieldEl('End', end, 'Empty = not ended. An end before the start is the next day.')),
    fieldEl('Breaks this day', breaks, 'e.g. 11:30-12:00, 14:00-14:15. Empty = no breaks.'),
    fieldEl('Note', note),
    h('div', { class: 'actions spread' }, del || h('span'), ok));
  const payload = () => ({
    start: start.value, end: end.value || null, note: note.value.trim() || null,
    breaks: breaks.value.split(',').map((s) => s.trim()).filter(Boolean),
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!start.value) { toast('Enter the start time', 'error'); return; }
    busy(ok, async () => {
      if (isNew) await api.post('/hours/days', { ...payload(), staff_id: Number(person.value), day: day.value });
      else await api.put(`/hours/days/${d.id}`, { ...payload(), day: String(d.day) });
      close();
      toast('Saved', 'success');
      await done();
    });
  });
  del?.addEventListener('click', () => busy(del, async () => {
    if (!confirm('Delete this day? The time on work orders is kept.')) return;
    await api.del(`/hours/days/${d.id}`);
    close();
    await done();
  }));
  const { close } = openDialog(isNew ? 'Add a day' : 'Change the day', form);
}

/** Add or change time on a work order (admins). `t.number` + `t.staff_id` for a new entry from a work order page. */
export function entryDialog(t, done, { staff = null } = {}) {
  const isNew = !t.id;
  const person = isNew && staff ? h('select', {}, staff.map((s) => h('option', { value: s.id, translate: 'no' }, s.name))) : null;
  const day = dateInput({ value: t.start ? t.start.slice(0, 10) : osloTodayIso(), required: true });
  const start = timeInput({ value: t.start ? hhmm(t.start) : '', required: true });
  const end = timeInput({ value: t.end ? hhmm(t.end) : '', required: true });
  const note = h('input', { type: 'text', maxlength: 500, autocomplete: 'off', value: t.note || '' });
  const ok = h('button', { class: 'btn primary', type: 'submit' }, 'Save');
  const del = isNew ? null : h('button', { class: 'link danger', type: 'button' }, 'Delete');
  const form = h('form', {},
    h('p', {}, h('strong', {}, `#${t.number}`), t.staff_name ? [' · ', h('span', { translate: 'no' }, t.staff_name)] : null),
    person ? fieldEl('Person', person) : null,
    h('div', { class: 'grid' }, fieldEl('Date', day), fieldEl('Start *', start), fieldEl('End *', end)),
    fieldEl('Note', note),
    h('p', { class: 'muted small' }, 'Breaks inside the time are taken off.'),
    h('div', { class: 'actions spread' }, del || h('span'), ok));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!start.value || !end.value || !day.value) { toast('Enter the date, start and end', 'error'); return; }
    busy(ok, async () => {
      const body = { day: day.value, start: start.value, end: end.value, note: note.value.trim() || null };
      if (isNew) await api.post('/hours/entries', { ...body, work_order_number: t.number, staff_id: Number(person?.value || t.staff_id) });
      else await api.put(`/hours/entries/${t.id}`, body);
      close();
      toast('Saved', 'success');
      await done();
    });
  });
  del?.addEventListener('click', () => busy(del, async () => {
    if (!confirm('Delete this time?')) return;
    await api.del(`/hours/entries/${t.id}`);
    close();
    await done();
  }));
  const { close } = openDialog(isNew ? 'Add time' : 'Change time', form);
}
