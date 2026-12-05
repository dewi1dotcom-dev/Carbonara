import { PANEL_LABELS } from '../diagram.js';
import { tr as trText } from '../i18n.js';
import { vehicleCustomerRow } from './customers.js';
import { documentDialog, documentsCard } from './documents.js';
import { editDialog as pdiEditDialog, pdiBanner, pdiCard } from './pdi.js';
import { photosCard } from './carphotos.js';
import { marketCard, marketOn } from './market.js';
import { priceCard, priceValue } from './prices.js';
import { recallBadge, recallsCard, recallsOn } from './recalls.js';
import { batteryCard, storageCard } from './storagecare.js';
import { workOrdersCard } from './workorders.js';
import {
  api, append, badge, busy, canOpen, canSee, CONDITION, session, dateInput, descriptionGuide, osloTodayIso, duplicateNotice, finnLink, finnUrl, serviceStatus, debounce, euStatus, fmtDate, fmtKm, FUEL_TYPES, h, openDialog, photoUrl, pill,
  readyBadge, regStatus, showError, spotLabel, STATUS,
  toast, tyreBadge, vehicleTitle, viewPhoto, vinCorrectionDialog, WHEELS, wheelsSelect,
} from '../ui.js';

export async function vehiclesView(el) {
  const search = h('input', { type: 'search', placeholder: 'Search VIN, make, model, reg. no or spot…' });
  const statusSel = h('select', { 'aria-label': 'Status' }, h('option', { value: '' }, 'All statuses'),
    ['intake', 'in_storage', 'off_site'].map((s) => h('option', { value: s }, STATUS[s])),
    h('option', { value: 'ready' }, 'Ready for registration and delivery'));
  const conditionSel = h('select', { 'aria-label': 'New or used' }, h('option', { value: '' }, 'New and used'),
    h('option', { value: 'new' }, 'Factory new cars'), h('option', { value: 'used' }, 'Used cars'),
    h('option', { value: 'unset' }, 'New/used not chosen'));
  const count = h('p', { class: 'muted small' });
  const results = h('div', { class: 'list' });

  // The filters are kept in the address (#/vehicles?…), so Back and reload keep them.
  const saved = new URLSearchParams(location.hash.split('?')[1] || '');
  search.value = saved.get('q') || '';
  statusSel.value = saved.get('status') || '';
  conditionSel.value = saved.get('condition') || '';

  async function load() {
    const params = new URLSearchParams();
    if (search.value.trim()) params.set('q', search.value.trim());
    if (statusSel.value) params.set('status', statusSel.value);
    if (conditionSel.value) params.set('condition', conditionSel.value);
    history.replaceState(null, '', `#/vehicles${params.toString() ? `?${params}` : ''}`);
    try {
      const rows = await api.get(`/vehicles?${params}`);
      count.textContent = `${rows.length} ${rows.length === 1 ? 'car' : 'cars'}`;
      results.replaceChildren(...(rows.length ? rows.map((v) => vehicleCard(v))
        : [h('p', { class: 'empty' }, 'No vehicles found.')]));
    } catch (e) { showError(e); }
  }
  search.addEventListener('input', debounce(load, 250));
  statusSel.addEventListener('change', load);
  conditionSel.addEventListener('change', load);

  const guide = carsGuide();
  append(el,
    h('div', { class: 'page-head' },
      h('div', {}, h('h1', {}, 'Cars in stock'),
        h('a', { href: '#/vehicles/deleted', class: 'small' }, '🗑 Recently deleted'), ' · ',
        h('a', { href: '#/prices', class: 'small' }, '💰 Price overview'),
        marketOn() ? [' · ', h('a', { href: '#/market', class: 'small' }, '📈 Market prices')] : null),
      h('div', { class: 'row-actions' },
        guide.button,
        // Same as on Today / Arrivals (a smoother workflow); only for teams that can open the arrival inspection.
        canOpen('#/intake') ? h('a', { class: 'btn primary big', href: '#/intake' }, '+ New arrival') : null)),
    guide.panel,
    h('div', { class: 'toolbar' }, search, statusSel, conditionSel),
    count,
    results);
  await load();
}

/** "ⓘ Description" on Cars in stock (0.88.4, the user's request; like Work orders): what each car card shows and every
 *  badge `carBadges` can give, in the same order. Keep it in step when a badge is added. */
function carsGuide() {
  const b = (cls, text) => h('span', { class: `badge ${cls}`.trim() }, text);
  const rows = (list) => list.filter((r) => r[0]);
  return descriptionGuide([
    ['Where the car is', [
      [pill('intake'), 'The arrival inspection has been started but isn’t completed yet.'],
      [pill('in_storage'), 'On a storage spot here (the spot is on the line above the badges).'],
      [pill('off_site'), 'Not on the lot: delivered, or added from its finn.no ad before it arrived. Storage checks, 12V charging, recall checks and warnings stop.'],
    ]],
    ['Badges', rows([
      [b('good', '✓ Ready for registration and delivery'), 'The PDI is done and the car is still here.'],
      [b('good', 'Registered'), 'Marked as registered in Norway; the details come from Statens vegvesen.'],
      [b('', 'Registered · awaiting data'), 'Marked as registered, but Statens vegvesen hasn’t answered yet.'],
      [b('warn', 'Not registered'), 'Not marked as registered yet (normal for factory-new cars before delivery).'],
      [b('good', 'PDI 10.12.2026 10:00'), 'A PDI is booked at that time.'],
      [b('warn', 'PDI ordered'), 'A PDI is ordered, but has no date yet.'],
      [b('warn', 'PDI not sent'), 'A PDI order is made but not sent to the workshop yet.'],
      [b('warn', 'PKK deadline 20.01.2027'), 'EU-kontroll is due within 60 days (red from the day before). Days left on hover.'],
      [b('warn', 'Service due in 20 days'), 'The yearly service is due within a month, or less than a month overdue (red after that).'],
      [b('warn', 'On test drive'), 'Out on a test drive now.'],
      [b('warn', 'No arrival inspection'), 'The car has never had an arrival inspection (e.g. added from its finn.no ad).'],
      [recallBadge(1), 'The car has a recall or campaign that isn’t done.'],
      [b('warn', 'On summer wheels'), 'On summer wheels with the studded tyre season close (amber) or started (red). Without colour: on winter wheels after the season. Dates on hover.'],
      [b('finn', 'finn.no'), 'The car is linked to its ad on finn.no.'],
    ])],
  ], 'Badges only show when there is something to say. Tap a car to open its page.');
}

/** One car in a list (vehicle list, storage spot). Text on the left (make and
 *  model, reg. no, VIN, notifications), the right-side photo from the arrival
 *  inspection on the right. `extra` adds text to the meta line, e.g. "In spot since …". */
/** EU-kontroll is amber / red: then the date is in the badge, not on the colour · spot line. */
const euSoon = (v) => { const eu = euStatus(v.eu_control_due); return !!eu && eu.cls !== 'good'; };

