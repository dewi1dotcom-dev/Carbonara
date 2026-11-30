// PDI order card on the vehicle page: what the customer ordered, sent to the
// workshop by e-mail; the workshop's date/time is entered by staff.
// Also the banner at the top of the vehicle page and the PDI page (#/pdi).
import { tr } from '../i18n.js';
import { doneDialog, sheetActions } from './pdisheet.js';
import {
  api, append, boardBlock, boardRow, busy, canSee, carText, dateInput, fmtDate, h, openDialog, pdiCarHref, session, showError, spotLabel,
  timeInput, toast,
} from '../ui.js';

const WHEELS_AT_DEALER = ['in_stock', 'sales_ordered']; // the dealer has the winter wheels

/** "Sent 10.11.2026 14:00 to post@…" or "Printed / PDF 10.11.2026 14:00". */
const sentText = (o, withTime = true) => (o.sent_via === 'planner' ? `sent to the planner ${fmtDate(o.sent_at, withTime)}`
  : o.sent_via === 'print' ? `printed / PDF ${fmtDate(o.sent_at, withTime)}`
  : `sent ${fmtDate(o.sent_at, withTime)} to ${o.sent_to}`);

export const STATUS_TEXT = { draft: 'Not sent', sent: 'Sent – waiting for date', booked: 'PDI booked', done: 'PDI done', cancelled: 'Cancelled' };
export const STATUS_CLS = { draft: 'warn', sent: 'warn', booked: 'good', done: 'good', cancelled: '' };

export function itemsList(o, opts) {
  const lines = (o.items || []).map((i) => `${i.label}${i.choice ? `: ${i.choice}` : ''}`);
  const t = o.tyres || {};
  if (t.mode && t.mode !== 'none') {
    lines.push([tr(opts.tyre_modes[t.mode]), t.company, t.expected_date && `expected ${fmtDate(t.expected_date, false)}`]
      .filter(Boolean).join(' · '));
  }
  return lines;
}

/** Top of the vehicle page: the car has an open PDI order (booked date first). */
export function pdiBanner(o) {
  if (!o) return null;
  const booked = o.status === 'booked';
  return h('div', { class: `card notice ${booked ? '' : 'warn'} td-banner` },
    h('div', {},
      h('strong', {}, booked ? `🔧 PDI booked ${fmtDate(o.pdi_at)}`
        : o.status === 'sent' ? '🔧 PDI ordered – waiting for the workshop’s date'
          : '🔧 PDI order started – not sent to the workshop yet'),
      booked && !o.sent_at ? h('div', { class: 'small' }, 'The order list has not been sent to the workshop yet.') : null),
    h('span', { class: 'row' },
      h('button', {
        class: 'btn', type: 'button',
        onClick: () => document.getElementById('pdi-card')?.scrollIntoView({ behavior: 'smooth', block: 'start' }),
      }, 'See order'),
      h('a', { class: 'btn', href: '#/pdi' }, 'All PDIs')));
}

/** The PDI page: this week's PDIs first, then everything else that is open. */
export async function pdiListView(el) {
  const d = await api.get('/pdi');
  const inWeek = new Set(d.week.map((o) => o.id));
  const now = Date.now();
  const link = (o, meta, cls = '') => boardRow(pdiCarHref(o.vehicle_id), carText(o), meta, cls);
  const when = (o) => [fmtDate(o.pdi_at), o.location_code && `spot ${o.location_code}`,
    o.status === 'booked' && !o.pdi_confirmed_at && 'date not confirmed'].filter(Boolean).join(' · ');
  const booked = d.open.filter((o) => o.status === 'booked' && !inWeek.has(o.id));
  const passed = booked.filter((o) => new Date(o.pdi_at).getTime() < now);
  const later = booked.filter((o) => new Date(o.pdi_at).getTime() >= now);
  const by = (name) => (name ? ` by ${name}` : '');

  append(el,
    h('div', { class: 'page-head' },
      h('div', {}, h('h1', {}, 'PDI'), h('div', { class: 'muted' }, 'New cars booked for PDI at the workshop')),
      canSee('pdi_orders') ? h('a', { class: 'btn', href: '#/pdi-orders' }, 'PDI orders with car details') : null),
    boardBlock('📅', 'This week', d.week.map((o) => link(o,
      [when(o), o.status === 'done' ? 'done' : !o.sent_at ? 'order not sent' : null].filter(Boolean).join(' · '),
      o.status === 'booked' && !o.sent_at ? 'bad' : '')), { cls: 'info', empty: 'No PDIs this week.' }),
    boardBlock('⏰', 'PDI date passed – mark as done?', passed.map((o) => link(o, `was ${fmtDate(o.pdi_at)}`, 'bad')), { cls: 'bad' }),
    boardBlock('🗓', 'Later', later.map((o) => link(o, when(o)))),
    boardBlock('✉', 'Waiting for the workshop’s date', d.open.filter((o) => o.status === 'sent').map((o) =>
      link(o, sentText(o, false)))),
    boardBlock('📝', 'Not sent yet', d.open.filter((o) => o.status === 'draft').map((o) =>
      link(o, `started ${fmtDate(o.created_at, false)}${by(o.created_by_name)}`))),
    boardBlock('✓', 'Recently done', d.done.map((o) => link(o, `done ${fmtDate(o.done_at, false)}${by(o.done_by_name)}`))));
}

