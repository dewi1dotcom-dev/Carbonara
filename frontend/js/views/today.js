// The start page ("Today board"): what needs doing today and tomorrow first,
// then what needs attention, then a few numbers.
import { lang } from '../i18n.js';
import { api, append, boardBlock as block, boardRow as row, canOpen, canSee, carText, fmtDate, h, pdiCarHref, session, tyreText, vehicleTitle } from '../ui.js';
import { optText } from './deliveries.js';
import { messageBoard } from './messages.js';
import { WAITING } from './workorders.js';
import { DEV } from './hms.js';
import { diskNotice, workerStatusNotice } from './system.js';

// Summer / winter wheels against the studded tyre season: cars here, plus rental cars for users
// who see Rental cars. The meta is separate nodes so each part translates.
const tyreRows = (list) => list.filter((t) => !t.rental || canSee('rental')).map((t) => row(
  t.rental ? '#/rental' : `#/vehicles/${t.id}`, carText(t),
  [t.rental ? [h('span', {}, 'rental car'), ' · '] : null,
    h('span', {}, tyreText(t).replace(/^(Summer|Winter) wheels – /, ''))],
  t.level === 'bad' ? 'bad' : ''));

const weekday = new Intl.DateTimeFormat(lang === 'no' ? 'nb-NO' : 'en-GB', { timeZone: 'Europe/Oslo', weekday: 'long' });
const clock = new Intl.DateTimeFormat('nb-NO', { timeZone: 'Europe/Oslo', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });

const since = (iso) => {
  const min = Math.max(0, Math.round((Date.now() - new Date(iso).getTime()) / 60000));
  return min < 60 ? `${min} min` : `${Math.floor(min / 60)} h ${min % 60} min`;
};
const RECALL_REASON = { arrival: 'new in storage', pdi: 'PDI booked', storage: 'regular check in storage' };
const inDays = (n) => (n < 0 ? `${-n} d overdue` : n === 0 ? 'today' : n === 1 ? 'tomorrow' : `in ${n} d`);

// withPrep: today/tomorrow also show whether the car is prepared (notification bar until it is).
const pdiRow = (o, withPrep = false) => row(pdiCarHref(o.vehicle_id), carText(o),
  [o.pdi_at && clock.format(new Date(o.pdi_at)), o.location_code && `spot ${o.location_code}`,
    withPrep && (o.prepared_at ? '✓ prepared' : 'not prepared yet')].filter(Boolean).join(' · '),
  withPrep && !o.prepared_at ? 'bad' : '');

// Work order rows: "#number reg. no." + customer / title, and why it is listed. The meta is separate nodes (translation).
const woText = (w) => [`#${w.number}`, w.registration_number].filter(Boolean).join(' ');
const woWho = (w) => h('span', { translate: 'no' }, [w.customer_name, w.title].filter(Boolean).join(' · '));
function woBlocks(wo) {
  const more = h('a', { class: 'small', href: '#/work-orders?show=attention' }, 'All work orders that need a look →');
  return [
    block('📌', 'Work orders to follow up', wo.follow_up.map((w) => row(`#/work-orders/${w.id}`, woText(w), [woWho(w), ' · ',
      h('span', {}, `look again ${fmtDate(w.follow_up_on, false)}`), w.waiting ? [' · ', h('span', {}, WAITING[w.waiting] || '')] : null], 'bad')),
    { cls: 'bad', more: wo.follow_up.length ? more : null }),
    block('💤', 'Quiet work orders – nothing has happened for a while', wo.quiet.map((w) => row(`#/work-orders/${w.id}`, woText(w),
      [woWho(w), ' · ', h('span', {}, `no activity for ${w.quiet_days} d`)], w.quiet === 'bad' ? 'bad' : '')),
    { cls: wo.quiet.some((w) => w.quiet === 'bad') ? 'bad' : 'warn', more: wo.quiet.length && !wo.follow_up.length ? more : null }),
    block('🧾', 'Work done – not invoiced yet', wo.not_invoiced.map((w) => row(`#/work-orders/${w.id}`, woText(w),
      [woWho(w), ' · ', h('span', {}, `done ${fmtDate(w.done_at, false)}`)])), { cls: 'warn' }),
  ];
}

// HSE rows (0.68.0): the deviation number and kind only (the text may describe an injury).
function hmsBlocks(x) {
  return [
    block('⚠', 'HSE: deviation reports to handle', x.deviations.map((v) => row(`#/hms/deviations/${v.id}`, `#${v.number} · ${DEV[v.kind]}`,
      [h('span', {}, `reported ${fmtDate(v.reported_at, false)}`), v.overdue ? [' · ', h('span', {}, 'past the deadline')] : null],
      v.status === 'new' || v.overdue ? 'bad' : '')), { cls: x.deviations.some((v) => v.status === 'new') ? 'bad' : 'warn' }),
    block('⏰', 'HSE: measures past their deadline', x.overdue.map((a) => row(a.source === 'risk' ? '#/hms?tab=risks' : `#/hms/deviations/${a.id}`,
      h('span', { translate: 'no' }, a.measure), [h('span', {}, `deadline ${fmtDate(a.deadline_on, false)}`),
        a.responsible_name ? [' · ', h('span', { translate: 'no' }, a.responsible_name)] : null], 'bad')), { cls: 'bad' }),
  ];
}

