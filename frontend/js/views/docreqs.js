// System page → Documentation for warranty and recalls (0.78.0; server: routers/doc_requirements.py). One set per
// brand: the job types it applies to and what the factory wants documented (photos of the broken / old / new part,
// after repair, diagnostic reports …), each brand switched on by itself. Brand names and requirement texts are data.
// 0.79.0: a brand can import its diagnostic reports from a folder (app/diagimport.py): the folder, and per document
// requirement the words that recognise its reports and whether it is the one from before or after the work.
import { api, busy, fmtDate, h, openDialog, showError, toast } from '../ui.js';
import { lang } from '../i18n.js';

const jtName = (j) => (lang === 'no' && j.name_no ? j.name_no : j.name);
const IMPORT_ERROR = {
  folder_not_found: 'The folder was not found on the server',
  no_access: 'Carbonara may not read the folder',
};

function importLine(s) {
  if (!s.import_on) return null;
  const parts = [h('span', {}, 'Import from folder')];
  if (s.import_error) parts.push(' · ', h('span', { class: 'bad-text' }, IMPORT_ERROR[s.import_error] || s.import_error));
  else if (s.import_checked_at) parts.push(' · ', h('span', {}, `checked ${fmtDate(s.import_checked_at)}`));
  else parts.push(' · ', h('span', {}, 'not checked yet'));
  parts.push(' · ', h('span', {}, `${s.imported} filed`));
  if (Number(s.waiting)) parts.push(' · ', h('a', { href: '#/diag-reports' }, `${s.waiting} waiting`));
  return h('span', { class: 'muted small block' }, ...parts);
}

// A starting point a system admin edits to the brand's own rules (generic, no brand in it).
const EXAMPLES = [
  { label: 'Photo of the fault / broken part', label_no: 'Bilde av feilen / den ødelagte delen', kind: 'photo', required: true },
  { label: 'Photo of the old part', label_no: 'Bilde av gammel del', kind: 'photo', required: true },
  { label: 'Photo of the new part', label_no: 'Bilde av ny del', kind: 'photo', required: true },
  { label: 'Photo after repair', label_no: 'Bilde etter reparasjon', kind: 'photo', required: true },
  { label: 'Photo of the odometer', label_no: 'Bilde av kilometerstand', kind: 'photo', required: false },
  { label: 'Diagnostic report', label_no: 'Diagnoserapport', kind: 'document', required: true, extensions: ['pdf'] },
  { label: 'Diagnostic session log', label_no: 'Diagnoselogg', kind: 'document', required: false, extensions: ['xml', 'zip', 'log'] },
];

export async function docRequirementsCard(rerender) {
  const data = await api.get('/system/doc-requirements');
  const add = h('button', { class: 'btn', type: 'button', onClick: () => setDialog(null, data, rerender) }, '+ Add brand');
  return h('section', { class: 'card' },
    h('h2', {}, 'Documentation for warranty and recalls'),
    h('p', { class: 'muted small' },
      'What each brand’s factory wants documented on warranty and recall work orders: photos (broken part, old part, new '
      + 'part, after repair …) and documents (diagnostic reports, logs …). Each brand is switched on by itself; its work '
      + 'orders then show a “Required documentation” list, and marking the work done with something missing asks first.'),
    data.sets.length ? h('ul', { class: 'rows' }, data.sets.map((s) => h('li', {},
      h('span', {},
        h('strong', { translate: 'no' }, s.make), ' ',
        h('span', { class: `badge ${s.active ? 'good' : ''}` }, s.active ? 'On' : 'Off'),
        h('span', { class: 'muted small block' },
          h('span', {}, `${s.items.length} requirements`), ' · ',
          h('span', { translate: 'no' }, data.job_types.filter((j) => s.job_type_ids.includes(j.id)).map(jtName).join(', ') || '–')),
        importLine(s)),
      h('button', { class: 'btn small', type: 'button', onClick: () => setDialog(s, data, rerender) }, 'Edit'))))
      : h('p', { class: 'empty' }, 'No brands set up yet.'),
    h('div', { class: 'actions left' }, add));
}