export function pdiCard(v, data, opts, rerender) {
  const o = data.current;
  const card = h('section', { class: 'card', id: 'pdi-card' }, h('h2', {}, 'PDI order'));
  if (!o) {
    append(card,
      h('p', { class: v.condition === 'new' ? '' : 'muted' }, v.condition === 'new'
        ? 'New car – no PDI order yet. Register what the customer ordered and send it to the workshop.'
        : 'No PDI order.'),
      h('div', { class: 'actions' },
        h('button', { class: v.condition === 'new' ? 'btn primary' : 'btn', type: 'button', onClick: () => editDialog(v, null, opts, rerender) },
          'Create PDI order')));
  } else {
    const lines = itemsList(o, opts);
    append(card, // skips the null parts (no note, not changed…)
      h('div', { class: 'pdi-status' },
        h('span', { class: `badge ${STATUS_CLS[o.status]}` }, STATUS_TEXT[o.status]),
        o.status === 'booked' ? h('strong', {}, fmtDate(o.pdi_at)) : null,
        o.status === 'booked' && o.expected_done_date ? h('span', { class: 'small' }, `expected done ${fmtDate(o.expected_done_date, false)}`) : null,
        confirmedText(o),
        o.sent_at ? h('span', { class: 'muted small' }, o.sent_via === 'planner'
          ? `Sent to the planner ${fmtDate(o.sent_at)}${o.sent_by_name ? ` by ${o.sent_by_name}` : ''}`
          : o.sent_via === 'print' ? `Printed / PDF ${fmtDate(o.sent_at)}${o.sent_by_name ? ` by ${o.sent_by_name}` : ''}`
          : `Sent ${fmtDate(o.sent_at)} to ${o.sent_to}${o.sent_by_name ? ` by ${o.sent_by_name}` : ''}${o.sent_via === 'mail_app' ? ' (e-mail app)' : ''}`) : null),
      workOrderLine(o, rerender),
      o.changed_since_sent ? h('div', { class: 'notice warn small' }, 'Changed since it was sent — send it again so the workshop has the latest order.') : null,
      o.status === 'booked' && !o.sent_at ? h('div', { class: 'notice warn small' }, 'PDI date is set, but the order list has not been sent to the workshop yet.') : null,
      o.prepared_at ? h('div', { class: 'notice small' },
        h('strong', {}, `✓ Prepared for the PDI ${fmtDate(o.prepared_at)}${o.prepared_by_name ? ` by ${o.prepared_by_name}` : ''}`),
        [o.prep_plate_name && `Trade plates: ${o.prep_plate_name}`, o.location_code && `Spot ${o.location_code}`, o.prep_note,
          o.prep_wheels_location && `Winter wheels: ${o.prep_wheels_location}`].filter(Boolean).map((t) => h('div', {}, t))) : null,
      prepPlannerLine(o, rerender),   // 0.74.0: the preparation on a planner
      lines.length ? h('ul', {}, lines.map((l) => h('li', {}, l))) : h('p', { class: 'muted' }, 'Nothing ordered yet.'),
      o.other ? h('p', {}, h('strong', {}, 'Other: '), o.other) : null,
      o.note ? h('p', { class: 'muted' }, `Note: ${o.note}`) : null,
      h('div', { class: 'actions spread' },
        h('button', { class: 'link danger', type: 'button', onClick: () => cancelOrder(o, rerender) }, 'Cancel order'),
        h('span', { class: 'row' },
          h('button', { class: 'btn', type: 'button', onClick: () => editDialog(v, o, opts, rerender) }, 'Edit order'),
          h('button', { class: o.sent_at && !o.changed_since_sent ? 'btn' : 'btn primary', type: 'button', onClick: () => sendDialog(o, opts, rerender) },
            o.sent_at ? 'Send again…' : 'Send to workshop…'),
          // Always available: the date may be agreed with the workshop in person or by phone.
          h('button', { class: o.status === 'sent' ? 'btn primary' : 'btn', type: 'button', onClick: () => bookingDialog(o, rerender) },
            o.status === 'booked' ? 'Change PDI date' : 'Enter PDI date'),
          o.status === 'booked' && !o.pdi_confirmed_at
            ? h('button', { class: 'btn', type: 'button', onClick: () => confirmDate(o, rerender) }, '✓ Confirm PDI date') : null,
          o.status === 'booked' ? h('button', { class: o.prepared_at ? 'btn' : 'btn primary', type: 'button', onClick: () => prepDialog(o, rerender) },
            o.prepared_at ? 'Edit preparation' : 'Prepare for PDI') : null,
          // Mileage, date, stamp and signature for the model's PDI sheet (pdisheet.js).
          o.status === 'booked' ? h('button', { class: 'btn', type: 'button', onClick: () => doneDialog(o, rerender) }, '✓ PDI done') : null)));
  }
  const done = data.history.filter((x) => x.status === 'done');
  if (done.length) {
    append(card, h('ul', { class: 'plain rows pdi-done-list' }, done.map((x) => h('li', {},
      h('span', { class: 'muted small' }, `PDI done ${fmtDate(x.done_at, false)}${x.done_by_name ? ` (${x.done_by_name})` : ''}`),
      h('span', { class: 'row-actions' }, sheetActions(x, rerender))))));
  }
  return card;
}