export function vehicleCard(v, extra = null) {
  // Each part its own span, so the translator sees "Spot …" / "EU-kontroll …" on their own.
  const meta = [v.color, v.location_code && `Spot ${v.location_code}`,
    v.eu_control_due && !euSoon(v) && `EU-kontroll ${fmtDate(v.eu_control_due, false)}`, extra].filter(Boolean)
    .flatMap((t, i) => (i ? [' · ', h('span', {}, t)] : [h('span', {}, t)]));
  return h('a', { class: 'card list-card car-card', href: `#/vehicles/${v.id}` },
    h('div', { class: 'car-text' },
      h('div', { class: 'list-title' }, vehicleTitle(v)),
      // Always takes its line, so the cards line up when a car has no reg. no.
      h('div', { class: 'car-reg mono' }, v.registration_number || ' '),
      h('div', { class: 'vin mono' }, v.vin),
      meta.length ? h('div', { class: 'list-meta' }, meta) : null,
      carBadges(v)),
    h('div', { class: 'car-photo' },
      v.right_photo_id
        ? h('img', { src: photoUrl(v.right_photo_id), alt: '', loading: 'lazy' })
        : v.ad_photo_id ? h('img', { src: `/api/vehicle-photos/${v.ad_photo_id}/thumb`, alt: '', loading: 'lazy' }) // the car's own photo (0.45.0)
        : h('span', { class: 'car-photo-none muted small' }, 'No photo')));
}

/** The badges under a car in a list, always in this order (0.85.5, the user's rule; Cars in stock, storage spots
 *  and the PDI orders page): where it is, ready, registration, PDI, EU-kontroll, service, test drive, no arrival
 *  inspection, recall, wheels, finn.no. `pdi` replaces the PDI badge (the PDI orders page shows its order's status). */
export function carBadges(v, { pdi } = {}) {
  const eu = euStatus(v.eu_control_due);
  const svc = serviceStatus(v.service);
  const pdiBadge = pdi !== undefined ? pdi
    : v.pdi_status ? h('span', { class: `badge ${v.pdi_status === 'booked' ? 'good' : 'warn'}` },
      v.pdi_status === 'booked' ? `PDI ${fmtDate(v.pdi_at)}` : v.pdi_status === 'sent' ? 'PDI ordered' : 'PDI not sent')
      : null;
  return h('div', { class: 'badges car-badges' },
    pill(v.status),
    readyBadge(v),
    badge(regStatus(v.registered_marked_at, v.registration_status_code, v.registration_status)),
    pdiBadge,
    // 0.85.6 (the user's wording): "PKK deadline <date>" / "PKK-frist <date>"; how many days on hover.
    euSoon(v) ? h('span', { class: `badge ${eu.cls}`, title: `EU-kontroll: ${eu.text}` }, `PKK deadline ${fmtDate(v.eu_control_due, false)}`) : null,
    svc && svc.cls !== 'good' ? badge(svc) : null,
    v.test_drive_id ? h('span', { class: 'badge warn' }, 'On test drive') : null,
    v.no_arrival && v.status !== 'intake' ? h('span', { class: 'badge warn' }, 'No arrival inspection') : null,
    recallBadge(v.open_recalls),
    tyreBadge(v.tyre_warning),
    v.finn_code ? h('span', { class: 'badge finn' }, 'finn.no') : null);
}

export const EVENT_LABELS = {
  vehicle_created: 'Added to the system',
  arrival_inspection_started: 'Arrival inspection started',
  arrival_inspection_completed: 'Arrival inspection completed',
  arrival_inspection_cancelled: 'Arrival inspection cancelled',
  placed_in_storage: 'Placed in storage',
  vehicle_details_updated: 'Details updated',
  marked_registered: 'Marked as registered in Norway',
  registered_mark_removed: '"Registered" mark removed',
  registry_first_sync: 'Data fetched from Statens vegvesen',
  registry_changed: 'Updated from Statens vegvesen',
  moved: 'Moved',
  moved_off_site: 'Taken off site',
  damage_repaired: 'Damage repaired',
  damage_repair_undone: '"Repaired" undone',
  registry_mismatch_resolved: 'Checked against Statens vegvesen',
  vin_corrected: 'VIN corrected (from Statens vegvesen)',
  deleted: 'Deleted',
  restored: 'Restored from Recently deleted',
  test_drive_out: 'Out on test drive',
  test_drive_returned: 'Back from test drive',
  trade_plates_moved: 'Trade plates moved to another car',
  pdi_order_sent: 'PDI order sent',
  pdi_booked: 'PDI booked',
  pdi_booking_cleared: 'PDI date removed',
  pdi_date_confirmed: 'PDI date confirmed',
  pdi_work_order_changed: 'Work order no. changed',
  pdi_done: 'PDI done',
  pdi_sheet_made: 'PDI sheet made',
  pdi_prepared: 'Prepared for PDI',
  pdi_cancelled: 'PDI order cancelled',
  storage_check: 'Storage check',
  storage_check_voided: 'Storage check cancelled',
  battery_charged: '12V battery charged',
  battery_charge_voided: '12V charge cancelled',
  document_added: 'Document added',
  document_updated: 'Document changed',
  document_deleted: 'Document deleted',
  customer_delivery: 'Delivered by the customer (kiosk)',
  customer_delivery_received: 'Customer delivery received',
  photo_added: 'Photo added',
  photo_deleted: 'Photo deleted',
  recall_check: 'Checked for recalls',
  recall_added: 'Recall added',
  recall_closed: 'Recall closed',
  recall_reopened: 'Recall reopened',
  recall_deleted: 'Recall deleted',
  customer_details_updated: 'Customer details changed',
  transferred_to_customer_register: 'Transferred to the customer register (the customer agreed)',
};
const RECALL_RESULT = { none: 'No open recalls', found: 'Recalls found', error: 'Could not check' };
const RECALL_STATUS = { done: 'Done', not_applicable: 'Doesn’t apply' };

const FIELD_LABELS = {
  registration_number: 'Reg. no', registration_status: 'Registration status', eu_control_due: 'EU-kontroll due',
  eu_control_last_approved: 'EU-kontroll approved', color: 'Colour', make: 'Make', model: 'Model', fuel_type: 'Fuel',
  variant: 'Variant', model_year: 'Model year',
  condition: 'New/used', last_service_date: 'Last service', last_service_km: 'Km at last service',
  finn_code: 'finn.no code', wheels: 'Wheels', asking_price: 'Asking price',
};
const changeText = (obj) => Object.entries(obj || {})
  .map(([k, [a, b]]) => [k, k === 'wheels' ? [WHEELS[a] ?? a, WHEELS[b] ?? b] : [a, b]])
  .map(([k, [a, b]]) => `${FIELD_LABELS[k] ?? k}: ${a ?? '–'} → ${b ?? '–'}`).join(', ');

/** 12V battery reading in history details: 12.6 -> "12V 12,6 V". */
const volt12 = (v) => (v == null ? '' : `12V ${String(v).replace('.', ',')} V`);