export async function todayView(el) {
  // System admins: is the background worker alive (it does the promised GDPR deletions), and is there
  // enough disk space?
  const [d, health] = await Promise.all([api.get('/dashboard'),
    session.me?.is_superadmin ? api.get('/system/health').catch(() => null) : null]);
  const worker = health?.worker;
  const disk = health?.disk;
  const n = d.numbers;
  const day = new Date(`${d.today}T12:00:00`);

  append(el,
    h('div', { class: 'page-head' },
      h('div', {}, h('h1', {}, 'Today'),
        h('div', { class: 'muted' }, `${weekday.format(day)} ${fmtDate(d.today, false)}`)),
      h('a', { class: 'btn primary big', href: '#/intake' }, '+ New arrival')),

    worker && !worker.ok ? workerStatusNotice(worker, { link: true }) : null,
    disk && disk.level !== 'ok' ? diskNotice(disk, { link: true }) : null,

    // ---- message board: notes to everyone, 24 hours each (loads itself)
    messageBoard(),

    // ---- today & tomorrow
    block('🔧', 'PDI tomorrow – make the car ready', d.pdi_tomorrow.map((o) => pdiRow(o, true)), { cls: 'warn' }),
    block('🔧', 'PDI today', d.pdi_today.map((o) => pdiRow(o, true)), { cls: 'info' }),
    block('⏰', 'PDI date passed – mark as done?', d.pdi_overdue.map((o) =>
      row(pdiCarHref(o.vehicle_id), carText(o), `was ${fmtDate(o.pdi_at)}`)), { cls: 'bad' }),
    block('🔋', 'Storage checks due (new cars)', d.storage_due.map((s) =>
      row(`#/vehicles/${s.id}`, carText(s), s.kind === 'arrival' ? 'first storage check missing'
        : `${s.title} · ${s.in_days < 0 ? `${-s.in_days} d overdue` : s.in_days === 0 ? 'today' : `in ${s.in_days} d`}`,
      s.in_days < 0 || s.kind === 'arrival' ? 'bad' : '')), { cls: d.storage_due.some((s) => s.in_days < 0) ? 'bad' : 'warn' }),
    block('🔌', '12V battery charging due (used cars)', d.battery_due.map((b) =>
      row(`#/vehicles/${b.id}`, carText(b),
        `${b.last_charged ? `last charged ${fmtDate(b.last_charged, false)}` : 'not charged since it came into storage'} · ${inDays(b.in_days)}`,
        b.in_days < 0 ? 'bad' : '')), { cls: d.battery_due.some((b) => b.in_days < 0) ? 'bad' : 'warn' }),
    // Recall checks (views/recalls.js): after arrival, PDI booked, or regularly in storage.
    block('📣', 'Recall checks due', d.recall_due.map((c) =>
      row(`#/vehicles/${c.id}`, carText(c), [h('span', {}, RECALL_REASON[c.reason] ?? c.reason), ' · ',
        h('span', {}, c.last_checked ? `last checked ${fmtDate(c.last_checked, false)}` : 'not checked yet')])), { cls: 'warn' }),
    block('🔑', 'Out on test drive', d.test_drives.map((t) => (t.plate_moved_at
      ? row(`#/test-drive?return=${t.id}`, carText(t), 'trade plates moved to another car – register the return', 'bad')
      : row('#/test-drive', carText(t), `${t.customer_name} · ${since(t.started_at)}`))),
      { cls: d.test_drives.some((t) => t.plate_moved_at) ? 'bad' : 'neutral' }),
    // Dropped off at the delivery kiosk; the meta is separate nodes so each part translates.
    block('🚗', 'Customer cars delivered – not received yet', d.deliveries.map((x) =>
      row('#/deliveries', x.registration_number, [
        h('span', { translate: 'no' }, x.customer_name), ' · ', h('span', {}, `delivered ${fmtDate(x.created_at)}`),
        x.key_place ? [' · ', h('span', {}, 'Key: '), h('span', { translate: 'no' }, optText(x.key_place))] : null,
      ])), { cls: 'info', more: h('a', { class: 'small', href: '#/deliveries' }, 'All customer deliveries →') }),
    canSee('rental') ? block('🚙', 'Rental cars not returned on time', d.rentals_late.map((r) =>
      row('#/rental', carText(r), [h('span', { translate: 'no' }, r.customer_name), ' · ',
        h('span', {}, `expected back ${fmtDate(r.expected_return_at)}`)], 'bad')), { cls: 'bad' }) : null,
    block('📋', 'Arrivals in progress', d.arrivals.map((i) =>
      row(`#/inspections/${i.id}`, vehicleTitle(i), [i.inspector_name, `started ${fmtDate(i.started_at)}`].filter(Boolean).join(' · '))), { cls: 'neutral' }),

    // ---- needs attention
    h('h2', { class: 'today-heading' }, 'Needs attention'),
    // Work orders that aren't forgotten (0.61.0): follow-up due, quiet for the System page's days, not invoiced.
    ...(canSee('work_orders') && d.work_orders ? woBlocks(d.work_orders) : []),
    // HSE (0.68.0; the server sends it to HSE editors only): deviation reports to handle, measures past the deadline.
    ...(d.hms ? hmsBlocks(d.hms) : []),
    block('✉', 'PDI orders waiting for the workshop’s reply', d.pdi_waiting.map((o) =>
      row(pdiCarHref(o.vehicle_id), carText(o), o.sent_via === 'print'
        ? `printed / PDF ${fmtDate(o.sent_at, false)} · enter the date when they reply`
        : `sent ${fmtDate(o.sent_at, false)} to ${o.sent_to} · enter the date when they reply`)), { cls: 'neutral' }),
    block('📝', 'PDI orders not sent yet', d.pdi_drafts.map((o) =>
      row(pdiCarHref(o.vehicle_id), carText(o), `started ${fmtDate(o.created_at, false)}${o.created_by_name ? ` by ${o.created_by_name}` : ''}`)), { cls: 'neutral' }),
    block('⚠', 'Open recalls', d.recalls_open.map((r) =>
      row(`#/vehicles/${r.id}`, carText(r), [h('span', { translate: 'no' }, [r.code, r.title].filter(Boolean).join(': ')),
        r.certainty === 'possible' ? [' ', h('span', {}, '(possible)')] : null], r.certainty === 'confirmed' ? 'bad' : '')),
    { cls: d.recalls_open.some((r) => r.certainty === 'confirmed') ? 'bad' : 'warn' }),
    block('🛂', 'EU-kontroll due', d.eu_control.map((c) =>
      row(`#/vehicles/${c.id}`, carText(c), `${fmtDate(c.due, false)} (${inDays(c.in_days)})`, c.in_days <= 1 ? 'bad' : '')),
      { cls: d.eu_control.some((c) => c.in_days <= 1) ? 'bad' : 'warn' }),
    canSee('rental') ? block('🛂', 'Rental cars – EU-kontroll due', d.rental_eu_control.map((c) =>
      row('#/rental', carText(c), `${fmtDate(c.due, false)} (${inDays(c.in_days)})`, c.in_days <= 1 ? 'bad' : '')),
      { cls: d.rental_eu_control.some((c) => c.in_days <= 1) ? 'bad' : 'warn' }) : null,
    block('❄️', 'Summer wheels – change to winter wheels', tyreRows(d.tyres_summer),
      { cls: d.tyres_summer.some((t) => t.level === 'bad') ? 'bad' : 'warn' }),
    block('☀️', 'Winter wheels – the studded tyre season has ended', tyreRows(d.tyres_winter), { cls: 'info' }),
    block('🛠', 'Service due', d.service.map((c) =>
      row(`#/vehicles/${c.id}`, carText(c), `${fmtDate(c.due, false)} (${inDays(c.in_days)})`, c.in_days < -31 ? 'bad' : '')), { cls: 'warn' }),
    block('⚠', 'Statens vegvesen differences to check', d.registry_mismatches.map((c) =>
      row(`#/vehicles/${c.id}`, carText(c), 'open the car to confirm')), { cls: 'warn' }),
    !(d.pdi_waiting.length || d.pdi_drafts.length || d.eu_control.length || d.service.length || d.registry_mismatches.length
      || d.recalls_open.length
      || (canSee('work_orders') && d.work_orders && (d.work_orders.follow_up.length || d.work_orders.quiet.length
        || d.work_orders.not_invoiced.length))
      || (canSee('rental') && d.rental_eu_control.length)
      || (d.hms && (d.hms.deviations.length || d.hms.overdue.length))
      || tyreRows(d.tyres_summer).length || tyreRows(d.tyres_winter).length)
      ? h('p', { class: 'empty' }, 'Nothing needs attention. 👍') : null,

    // ---- upcoming & numbers
    block('📅', 'Upcoming PDIs', d.pdi_upcoming.map((o) => row(pdiCarHref(o.vehicle_id), carText(o),
      [fmtDate(o.pdi_at), o.location_code && `spot ${o.location_code}`].filter(Boolean).join(' · '))), { cls: 'neutral' }),
    h('section', { class: 'today-tiles' },
      tile(n.in_storage, 'In storage', '#/storage'),
      tile(n.free_places, 'Free places', '#/storage'),
      tile(n.arrived_this_week, 'Arrived this week', '#/arrivals'),
      tile(n.pdi_this_week, 'PDIs this week', '#/pdi'),
      tile(n.ready_for_delivery, 'Ready for registration and delivery', '#/vehicles?status=ready')));
}

function tile(value, label, href) {
  const inner = [h('span', { class: 'tile-num' }, String(value ?? 0)), h('span', { class: 'tile-label muted small' }, label)];
  return href && canOpen(href) ? h('a', { class: 'card tile', href }, inner) : h('div', { class: 'card tile' }, inner);
}