function setDialog(set, data, rerender) {
  const make = h('input', { type: 'text', maxlength: 60, value: set?.make || '', placeholder: 'The car make, as on the cars' });
  const active = h('input', { type: 'checkbox', checked: !!set?.active });
  const note = h('textarea', { rows: 2, maxlength: 500 });
  note.value = set?.note || '';
  // New brands start with the job types marked "Customer must sign" (Warranty, Recall / campaign).
  const chosen = new Set(set ? set.job_type_ids : data.job_types.filter((j) => j.warranty && j.active).map((j) => j.id));
  const jobTypes = h('div', { class: 'check-grid' }, data.job_types.filter((j) => j.active || chosen.has(j.id)).map((j) => {
    const box = h('input', { type: 'checkbox', checked: chosen.has(j.id) });
    box.addEventListener('change', () => { if (box.checked) chosen.add(j.id); else chosen.delete(j.id); });
    return h('label', { class: 'check' }, box,
      h('span', { class: 'pl-swatch', style: `background:${j.color}` }), h('span', { translate: 'no' }, jtName(j)));
  }));

  const items = (set?.items || []).map((i) => ({ ...i, extensions: [...(i.extensions || [])] }));
  const list = h('div', { class: 'doc-req-edit' });
  const draw = () => {
    list.replaceChildren(...(items.length ? items.map((it, n) => {
      const label = h('input', { type: 'text', maxlength: 100, value: it.label || '', placeholder: 'Name (English)' });
      const labelNo = h('input', { type: 'text', maxlength: 100, value: it.label_no || '', placeholder: 'Name (Norwegian)' });
      const kind = h('select', {}, h('option', { value: 'photo' }, 'Photo'), h('option', { value: 'document' }, 'Document'));
      kind.value = it.kind;
      const required = h('input', { type: 'checkbox', checked: it.required !== false });
      const exts = h('input', { type: 'text', maxlength: 100, value: (it.extensions || []).join(', '), placeholder: 'File types, e.g. pdf, xml (empty = any)', spellcheck: 'false' });
      const hint = h('input', { type: 'text', maxlength: 300, value: it.hint || '', placeholder: 'Hint for the mechanic (optional)' });
      // 0.79.0: how a report in the brand's folder is recognised as this one, and before / after the work.
      const match = h('input', { type: 'text', maxlength: 200, value: it.auto_match || '', placeholder: 'Recognise reports by words in the file or its name, e.g. VDSIII, VDS (optional)', spellcheck: 'false' });
      const stage = h('select', {}, h('option', { value: '' }, 'Before or after: any'),
        h('option', { value: 'before' }, 'Before the work'), h('option', { value: 'after' }, 'After the work'));
      stage.value = it.stage || '';
      match.addEventListener('input', () => { it.auto_match = match.value; });
      stage.addEventListener('change', () => { it.stage = stage.value || null; });
      const extField = h('div', { class: 'field doc-req-docfields' }, exts, h('div', { class: 'doc-req-match' }, match, stage));
      extField.hidden = it.kind !== 'document';
      label.addEventListener('input', () => { it.label = label.value; });
      labelNo.addEventListener('input', () => { it.label_no = labelNo.value; });
      kind.addEventListener('change', () => { it.kind = kind.value; extField.hidden = it.kind !== 'document'; });
      required.addEventListener('change', () => { it.required = required.checked; });
      exts.addEventListener('input', () => { it.extensions = exts.value.split(/[\s,;]+/).filter(Boolean); });
      hint.addEventListener('input', () => { it.hint = hint.value; });
      const move = (d) => { const t = items[n + d]; if (!t) return; items[n + d] = it; items[n] = t; draw(); };
      return h('div', { class: 'doc-req-row' },
        h('div', { class: 'doc-req-row-head' },
          h('strong', {}, `${n + 1}.`), kind,
          h('label', { class: 'check' }, required, h('span', {}, 'Required')),
          h('span', { class: 'spacer' }),
          h('button', { class: 'icon-btn', type: 'button', title: 'Move up', onClick: () => move(-1) }, '↑'),
          h('button', { class: 'icon-btn', type: 'button', title: 'Move down', onClick: () => move(1) }, '↓'),
          h('button', { class: 'icon-btn', type: 'button', title: 'Remove', onClick: () => { items.splice(n, 1); draw(); } }, '✕')),
        h('div', { class: 'grid two' }, label, labelNo),
        extField, hint);
    }) : [h('p', { class: 'empty' }, 'No requirements yet.')]));
  };
  draw();
  const addItem = (kind) => { items.push({ label: '', label_no: '', kind, required: true, extensions: [] }); draw(); };
  // A report read out before and after the work: two document requirements recognised by the same words.
  const addPair = () => {
    const name = (prompt('Name of the report, e.g. VDS') || '').trim();
    if (!name) return;
    const words = (prompt('Words that recognise this report in the file or its name, e.g. VDSIII, VDS', name) || '').trim();
    for (const [stage, en, no] of [['before', 'before', 'før'], ['after', 'after', 'etter']]) {
      items.push({ label: `${name} ${en}`, label_no: `${name} ${no}`, kind: 'document', required: true, extensions: ['pdf'], auto_match: words, stage });
    }
    draw();
  };
  const importOn = h('input', { type: 'checkbox', checked: !!set?.import_on });
  const folder = h('input', { type: 'text', maxlength: 200, value: set?.import_folder || '', placeholder: 'Sub-folder (empty = the diagnostics folder itself)', spellcheck: 'false' });
  const examples = h('button', {
    class: 'link', type: 'button',
    onClick: () => { items.push(...EXAMPLES.map((e) => ({ ...e, extensions: [...(e.extensions || [])] }))); draw(); },
  }, 'Add the usual examples');

  const save = h('button', { class: 'btn primary', type: 'submit' }, 'Save');
  const del = set ? h('button', { class: 'link danger', type: 'button' }, 'Delete brand') : null;
  del?.addEventListener('click', () => busy(del, async () => {
    if (!confirm('Delete this brand’s documentation requirements?')) return;
    await api.del(`/system/doc-requirements/${set.id}`);
    close();
    toast('Deleted', 'success');
    await rerender();
  }));
  const form = h('form', {
    onSubmit: (e) => {
      e.preventDefault();
      busy(save, async () => {
        const body = {
          make: make.value, active: active.checked, note: note.value || null, job_type_ids: [...chosen],
          items: items.map((it) => ({
            id: it.id ?? null, label: (it.label || '').trim(), label_no: (it.label_no || '').trim() || null, kind: it.kind,
            required: it.required !== false, extensions: it.extensions || [], hint: (it.hint || '').trim() || null,
            auto_match: it.kind === 'document' ? ((it.auto_match || '').trim() || null) : null,
            stage: it.kind === 'document' ? (it.stage || null) : null,
          })),
          import_on: importOn.checked, import_folder: folder.value.trim() || null,
        };
        if (set) await api.put(`/system/doc-requirements/${set.id}`, body);
        else await api.post('/system/doc-requirements', body);
        close();
        toast('Saved', 'success');
        await rerender();
      });
    },
  },
  h('div', { class: 'field' }, h('label', {}, 'Brand (make)'), make),
  h('label', { class: 'check' }, active, h('span', {}, 'Switched on: work orders for this brand ask for the documentation')),
  h('div', { class: 'field' }, h('label', {}, 'For work orders with the job type'), jobTypes),
  h('div', { class: 'field' }, h('label', {}, 'Note shown on the work order (optional)'), note),
  h('h3', {}, 'Requirements'),
  list,
  h('div', { class: 'actions left' },
    h('button', { class: 'btn small', type: 'button', onClick: () => addItem('photo') }, '+ Photo'),
    h('button', { class: 'btn small', type: 'button', onClick: () => addItem('document') }, '+ Document'),
    h('button', { class: 'btn small', type: 'button', onClick: addPair }, '+ Report before and after'),
    examples),
  h('h3', {}, 'Diagnostic reports from a folder'),
  h('p', { class: 'muted small' },
    'Carbonara checks the folder about once a minute. A new PDF is recognised by the words set on a document requirement '
    + '(in its text or its name), matched to the car’s open work order by the VIN in it, and filed under that requirement. '
    + '“før” / “etter” (before / after) in the file name decides which one; otherwise the first report of a kind is “before” '
    + 'and the next “after”. With no or several matching work orders it waits under Work orders → Diagnostic reports. '
    + 'Only files saved after the import is switched on are taken; the folder itself is never changed.'),
  h('label', { class: 'check' }, importOn, h('span', {}, 'Import reports from the folder')),
  h('div', { class: 'field' }, h('label', {}, h('span', {}, 'Folder on the server:'), ' ', h('span', { class: 'mono', translate: 'no' }, `${data.diag_root}/`)), folder),
  h('div', { class: 'actions spread' }, del || h('span'),
    h('span', {}, h('button', { class: 'btn', type: 'button', onClick: () => close() }, 'Cancel'), ' ', save)));
  const { close } = openDialog(set ? `Documentation: ${set.make}` : 'Add brand', form, { wide: true });
}