export function eventDetail(e) {
  const d = e.data || {};
  switch (e.event_type) {
    case 'placed_in_storage': return `Spot ${d.location_code}`;
    case 'vin_corrected': return h('span', { class: 'mono', translate: 'no' }, `${d.from || '–'} → ${d.to}`); // 0.86.0
    case 'pdi_order_sent':
      return [d.via === 'print' ? 'Printed / PDF' : `To ${d.to}`, d.via === 'mail_app' ? 'from e-mail app' : null,
        d.resent ? 'sent again' : null].filter(Boolean).join(' · ');
    case 'pdi_booked': {
      const [day, time] = String(d.pdi_at || '').split(' ');
      const when = day ? `${fmtDate(day, false)} ${time || ''}`.trim() : '';
      return [when, d.expected_done && `expected done ${fmtDate(d.expected_done, false)}`].filter(Boolean).join(' · ');
    }
    case 'pdi_date_confirmed':
      return [d.pdi_at && fmtDate(d.pdi_at), d.work_order && `Work order no. ${d.work_order}`].filter(Boolean).join(' · ');
    case 'pdi_work_order_changed': return d.from ? `${d.from} → ${d.to}` : d.to || '';
    case 'pdi_done': return [d.km != null && fmtKm(d.km), volt12(d.battery), d.sheet && 'PDI sheet filled in'].filter(Boolean).join(' · ');
    case 'pdi_sheet_made': return [d.km != null && fmtKm(d.km), volt12(d.battery), d.again && 'made again'].filter(Boolean).join(' · ');
    case 'storage_check':
      return [d.kind === 'arrival' ? 'First storage check' : { monthly: 'Monthly', quarterly: '3-month', half_year: '6-month' }[d.level],
        d.v12 != null && `12V ${d.v12} V`, d.battery_action && d.battery_action !== 'none' && `battery ${d.battery_action}`,
        d.problems ? `Not OK: ${d.problems}` : null].filter(Boolean).join(' · ');
    case 'storage_check_voided':
      return [d.kind === 'arrival' ? 'First storage check' : { monthly: 'Monthly', quarterly: '3-month', half_year: '6-month' }[d.level],
        d.performed_at && `from ${fmtDate(d.performed_at)}`, d.reason].filter(Boolean).join(' · ');
    case 'battery_charged':
      return [d.v12_before != null && `before ${d.v12_before} V`, d.v12_after != null && `after ${d.v12_after} V`]
        .filter(Boolean).join(' · ');
    case 'document_added':
    case 'document_updated':
    case 'document_deleted':
      return { contract: 'Contract', note: 'Note', other: 'Other document' }[d.kind] ?? '';
    case 'battery_charge_voided':
      return [d.charged_at && `from ${fmtDate(d.charged_at)}`, d.reason].filter(Boolean).join(' · ');
    case 'test_drive_out':
      return [d.removed?.length && `Taken out: ${d.removed.join(', ')}`, d.added?.length && `Put in: ${d.added.join(', ')}`,
        d.trade_plates && `Trade plates: ${d.trade_plates}`, d.odometer_out != null && fmtKm(d.odometer_out), d.note]
        .filter(Boolean).join(' · ');
    case 'trade_plates_moved': return d.trade_plates || '';
    case 'recall_check': return [RECALL_RESULT[d.result], d.source].filter(Boolean).join(' · ');
    case 'recall_added':
    case 'recall_reopened':
    case 'recall_deleted':
      return [d.code, d.title].filter(Boolean).join(': ');
    case 'recall_closed':
      return [[d.code, d.title].filter(Boolean).join(': '), RECALL_STATUS[d.status], d.note].filter(Boolean).join(' · ');
    case 'pdi_prepared':
      return [d.trade_plates && `Trade plates: ${d.trade_plates}`, d.moved_to && `Moved to ${d.moved_to}`, d.note,
        d.wheels_location && `Winter wheels: ${d.wheels_location}`].filter(Boolean).join(' · ');
    case 'test_drive_returned':
      return [d.km_driven != null && `${fmtKm(d.km_driven)} driven`,
        d.items_checked === false && 'Items not all back', d.note].filter(Boolean).join(' · ');
    case 'arrival_inspection_completed': return `${fmtKm(d.odometer_km)}, ${d.damage_count} damage(s)`;
    case 'vehicle_created':
      if (d.source === 'finn') return 'From its finn.no ad';
      return d.vin_source ? `VIN via ${d.vin_source}` : '';
    case 'arrival_inspection_started': return d.vin_source ? `VIN via ${d.vin_source}` : '';
    case 'vehicle_details_updated': return changeText(d.changes);
    case 'registry_first_sync':
      return [d.registration_number && `Reg. no ${d.registration_number}`,
        d.eu_control_due && `EU-kontroll due ${fmtDate(d.eu_control_due, false)}`,
        changeText(d.vehicle_changes)].filter(Boolean).join(' · ');
    case 'registry_changed':
      return [changeText(d.changes), changeText(d.vehicle_changes)].filter(Boolean).join(' · ');
    case 'moved':
      return [d.from ? `${d.from} → ${d.to}` : `To ${d.to}`, d.note].filter(Boolean).join(' — ');
    case 'moved_off_site':
      // trText: a note set by Carbonara itself ("Delivered" from the PDI orders page) in the user's language.
      return [d.from && `From ${d.from}`, d.note && trText(d.note)].filter(Boolean).join(' — ');
    case 'marked_registered':
      return d.source === 'statens_vegvesen' ? 'Automatically — listed as registered in Statens vegvesen' : '';
    case 'registry_mismatch_resolved':
      return [d.used && Object.keys(d.used).length && `Used Statens vegvesen: ${changeText(d.used)}`,
        d.kept && Object.keys(d.kept).length &&
          `Kept ours: ${Object.entries(d.kept).map(([k, [ours, theirs]]) => `${FIELD_LABELS[k] ?? k} "${ours}" (registry: "${theirs}")`).join(', ')}`,
      ].filter(Boolean).join(' · ');
    case 'damage_repair_undone':
    case 'damage_repaired':
      return [`${PANEL_LABELS[d.panel] ?? d.panel} — ${d.damage_type}, ${d.severity}`, d.note].filter(Boolean).join(' — ');
    default: return '';
  }
}

// ------------------------------------------------------------ registration / Vegvesen

const SYNC_TEXT = {
  pending: 'Waiting for first sync with Statens vegvesen',
  ok: 'Synced with Statens vegvesen',
  not_found: 'Not found in the vehicle registry yet — retried daily',
  error: 'Sync failed — will retry automatically',
};


/** Who did it: always the logged-in user (0.73.2, the user's rule; the server takes it from the session). */
const staffSelect = () => h('div', { class: 'readonly-value', translate: 'no' }, session.me?.name ?? '');

/** Edit vehicle details. Where Statens vegvesen has a different value, it is
 *  shown under the field with a one-tap "use" link. */
