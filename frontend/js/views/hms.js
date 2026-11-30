// HSE / HMS (0.68.0): health, safety and environment under Norwegian law (server: routers/hms.py). One page with
// tabs: Overview (the duties for the number of employees, company facts, action plan, editors), Deviations (anyone
// reports; editors handle), Risk assessment, Roles and Documents. #/hms?tab=… and #/hms/deviations/:id.
// Switched on under System → Modules; everyone has the page while it is on.
import { lang } from '../i18n.js';
import { api, append, busy, dateInput, fmtDate, h, openDialog, osloTodayIso, showError, timeInput, toast } from '../ui.js';
import { drawChemicals } from './hmschem.js';

const TABS = [['overview', 'Overview'], ['deviations', 'Deviations'], ['risks', 'Risk assessment'], ['chemicals', 'Chemicals'], ['roles', 'Roles'],
  ['documents', 'Documents']];
export const ROLE = {
  verneombud: 'Safety representative', hovedverneombud: 'Senior safety representative', amu: 'AMU member',
  hms_manager: 'HSE manager', bht: 'Occupational health service', other: 'Other role',
};
const DOC = {
  goals: 'HSE goals', whistleblowing: 'Whistleblowing routine',
  other_arrangement: 'Agreement on another arrangement than a safety representative', routine: 'Routine', other: 'Other',
};
export const DEV = { injury: 'Injury', near_miss: 'Near miss', hazard: 'Hazard', environment: 'Environment', other: 'Other' };
const DEV_STATUS = { new: 'New', in_progress: 'Being handled', closed: 'Closed' };
const SEVERITY = { low: 'Low', medium: 'Medium', high: 'High' };
const REQ_BADGE = {
  ok: ['good', '✓ Done'], missing: ['bad', 'Missing'], warn: ['warn', 'Check'], info: ['', 'Good to know'], na: ['', 'Not required now'],
};
const LIKELIHOOD = ['Very unlikely', 'Unlikely', 'Possible', 'Likely', 'Very likely'];
const CONSEQUENCE = ['Insignificant', 'Minor', 'Moderate', 'Serious', 'Critical'];
// Suggested areas for a car workshop / dealer (stored as typed, so in the user's language).
const AREAS = {
  en: ['Car lifts', 'Chemicals, oils and fluids', 'Tyre changing and wheels', 'Electric and hybrid cars (high voltage)',
    'Exhaust fumes', 'Welding and grinding', 'Heavy lifting', 'Noise', 'Fire', 'Traffic in the yard and workshop',
    'Test drives', 'Office and screen work'],
  no: ['Billøfter', 'Kjemikalier, oljer og væsker', 'Dekkskift og hjul', 'Elbiler og hybridbiler (høyspenning)',
    'Eksos', 'Sveising og sliping', 'Tunge løft', 'Støy', 'Brann', 'Trafikk på tunet og i verkstedet',
    'Prøvekjøring', 'Kontor og skjermarbeid'],
};

const tabHref = (t) => (t === 'overview' ? '#/hms' : `#/hms?tab=${t}`);
const field = (label, input, hint = null) => h('div', { class: 'field' }, h('label', {}, label), input,
  hint ? h('div', { class: 'muted small' }, hint) : null);
const select = (options, value, attrs = {}) => h('select', attrs,
  options.map(([v, label]) => h('option', { value: v, selected: String(v) === String(value ?? '') }, label)));
const staffSelect = (staff, value, empty = 'Nobody chosen') => select([['', empty], ...staff.map((s) => [s.id, s.name])], value);
const text = (t) => h('span', { translate: 'no' }, t); // typed data, never translated
const fill = (s, r) => (s || '').replace('{n}', r.n ?? '').replace('{}', r.date ? fmtDate(r.date, false) : '');

/** Risk level of a score (likelihood × consequence): 1–4 low, 5–9 medium, 10–25 high. */
export const riskLevel = (score) => (score >= 10 ? ['bad', 'High'] : score >= 5 ? ['warn', 'Medium'] : ['good', 'Low']);
const riskBadge = (score, prefix = 'Risk') => {
  const [cls, label] = riskLevel(score);
  return h('span', { class: `badge ${cls}` }, `${prefix} ${score} · ${label}`);
};

// ---------------------------------------------------------------- page