// ---------------------------------------------------------------- edit

export function editDialog(v, o, opts, done) {
  const chosen = new Map((o?.items || []).map((i) => [i.label, i.choice]));
  // Items that were ordered but have since been removed from the list stay visible.
  const known = new Set(opts.items.map((i) => i.label));
  const items = [...opts.items, ...[...chosen.keys()].filter((l) => !known.has(l)).map((label) => ({ label, choices: [] }))];
  const rows = items.map((it) => {
    const box = h('input', { type: 'checkbox', checked: chosen.has(it.label) });
    const sel = it.choices?.length ? h('select', {}, it.choices.map((c) => h('option', { value: c }, c))) : null;
    if (sel && chosen.get(it.label)) sel.value = chosen.get(it.label);
    return { it, box, sel, el: h('div', { class: 'pdi-item' }, h('label', { class: 'check' }, box, it.label), sel) };
  });
  const other = h('textarea', { rows: 2, maxlength: 1000, placeholder: 'Anything else the customer ordered' }, o?.other ?? '');

  const t = o?.tyres || { mode: 'none' };
  const mode = h('select', { id: 'pdi-tyres' }, Object.entries(opts.tyre_modes).map(([k, label]) => h('option', { value: k }, label)));
  mode.value = t.mode || 'none';
  const company = h('select', { id: 'pdi-company' }, h('option', { value: '' }, 'Choose tyre company…'),
    opts.tyre_companies.map((c) => h('option', { value: c.label }, c.label)),
    t.company && !opts.tyre_companies.some((c) => c.label === t.company) ? h('option', { value: t.company }, t.company) : null);
  company.value = t.company || '';
  const expected = dateInput({ id: 'pdi-expected', value: t.expected_date || '' });
  const tyreNote = h('input', { type: 'text', maxlength: 300, placeholder: 'Dimension, rims, studded/unstudded…', value: t.note || '' });
  const tyreSlot = h('div');
  const drawTyres = () => {
    const m = mode.value;
    tyreSlot.replaceChildren(...(m === 'none' ? [] : [
      m === 'in_stock' ? null : h('div', { class: 'field' }, h('label', { for: 'pdi-company' },
        m === 'workshop_orders' ? 'Tyre company (the workshop orders from)' : 'Tyre company (optional)'), company),
      m === 'sales_ordered' ? h('div', { class: 'field' }, h('label', { for: 'pdi-expected' }, 'Expected delivery date'), expected) : null,
      h('div', { class: 'field' }, h('label', {}, 'Tyre details (optional)'), tyreNote),
    ].filter(Boolean)));
  };
  mode.addEventListener('change', drawTyres);
  drawTyres();
  const note = h('textarea', { rows: 2, maxlength: 1000, placeholder: 'Note to the workshop (optional)' }, o?.note ?? '');
  // 0.56.1 (the user's request): "Save and send to the workshop" sends it straight to the planner; "Pause" saves it
  // without sending (send it later from the PDI card); "Cancel" closes a new one unsaved, or cancels an existing order.
  const save = h('button', { class: 'btn primary', type: 'submit' }, o?.sent_at ? 'Save and send again' : 'Save and send to the workshop');
  const pause = h('button', { class: 'btn', type: 'button' }, 'Pause');
  const drop = h('button', { class: 'link danger', type: 'button' }, o ? 'Cancel order' : 'Cancel');
  const body = () => ({
    items: rows.filter((r) => r.box.checked).map((r) => ({ label: r.it.label, choice: r.sel ? r.sel.value : null })),
    other: other.value,
    tyres: { mode: mode.value, company: company.value || null, expected_date: expected.value || null, note: tyreNote.value || null },
    note: note.value,
  });
  pause.addEventListener('click', () => busy(pause, async () => {
    await api.put(`/vehicles/${v.id}/pdi`, body());
    close();
    toast(o?.sent_at ? 'PDI order saved – send it again when ready' : 'PDI order saved – not sent yet', 'success');
    await done();
  }));
  drop.addEventListener('click', async () => {
    if (!o) { close(); return; }
    if (!confirm('Cancel this PDI order? Its work order leaves the planner too, unless work has started on it.')) return;
    await busy(drop, async () => {
      await api.post(`/pdi/${o.id}/cancel`);
      window.dispatchEvent(new Event('carbonara:pdi-changed'));
      close();
      toast('PDI order cancelled', 'success');
      await done();
    });
  });

  const form = h('form', {},
    h('h3', {}, 'Ordered by the customer'),
    h('div', { class: 'pdi-items' }, rows.map((r) => r.el)),
    h('div', { class: 'field' }, h('label', {}, 'Other'), other),
    h('h3', {}, 'Winter tyres'),
    h('div', { class: 'field' }, mode),
    tyreSlot,
    h('div', { class: 'field' }, h('label', {}, 'Note'), note),
    h('div', { class: 'actions spread' }, drop, h('span', { class: 'row' }, pause, save)));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    busy(save, async () => {
      const saved = await api.put(`/vehicles/${v.id}/pdi`, body());
      await api.post(`/pdi/${saved.id}/send`, { via: 'planner' });
      window.dispatchEvent(new Event('carbonara:pdi-changed'));
      close();
      toast(o?.sent_at ? 'Sent again – the work order is updated' : 'Sent to the workshop planner', 'success');
      await done();
    });
  });
  const { close } = openDialog(o ? 'Edit PDI order' : 'New PDI order', form, { wide: true });
}