function editDialog(v, done) {
  const reg = v.registry_values || {};
  const inputs = {};
  const field = (name, label, input) => {
    input.id = `edit-${name}`;
    inputs[name] = input;
    const regVal = reg[name];
    const hint = regVal ? h('div', { class: 'reg-hint small' }) : null;
    const updateHint = () => {
      if (!hint) return;
      const same = input.value.trim().toLowerCase() === String(regVal).toLowerCase();
      hint.replaceChildren(same ? '✓ Matches Statens vegvesen'
        : h('span', {}, `Statens vegvesen: ${regVal} · `,
          h('button', { class: 'link', type: 'button', onClick: () => { input.value = regVal; updateHint(); } }, 'use')));
      hint.classList.toggle('differs', !same);
    };
    input.addEventListener('input', updateHint);
    updateHint();
    return h('div', { class: 'field' }, h('label', { for: input.id }, label), input, hint);
  };
  const text = (val, attrs = {}) => h('input', { type: 'text', value: val ?? '', ...attrs });

  const okBtn = h('button', { class: 'btn primary', type: 'submit' }, 'Save');
  const form = h('form', { class: 'form' },
    h('div', { class: 'grid' },
      field('make', 'Make', text(v.make)),
      field('model', 'Model', text(v.model)),
      field('variant', 'Variant / trim', text(v.variant)),
      field('model_year', 'Model year', h('input', { type: 'number', inputmode: 'numeric', min: 1900, max: 2100, value: v.model_year ?? '' })),
      field('color', 'Colour', text(v.color)),
      field('fuel_type', 'Fuel type', text(v.fuel_type, { list: 'edit-dl-fuel' })),
      field('registration_number', 'Registration no.', text(v.registration_number, { class: 'mono' })),
      field('condition', 'New or used', (() => {
        const s = h('select', {}, h('option', { value: '' }, '–'),
          Object.entries(CONDITION).map(([k, l]) => h('option', { value: k }, l)));
        s.value = v.condition ?? '';
        return s;
      })()),
      field('last_service_date', 'Last service date',
        dateInput({ value: v.last_service_date ?? '', max: osloTodayIso() })),
      field('last_service_km', 'Km at last service', h('input', { type: 'number', inputmode: 'numeric', min: 0, value: v.last_service_km ?? '' })),
      field('finn_code', 'finn.no link or FINN code', text(v.finn_code ?? '', { placeholder: 'Paste the ad link' }))),
    h('datalist', { id: 'edit-dl-fuel' }, FUEL_TYPES.map((f) => h('option', { value: f }))),
    h('div', { class: 'actions' }, okBtn));

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const changes = {};
    for (const [name, input] of Object.entries(inputs)) {
      let val = input.value.trim() || null;
      if (['model_year', 'last_service_km'].includes(name) && val != null) val = Number(val);
      if (name === 'registration_number' && val) val = val.replace(/[^A-Za-z0-9ÆØÅæøå]/g, '').toUpperCase();
      if (val !== (v[name] ?? null)) changes[name] = val;
    }
    if (!Object.keys(changes).length) { close(); return; }
    busy(okBtn, async () => {
      await api.patch(`/vehicles/${v.id}`, changes);
      close();
      toast('Details saved', 'success');
      done();
    });
  });
  const { close } = openDialog('Edit vehicle details', form);
}

/** Move to another free spot, or take the car off site (workshop, test drive…). */
function moveDialog(v, done) {
  const here = v.current_location;
  const spotSel = h('select', { id: 'move-spot', required: true }, h('option', { value: '' }, 'Loading…'));
  api.get('/storage-locations?available_only=true').then((locs) => {
    spotSel.replaceChildren(...[ // spread: replaceChildren() does not accept arrays or null
      h('option', { value: '' }, 'Select…'),
      v.status !== 'off_site' ? h('option', { value: 'off' }, 'Off site (workshop, test drive, delivered…)') : null,
      ...locs.map((l) => h('option', { value: l.id }, spotLabel(l))),
    ].filter(Boolean));
  }).catch(showError);
  const note = h('input', { type: 'text', id: 'move-note', maxlength: 200, placeholder: 'Optional, e.g. "At workshop for paint"' });
  const okBtn = h('button', { class: 'btn primary', type: 'submit' }, 'Move');

  // "Moved by" is the logged-in user (the server takes it from the session)
  const form = h('form', { class: 'form' },
    h('p', {}, here ? `Currently at ${here.code}.` : 'Currently off site.'),
    h('label', { for: 'move-spot' }, 'Move to'), spotSel,
    h('label', { for: 'move-note' }, 'Note'), note,
    h('div', { class: 'actions' }, okBtn));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!spotSel.value) return;
    busy(okBtn, async () => {
      await api.post(`/vehicles/${v.id}/move`, {
        location_id: spotSel.value === 'off' ? null : Number(spotSel.value),
        note: note.value.trim() || null,
      });
      close();
      toast(spotSel.value === 'off' ? 'Marked as off site' : 'Moved', 'success');
      done();
    });
  });
  const { close } = openDialog('Move car', form);
}

/** Record a service done while the car is with us: moves "next service" a year on. */
function serviceDialog(v, done) {
  const today = osloTodayIso();
  const date = dateInput({ id: 'svc-date', value: today, max: today, required: true });
  const km = h('input', { type: 'number', id: 'svc-km', inputmode: 'numeric', min: 0, placeholder: 'Odometer reading' });
  const okBtn = h('button', { class: 'btn primary', type: 'submit' }, 'Save service');
  const form = h('form', { class: 'form' },
    v.last_service_date ? h('p', { class: 'muted small' },
      `Previous service: ${fmtDate(v.last_service_date, false)}${v.last_service_km != null ? ` at ${fmtKm(v.last_service_km)}` : ''}.`) : null,
    h('label', { for: 'svc-date' }, 'Service date'), date,
    h('label', { for: 'svc-km' }, 'Odometer at service (km)'), km,
    h('div', { class: 'actions' }, okBtn));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    busy(okBtn, async () => {
      await api.patch(`/vehicles/${v.id}`, {
        last_service_date: date.value,
        ...(km.value ? { last_service_km: Number(km.value) } : {}),
        ...(v.condition ? {} : { condition: 'used' }),
      });
      close();
      toast('Service recorded', 'success');
      done();
    });
  });
  const { close } = openDialog('Service done', form);
}

/** Add, change or remove the car's finn.no ad link. */
function finnDialog(v, done) {
  const input = h('input', {
    type: 'text', id: 'finn-input', value: v.finn_code ? finnUrl(v.finn_code) : '', autocomplete: 'off',
    placeholder: 'https://www.finn.no/mobility/item/412345678 or 412345678',
  });
  const okBtn = h('button', { class: 'btn primary', type: 'submit' }, 'Save');
  const save = (value) => busy(okBtn, async () => {
    await api.patch(`/vehicles/${v.id}`, { finn_code: value });
    close();
    toast(value ? 'finn.no link saved' : 'finn.no link removed', 'success');
    done();
  });
  const form = h('form', { class: 'form' },
    h('p', { class: 'muted small' }, 'Open the car’s ad on finn.no, copy the address from the browser and paste it here (the FINN code alone works too).'),
    // The dealer's ads for this make / model, in the person's own browser (System → Company → FINN organisation id).
    v.finn_search_url ? h('p', {},
      h('a', { class: 'btn', href: v.finn_search_url, target: '_blank', rel: 'noopener noreferrer' }, '🔎 Find on finn.no ↗')) : null,
    h('label', { for: 'finn-input' }, 'finn.no link or FINN code'), input,
    h('div', { class: 'actions spread' },
      v.finn_code ? h('button', { class: 'link danger', type: 'button', onClick: () => save(null) }, 'Remove link') : h('span'),
      okBtn));
  form.addEventListener('submit', (e) => { e.preventDefault(); save(input.value.trim() || null); });
  const { close } = openDialog('finn.no ad', form);
  setTimeout(() => input.focus(), 0);
}

/** Text + badge for the "Service" row. */
function serviceRow(v) {
  const s = v.service || {};
  const st = serviceStatus(s);
  const last = v.last_service_date
    ? `last ${fmtDate(v.last_service_date, false)}${v.last_service_km != null ? ` at ${fmtKm(v.last_service_km)}` : ''}`
    : null;
  if (!st) {
    return h('span', { class: 'muted' },
      v.condition ? s.note || '–' : 'Choose new or used (Edit details) to track service');
  }
  return h('span', { class: 'inline' }, badge(st), `due ${fmtDate(s.due, false)}`,
    last ? h('span', { class: 'muted small' }, `· ${last}`) : null,
    s.basis !== 'last_service' && s.note ? h('span', { class: 'muted small block' }, s.note) : null);
}