export async function hmsView(el) {
  const q = new URLSearchParams(location.hash.split('?')[1] || '');
  const tab = TABS.some(([k]) => k === q.get('tab')) ? q.get('tab') : 'overview';
  const data = await api.get('/hms');
  const slot = h('div');
  append(el,
    h('div', { class: 'page-head' },
      h('div', {}, h('h1', {}, 'HSE'), h('div', { class: 'muted' }, 'Health, safety and environment')),
      h('div', { class: 'row-actions' },
        h('button', { class: 'btn primary', type: 'button', onClick: () => reportDialog() }, '⚠ Report deviation'))),
    h('div', { class: 'tabs hms-tabs' }, TABS.map(([k, label]) =>
      h('a', { class: `tab${k === tab ? ' active' : ''}`, href: tabHref(k) }, label))),
    slot);
  const draw = { overview: drawOverview, deviations: drawDeviations, risks: drawRisks, roles: drawRoles,
    documents: drawDocuments, chemicals: drawChemicals }[tab];
  await draw(slot, data);
}

/** Redraw a tab after a change (fresh data). */
async function redraw(slot, drawFn) {
  try { await drawFn(slot, await api.get('/hms')); } catch (e) { showError(e); }
}

// ---------------------------------------------------------------- overview

function drawOverview(slot, data) {
  const p = data.profile;
  const reqs = h('ul', { class: 'rows hms-reqs' }, data.requirements.map((r) => {
    const [cls, label] = REQ_BADGE[r.status];
    return h('li', { class: `hms-req ${r.status}` },
      h('div', { class: 'grow' },
        h('div', { class: 'strong' }, r.title),
        r.detail ? h('div', { class: 'small' }, fill(r.detail, r)) : null,
        r.law ? h('div', { class: 'muted small' }, r.law) : null),
      h('div', { class: 'hms-req-side' },
        h('span', { class: `badge ${cls}` }, label),
        r.tab !== 'overview' && r.status !== 'ok' ? h('a', { class: 'small', href: tabHref(r.tab) }, 'Go there') : null));
  }));
  const missing = data.requirements.filter((r) => r.status === 'missing').length;
  slot.replaceChildren(...[
    h('section', { class: 'card' },
      h('h2', {}, 'Duties for your company'),
      h('p', { class: 'muted small' }, p.employees == null
        ? 'Type in the number of employees under Company facts: the duties depend on it.'
        : `Based on ${p.employees} employee(s).`,
      ' ', missing ? h('span', { class: 'badge bad' }, `${missing} missing`) : h('span', { class: 'badge good' }, '✓ Nothing missing')),
      reqs,
      h('p', { class: 'muted small' }, 'A guide from what is recorded here, not legal advice. Arbeidstilsynet has the full rules.')),
    actionPlanCard(data.actions),
    profileCard(slot, data),
    data.is_admin ? editorsCard(slot, data) : null,
  ].filter(Boolean));
}

function actionPlanCard(actions) {
  return h('section', { class: 'card' },
    h('h2', {}, `Action plan (${actions.length})`),
    actions.length ? h('ul', { class: 'rows' }, actions.map((a) => h('li', {},
      h('a', { class: 'grow', href: a.source === 'risk' ? tabHref('risks') : `#/hms/deviations/${a.id}` },
        h('div', {}, text(a.measure)),
        h('div', { class: 'muted small' },
          a.source === 'risk' ? ['Risk: ', text(a.title)] : `Deviation #${a.number} · ${DEV[a.title] ?? a.title}`,
          a.responsible_name ? [' · ', text(a.responsible_name)] : null)),
      a.deadline_on ? h('span', { class: `badge${a.overdue ? ' bad' : ''}` }, `Deadline ${fmtDate(a.deadline_on, false)}`)
        : h('span', { class: 'badge' }, 'No deadline'))))
      : h('p', { class: 'empty' }, 'No open measures.'),
    h('p', { class: 'muted small' }, 'Measures from the risk assessment and from deviation reports that are not done yet.'));
}