// ---------------------------------------------------------------- send

/** The order as a Norwegian A4 sheet for the workshop (printed or saved as PDF). */
function pdiSheet(o, opts) {
  const car = [o.make, o.model, o.model_year].filter(Boolean).join(' ') || 'Bil';
  const t = o.tyres || {};
  const rows = (pairs) => h('table', { class: 'rep-head' }, h('tbody', {},
    pairs.filter(([, v]) => v).map(([k, v]) => h('tr', {}, h('th', {}, k), h('td', {}, v)))));
  const textBlock = (title, text) => (text ? [h('h2', {}, title), h('p', { style: { whiteSpace: 'pre-line' } }, text)] : null);
  return h('div', { class: 'report pdi-sheet', translate: 'no' }, // a Norwegian document
    h('div', { class: 'rep-title' },
      h('h1', {}, 'Bestilling av nybilklargjøring'),
      h('div', { class: 'small' }, [opts.company, opts.company_org_no && `Org.nr. ${opts.company_org_no}`, fmtDate(new Date(), false)].filter(Boolean).join(' · '))),
    h('h2', {}, 'Bil'),
    rows([['Bil', car], ['Understellsnr. (VIN)', h('span', { class: 'mono' }, o.vin)],
      ['Reg.nr.', o.registration_number || 'ikke registrert ennå'], ['Farge', o.color], ['Står på', o.location_code]]),
    h('h2', {}, 'Bestilt'),
    (o.items || []).length
      ? h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Utstyr / arbeid'), h('th', { class: 'pdi-tick' }, 'Utført'))),
        h('tbody', {}, o.items.map((i) => h('tr', {},
          h('td', {}, `${i.label}${i.choice ? `: ${i.choice}` : ''}`), h('td', { class: 'pdi-tick' }, '☐')))))
      : h('p', {}, '(ingen tilbehør)'),
    textBlock('Annet', o.other),
    // Open recalls / campaigns on the car: done during the PDI (views/recalls.js).
    (o.open_recalls || []).length ? [h('h2', {}, 'Tilbakekallinger / kampanjer'),
      h('table', {}, h('thead', {}, h('tr', {}, h('th', {}, 'Kampanje'), h('th', { class: 'pdi-tick' }, 'Utført'))),
        h('tbody', {}, o.open_recalls.map((r) => h('tr', {},
          h('td', {}, [r.code, r.title].filter(Boolean).join(': ') + (r.certainty === 'possible' ? ' (mulig – sjekk)' : '')),
          h('td', { class: 'pdi-tick' }, '☐')))))] : null,
    t.mode && t.mode !== 'none' ? [h('h2', {}, 'Vinterdekk'),
      rows([['Vinterdekk', opts.tyre_modes[t.mode]], ['Dekkleverandør', t.company],
        ['Forventet levert', t.expected_date && fmtDate(t.expected_date, false)], ['Detaljer', t.note]])] : null,
    textBlock('Merknad', o.note),
    h('h2', {}, 'Tidspunkt for nybilklargjøring'),
    h('p', { class: 'small' }, 'Gi beskjed om dato og klokkeslett for nybilklargjøringen.'),
    h('div', { class: 'pdi-lines' }, h('div', {}, 'Dato:'), h('div', {}, 'Klokkeslett:')),
    h('div', { class: 'sign-lines' },
      h('div', { class: 'sign-wide' }, `Bestilt av${session.me?.name ? `: ${session.me.name}` : ''}`),
      h('div', {}, 'Dato'),
      h('div', { class: 'sign-wide' }, 'Mottatt av verkstedet'),
      h('div', {}, 'Dato')));
}

