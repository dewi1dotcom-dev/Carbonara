// Photos and documents on a work order (0.77.0; server: routers/work_order_files.py). Pictures show as thumbnails
// (tap to enlarge), other files as a list that opens / downloads them. Anyone with work order access adds them; the
// person who added a file or an admin can delete it.
// 0.78.0: when the brand's documentation requirements apply (System page; routers/doc_requirements.py), the
// "Required documentation" card lists what the factory wants (photo / document, required / optional) with its files and
// an add button per item; a file can also be assigned to an item from its dialog.
import { api, busy, fmtDate, h, openDialog, showError, toast } from '../ui.js';
import { lang } from '../i18n.js';

const fileUrl = (f, variant = 'original') => `/api/work-order-files/${f.id}/file${variant === 'original' ? '' : `?variant=${variant}`}`;
const fmtSize = (n) => (n >= 1048576 ? `${(n / 1048576).toFixed(1).replace('.', ',')} MB` : `${Math.max(1, Math.round((n || 0) / 1024))} kB`);
const DOC_ACCEPT = '.pdf,.doc,.docx,.xls,.xlsx,.odt,.ods,.txt,.csv,.xml,.log,.json,.zip,image/*';
const ICON = { pdf: '📄', doc: '📝', docx: '📝', odt: '📝', txt: '📝', xls: '📊', xlsx: '📊', ods: '📊', csv: '📊', zip: '🗜' };

const byLine = (f) => [fmtDate(f.created_at), f.created_by_name].filter(Boolean).join(' · ');
const itemLabel = (it) => (lang === 'no' && it.label_no ? it.label_no : it.label);
const fileReqLabel = (f) => (lang === 'no' && f.requirement_label_no ? f.requirement_label_no : f.requirement_label);

async function remove(f, rerender) {
  if (!confirm('Delete this file? It can’t be undone.')) return false;
  await api.del(`/work-order-files/${f.id}`);
  toast('File deleted', 'success');
  await rerender();
  return true;
}

/** A hidden file input + its button; the chosen files are sent one by one (with the requirement, if any). */
function uploader(o, rerender, { label, accept, requirementId = null, note = null }) {
  const input = h('input', { type: 'file', accept, multiple: true, hidden: true });
  const button = h('button', { class: 'btn small', type: 'button', onClick: () => input.click() }, label);
  input.addEventListener('change', () => busy(button, async () => {
    let done = 0;
    try {
      for (const file of [...input.files]) {
        const fd = new FormData();
        fd.append('file', file);
        if (note?.value.trim()) fd.append('note', note.value.trim());
        if (requirementId) fd.append('requirement_id', String(requirementId));
        await api.postForm(`/work-orders/${o.id}/files`, fd);
        done += 1;
      }
    } finally {
      input.value = '';
      if (done) {
        if (note) note.value = '';
        toast(done === 1 ? 'File added' : `${done} files added`, 'success');
        await rerender();
      }
    }
  }).catch(showError));
  return [button, input];
}

function photoDialog(o, f, rerender) {
  const req = o.doc_requirements;
  // Use the photo as the documentation for one of the brand's photo requirements (or none).
  let assign = null;
  if (req) {
    const select = h('select', {},
      h('option', { value: '' }, 'Not for a requirement'),
      req.items.filter((it) => it.kind === 'photo').map((it) => h('option', { value: String(it.id), translate: 'no' }, itemLabel(it))));
    select.value = f.requirement_id ? String(f.requirement_id) : '';
    select.addEventListener('change', async () => {
      try {
        await api.patch(`/work-order-files/${f.id}`, { requirement_id: select.value ? Number(select.value) : null });
        toast('Saved', 'success');
        close();
        await rerender();
      } catch (e) { showError(e); }
    });
    assign = h('div', { class: 'field' }, h('label', {}, 'Documentation for'), select);
  }
  const del = f.can_delete ? h('button', {
    class: 'btn danger', type: 'button',
    onClick: async () => { try { if (await remove(f, rerender)) close(); } catch (e) { showError(e); } },
  }, 'Delete') : null;
  const { close } = openDialog('Photo', h('div', { class: 'photo-view' },
    h('img', { src: fileUrl(f, 'display'), alt: '' }),
    f.requirement_label ? h('p', {}, h('span', { class: 'badge' }, fileReqLabel(f))) : null,
    f.note ? h('p', { translate: 'no' }, f.note) : null,
    h('p', { class: 'muted small', translate: 'no' }, byLine(f)),
    assign,
    h('div', { class: 'actions spread' },
      h('a', { href: fileUrl(f), target: '_blank', rel: 'noopener', class: 'muted' }, 'Open original'), del)),
  { wide: true });
}

function thumbs(o, photos, rerender) {
  return h('div', { class: 'car-photos' }, photos.map((f) => h('button', {
    class: 'thumb', type: 'button', title: f.note || 'Open photo', onClick: () => photoDialog(o, f, rerender),
  }, h('img', { src: fileUrl(f, 'thumb'), alt: '', loading: 'lazy' }))));
}