function profileCard(slot, data) {
  const p = data.profile;
  const ro = !data.editor;
  const employees = h('input', { type: 'number', min: 0, max: 100000, inputmode: 'numeric', value: p.employees ?? '', disabled: ro });
  const amu = h('input', { type: 'checkbox', checked: p.amu_demanded, disabled: ro });
  const bht = h('input', { type: 'checkbox', checked: p.bht_required, disabled: ro });
  const training = dateInput({ value: p.employer_training_on || '' });
  const review = dateInput({ value: p.last_review_on || '' });
  const note = h('textarea', { rows: 3, maxlength: 4000, disabled: ro }, p.review_note || '');
  if (ro) { training.disabled = true; review.disabled = true; }
  const save = h('button', { class: 'btn primary', type: 'submit' }, 'Save');
  const form = h('form', {},
    field('Number of employees', employees, `Carbonara users now: ${data.staff_count}. Count everyone employed, also those `
      + 'without a login and part-time staff.'),
    h('label', { class: 'check' }, amu, h('span', {}, 'The employer or the employees have demanded a working environment committee (AMU)')),
    h('label', { class: 'check' }, bht, h('span', {}, 'Our industry must have an occupational health service')),
    field('The employer’s HSE training completed', training),
    field('Last yearly review of the HSE work', review, 'Go through goals, risks, deviations and the action plan at least once a year.'),
    field('Notes from the review', note),
    ro ? h('p', { class: 'muted small' }, 'Only HSE editors can change this.') : h('div', { class: 'actions' }, save));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    busy(save, async () => {
      await api.put('/hms/profile', {
        employees: employees.value === '' ? null : Number(employees.value), amu_demanded: amu.checked,
        bht_required: bht.checked, employer_training_on: training.value || null, last_review_on: review.value || null,
        review_note: note.value || null,
      });
      toast('Saved', 'success');
      await redraw(slot, drawOverview);
    });
  });
  return h('section', { class: 'card' }, h('h2', {}, 'Company facts'), form);
}

function editorsCard(slot, data) {
  const chosen = new Set(data.editor_ids || []);
  const boxes = data.staff.map((s) => {
    const box = h('input', { type: 'checkbox', checked: chosen.has(s.id), value: s.id });
    box.addEventListener('change', async () => {
      const ids = boxes.map((b) => b.querySelector('input')).filter((i) => i.checked).map((i) => Number(i.value));
      try { await api.put('/hms/editors', { staff_ids: ids }); toast('Saved', 'success'); } catch (e) { showError(e); }
    });
    return h('label', { class: 'chip' }, box, text(s.name));
  });
  return h('section', { class: 'card' },
    h('h2', {}, 'HSE editors'),
    h('p', { class: 'muted small' }, 'Administrators can always edit HSE. Tick others who may too, e.g. the safety representative '
      + 'and the HSE manager: they edit roles, documents and risks and handle deviation reports.'),
    h('div', { class: 'chips' }, boxes));
}

// ---------------------------------------------------------------- deviations

const devStatusBadge = (d) => h('span', { class: `badge${d.status === 'new' ? ' bad' : d.status === 'in_progress' ? ' warn' : ''}` },
  DEV_STATUS[d.status]);

async function drawDeviations(slot, data, show = 'open') {
  const list = await api.get(`/hms/deviations?show=${show}`);
  const filter = select([['open', 'Open reports'], ['closed', 'Closed reports'], ['all', 'All reports']], show, { 'aria-label': 'Show' });
  filter.addEventListener('change', () => drawDeviations(slot, data, filter.value).catch(showError));
  slot.replaceChildren(...[
    h('div', { class: 'toolbar' }, filter),
    list.editor ? null : h('p', { class: 'muted small' }, 'You see the reports you made. HSE editors see and handle all of them.'),
    list.deviations.length ? h('section', { class: 'card' }, h('ul', { class: 'rows' }, list.deviations.map((d) => h('li', {},
      h('a', { class: 'grow', href: `#/hms/deviations/${d.id}` },
        h('div', { class: 'strong' }, `#${d.number} · ${DEV[d.kind]}`),
        h('div', { class: 'muted small' }, `Reported ${fmtDate(d.reported_at)}`, d.reported_by_name ? [' · ', text(d.reported_by_name)] : null)),
      h('span', { class: 'inline' }, d.overdue ? h('span', { class: 'badge bad' }, 'Past the deadline') : null, devStatusBadge(d))))))
      : h('p', { class: 'empty' }, 'No deviation reports here.'),
    h('p', { class: 'muted small' }, 'Report injuries, near misses, dangerous conditions and environmental problems, so they can be '
      + 'followed up (Internal Control Regulations § 5 no. 7).'),
  ].filter(Boolean));
}