async function deleteVehicle(v) {
  const name = [vehicleTitle(v), v.registration_number, v.vin].filter(Boolean).join(' · ');
  if (!confirm(`Delete this car?\n\n${name}\n\nIt moves to "Recently deleted" and can be restored from there. `
    + 'After that period it is removed for good, with its inspections, photos and history.')) return;
  try {
    await api.del(`/vehicles/${v.id}`);
    toast(`${vehicleTitle(v)} moved to Recently deleted`, 'success');
    location.hash = '#/vehicles';
  } catch (e) { showError(e); }
}

/** Vehicles › Recently deleted: restore, or remove for good. */
export async function deletedView(el) {
  const rows = await api.get('/vehicles-deleted');
  const list = h('div', { class: 'list' });
  const render = (items) => list.replaceChildren(...(items.length ? items.map((v) => {
    const restoreBtn = h('button', { class: 'btn', type: 'button' }, 'Restore');
    restoreBtn.addEventListener('click', () => busy(restoreBtn, async () => {
      const res = await api.post(`/vehicles/${v.id}/restore`);
      toast(res.current_location ? `Restored to ${res.current_location.code}` : 'Restored (off site — use Move to place it)', 'success');
      location.hash = `#/vehicles/${v.id}`;
    }));
    const purgeBtn = h('button', { class: 'btn danger', type: 'button' }, 'Delete permanently');
    purgeBtn.addEventListener('click', () => {
      if (!confirm(`Delete ${vehicleTitle(v)} (${v.registration_number || v.vin}) permanently?\n\nAll its data and photos are removed now. This cannot be undone.`)) return;
      busy(purgeBtn, async () => {
        await api.del(`/vehicles/${v.id}/permanent`);
        toast('Deleted permanently', 'success');
        render(items.filter((x) => x.id !== v.id));
      });
    });
    return h('div', { class: 'card list-card deleted-card' },
      h('div', { class: 'list-main' },
        h('div', { class: 'list-title' }, vehicleTitle(v), v.registration_number ? h('span', { class: 'mono muted' }, ` ${v.registration_number}`) : null),
        h('div', { class: 'vin mono' }, v.vin),
        h('div', { class: 'muted small' },
          v.deleted_reason === 'retention'
            ? `Deleted automatically ${fmtDate(v.deleted_at, false)} (no activity for the retention period)`
            : `Deleted ${fmtDate(v.deleted_at)}${v.deleted_by_name ? ` by ${v.deleted_by_name}` : ''}`,
          ` · removed for good ${fmtDate(v.purge_at, false)}`)),
      h('div', { class: 'row-actions' }, restoreBtn, purgeBtn));
  }) : [h('p', { class: 'empty' }, 'Nothing here. Deleted cars appear here and can be restored for a while.')]));
  render(rows);
  el.append(
    h('div', { class: 'page-head' },
      h('div', {}, h('a', { href: '#/vehicles', class: 'small' }, '← Cars in stock'), h('h1', {}, 'Recently deleted'))),
    list);
}

function repairDialog(d, done) {
  const note = h('textarea', { id: 'repair-note', rows: 3, maxlength: 1000, placeholder: 'Optional, e.g. "Repainted by workshop"' });
  const staffSel = staffSelect();
  const okBtn = h('button', { class: 'btn primary', type: 'submit' }, 'Mark repaired');
  const form = h('form', { class: 'form' },
    h('p', {}, h('strong', {}, PANEL_LABELS[d.panel] ?? d.panel), ` — ${d.damage_type}, ${d.severity}`,
      d.description ? ` — ${d.description}` : ''),
    h('label', { for: 'repair-note' }, 'Repair note'), note,
    h('label', {}, 'Marked by'), staffSel,
    h('div', { class: 'actions' }, okBtn));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    busy(okBtn, async () => {
      await api.post(`/damages/${d.id}/repaired`, { note: note.value.trim() || null });
      close();
      toast('Damage marked as repaired', 'success');
      done();
    });
  });
  const { close } = openDialog('Damage repaired', form);
}

function markDialog(v, done) {
  const staffSel = staffSelect();
  const okBtn = h('button', { class: 'btn primary', type: 'submit' }, 'Mark as registered');
  const form = h('form', { class: 'form' },
    h('p', {}, `Confirm that ${vehicleTitle(v)} (${v.vin}) has been registered in Norway.`),
    h('p', { class: 'muted small' },
      'Technical data, registration number and EU-kontroll dates will then be fetched from Statens vegvesen and kept up to date automatically.'),
    h('label', {}, 'Marked by'), staffSel,
    h('div', { class: 'actions' }, okBtn));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    busy(okBtn, async () => {
      const res = await api.post(`/vehicles/${v.id}/registered`, {});
      close();
      const st = res.registry?.sync_status;
      if (!res.registry_configured) toast('Marked as registered. Registry sync starts once the API key is configured.');
      else if (st === 'ok') toast('Marked as registered — data fetched from Statens vegvesen', 'success');
      else toast(`Marked as registered. ${SYNC_TEXT[st] ?? ''}`, st === 'error' ? 'error' : 'info');
      done();
    });
  });
  const { close } = openDialog('Registered in Norway', form);
}

async function showRaw(v) {
  try {
    const raw = await api.get(`/vehicles/${v.id}/registry/raw`);
    openDialog('Statens vegvesen data', h('div', {},
      h('p', { class: 'muted small' },
        `Last fetched ${fmtDate(raw.current?.last_success_at)} · ${raw.snapshots.length} distinct version(s) stored`),
      h('pre', { class: 'raw-json' }, raw.current?.data ? JSON.stringify(raw.current.data, null, 2) : 'No data yet.')),
    { wide: true });
  } catch (e) { showError(e); }
}

const kv = (rows) => h('dl', { class: 'kv' },
  rows.filter(([, val]) => val != null && val !== '').map(([k, val]) => [h('dt', {}, k), h('dd', {}, val)]));

/** Prompt shown when Statens vegvesen disagrees with what was typed in. */
function mismatchCard(v, rerender) {
  const list = v.registry_mismatches || [];
  if (!list.length) return null;
  const checks = {};
  const staffSel = staffSelect();
  const useBtn = h('button', { class: 'btn primary', type: 'button' }, 'Use Statens vegvesen');
  const keepBtn = h('button', { class: 'btn', type: 'button' }, 'Keep ours');
  const send = (btn, mode) => {
    const chosen = list.filter((m) => checks[m.field].checked).map((m) => m.field);
    if (!chosen.length) { toast('Tick at least one field', 'error'); return; }
    busy(btn, async () => {
      await api.post(`/vehicles/${v.id}/registry/resolve`, { [mode]: chosen });
      toast(mode === 'use' ? 'Updated from Statens vegvesen' : 'Kept our values', 'success');
      rerender();
    });
  };
  useBtn.addEventListener('click', () => send(useBtn, 'use'));
  keepBtn.addEventListener('click', () => send(keepBtn, 'keep'));

  return h('section', { class: 'card mismatch' },
    h('h2', {}, `Check data: Statens vegvesen differs (${list.length})`),
    h('p', { class: 'muted small' },
      'Tick the fields this applies to and choose which value is right. ',
      '"Keep ours" is remembered until Statens vegvesen changes the value again.'),
    h('div', { class: 'table-wrap' }, h('table', {},
      h('thead', {}, h('tr', {}, ['', 'Field', 'In Carbonara', 'Statens vegvesen'].map((t) => h('th', {}, t)))),
      h('tbody', {}, list.map((m) => {
        const cb = h('input', { type: 'checkbox', id: `mm-${m.field}` });
        cb.checked = true;
        checks[m.field] = cb;
        return h('tr', {},
          h('td', {}, cb),
          h('td', {}, h('label', { for: cb.id }, FIELD_LABELS[m.field] ?? m.field)),
          h('td', { class: 'old' }, m.current ?? '–'),
          h('td', { class: 'strong' }, m.registry));
      })))),
    h('div', { class: 'inline mm-staff' }, h('label', {}, 'Checked by'), staffSel),
    h('div', { class: 'actions' }, keepBtn, useBtn));
}