function docList(docs, rerender, withReq = true) {
  return h('ul', { class: 'rows' }, docs.map((f) => h('li', {},
    h('span', {},
      h('a', { href: fileUrl(f), target: '_blank', rel: 'noopener', translate: 'no' },
        `${ICON[f.original_ext] || '📎'} ${f.original_name || f.original_ext}`),
      h('span', { class: 'muted small' }, ` · ${fmtSize(f.size_bytes)}`),
      withReq && f.requirement_label ? h('span', {}, ' ', h('span', { class: 'badge' }, fileReqLabel(f))) : null,
      f.note ? h('span', { class: 'block', translate: 'no' }, f.note) : null,
      h('span', { class: 'muted small block', translate: 'no' }, byLine(f))),
    f.can_delete ? h('button', {
      class: 'icon-btn', type: 'button', title: 'Delete file', 'aria-label': 'Delete file',
      onClick: () => remove(f, rerender).catch(showError),
    }, '✕') : null)));
}

/** The brand's required documentation for this work order (null when no active brand set applies). */
export function docRequirementsCard(o, rerender) {
  const req = o.doc_requirements;
  if (!req) return null;
  const byId = new Map((o.files || []).map((f) => [f.id, f]));
  const missing = req.missing.length;
  return h('section', { class: `card doc-reqs ${missing ? 'missing' : ''}` },
    h('h2', {}, h('span', {}, 'Required documentation'), ' · ', h('span', { translate: 'no' }, req.make)),
    missing ? h('div', { class: 'notice warn' }, `${missing} required items are missing`)
      : h('div', { class: 'notice good' }, 'All required documentation is in place'),
    req.note ? h('p', { class: 'muted small', translate: 'no' }, req.note) : null,
    h('ul', { class: 'doc-req-list' }, req.items.map((it) => {
      const files = it.file_ids.map((id) => byId.get(id)).filter(Boolean);
      const photos = files.filter((f) => f.is_image);
      const docs = files.filter((f) => !f.is_image);
      const [btn, input] = uploader(o, rerender, it.kind === 'photo'
        ? { label: '📷 Add photo', accept: 'image/*', requirementId: it.id }
        : { label: '📎 Add file', accept: it.extensions.length ? it.extensions.map((e) => `.${e}`).join(',') : DOC_ACCEPT, requirementId: it.id });
      const state = files.length ? ['good', '✓'] : it.required ? ['bad', '✗'] : ['', '–'];
      return h('li', { class: files.length ? 'done' : '' },
        h('div', { class: 'doc-req-head' },
          h('span', { class: `doc-req-state ${state[0]}` }, state[1]),
          h('span', { class: 'doc-req-name' },
            h('strong', { translate: 'no' }, itemLabel(it)), ' ',
            h('span', { class: 'badge' }, it.kind === 'photo' ? 'Photo' : 'Document'), ' ',
            it.required ? null : h('span', { class: 'muted small' }, 'Optional'),
            it.hint ? h('span', { class: 'muted small block', translate: 'no' }, it.hint) : null,
            it.extensions.length ? h('span', { class: 'muted small block' }, h('span', {}, 'File types:'), ` ${it.extensions.join(', ')}`) : null),
          h('span', { class: 'no-print' }, btn, input)),
        photos.length ? thumbs(o, photos, rerender) : null,
        docs.length ? docList(docs, rerender, false) : null);
    })));
}

export function filesCard(o, rerender) {
  // Files that document one of the requirements shown above are listed there, not here.
  const shown = new Set((o.doc_requirements?.items || []).flatMap((it) => it.file_ids));
  const files = (o.files || []).filter((f) => !shown.has(f.id));
  const photos = files.filter((f) => f.is_image);
  const docs = files.filter((f) => !f.is_image);
  const note = h('input', { type: 'text', maxlength: 300, placeholder: 'Note for the next files (optional)', autocomplete: 'off' });
  const [addPhotos, photoInput] = uploader(o, rerender, { label: '📷 Add photos', accept: 'image/*', note });
  const [addDocs, docInput] = uploader(o, rerender, { label: '📎 Add documents', accept: DOC_ACCEPT, note });

  return h('section', { class: 'card wo-files' },
    h('h2', {}, 'Photos and documents', files.length ? h('span', { class: 'count' }, ` (${files.length})`) : null),
    photos.length ? thumbs(o, photos, rerender) : null,
    docs.length ? docList(docs, rerender) : null,
    !files.length ? h('p', { class: 'empty' }, 'No photos or documents yet.') : null,
    h('div', { class: 'wo-files-add no-print' }, note,
      h('div', { class: 'actions left' }, addPhotos, addDocs, photoInput, docInput)),
    h('p', { class: 'muted small no-print' }, 'Photos, PDF, Word, Excel, text files or diagnostic exports (csv, xml, log, json, zip).'));
}