/** "⚠ Report deviation": anyone, also from a phone in the yard. */
export function reportDialog() {
  const kind = select(Object.entries(DEV), 'hazard');
  const now = new Date();
  const date = dateInput({ value: osloTodayIso() });
  const time = timeInput({ value: `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}` });
  const place = h('input', { type: 'text', maxlength: 200, placeholder: 'e.g. lift 2, the yard, the wash bay' });
  const description = h('textarea', { rows: 4, maxlength: 4000, required: true, placeholder: 'What happened or what is dangerous?' });
  const action = h('textarea', { rows: 2, maxlength: 4000, placeholder: 'e.g. cordoned off, cleaned up (optional)' });
  const file = h('input', { type: 'file', accept: 'image/*,.pdf' });
  const send = h('button', { class: 'btn primary', type: 'submit' }, 'Send report');
  const form = h('form', {},
    h('p', { class: 'notice warn small' }, 'Don’t write health details or diagnoses about anyone. Describe what happened and where.'),
    field('Kind', kind),
    h('div', { class: 'grid two' }, field('Date', date), field('Time', time)),
    field('Where', place),
    field('What happened *', description),
    field('Done right away', action),
    field('Photo or file', file),
    h('div', { class: 'actions' }, send));
  const { close } = openDialog('Report deviation', form);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!description.value.trim()) { description.focus(); return; }
    busy(send, async () => {
      const fd = new FormData();
      fd.append('kind', kind.value);
      fd.append('description', description.value);
      if (date.value) fd.append('occurred', `${date.value}T${time.value || '00:00'}`);
      if (place.value.trim()) fd.append('place', place.value);
      if (action.value.trim()) fd.append('immediate_action', action.value);
      if (file.files[0]) fd.append('file', file.files[0]);
      const r = await api.postForm('/hms/deviations', fd);
      close();
      toast(`Deviation #${r.number} reported. Thank you!`, 'success');
      location.hash = `#/hms/deviations/${r.id}`;
    });
  });
}

/** #/hms/deviations/:id: the report, and its handling (editors change it). */
export async function hmsDeviationView(el, [id]) {
  const [d, data] = await Promise.all([api.get(`/hms/deviations/${id}`), api.get('/hms')]);
  const fileUrl = `/api/hms/deviations/${d.id}/file`;
  const isImage = ['jpg', 'jpeg', 'png', 'webp'].includes(d.original_ext);
  const facts = h('section', { class: 'card' },
    h('h2', {}, 'The report'),
    h('dl', { class: 'kv' },
      h('dt', {}, 'Kind'), h('dd', {}, DEV[d.kind]),
      h('dt', {}, 'When'), h('dd', {}, d.occurred_local ? fmtDate(d.occurred_local) : '–'),
      h('dt', {}, 'Where'), h('dd', {}, d.place ? text(d.place) : '–'),
      h('dt', {}, 'Reported'), h('dd', {}, fmtDate(d.reported_at), d.reported_by_name ? [' · ', text(d.reported_by_name)] : null)),
    h('h3', {}, 'What happened'), h('p', { class: 'pre-line' }, text(d.description)),
    d.immediate_action ? [h('h3', {}, 'Done right away'), h('p', { class: 'pre-line' }, text(d.immediate_action))] : null,
    d.has_file ? (isImage
      ? h('a', { href: fileUrl, target: '_blank', rel: 'noopener' }, h('img', { class: 'hms-photo', src: fileUrl, alt: 'Photo' }))
      : h('p', {}, h('a', { href: fileUrl, target: '_blank', rel: 'noopener' }, '📎 ', text(d.original_name || 'File')))) : null);
  append(el,
    h('div', { class: 'page-head' },
      h('div', {}, h('h1', {}, `Deviation #${d.number}`), h('div', { class: 'inline' }, devStatusBadge(d),
        d.severity ? h('span', { class: 'badge' }, `Severity: ${SEVERITY[d.severity]}`) : null)),
      h('div', { class: 'row-actions' }, h('a', { class: 'btn', href: tabHref('deviations') }, '← All deviations'))),
    facts,
    d.editor ? handlingForm(d, data.staff) : handlingView(d));
}

function handlingView(d) {
  return h('section', { class: 'card' },
    h('h2', {}, 'Follow-up'),
    d.status === 'new' ? h('p', { class: 'muted' }, 'Not handled yet. The HSE editors have been told.') : h('dl', { class: 'kv' },
      d.measure ? [h('dt', {}, 'Measure'), h('dd', { class: 'pre-line' }, text(d.measure))] : null,
      d.deadline_on ? [h('dt', {}, 'Deadline'), h('dd', {}, fmtDate(d.deadline_on, false))] : null,
      d.closed_at ? [h('dt', {}, 'Closed'), h('dd', {}, fmtDate(d.closed_at))] : null,
      d.closing_note ? [h('dt', {}, 'Note'), h('dd', { class: 'pre-line' }, text(d.closing_note))] : null));
}