/** Get the car ready the day before the PDI: trade plates, where the car is
 *  (spot + short message), and where the winter wheels are if the dealer has them. */
/** The preparation on a planner (0.74.0, the user's request): any team, a person or a place, the day suggested from
 *  System → Work hours "Prepare the car: working days before the PDI". */
export async function prepPlannerDialog(o, done) {
  let opts;
  try { opts = await api.get(`/pdi/${o.id}/prep-planner`); } catch (e) { showError(e); return; }
  if (!opts.teams.length) { toast('There are no teams yet. A system admin makes them on the System page.', 'error'); return; }
  const b = opts.booking;
  const start = b?.start || opts.start || '';
  const team = h('select', { id: 'prep-team' }, opts.teams.map((t) => h('option', { value: t.id, selected: t.id === b?.team_id, translate: 'no' }, t.name)));
  const line = h('select', { id: 'prep-line' });
  const drawLines = () => {
    const t = opts.teams.find((x) => String(x.id) === team.value);
    const sel = b ? (b.staff_id ? `s${b.staff_id}` : `p${b.place_id}`) : (session.me ? `s${session.me.id}` : '');
    const options = [
      ...(t?.rows || []).map((r) => h('option', { value: `s${r.staff_id}`, translate: 'no' }, r.name)),
      ...(t?.places || []).map((p) => h('option', { value: `p${p.place_id}`, translate: 'no' }, `🔧 ${p.name}`)),
    ];
    line.replaceChildren(...(options.length ? options : [h('option', { value: '' }, 'No lines on this planner')]));
    if (options.some((x) => x.value === sel)) line.value = sel;
  };
  team.addEventListener('change', drawLines);
  drawLines();
  const date = dateInput({ id: 'prep-date', value: start.slice(0, 10) });
  const time = timeInput({ id: 'prep-time', value: start.slice(11, 16) || '08:00' });
  const hours = h('input', { type: 'text', id: 'prep-hours', inputmode: 'decimal', autocomplete: 'off',
    value: String(Math.round(((b?.minutes || opts.minutes) / 60) * 100) / 100).replace('.', ',') });
  const save = h('button', { class: 'btn primary', type: 'submit' }, b ? 'Save' : '📅 Put on the planner');
  const remove = b ? h('button', { class: 'link danger', type: 'button' }, 'Take off the planner') : null;
  remove?.addEventListener('click', () => busy(remove, async () => {
    await api.del(`/pdi/${o.id}/prep-planner`);
    close();
    toast('Taken off the planner', 'success');
    await done();
  }));
  const form = h('form', {},
    h('p', {}, h('strong', {}, carText(o)), o.pdi_at ? ` · PDI ${fmtDate(o.pdi_at)}` : ''),
    h('div', { class: 'grid' },
      h('div', { class: 'field' }, h('label', { for: 'prep-team' }, 'Team'), team),
      h('div', { class: 'field' }, h('label', { for: 'prep-line' }, 'Person or place'), line)),
    h('div', { class: 'grid' },
      h('div', { class: 'field' }, h('label', { for: 'prep-date' }, 'Date'), date),
      h('div', { class: 'field' }, h('label', { for: 'prep-time' }, 'Start'), time),
      h('div', { class: 'field' }, h('label', { for: 'prep-hours' }, 'Hours'), hours)),
    h('p', { class: 'muted small' }, 'The day is suggested from the PDI date and the “working days before” setting on the System page.'),
    h('div', { class: 'actions spread' }, remove || h('span'), save));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const s = hours.value.trim().replace(',', '.');
    const minutes = Math.round(Number(s) * 60);
    if (!line.value) { toast('Choose the person or the place', 'error'); return; }
    if (!date.value || !time.value) { toast('Enter the date and time', 'error'); return; }
    if (!s || !Number.isFinite(minutes) || minutes <= 0) { toast('Check the hours', 'error'); return; }
    const id = Number(line.value.slice(1));
    busy(save, async () => {
      const r = await api.put(`/pdi/${o.id}/prep-planner`, {
        team_id: Number(team.value), start: `${date.value}T${time.value}`, minutes,
        ...(line.value[0] === 's' ? { staff_id: id } : { place_id: id }),
      });
      close();
      if (!prepTooLate(r)) toast('The preparation is on the planner', 'success');
      await done();
    });
  });
  const { close } = openDialog('Preparation in the planner', form);
}

/** 0.74.4 (the user's rule): a PDI Prep placed so it ends after the PDI isn't kept; the server puts it back in "Not
 *  planned" and answers `back_to_unplanned` + the PDI's time. Shows the warning; true when that happened. */