function repairedList(v, rerender) {
  const list = v.repaired_damages || [];
  if (!list.length) return null;
  return h('details', { class: 'more' },
    h('summary', {}, `Repaired damage (${list.length})`),
    h('ul', { class: 'plain' }, list.map((d) => h('li', { class: 'damage-row repaired' },
      h('span', { class: 'grow' }, h('strong', {}, PANEL_LABELS[d.panel] ?? d.panel), ` — ${d.damage_type}, ${d.severity}`,
        d.description ? ` — ${d.description}` : '',
        h('span', { class: 'muted small block' },
          `Repaired ${fmtDate(d.repaired_at)}${d.repair_note ? ` — ${d.repair_note}` : ''}`)),
      h('button', {
        class: 'btn small', type: 'button',
        onClick: async () => {
          if (!confirm('Undo "repaired"? The damage will be listed as known damage again.')) return;
          try {
            await api.del(`/damages/${d.id}/repaired`);
            toast('Repair undone', 'success');
            rerender();
          } catch (e) { showError(e); }
        },
      }, 'Undo')))));
}

/** Top of the vehicle page: the facts staff need at a glance. */
function overviewCard(v, rerender) {
  const r = v.registry || {};
  const reg = regStatus(v.registered_marked_at, r.status_code, r.registration_status);
  const eu = euStatus(r.eu_control_due);

  const alerts = [];
  if (eu?.cls === 'bad') {
    alerts.push(h('div', { class: 'notice bad' }, h('strong', {}, `EU-kontroll ${eu.text.toLowerCase()}. `),
      eu.days < 0
        ? `The deadline was ${fmtDate(r.eu_control_due, false)}. The car must pass EU-kontroll before it is driven on public roads.`
        : `The deadline is ${fmtDate(r.eu_control_due, false)}. Book EU-kontroll now.`));
  }
  if (reg.cls === 'bad') {
    alerts.push(h('div', { class: 'notice bad' }, h('strong', {}, `Registration status: ${reg.text}. `),
      'Statens vegvesen does not list this car as registered.'));
  }

  return h('section', { class: 'card overview' },
    alerts,
    kv([
      ['Registration', h('span', { class: 'inline' },
        v.registration_number ? h('span', { class: 'mono strong' }, v.registration_number) : null,
        badge(reg),
        v.registered_marked_at ? null
          : h('button', { class: 'btn primary small', type: 'button', onClick: () => markDialog(v, rerender) },
            'Mark as registered'))],
      ['EU-kontroll', eu
        ? h('span', { class: 'inline' }, badge(eu), `due ${fmtDate(r.eu_control_due, false)}`)
        : h('span', { class: 'muted' }, v.registered_marked_at ? 'No date from Statens vegvesen yet' : '–')],
      ['Last approved', r.eu_control_last_approved && fmtDate(r.eu_control_last_approved, false)],
      ['finn.no', v.finn_code
        ? h('span', { class: 'inline' }, finnLink(v.finn_code),
          h('button', { class: 'link small', type: 'button', onClick: () => finnDialog(v, rerender) }, 'change'))
        : h('span', { class: 'inline' }, h('span', { class: 'muted' }, 'Not on finn.no'),
          h('button', { class: 'link', type: 'button', onClick: () => finnDialog(v, rerender) }, '+ Add finn.no link'),
          v.finn_search_url ? h('a', { class: 'small', href: v.finn_search_url, target: '_blank', rel: 'noopener noreferrer' },
            '🔎 Find on finn.no ↗') : null)],
      ['Asking price', priceValue(v, rerender)], // views/prices.js; compared in priceCard()
      ['Customer', vehicleCustomerRow(v, rerender)], // views/customers.js; copied to the customer register on consent
      ['Service', serviceRow(v)],
      ['Mileage', mileageRow(v.mileage)],
      ['Condition', v.condition ? CONDITION[v.condition] : null],
      ['Wheels', wheelsRow(v, rerender)],
      ['Colour', v.color ?? r.color ?? '–'],
      ['VIN location', r.vin_location ?? h('span', { class: 'muted' }, '–')],
      ['Storage spot', storageText(v)],
    ]),
    v.status === 'intake' ? null : h('div', { class: 'actions' },
      h('button', { class: 'btn', type: 'button', onClick: () => moveDialog(v, rerender) },
        v.status === 'off_site' ? 'Return to storage' : 'Move'),
      h('button', { class: 'btn', type: 'button', onClick: () => serviceDialog(v, rerender) }, 'Service done'),
      h('button', { class: 'btn', type: 'button', onClick: () => editDialog(v, rerender) }, 'Edit details')));
}

// The latest recorded mileage (server: LATEST_KM_SQL) and where it came from. The parts are
// separate nodes so each translates.
const KM_SOURCE = {
  inspection: 'from the arrival inspection', service: 'from the service',
  test_drive: 'from a test drive', pdi: 'from the PDI', ad: 'from the finn.no ad', work_order: 'from a work order',
};
const mileageRow = (m) => (m ? h('span', { class: 'inline' },
  h('span', {}, fmtKm(m.km)),
  h('span', { class: 'muted small' }, '· ', h('span', {}, KM_SOURCE[m.source] ?? ''), ' ', fmtDate(m.at, m.source !== 'service')))
  : null);

function storageText(v) {
  const loc = v.current_location;
  if (loc) return `${loc.code} since ${fmtDate(loc.placed_at)}`;
  if (v.status === 'off_site') {
    const ev = v.events.find((e) => e.event_type === 'moved_off_site');
    return h('span', { class: 'inline' }, h('span', { class: 'badge warn' }, 'Off site'),
      ev ? `${ev.data?.note ? `${trText(ev.data.note)} · ` : ''}since ${fmtDate(ev.occurred_at)}` : '');
  }
  return v.status === 'intake' ? 'Placed when the arrival inspection is completed' : '–';
}

/** Summer / winter wheels dropdown (saves at once) with the season warning beside it. */
function wheelsRow(v, rerender) {
  // Not busy(): it resets textContent, which would wipe a <select>'s options.
  const sel = wheelsSelect(v.wheels, async (wheels) => {
    sel.disabled = true;
    try {
      await api.patch(`/vehicles/${v.id}`, { wheels });
      toast('Wheels saved', 'success');
      await rerender();
    } catch (err) {
      sel.value = v.wheels ?? '';
      showError(err);
    } finally { sel.disabled = false; }
  }, { class: 'wheels-select', 'aria-label': 'Wheels' });
  return h('span', { class: 'inline' }, sel, tyreBadge(v.tyre_warning));
}