function handlingForm(d, staff) {
  const status = select(Object.entries(DEV_STATUS), d.status);
  const severity = select([['', 'Not set'], ...Object.entries(SEVERITY)], d.severity);
  const cause = h('textarea', { rows: 2, maxlength: 4000 }, d.cause || '');
  const measure = h('textarea', { rows: 2, maxlength: 4000 }, d.measure || '');
  const responsible = staffSelect(staff, d.responsible_id);
  const deadline = dateInput({ value: d.deadline_on || '' });
  const note = h('textarea', { rows: 2, maxlength: 4000 }, d.closing_note || '');
  const save = h('button', { class: 'btn primary', type: 'submit' }, 'Save');
  const form = h('form', {},
    h('div', { class: 'grid two' }, field('Status', status), field('Severity', severity)),
    field('Cause', cause, 'Why did it happen?'),
    field('Measure', measure, 'What will be done so it doesn’t happen again? Shown in the action plan until closed.'),
    h('div', { class: 'grid two' }, field('Responsible', responsible), field('Deadline', deadline)),
    field('Closing note', note),
    d.closed_at ? h('p', { class: 'muted small' }, `Closed ${fmtDate(d.closed_at)}`, d.closed_by_name ? [' · ', text(d.closed_by_name)] : null) : null,
    h('div', { class: 'actions' }, save));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    busy(save, async () => {
      await api.patch(`/hms/deviations/${d.id}`, {
        status: status.value, severity: severity.value || null, cause: cause.value || null, measure: measure.value || null,
        responsible_id: responsible.value ? Number(responsible.value) : null, deadline_on: deadline.value || null,
        closing_note: note.value || null,
      });
      toast('Saved', 'success');
      window.dispatchEvent(new HashChangeEvent('hashchange')); // draw the page again
    });
  });
  return h('section', { class: 'card' }, h('h2', {}, 'Follow-up'), form);
}

// ---------------------------------------------------------------- risk assessment

async function drawRisks(slot, data) {
  const risks = await api.get('/hms/risks');
  const areas = [...new Set(risks.map((r) => r.area))];
  const again = () => redraw(slot, drawRisks);
  slot.replaceChildren(...[
    h('div', { class: 'toolbar' },
      h('p', { class: 'muted small grow' }, 'Risk = likelihood × consequence (1–5 each): 1–4 low, 5–9 medium, 10–25 high. '
        + 'Go through it at least once a year and when something changes.'),
      data.editor ? h('button', { class: 'btn primary', type: 'button', onClick: () => riskDialog(null, data.staff, risks, again) }, '+ Add risk') : null),
    risks.length ? null : h('p', { class: 'empty' }, data.editor
      ? 'No risks assessed yet. Start with the work that can hurt someone, e.g. car lifts, chemicals and high-voltage cars.'
      : 'No risks assessed yet.'),
    ...areas.map((area) => h('section', { class: 'card' },
      h('h2', {}, text(area)),
      h('ul', { class: 'rows hms-risks' }, risks.filter((r) => r.area === area).map((r) => riskRow(r, data, risks, again))))),
  ].filter(Boolean));
}

function riskRow(r, data, risks, again) {
  const act = (button, action) => busy(button, async () => { await api.post(`/hms/risks/${r.id}/action`, { action }); await again(); });
  const btn = (label, fn, cls = 'link') => { const b = h('button', { class: cls, type: 'button' }, label); b.addEventListener('click', () => fn(b)); return b; };
  return h('li', { class: 'hms-risk' },
    h('div', { class: 'grow' },
      h('div', { class: 'strong pre-line' }, text(r.hazard)),
      h('div', { class: 'badges' }, riskBadge(r.score),
        r.score_after ? riskBadge(r.score_after, 'After the measure') : null,
        r.review_due ? h('span', { class: 'badge warn' }, 'Review due') : null),
      r.existing_measures ? h('div', { class: 'small' }, h('span', { class: 'muted' }, 'In place: '), text(r.existing_measures)) : null,
      r.measure ? h('div', { class: 'small' }, h('span', { class: 'muted' }, 'Measure: '), text(r.measure),
        r.responsible_name ? [' · ', text(r.responsible_name)] : null,
        r.measure_done_at ? [' · ', h('span', { class: 'badge good' }, `✓ Done ${fmtDate(r.measure_done_at, false)}`)]
          : r.deadline_on ? [' · ', h('span', { class: `badge${r.overdue ? ' bad' : ''}` }, `Deadline ${fmtDate(r.deadline_on, false)}`)] : null) : null,
      h('div', { class: 'muted small' }, `Reviewed ${fmtDate(r.reviewed_on, false)}`),
      data.editor ? h('div', { class: 'row-actions' },
        btn('Edit', () => riskDialog(r, data.staff, risks, again)),
        btn('✓ Reviewed, no change', (b) => act(b, 'reviewed')),
        r.measure && !r.measure_done_at ? btn('✓ Measure done', (b) => act(b, 'measure_done')) : null,
        r.measure_done_at ? btn('Undo done', (b) => act(b, 'measure_undone')) : null,
        btn('Delete', (b) => {
          if (!confirm('Delete this risk?')) return;
          busy(b, async () => { await api.del(`/hms/risks/${r.id}`); await again(); });
        })) : null));
}