export function prepTooLate(r) {
  if (!r?.back_to_unplanned) return false;
  const [d, t] = String(r.pdi_local || '').split('T');
  const ok = h('button', { class: 'btn primary', type: 'button', onClick: () => close() }, 'OK');
  const { close } = openDialog('PDI Prep after the PDI', h('div', {},
    h('div', { class: 'notice warn' },
      h('strong', {}, h('span', {}, 'PDI'), ` ${d ? d.split('-').reverse().join('.') : ''} ${(t || '').slice(0, 5)}`)),
    h('p', {}, 'The car has to be prepared before the time of the PDI.'),
    h('p', { class: 'muted' }, 'The PDI Prep has been put back in “Not planned”.'),
    h('div', { class: 'actions' }, ok)));
  return true;
}

/** "📅 Preparation in the planner: dd.mm.yyyy HH:MM · Name (Team) · Change", or the button to put it there. */
export function prepPlannerLine(o, done) {
  if (!['draft', 'sent', 'booked'].includes(o.status) || (!o.pdi_at && !o.prep_booking)) return null;
  const pb = o.prep_booking;
  if (!pb) {
    // 0.74.2 (the user's rule): a booked PDI's preparation waits as "PDI Prep" in "Not planned" on every planner.
    if (o.status !== 'booked' || o.prepared_at) return null;
    return h('div', { class: 'small' },
      h('span', {}, '📅 PDI Prep: waiting in “Not planned” on the planners'), ' ',
      h('button', { class: 'link small', type: 'button', onClick: () => prepPlannerDialog(o, done) }, 'Plan it here'));
  }
  return h('div', { class: 'small' },
    h('span', {}, '📅 Preparation in the planner:'), ` ${pb.start.slice(0, 10).split('-').reverse().join('.')} ${pb.start.slice(11, 16)} · `,
    h('span', { translate: 'no' }, `${pb.staff_name || pb.place_name || ''} (${pb.team_name})`), ' ',
    h('button', { class: 'link small', type: 'button', onClick: () => prepPlannerDialog(o, done) }, 'Change'));
}

export async function prepDialog(o, done) {
  let plates, spots;
  try {
    [plates, spots] = await Promise.all([api.get('/trade-plates'), api.get('/storage-locations?available_only=true')]);
  } catch (e) { showError(e); return; }
  const carName = (p) => p.registration_number || [p.make, p.model].filter(Boolean).join(' ');

  const plateSel = h('select', { id: 'prep-plate' }, h('option', { value: '' }, 'No trade plates'),
    plates.map((p) => h('option', { value: p.id }, p.drive_id ? `${p.name} – on ${carName(p)} (test drive)` : p.name)));
  plateSel.value = o.prep_plate_id ? String(o.prep_plate_id) : '';
  const plateHint = h('div', { class: 'small td-items' });
  const showPlateHint = () => {
    const p = plates.find((x) => String(x.id) === plateSel.value);
    plateHint.textContent = p?.drive_id ? `${p.name} are on ${carName(p)} (out on a test drive) right now.` : '';
  };
  plateSel.addEventListener('change', showPlateHint);
  showPlateHint();

  // The car's current spot first (it may be full, so not in the "available" list).
  const spotSel = h('select', { id: 'prep-spot' },
    o.location_id ? null : h('option', { value: '' }, 'Choose a spot…'),
    o.location_id && !spots.some((l) => l.id === o.location_id) ? h('option', { value: o.location_id }, o.location_code) : null,
    spots.map((l) => h('option', { value: l.id }, spotLabel(l))));
  spotSel.value = o.location_id ? String(o.location_id) : '';
  const note = h('input', { type: 'text', id: 'prep-note', maxlength: 300, value: o.prep_note ?? '',
    placeholder: 'e.g. Keys in the key cabinet' });
  const wheelsOn = WHEELS_AT_DEALER.includes(o.tyres?.mode);
  const wheels = h('input', { type: 'text', id: 'prep-wheels', maxlength: 200, value: o.prep_wheels_location ?? '',
    placeholder: 'e.g. Tyre storage, shelf 3 (or: not delivered yet)' });

  const save = h('button', { class: 'btn primary', type: 'submit' }, '✓ Mark as prepared');
  const form = h('form', {},
    h('p', {}, h('strong', {}, carText(o)), o.pdi_at ? ` · PDI ${fmtDate(o.pdi_at)}` : ''),
    h('div', { class: 'field' }, h('label', { for: 'prep-plate' }, 'Trade plates'), plateSel, plateHint),
    h('div', { class: 'grid' },
      h('div', { class: 'field' }, h('label', { for: 'prep-spot' }, 'Where is the car?'), spotSel),
      h('div', { class: 'field' }, h('label', { for: 'prep-note' }, 'Message (optional)'), note)),
    h('p', { class: 'muted small' }, 'Choosing another spot moves the car there.'),
    wheelsOn ? h('div', { class: 'field' },
      h('label', { for: 'prep-wheels' }, 'Where are the winter wheels?'), wheels,
      h('div', { class: 'muted small' }, o.tyres.mode === 'in_stock' ? 'Winter wheels in stock at the dealer.' : 'Winter wheels ordered by sales.')) : null,
    h('div', { class: 'actions' }, save));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (wheelsOn && !wheels.value.trim()) { toast('Write where the winter wheels are (or that they have not arrived)', 'error'); wheels.focus(); return; }
    busy(save, async () => {
      await api.post(`/pdi/${o.id}/prepare`, {
        trade_plate_id: plateSel.value ? Number(plateSel.value) : null,
        location_id: spotSel.value ? Number(spotSel.value) : null,
        note: note.value,
        wheels_location: wheelsOn ? wheels.value : null,
      });
      close();
      toast('Car marked as prepared for the PDI', 'success');
      window.dispatchEvent(new Event('carbonara:pdi-changed')); // updates the notification bar
      await done();
    });
  });
  const { close } = openDialog('Prepare for PDI', form);
}