/** Everything else, folded away under "All vehicle data". */
function registryCard(v, rerender) {
  // Sync now works for every car: a one-off lookup for cars not marked as
  // registered (marked automatically if the registry says they are).
  const syncBtn = h('button', {
    class: 'btn', type: 'button', disabled: !v.registry_configured,
    title: v.registry_configured ? 'Fetch the latest data from Statens vegvesen now' : 'The Statens vegvesen API key is not configured',
  }, '↻ Sync now');
  syncBtn.addEventListener('click', () => busy(syncBtn, async () => {
    const res = await api.post(`/vehicles/${v.id}/registry/sync`);
    const ok = res.result.status === 'ok';
    toast(res.marked_registered ? 'Synced · Statens vegvesen lists the car as registered, so it is now marked as registered'
      : ok ? 'Synced with Statens vegvesen' : res.result.message, ok ? 'success' : 'error');
    rerender();
  }));
  const card = h('section', { class: 'card' },
    h('div', { class: 'row spread-row' }, h('h2', {}, 'Statens vegvesen'), syncBtn));
  const r = v.registry || { sync_status: 'pending' };

  if (!v.registered_marked_at) {
    card.append(h('p', { class: 'muted' },
      'Not registered yet. When sales has registered the car, use "Mark as registered" above to fetch its data.'));
    if (r.last_attempt_at) {
      card.append(h('p', { class: 'muted small' }, r.sync_status === 'ok'
        ? `Last checked ${fmtDate(r.last_attempt_at)}: found in the vehicle registry`
        : `Last checked ${fmtDate(r.last_attempt_at)}: not in the vehicle registry yet`));
    }
  } else {
    if (!v.registry_configured) {
      card.append(h('div', { class: 'notice warn' },
        'The Statens vegvesen API key is not configured on the server, so no data can be fetched yet.'));
    }
    card.append(h('div', { class: `sync-line sync-${r.sync_status}` },
      SYNC_TEXT[r.sync_status] ?? r.sync_status,
      r.last_success_at ? ` · last ${fmtDate(r.last_success_at)}` : '',
      r.sync_status !== 'ok' && r.last_error ? h('span', { class: 'block small' }, r.last_error) : null));
  }

  const fmt = ([label, val, type]) => [label, type === 'date' ? fmtDate(val, false) : val];
  const groups = [
    { title: 'In Carbonara', rows: [
      ['Make / model', [v.make, v.model, v.variant].filter(Boolean).join(' ')],
      ['Model year', v.model_year],
      ['Fuel', v.fuel_type],
      ['In system since', fmtDate(v.created_at)],
      ['Marked as registered', v.registered_marked_at &&
        `${fmtDate(v.registered_marked_at)}${v.registered_marked_by_name ? ` by ${v.registered_marked_by_name}` : ''}`],
    ] },
    ...(v.registry_details || []).map((g) => ({ title: g.title, rows: g.rows.map(fmt) })),
  ];
  card.append(h('details', { class: 'more' },
    h('summary', {}, 'All vehicle data'),
    groups.map((g) => [h('h3', {}, g.title), kv(g.rows)])));

  if (!v.registered_marked_at) return card;

  card.append(h('div', { class: 'actions spread' },
    h('button', {
      class: 'link danger', type: 'button',
      onClick: async () => {
        if (!confirm('Remove the "registered" mark? Registry data already fetched is kept, but syncing stops.')) return;
        try {
          await api.del(`/vehicles/${v.id}/registered`);
          rerender();
        } catch (e) { showError(e); }
      },
    }, 'Undo mark'),
    r.last_success_at ? h('button', { class: 'btn', type: 'button', onClick: () => showRaw(v) }, 'Raw data') : h('span')));
  return card;
}

/** Quick actions under the car's header: test drive, PDI order, document. */
function topActions(v, pdiData, pdiOpts, rerender) {
  return h('div', { class: 'actions top-actions' },
    v.active_test_drive ? null : h('a', { class: 'btn', href: `#/test-drive/new/${v.id}` }, '🔑 Start test drive'),
    pdiData.current ? null : h('button', {
      class: 'btn', type: 'button', onClick: () => pdiEditDialog(v, null, pdiOpts, rerender),
    }, '🔧 Create PDI order'),
    // No "New work order" here (0.80.6, the user's rule): for cars in stock the PDI order does that job.
    h('button', { class: 'btn', type: 'button', onClick: () => documentDialog(v, null, rerender) }, '📄 Add document'));
}

/** Starts (or resumes) the car's arrival inspection and opens it. The server takes a car in again only if it never
 *  had a completed arrival inspection, so this is for cars added another way (e.g. from their finn.no ad). */
async function startArrival(v, btn) {
  await busy(btn, async () => {
    const res = await api.post('/intake', {
      vin: v.vin,
      vin_source: 'manual', use_registry: true,
    });
    location.hash = `#/inspections/${res.inspection_id}`;
  });
}

function startArrivalButton(v, cls = 'btn primary') {
  if (!canOpen('#/intake')) return null;
  const btn = h('button', { class: cls, type: 'button', onClick: () => startArrival(v, btn) }, '🔍 Start arrival inspection');
  return btn;
}

/** Shown near the top while the car has no completed arrival inspection: condition, damage and photos are missing. */
function arrivalBanner(v) {
  if (v.inspections.some((i) => i.kind === 'arrival' && i.status === 'completed')) return null;
  const open = v.inspections.find((i) => i.kind === 'arrival' && i.status === 'in_progress');
  if (open) {
    return h('div', { class: 'card notice warn td-banner' },
      h('div', {}, h('strong', {}, 'Arrival inspection in progress'),
        h('div', { class: 'small' }, `Started ${fmtDate(open.started_at)}${open.inspector_name ? ` by ${open.inspector_name}` : ''}.`)),
      canOpen(`#/inspections/${open.id}`) ? h('a', { class: 'btn primary', href: `#/inspections/${open.id}` }, 'Continue inspection') : null);
  }
  return h('div', { class: 'card notice warn td-banner' },
    h('div', {}, h('strong', {}, 'No arrival inspection yet'),
      h('div', { class: 'small' }, 'Condition, damage and photos have not been recorded. Do it when the car is here.')),
    startArrivalButton(v));
}

/** Out on a test drive: who has it and since when (nothing otherwise). */
function testDriveBanner(v) {
  const d = v.active_test_drive;
  if (!d) return null; // the start button is in topActions()
  return h('div', { class: 'card notice warn td-banner' },
    h('div', {},
      h('strong', {}, 'Out on test drive'), ` since ${fmtDate(d.started_at)} — ${d.customer_name}, `,
      h('a', { href: `tel:${d.customer_phone}` }, d.customer_phone),
      d.removed_items.length ? h('div', { class: 'small' }, `Taken out: ${d.removed_items.join(', ')}`) : null,
      d.added_items.length ? h('div', { class: 'small' }, `Put in: ${d.added_items.join(', ')}`) : null,
      d.trade_plate_name && !d.plate_moved_at ? h('div', { class: 'small' }, `Trade plates: ${d.trade_plate_name}`) : null,
      // The plates went to another car: this one is back and its return is due.
      d.plate_moved_at ? h('div', { class: 'small strong' },
        `Trade plates ${d.trade_plate_name} moved to another car ${fmtDate(d.plate_moved_at)} — register the return.`) : null),
    d.plate_moved_at
      ? h('a', { class: 'btn primary', href: `#/test-drive?return=${d.id}` }, 'Register return')
      : h('a', { class: 'btn', href: '#/test-drive' }, 'Go to Test drive'));
}