function riskDialog(r, staff, risks, done) {
  const listId = 'hms-areas';
  const areas = [...new Set([...risks.map((x) => x.area), ...(AREAS[lang] || AREAS.en)])];
  const area = h('input', { type: 'text', maxlength: 200, required: true, list: listId, value: r?.area || '',
    placeholder: 'e.g. car lifts, chemicals' });
  const hazard = h('textarea', { rows: 2, maxlength: 2000, required: true, placeholder: 'What can go wrong?' }, r?.hazard || '');
  const scale = (labels, value, empty = null) => select([...(empty ? [['', empty]] : []), ...labels.map((l, i) => [i + 1, `${i + 1} – ${l}`])], value);
  const likelihood = scale(LIKELIHOOD, r?.likelihood ?? 3);
  const consequence = scale(CONSEQUENCE, r?.consequence ?? 3);
  const existing = h('textarea', { rows: 2, maxlength: 4000, placeholder: 'What is already done to prevent it' }, r?.existing_measures || '');
  const measure = h('textarea', { rows: 2, maxlength: 4000, placeholder: 'What more will be done (optional)' }, r?.measure || '');
  const responsible = staffSelect(staff, r?.responsible_id);
  const deadline = dateInput({ value: r?.deadline_on || '' });
  const likeAfter = scale(LIKELIHOOD, r?.likelihood_after, '–');
  const consAfter = scale(CONSEQUENCE, r?.consequence_after, '–');
  const score = h('div', { class: 'badges' });
  const showScore = () => score.replaceChildren(riskBadge(Number(likelihood.value) * Number(consequence.value)));
  likelihood.addEventListener('change', showScore);
  consequence.addEventListener('change', showScore);
  showScore();
  const save = h('button', { class: 'btn primary', type: 'submit' }, 'Save');
  const form = h('form', {},
    h('datalist', { id: listId }, areas.map((a) => h('option', { value: a }))),
    field('Area or job *', area),
    field('Hazard *', hazard),
    h('div', { class: 'grid two' }, field('Likelihood', likelihood), field('Consequence', consequence)),
    score,
    field('Measures in place', existing),
    field('New measure', measure),
    h('div', { class: 'grid two' }, field('Responsible', responsible), field('Deadline', deadline)),
    h('div', { class: 'grid two' }, field('Likelihood after the measure', likeAfter), field('Consequence after the measure', consAfter)),
    r ? h('p', { class: 'muted small' }, 'Saving counts as reviewing it today.') : null,
    h('div', { class: 'actions' }, save));
  const { close } = openDialog(r ? 'Edit risk' : 'Add risk', form);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    busy(save, async () => {
      const body = {
        area: area.value, hazard: hazard.value, likelihood: Number(likelihood.value), consequence: Number(consequence.value),
        existing_measures: existing.value || null, measure: measure.value || null,
        responsible_id: responsible.value ? Number(responsible.value) : null, deadline_on: deadline.value || null,
        likelihood_after: likeAfter.value ? Number(likeAfter.value) : null,
        consequence_after: consAfter.value ? Number(consAfter.value) : null,
      };
      if (r) await api.put(`/hms/risks/${r.id}`, body); else await api.post('/hms/risks', body);
      close();
      toast('Saved', 'success');
      await done();
    });
  });
}

// ---------------------------------------------------------------- roles