/** Send the order to the workshop (0.56.0, the user's rule): it goes straight into the workshop planner as a work
 *  order under "Not planned"; planning it there sets and confirms the PDI date. E-mail is no longer offered;
 *  the order sheet can still be printed or saved as a PDF. */
function sendDialog(o, opts, done) {
  const send = async (via) => {
    await api.post(`/pdi/${o.id}/send`, { via });
    window.dispatchEvent(new Event('carbonara:pdi-changed'));
    close();
    toast(o.work_order_id ? 'Sent again – the work order is updated' : 'Sent to the workshop planner', 'success');
    await done();
  };
  const sendBtn = h('button', { class: 'btn primary', type: 'button', onClick: (e) => busy(e.currentTarget, () => send('planner')) },
    o.sent_at ? 'Send again to the planner' : 'Send to the workshop planner');
  const printBtn = h('button', { class: 'btn', type: 'button', onClick: () => window.print() }, '🖨 Print / save as PDF');
  const body = h('div', {},
    h('p', { class: 'no-print' }, o.work_order_id
      ? 'The work order in the planner gets the items added to the order.'
      : 'The order becomes a work order under “Not planned” in the workshop planner. When the workshop puts it on the plan, that date and time becomes the confirmed PDI date, and it follows if the job is moved.'),
    h('div', { class: 'actions no-print' }, printBtn, sendBtn),
    pdiSheet(o, opts));
  const { close } = openDialog('Send PDI order', body, { wide: true, doc: true });
}

// ---------------------------------------------------------------- booking / done / cancel

export function bookingDialog(o, done) {
  const [d0, t0] = (o.pdi_local || '').split('T');
  const date = dateInput({ id: 'pdi-date', required: true, value: d0 || '' });
  const time = timeInput({ id: 'pdi-time', required: true, value: (t0 || '').slice(0, 5) || '08:00' });
  // Expected completion: the day after the PDI date, following the date until it is changed by hand.
  const expected = dateInput({ id: 'pdi-expected-done', value: o.expected_done_date || (d0 ? nextDay(d0) : '') });
  let followDate = !o.expected_done_date || !d0 || o.expected_done_date === nextDay(d0);
  date.addEventListener('change', () => { if (followDate && date.value) expected.value = nextDay(date.value); });
  expected.addEventListener('change', () => { followDate = false; });
  // First time a date is entered: also ask for the workshop's work order no. (later: "Change" on the order).
  const wo = o.pdi_at ? null : workOrderInput(o, 'pdi-wo');
  const save = h('button', { class: 'btn primary', type: 'submit' }, 'Save PDI date');
  const form = h('form', {},
    h('p', { class: 'muted' }, 'Enter the date and time the workshop replied with. Everyone sees it on the Today page, with a reminder the day before.'),
    h('div', { class: 'grid' },
      h('div', { class: 'field' }, h('label', { for: 'pdi-date' }, 'Date'), date),
      h('div', { class: 'field' }, h('label', { for: 'pdi-time' }, 'Time'), time)),
    h('div', { class: 'field' }, h('label', { for: 'pdi-expected-done' }, 'Expected completion date'), expected,
      h('div', { class: 'muted small' }, 'The day after the PDI date unless you change it.')),
    wo ? workOrderField(wo) : null,
    o.pdi_confirmed_at ? h('p', { class: 'muted small' }, 'A new date or time must be confirmed again.') : null,
    h('div', { class: 'actions spread' },
      o.pdi_at ? h('button', {
        class: 'link danger', type: 'button',
        onClick: async () => {
          try { await api.post(`/pdi/${o.id}/booking`, { date: null }); close(); await done(); } catch (e) { showError(e); }
        },
      }, 'Remove date') : h('span'),
      save));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    busy(save, async () => {
      await api.post(`/pdi/${o.id}/booking`, {
        date: date.value, time: time.value, expected_done: expected.value || null, work_order: wo?.value.trim() || null,
      });
      close();
      toast('PDI date saved', 'success');
      window.dispatchEvent(new Event('carbonara:pdi-changed'));
      await done();
    });
  });
  const { close } = openDialog('PDI date and time', form);
}