const PHOTO_LABELS = { front: 'Front', rear: 'Rear', left: 'Left side', right: 'Right side', vin: 'VIN', damage: 'Damage', other: 'Other' };

/** All photos from the latest arrival inspection; tap one to see it large. */
function arrivalPhotosCard(v) {
  const photos = v.arrival_photos || [];
  if (!photos.length) return null;
  const first = photos[0];
  return h('section', { class: 'card' },
    h('div', { class: 'row spread-row' },
      h('h2', {}, `Photos from the arrival inspection (${photos.length})`),
      h('a', { class: 'small', href: `#/inspections/${first.inspection_id}` }, 'Open inspection')),
    h('p', { class: 'muted small' }, `Taken ${fmtDate(first.inspected_at, false)}`),
    h('div', { class: 'photo-grid' }, photos.map((p) => h('div', { class: 'photo-tile has' },
      h('button', { class: 'thumb', type: 'button', onClick: () => viewPhoto(p.id, PHOTO_LABELS[p.kind] ?? 'Photo') },
        h('img', { src: photoUrl(p.id), alt: PHOTO_LABELS[p.kind] ?? 'Photo', loading: 'lazy' })),
      h('div', { class: 'tile-foot' }, h('span', {}, PHOTO_LABELS[p.kind] ?? 'Photo'))))));
}

// host: the page's real container. A redraw renders into a fresh div and moves the result
// into host, so every redraw (not only the first) updates the visible page.
export async function vehicleView(el, [id], host = el) {
  const [v, pdiData, pdiOpts, care, charging, docs, recallData, photos, market] = await Promise.all([
    api.get(`/vehicles/${id}`), api.get(`/vehicles/${id}/pdi`), api.get('/pdi/options'),
    api.get(`/vehicles/${id}/storage-care`), api.get(`/vehicles/${id}/battery-charging`),
    api.get(`/vehicles/${id}/documents`), recallsOn() ? api.get(`/vehicles/${id}/recalls`) : null, api.get(`/vehicles/${id}/photos`),
    marketOn() ? api.get(`/vehicles/${id}/market`).catch(() => null) : null]);
  const rerender = async () => {
    try {
      const fresh = h('div');
      await vehicleView(fresh, [id], host);
      host.replaceChildren(...fresh.childNodes);
    } catch (e) { showError(e); }
  };
  append(el, // mismatchCard() is null when there is nothing to confirm
    h('div', { class: 'page-head' },
      h('div', {},
        h('h1', {}, vehicleTitle(v)),
        // Reg. no in the same size as the title, so it can be read at a glance.
        v.registration_number
          ? h('div', { class: 'reg-big mono' }, v.registration_number)
          : h('div', { class: 'reg-big none' }, 'No reg. no'),
        h('div', {}, h('span', { class: 'vin mono big' }, v.vin),
          // 0.86.0: the VIN is never edited; a typing error is corrected from Statens vegvesen by the reg. no.
          // (Outside the .vin span: the translator leaves .vin / .mono text alone.)
          ' ', h('button', { class: 'link small no-print', type: 'button',
            onClick: () => vinCorrectionDialog(`/vehicles/${v.id}/vin-correction`, v, rerender) }, 'Correct VIN'))),
      h('div', { class: 'head-side' }, pill(v.status), readyBadge(v), tyreBadge(v.tyre_warning), recallBadge(v.open_recalls),
        // Visual hint: the car is advertised (on the website, via finn.no)
        v.finn_code ? finnLink(v.finn_code, 'finn.no ↗') : null)),
    duplicateNotice(v.possible_duplicates),
    topActions(v, pdiData, pdiOpts, rerender),
    testDriveBanner(v),
    arrivalBanner(v),
    pdiBanner(pdiData.current),
    mismatchCard(v, rerender),
    overviewCard(v, rerender),
    priceCard(v), // null when neither this car nor a similar one in stock has a price
    marketCard(v, market), // null unless market data is on and listings of this make + model are imported
    photosCard(v, photos, rerender), // the car's own photos (from its finn.no ad, or added here)
    arrivalPhotosCard(v),
    documentsCard(v, docs, rerender),
    recallData ? recallsCard(v, recallData, rerender) : null, // before the PDI: open recalls go with the PDI order
    pdiCard(v, pdiData, pdiOpts, rerender),
    await workOrdersCard({ vehicle_id: v.id }, null, { hideEmpty: true }), // only when the car has work orders
    storageCard(v, care, rerender),
    batteryCard(v, charging, rerender),
    registryCard(v, rerender),
    h('section', { class: 'card' },
      h('h2', {}, `Known damage (${v.open_damages.length})`),
      v.open_damages.length
        ? h('ul', { class: 'plain' }, v.open_damages.map((d) => h('li', { class: `damage-row sev-${d.severity}` },
          d.photo_id
            ? h('button', { class: 'thumb small', type: 'button', onClick: () => viewPhoto(d.photo_id, 'Damage') },
              h('img', { src: photoUrl(d.photo_id), alt: '' }))
            : null,
          h('span', { class: 'grow' }, h('strong', {}, PANEL_LABELS[d.panel] ?? d.panel), ` — ${d.damage_type}, ${d.severity}`,
            d.description ? ` — ${d.description}` : '',
            h('span', { class: 'muted small block' }, `Found ${fmtDate(d.inspected_at, false)}`)),
          h('button', { class: 'btn small', type: 'button', onClick: () => repairDialog(d, rerender) }, '✓ Repaired'))))
        : h('p', { class: 'empty' }, 'No unrepaired damage on record.'),
      repairedList(v, rerender)),
    h('section', { class: 'card' },
      h('h2', {}, 'Inspections'),
      v.inspections.length ? null : h('div', { class: 'actions', style: 'justify-content: space-between; align-items: center; margin-top: 0' }, h('p', { class: 'empty' }, 'No inspections yet.'), startArrivalButton(v, 'btn')),
      h('div', { class: 'list' }, v.inspections.map((i) =>
        h('a', { class: 'list-card inner', href: `#/inspections/${i.id}` },
          i.front_photo_id ? h('img', { class: 'mini-thumb', src: photoUrl(i.front_photo_id), alt: '' }) : null,
          h('div', { class: 'list-main' },
            h('div', { class: 'list-title' }, `${i.kind === 'arrival' ? 'Arrival' : i.kind} inspection `, pill(i.status)),
            h('div', { class: 'list-meta' },
              [fmtDate(i.started_at), i.inspector_name, fmtKm(i.odometer_km), `${i.damage_count} damage(s)`]
                .filter(Boolean).join(' · '))))))),
    h('section', { class: 'card' },
      h('h2', {}, 'History'),
      h('ol', { class: 'timeline' }, v.events.map((e) => h('li', {},
        h('div', { class: 'tl-when muted small' }, fmtDate(e.occurred_at)),
        h('div', {}, h('strong', {}, EVENT_LABELS[e.event_type] ?? e.event_type),
          e.staff_name ? ` — ${e.staff_name}` : ''),
        h('div', { class: 'muted small' }, eventDetail(e)))))),
    h('div', { class: 'danger-zone' },
      h('button', { class: 'btn danger', type: 'button', onClick: () => deleteVehicle(v) }, '🗑 Delete car')),
  );
}