async function drawRoles(slot, data) {
  const roles = await api.get('/hms/roles');
  const again = () => redraw(slot, drawRoles);
  const kinds = Object.keys(ROLE).filter((k) => roles.some((r) => r.kind === k));
  slot.replaceChildren(...[
    h('div', { class: 'toolbar' },
      h('p', { class: 'muted small grow' }, 'A safety representative is elected by the employees for two years and needs at least '
        + '40 hours of training (Working Environment Act §§ 6-1, 6-5).'),
      data.editor ? h('button', { class: 'btn primary', type: 'button', onClick: () => roleDialog(null, data.staff, again) }, '+ Add role') : null),
    kinds.length ? null : h('p', { class: 'empty' }, 'No roles recorded yet.'),
    ...kinds.map((k) => h('section', { class: 'card' },
      h('h2', {}, ROLE[k]),
      h('ul', { class: 'rows' }, roles.filter((r) => r.kind === k).map((r) => h('li', { class: r.current ? '' : 'muted' },
        h('div', { class: 'grow' },
          h('div', { class: 'strong' }, text(r.display_name)),
          r.area ? h('div', { class: 'small' }, text(r.area)) : null,
          h('div', { class: 'muted small' }, [
            r.from_on || r.until_on ? `${r.from_on ? fmtDate(r.from_on, false) : '…'} – ${r.until_on ? fmtDate(r.until_on, false) : '…'}` : null,
            r.training_on ? `Training ${fmtDate(r.training_on, false)}` : null,
          ].filter(Boolean).flatMap((x, i) => [i ? ' · ' : null, h('span', {}, x)])),
          h('div', { class: 'badges' },
            !r.current ? h('span', { class: 'badge' }, r.until_on && r.ends_in_days < 0 ? 'Ended' : 'Not started') : null,
            r.current && r.ends_in_days != null && r.ends_in_days <= 60 ? h('span', { class: 'badge warn' }, `Ends ${fmtDate(r.until_on, false)}`) : null,
            ['verneombud', 'hovedverneombud', 'amu'].includes(r.kind) && !r.training_on && r.current
              ? h('span', { class: 'badge warn' }, 'Training not recorded') : null),
          r.note ? h('div', { class: 'small pre-line' }, text(r.note)) : null),
        data.editor ? h('span', { class: 'row-actions' },
          h('button', { class: 'link', type: 'button', onClick: () => roleDialog(r, data.staff, again) }, 'Edit'),
          h('button', {
            class: 'link', type: 'button',
            onClick: async (e) => {
              if (!confirm('Delete this role? (To keep it in the history, set an end date instead.)')) return;
              await busy(e.currentTarget, async () => { await api.del(`/hms/roles/${r.id}`); await again(); });
            },
          }, 'Delete')) : null))))),
  ].filter(Boolean));
}