/** The workshop's work order no. when the PDI date is first entered (optional there; required to confirm). */
function workOrderInput(o, id) {
  return h('input', { type: 'text', id, maxlength: 40, autocomplete: 'off', value: o.work_order ?? '', placeholder: 'e.g. 123456' });
}
const workOrderField = (input) => h('div', { class: 'field' }, h('label', { for: input.id }, 'Work order no.'), input,
  h('div', { class: 'muted small' }, 'The workshop’s work order number for this PDI, if you have it. It is printed on the PDI sheet.'));

/** "2026-11-13" → "2026-11-14" (calendar day, no time zone shift). */
function nextDay(iso) {
  const d = new Date(`${iso}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + 1);
  return d.toISOString().slice(0, 10);
}

/** "✓ Date confirmed 13.11.2026 14:02 by …" or "Date not confirmed" (booked orders only). */
export function confirmedText(o) {
  if (o.status !== 'booked') return null;
  return o.pdi_confirmed_at
    ? h('span', { class: 'badge good' }, `✓ Date confirmed ${fmtDate(o.pdi_confirmed_at)}${o.pdi_confirmed_by_name ? ` by ${o.pdi_confirmed_by_name}` : ''}`)
    : h('span', { class: 'badge warn' }, 'Date not confirmed');
}

/** Confirm the PDI date (e.g. the workshop agrees to it), with the workshop's work order number. */
export function confirmDate(o, done) {
  const wo = h('input', { type: 'text', id: 'pdi-work-order', maxlength: 40, required: true, autocomplete: 'off',
    value: o.work_order ?? '', placeholder: 'e.g. 123456' });
  const save = h('button', { class: 'btn primary', type: 'submit' }, '✓ Confirm PDI date');
  // Work orders in Carbonara (0.49.0): the PDI can get its number from there (its items become the task list).
  const offer = canSee('work_orders') && !o.work_order;
  const make = offer ? h('input', { type: 'checkbox' }) : null;
  const typed = h('div', { class: 'field' }, h('label', { for: 'pdi-work-order' }, 'Work order no. *'), wo,
    h('div', { class: 'muted small' }, 'The workshop’s work order number for this PDI. It is printed on the PDI sheet.'));
  const sync = () => { typed.hidden = !!make?.checked; wo.required = !make?.checked; };
  make?.addEventListener('change', sync);
  const form = h('form', {},
    h('p', {}, h('strong', {}, carText(o)), ` · PDI ${fmtDate(o.pdi_at)}`),
    offer ? h('label', { class: 'check' }, make, h('span', {}, 'Make a work order in Carbonara and use its number')) : null,
    typed,
    h('div', { class: 'actions' }, save));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    busy(save, async () => {
      await api.post(`/pdi/${o.id}/confirm`, make?.checked ? { create_work_order: true } : { work_order: wo.value });
      close();
      toast('PDI date confirmed', 'success');
      await done();
    });
  });
  const { close } = openDialog('Confirm PDI date', form);
  wo.focus();
}

/** Change the work order number (open or done orders). */
export function workOrderDialog(o, done) {
  const wo = h('input', { type: 'text', id: 'pdi-work-order', maxlength: 40, required: true, autocomplete: 'off',
    value: o.work_order ?? '', placeholder: 'e.g. 123456' });
  const save = h('button', { class: 'btn primary', type: 'submit' }, 'Save');
  const form = h('form', {},
    h('div', { class: 'field' }, h('label', { for: 'pdi-work-order' }, 'Work order no.'), wo),
    o.sheet_file_key ? h('p', { class: 'muted small' }, 'Make the PDI sheet again to print the new number on it.') : null,
    h('div', { class: 'actions' }, save));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    busy(save, async () => {
      await api.put(`/pdi/${o.id}/work-order`, { work_order: wo.value });
      close();
      toast('Work order no. saved', 'success');
      await done();
    });
  });
  const { close } = openDialog('Work order no.', form);
  wo.focus();
}

/** "Work order no. 123456 · Change" (or "Add work order no.") for the PDI card and the PDI orders page. */
export function workOrderLine(o, done) {
  if (o.status === 'cancelled') return null;
  return h('div', { class: 'small pdi-wo' },
    o.work_order ? h('span', {}, 'Work order no. ', o.work_order_id && canSee('work_orders')
      ? h('a', { href: `#/work-orders/${o.work_order_id}` }, h('strong', { class: 'mono' }, o.work_order))
      : h('strong', { class: 'mono' }, o.work_order), ' ') : null,
    h('button', { class: 'link', type: 'button', onClick: () => workOrderDialog(o, done) },
      o.work_order ? 'Change' : 'Add work order no.'));
}


async function cancelOrder(o, done) {
  if (!confirm(o.sent_at
    ? 'Cancel this PDI order? It has already been sent – remember to tell the workshop.'
    : 'Cancel this PDI order?')) return;
  try { await api.post(`/pdi/${o.id}/cancel`); await done(); } catch (e) { showError(e); }
}