function roleDialog(r, staff, done) {
  const kind = select(Object.entries(ROLE), r?.kind || 'verneombud');
  const person = select([...staff.map((s) => [s.id, s.name]), ['', 'Someone else (type the name)']], r ? (r.staff_id ?? '') : (staff[0]?.id ?? ''));
  const name = h('input', { type: 'text', maxlength: 200, value: r?.name || '', placeholder: 'Name, or the company for a health service' });
  const nameField = field('Name', name);
  const showName = () => { nameField.hidden = person.value !== ''; };
  person.addEventListener('change', showName);
  showName();
  const area = h('input', { type: 'text', maxlength: 200, value: r?.area || '', placeholder: 'e.g. the workshop, sales and office' });
  const from = dateInput({ value: r?.from_on || '' });
  const until = dateInput({ value: r?.until_on || '' });
  const training = dateInput({ value: r?.training_on || '' });
  const note = h('textarea', { rows: 2, maxlength: 2000 }, r?.note || '');
  // A safety representative is elected for two years: suggest the end when the start is typed.
  from.addEventListener('change', () => {
    if (!until.value && from.value && ['verneombud', 'hovedverneombud'].includes(kind.value)) {
      const [y, m, d] = from.value.split('-').map(Number);
      until.value = `${y + 2}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    }
  });
  const save = h('button', { class: 'btn primary', type: 'submit' }, 'Save');
  const form = h('form', {},
    field('Role', kind), field('Person', person), nameField,
    field('Area', area, 'The safety area or what the role covers (optional)'),
    h('div', { class: 'grid two' }, field('From', from), field('Until', until)),
    field('Training completed', training),
    field('Note', note),
    h('div', { class: 'actions' }, save));
  const { close } = openDialog(r ? 'Edit role' : 'Add role', form);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    busy(save, async () => {
      const body = {
        kind: kind.value, staff_id: person.value ? Number(person.value) : null, name: person.value ? null : name.value || null,
        area: area.value || null, from_on: from.value || null, until_on: until.value || null,
        training_on: training.value || null, note: note.value || null,
      };
      if (r) await api.put(`/hms/roles/${r.id}`, body); else await api.post('/hms/roles', body);
      close();
      toast('Saved', 'success');
      await done();
    });
  });
}

// ---------------------------------------------------------------- documents

async function drawDocuments(slot, data) {
  const docs = await api.get('/hms/documents');
  const again = () => redraw(slot, drawDocuments);
  const kinds = Object.keys(DOC).filter((k) => docs.some((d) => d.kind === k));
  slot.replaceChildren(...[
    h('div', { class: 'toolbar' },
      h('p', { class: 'muted small grow' }, 'The written HSE documents: goals, whistleblowing routine, routines, and the signed '
        + 'agreement when a company under 5 employees has another arrangement than a safety representative.'),
      data.editor ? h('button', { class: 'btn primary', type: 'button', onClick: () => documentDialog(null, again) }, '+ Add document') : null),
    kinds.length ? null : h('p', { class: 'empty' }, 'No documents yet.'),
    ...kinds.map((k) => h('section', { class: 'card' },
      h('h2', {}, DOC[k]),
      h('ul', { class: 'rows' }, docs.filter((d) => d.kind === k).map((d) => h('li', {},
        h('div', { class: 'grow' },
          h('div', { class: 'strong' }, text(d.title)),
          h('div', { class: 'muted small' }, [
            d.valid_from ? `Valid from ${fmtDate(d.valid_from, false)}` : null,
            `Added ${fmtDate(d.created_at, false)}`,
          ].filter(Boolean).flatMap((x, i) => [i ? ' · ' : null, h('span', {}, x)]), d.created_by_name ? [' · ', text(d.created_by_name)] : null),
          d.has_file ? h('div', {}, h('a', { href: `/api/hms/documents/${d.id}/file`, target: '_blank', rel: 'noopener' },
            '📎 ', text(d.original_name || 'File'))) : null,
          d.body ? h('details', {}, h('summary', {}, 'Show text'), h('div', { class: 'pre-line small' }, text(d.body))) : null),
        data.editor ? h('span', { class: 'row-actions' },
          h('button', { class: 'link', type: 'button', onClick: () => documentDialog(d, again) }, 'Edit'),
          h('button', {
            class: 'link', type: 'button',
            onClick: async (e) => {
              if (!confirm('Remove this document? It is kept in the history.')) return;
              await busy(e.currentTarget, async () => { await api.del(`/hms/documents/${d.id}`); await again(); });
            },
          }, 'Remove')) : null))))),
  ].filter(Boolean));
}

function documentDialog(d, done) {
  const kind = select(Object.entries(DOC), d?.kind || 'routine');
  const title = h('input', { type: 'text', maxlength: 200, required: true, value: d?.title || '' });
  const valid = dateInput({ value: d?.valid_from || '' });
  const body = h('textarea', { rows: 6, maxlength: 20000 }, d?.body || '');
  const file = h('input', { type: 'file', accept: '.pdf,.doc,.docx,.odt,.txt,.xls,.xlsx,.ods,image/*' });
  const save = h('button', { class: 'btn primary', type: 'submit' }, 'Save');
  const form = h('form', {},
    field('Kind', kind), field('Title *', title), field('Valid from', valid), field('Text', body),
    d ? null : field('File', file, 'A file and / or a text. For a signed agreement, upload a photo or scan of it.'),
    h('div', { class: 'actions' }, save));
  const { close } = openDialog(d ? 'Edit document' : 'Add document', form);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!title.value.trim()) { title.focus(); return; }
    busy(save, async () => {
      if (d) {
        await api.patch(`/hms/documents/${d.id}`, { kind: kind.value, title: title.value, body: body.value || null,
          valid_from: valid.value || null });
      } else {
        const fd = new FormData();
        fd.append('kind', kind.value);
        fd.append('title', title.value);
        if (body.value.trim()) fd.append('body', body.value);
        if (valid.value) fd.append('valid_from', valid.value);
        if (file.files[0]) fd.append('file', file.files[0]);
        await api.postForm('/hms/documents', fd);
      }
      close();
      toast('Saved', 'success');
      await done();
    });
  });
}
