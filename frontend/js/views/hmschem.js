// HSE: chemical register / stoffkartotek (0.69.0; server: routers/hms_chemicals.py). The "Chemicals" tab of #/hms and
// the product page #/hms/chemicals/:id: products with their safety data sheets, hazards, where they are kept, the
// suppliers' data sheet pages (sources), a label photo to find a product (barcode / product number), the exposure
// register for carcinogenic / mutagenic / reprotoxic products, substitution, and an optional printout.
import { tr } from '../i18n.js';
import { api, append, busy, dateInput, debounce, fmtDate, h, openDialog, osloTodayIso, showError, toast } from '../ui.js';

const FLAG = {
  no_sds: ['bad', 'No safety data sheet'],
  sds_old: ['warn', 'Data sheet from before 01.01.2023'],
  sds_no_date: ['warn', 'Data sheet without a revision date'],
  sds_not_norwegian: ['warn', 'Data sheet not in Norwegian'],
  exposure_missing: ['bad', 'Exposure register missing'],
  substitution: ['warn', 'Consider a less hazardous product'],
  risk: ['warn', 'Risk assessment missing'],
  sds_newer: ['warn', 'Newer data sheet at the supplier'],
};
const SIGNAL = { danger: 'Danger', warning: 'Warning' };
const text = (t) => h('span', { translate: 'no' }, t);
const field = (label, input, hint = null) => h('div', { class: 'field' }, h('label', {}, label), input,
  hint ? h('div', { class: 'muted small' }, hint) : null);
const ext = (url, label) => h('a', { href: url, target: '_blank', rel: 'noopener noreferrer' }, label);
/** A source's address with {q} filled in (or as it is). */
const sourceHref = (url, q) => (url ? url.split('{q}').join(encodeURIComponent(q || '')) : null);
const refresh = () => window.dispatchEvent(new HashChangeEvent('hashchange'));

export function hazardBadges(c) {
  return [
    c.signal_word ? h('span', { class: `badge ${c.signal_word === 'danger' ? 'bad' : 'warn'}` }, SIGNAL[c.signal_word]) : null,
    c.cmr1 ? h('span', { class: 'badge bad' }, 'Carcinogenic / mutagenic / reprotoxic') : null,
    !c.cmr1 && c.cmr2 ? h('span', { class: 'badge warn' }, 'Suspected carcinogenic / mutagenic / reprotoxic') : null,
    c.flammable ? h('span', { class: 'badge warn' }, 'Flammable') : null,
  ];
}
const flagBadges = (c) => c.flags.map((f) => h('span', { class: `badge ${FLAG[f][0]}` }, FLAG[f][1]));

// ---------------------------------------------------------------- the tab

export async function drawChemicals(slot) {
  const first = await api.get('/hms/chemicals');
  const editor = first.editor;
  const listSlot = h('div');
  const search = h('input', { type: 'search', placeholder: 'Name, product no., barcode, supplier, place…', 'aria-label': 'Search chemicals' });
  const drawList = (data) => listSlot.replaceChildren(data.chemicals.length
    ? h('section', { class: 'card' }, h('ul', { class: 'rows' }, data.chemicals.map(chemRow)))
    : h('p', { class: 'empty' }, search.value ? 'No products found.' : 'No chemicals registered yet.'));
  let seq = 0;
  search.addEventListener('input', debounce(async () => {
    const my = ++seq;
    try {
      const data = await api.get(`/hms/chemicals?q=${encodeURIComponent(search.value.trim())}`);
      if (my === seq) drawList(data);
    } catch (e) { showError(e); }
  }, 300));
  const gone = h('div');
  slot.replaceChildren(...[
    h('div', { class: 'toolbar' }, search,
      h('button', { class: 'btn', type: 'button', onClick: () => scanDialog(editor, first.sources) }, '📷 Scan label'),
      editor ? first.sources.filter((s) => s.portal).map((s) => h('button', {
        class: 'btn', type: 'button', onClick: () => portalDialog(s),
      }, `⬇ Get from ${s.name}`)) : null,
      editor ? h('button', { class: 'btn primary', type: 'button', onClick: () => chemicalDialog(null, first.sources) }, '+ Add chemical') : null),
    listSlot,
    h('section', { class: 'card' },
      h('h2', {}, 'Access for the employees'),
      h('p', { class: 'muted small' }, 'The register may be electronic and / or on paper. Employees must have easy access to it, and '
        + 'the data sheets must be available where the chemicals are used: everyone can open them here, also by scanning a '
        + 'label. The safety representative must have access for their area (Regulations concerning the performance of work '
        + '§§ 2-2, 2-4). A printout is optional, e.g. for a binder in the workshop.'),
      h('div', { class: 'row-actions' },
        h('button', { class: 'btn', type: 'button', onClick: () => printDialog().catch(showError) }, '🖨 Print register'))),
    first.flammable_amount ? h('p', { class: 'notice warn small' }, `Flammable products in the register: ${fmtAmount(first.flammable_amount)} `
      + '(litres / kg as typed). Storing larger amounts must be reported to DSB (the regulations on handling dangerous substances, '
      + 'appendix 2): check the limits.') : null,
    sourcesCard(first.sources, editor, () => drawChemicals(slot)),
    h('details', { class: 'card' },
      h('summary', { onClick: async () => { if (!gone.childNodes.length) gone.replaceChildren(await retiredList()); } },
        'Products no longer in use'),
      gone),
    h('p', { class: 'muted small' }, 'The chemical register (stoffkartotek) holds every hazardous product with the supplier’s '
      + 'safety data sheet in Norwegian. Suppliers must give you updated data sheets for what you buy. Everyone can read it '
      + 'here; HSE editors keep it up to date.'),
  ].filter(Boolean));
  drawList(first);
}

const fmtAmount = (n) => Number(n).toLocaleString('nb-NO', { maximumFractionDigits: 2 });

function chemRow(c) {
  return h('li', {},
    h('a', { class: 'grow', href: `#/hms/chemicals/${c.id}` },
      h('div', { class: 'strong' }, text(c.name)),
      h('div', { class: 'muted small' }, text([c.source_name || c.supplier, c.location, c.product_no].filter(Boolean).join(' · '))),
      h('div', { class: 'badges' }, hazardBadges(c), flagBadges(c))),
    c.has_sds ? ext(`/api/hms/chemicals/${c.id}/sds`, '📄 Data sheet') : null);
}

async function retiredList() {
  const data = await api.get('/hms/chemicals?gone=true');
  return data.chemicals.length ? h('ul', { class: 'rows' }, data.chemicals.map(chemRow)) : h('p', { class: 'empty' }, 'None.');
}

function sourcesCard(sources, editor, again) {
  return h('section', { class: 'card' },
    h('h2', {}, `Sources (${sources.length})`),
    h('p', { class: 'muted small' }, 'Where you buy chemicals and find their safety data sheets. Put {q} in the address where a '
      + 'product number or name should go in the supplier’s search.'),
    sources.length ? h('ul', { class: 'rows' }, sources.map((s) => h('li', {},
      h('div', { class: 'grow' }, h('div', { class: 'strong' }, text(s.name)), s.note ? h('div', { class: 'muted small' }, text(s.note)) : null),
      h('span', { class: 'row-actions' },
        s.url ? ext(sourceHref(s.url, ''), 'Go to the site ↗') : null,
        editor ? h('button', { class: 'link', type: 'button', onClick: () => sourceDialog(s, again) }, 'Edit') : null,
        editor ? h('button', {
          class: 'link', type: 'button',
          onClick: async (e) => {
            if (!confirm(`Remove ${s.name}?`)) return;
            await busy(e.currentTarget, async () => { await api.del(`/hms/chemical-sources/${s.id}`); await again(); });
          },
        }, 'Remove') : null))))
      : h('p', { class: 'empty' }, 'No sources yet.'),
    editor ? h('button', { class: 'btn', type: 'button', onClick: () => sourceDialog(null, again) }, '+ Add source') : null);
}

function sourceDialog(s, done) {
  const name = h('input', { type: 'text', maxlength: 120, required: true, value: s?.name || '' });
  const url = h('input', { type: 'url', maxlength: 500, value: s?.url || '', placeholder: 'https://…', spellcheck: 'false' });
  const note = h('input', { type: 'text', maxlength: 1000, value: s?.note || '', placeholder: 'e.g. log in with the workshop’s account' });
  const save = h('button', { class: 'btn primary', type: 'submit' }, 'Save');
  const form = h('form', {}, field('Name *', name),
    field('Address', url, 'The supplier’s safety data sheet page or search. {q} = the product number or name.'),
    field('Note', note), h('div', { class: 'actions' }, save));
  const { close } = openDialog(s ? 'Edit source' : 'Add source', form);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    busy(save, async () => {
      const body = { name: name.value, url: url.value || null, note: note.value || null };
      if (s) await api.put(`/hms/chemical-sources/${s.id}`, body); else await api.post('/hms/chemical-sources', body);
      close();
      await done();
    });
  });
}

// ---------------------------------------------------------------- a supplier's data sheet search (0.70.0)

/** What a portal source has for an article number: name, company, "valid from", Norwegian or not; editors add it with
 *  its data sheet in one tap (server: routers/hms_portal.py). */
function portalResults(portal, { editor, labelFile = null, barcode = null, onDone = null }) {
  if (portal.error) {
    return h('p', { class: 'notice warn small' }, `${portal.source_name}: `, h('span', {}, 'the data sheet search did not answer. Use the link below.'));
  }
  if (!portal.results.length) return h('p', { class: 'muted small' }, `${portal.source_name}: `, h('span', {}, 'not found there.'));
  return h('section', {}, h('h3', {}, `Found at ${portal.source_name}`),
    h('ul', { class: 'rows' }, portal.results.map((x) => {
      const add = editor ? h('button', { class: 'btn primary', type: 'button' }, 'Add with data sheet') : null;
      add?.addEventListener('click', () => busy(add, async () => {
        const r = await api.post('/hms/chemical-portal/add', {
          source_id: portal.source_id, article: x.article, name: x.name, url: x.url, file: x.file, valid_on: x.valid_on,
          norwegian: x.norwegian, barcode,
        });
        if (labelFile) {
          const fd = new FormData();
          fd.append('file', labelFile);
          await api.postForm(`/hms/chemicals/${r.id}/label`, fd).catch(showError);
        }
        onDone?.();
        toast('Saved', 'success');
        location.hash = `#/hms/chemicals/${r.id}`;
      }));
      return h('li', {},
        h('div', { class: 'grow' },
          h('div', { class: 'strong' }, text(x.name)),
          h('div', { class: 'muted small' }, text([x.article, x.company_name].filter(Boolean).join(' · ')),
            x.valid_on ? [' · ', h('span', {}, `valid from ${fmtDate(x.valid_on, false)}`)] : null,
            x.norwegian ? null : [' · ', h('span', {}, 'not in Norwegian')])),
        h('span', { class: 'row-actions' }, ext(x.url, '📄 Data sheet'), add));
    })));
}

/** "⬇ Get from …": type the article number, pick the product, add it with its data sheet. */
function portalDialog(source) {
  const article = h('input', { type: 'text', maxlength: 60, required: true, spellcheck: 'false', placeholder: 'e.g. 0893 106 3' });
  const out = h('div');
  const find = h('button', { class: 'btn primary', type: 'submit' }, 'Search');
  const form = h('form', {}, field('Article number', article, 'As printed on the label.'), h('div', { class: 'actions' }, find), out);
  const { close } = openDialog(`Get from ${source.name}`, form);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!article.value.trim()) { article.focus(); return; }
    busy(find, async () => {
      const r = await api.post('/hms/chemical-portal/lookup', { source_id: source.id, article: article.value.trim() });
      out.replaceChildren(portalResults(r, { editor: true, onDone: close }));
    });
  });
  article.focus();
}

// ---------------------------------------------------------------- scan a label

// The browser's own barcode reader (Chrome / Edge on Android and PC) knows these; others send camera frames to the
// server now and then (zbar / libdmtx, barcodes only).
const BARCODE_FORMATS = ['ean_13', 'ean_8', 'upc_a', 'upc_e', 'code_128', 'code_39', 'code_93', 'itf', 'codabar',
  'data_matrix', 'qr_code'];

async function barcodeDetector() {
  if (!('BarcodeDetector' in window)) return null;
  try {
    const supported = await window.BarcodeDetector.getSupportedFormats();
    const formats = BARCODE_FORMATS.filter((f) => supported.includes(f));
    return formats.length ? new window.BarcodeDetector({ formats }) : null;
  } catch { return null; }
}

/** 📷 Scan label (0.70.1): a live camera view that reads a barcode by itself; "Read the art. no." reads the text of the
 *  same picture on the server; a photo or a typed art. no. also work. Then the register, else the suppliers' data sheet
 *  search (portal sources). Needs the https address for the camera; otherwise a photo is taken instead. */
function scanDialog(editor, sources) {
  const video = h('video', { class: 'scan-video', playsinline: true, muted: true, autoplay: true });
  const live = h('div', { class: 'scan-live' }, video, h('div', { class: 'scan-frame' }));
  const status = h('p', { class: 'muted small' }, 'Starting the camera…');
  const out = h('div');
  const file = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true });
  const readText = h('button', { class: 'btn primary', type: 'button' }, '📸 Read the art. no.');
  const photoBtn = h('button', { class: 'btn', type: 'button', onClick: () => file.click() }, 'Take a photo instead');
  const typed = h('input', { type: 'text', maxlength: 60, spellcheck: 'false', placeholder: 'or type the art. no.',
    'aria-label': 'Article number' });
  const typedForm = h('form', { class: 'toolbar scan-typed' }, typed, h('button', { class: 'btn', type: 'submit' }, 'Find'));
  const body = h('div', {}, live, status, h('div', { class: 'row-actions' }, file, readText, photoBtn), typedForm, out);
  const { dialog, close } = openDialog('Scan label', body);

  let stream = null;
  let timer = null;
  let running = false;
  let detector = null;
  const stop = () => {
    running = false;
    clearTimeout(timer);
    stream?.getTracks().forEach((t) => t.stop());
    stream = null;
    live.hidden = true;
  };
  dialog.addEventListener('close', stop);

  /** The picture the camera shows now, as a JPEG file (at most maxSide px). */
  const frame = (maxSide) => new Promise((resolve) => {
    const w = video.videoWidth;
    const ht = video.videoHeight;
    if (!w || !ht) { resolve(null); return; }
    const k = Math.min(1, maxSide / Math.max(w, ht));
    const canvas = document.createElement('canvas');
    canvas.width = Math.round(w * k);
    canvas.height = Math.round(ht * k);
    canvas.getContext('2d').drawImage(video, 0, 0, canvas.width, canvas.height);
    canvas.toBlob((b) => resolve(b ? new File([b], 'label.jpg', { type: 'image/jpeg' }) : null), 'image/jpeg', 0.88);
  });

  const show = (r, photo) => {
    stop();
    status.textContent = '';
    render(r, photo);
  };

  const tick = async () => {
    if (!running) return;
    try {
      if (detector) {
        const found = await detector.detect(video);
        const codes = [...new Set(found.map((b) => b.rawValue).filter(Boolean))];
        if (codes.length && running) {
          const photo = await frame(1600);
          status.textContent = `Barcode read: ${codes.join(', ')}`;
          const r = await api.post('/hms/chemicals/find', { codes });
          if (running) show(r, photo);
          return;
        }
        timer = setTimeout(tick, 250);
      } else {
        const photo = await frame(1280);
        if (photo) {
          const fd = new FormData();
          fd.append('file', photo);
          fd.append('mode', 'barcode');
          const r = await api.postForm('/hms/chemicals/identify', fd);
          if (running && r.barcodes.length) { show(r, photo); return; }
        }
        timer = setTimeout(tick, 1200);
      }
    } catch {
      timer = setTimeout(tick, 1500);
    }
  };

  async function start() {
    out.replaceChildren();
    if (!navigator.mediaDevices?.getUserMedia) {
      live.hidden = true;
      status.textContent = 'The live camera only works on Carbonara’s https address. Take a photo instead.';
      return;
    }
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: false, video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
      });
    } catch {
      live.hidden = true;
      status.textContent = 'No access to the camera. Allow the camera for Carbonara, or take a photo instead.';
      return;
    }
    if (!dialog.open) { stream.getTracks().forEach((t) => t.stop()); return; }
    live.hidden = false;
    video.srcObject = stream;
    await video.play().catch(() => {});
    detector = detector || await barcodeDetector();
    status.textContent = 'Hold the barcode or the art. no. inside the frame.';
    running = true;
    tick();
  }

  const readFull = (button, photo) => busy(button, async () => {
    const fd = new FormData();
    fd.append('file', photo);
    show(await api.postForm('/hms/chemicals/identify', fd), photo);
  });
  readText.addEventListener('click', async () => {
    const photo = running ? await frame(2400) : null;
    if (photo) readFull(readText, photo); else file.click();
  });
  file.addEventListener('change', () => { if (file.files[0]) readFull(photoBtn, file.files[0]); });
  typedForm.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!typed.value.trim()) { typed.focus(); return; }
    busy(typedForm.querySelector('button'), async () => show(await api.post('/hms/chemicals/find', { text: typed.value.trim() }), null));
  });

  function render(r, photo) {
    const q = r.guess.product_no || r.guess.barcode || r.guess.name || typed.value.trim() || '';
    out.replaceChildren(...[
      r.matches.length ? h('section', {}, h('h3', {}, 'Found in the register'),
        h('ul', { class: 'rows' }, r.matches.map((m) => h('li', {},
          h('a', { class: 'grow', href: `#/hms/chemicals/${m.id}`, onClick: close },
            h('div', { class: 'strong' }, text(m.name)),
            h('div', { class: 'muted small' }, text([m.source_name, m.location].filter(Boolean).join(' · ')),
              m.retired ? [' · ', h('span', {}, 'no longer in use')] : null)),
          m.has_sds ? ext(`/api/hms/chemicals/${m.id}/sds`, '📄 Data sheet') : null))))
        : h('p', { class: 'notice warn small' }, editor ? 'Not in the register yet.'
          : 'Not in the register yet. Tell an HSE editor, and don’t use it before you have read its data sheet.'),
      r.portal ? portalResults(r.portal, { editor, labelFile: photo, barcode: r.guess.barcode, onDone: close }) : null,
      r.barcodes.length || r.numbers.length ? h('p', { class: 'small' }, h('span', { class: 'muted' }, 'Read: '),
        text([...r.barcodes, ...r.numbers.filter((n) => !r.barcodes.includes(n))].join(' · '))) : null,
      r.lines.length ? h('p', { class: 'muted small' }, text(r.lines.slice(0, 6).join(' · '))) : null,
      !r.matches.length && !r.portal?.results?.length && r.barcodes.length && !r.numbers.length
        ? h('p', { class: 'muted small' }, 'Only a barcode was read. If it isn’t found, use “Read the art. no.” on the printed number.') : null,
      sources.some((s) => s.url) && q ? h('div', {}, h('h3', {}, 'Search the suppliers'),
        h('div', { class: 'chips' }, sources.filter((s) => s.url).map((s) =>
          h('a', { class: 'chip', href: sourceHref(s.url, q), target: '_blank', rel: 'noopener noreferrer' }, text(s.name), ' ↗')))) : null,
      h('div', { class: 'actions' },
        h('button', { class: 'btn', type: 'button', onClick: () => start() }, '↻ Scan again'),
        editor ? h('button', {
          class: 'btn', type: 'button',
          onClick: () => { close(); chemicalDialog(null, sources, { prefill: r.guess, labelFile: photo }); },
        }, '+ Add as a new product') : null),
    ].filter(Boolean));
  }

  start();
}

// ---------------------------------------------------------------- add / edit a product

function chemicalDialog(c, sources, { prefill = {}, labelFile = null } = {}) {
  const v = c || prefill || {};
  const input = (key, attrs = {}) => h('input', { type: 'text', value: v[key] ?? '', ...attrs });
  const name = input('name', { maxlength: 200, required: true });
  const productNo = input('product_no', { maxlength: 60, spellcheck: 'false' });
  const barcode = input('barcode', { maxlength: 60, inputmode: 'numeric', spellcheck: 'false' });
  const source = h('select', {}, h('option', { value: '' }, 'Not a listed source'),
    sources.map((s) => h('option', { value: s.id, selected: s.id === v.source_id }, s.name)));
  const supplier = input('supplier', { maxlength: 200 });
  const manufacturer = input('manufacturer', { maxlength: 200 });
  const ufi = input('ufi', { maxlength: 40, spellcheck: 'false', placeholder: 'XXXX-XXXX-XXXX-XXXX' });
  const usedFor = input('used_for', { maxlength: 500, placeholder: 'e.g. brake cleaning' });
  const location = input('location', { maxlength: 200, placeholder: 'e.g. chemical cabinet, workshop' });
  const quantity = input('quantity', { maxlength: 100, placeholder: 'e.g. 12 × 500 ml' });
  const amount = h('input', { type: 'number', min: 0, step: 'any', inputmode: 'decimal', value: v.amount ?? '' });
  const signal = h('select', {}, h('option', { value: '' }, 'None'),
    Object.entries(SIGNAL).map(([k, l]) => h('option', { value: k, selected: v.signal_word === k }, l)));
  const codes = h('input', { type: 'text', maxlength: 600, value: (v.h_codes || []).join(', '), spellcheck: 'false',
    placeholder: 'e.g. H225, H319, H336' });
  const ppe = h('textarea', { rows: 2, maxlength: 1000, placeholder: 'e.g. nitrile gloves, goggles' }, v.ppe || '');
  const revised = dateInput({ value: v.sds_revised_on || '' });
  const risk = dateInput({ value: v.risk_assessed_on || '' });
  const subst = dateInput({ value: v.substitution_on || '' });
  const substNote = h('textarea', { rows: 2, maxlength: 2000, placeholder: 'What was considered, and why this product is kept' },
    v.substitution_note || '');
  const note = h('textarea', { rows: 2, maxlength: 2000 }, v.note || '');
  const save = h('button', { class: 'btn primary', type: 'submit' }, 'Save');
  const form = h('form', {},
    field('Product name *', name),
    h('div', { class: 'grid two' }, field('Product no.', productNo), field('Barcode (EAN)', barcode)),
    h('div', { class: 'grid two' }, field('Source', source), field('Supplier', supplier, 'If it is not a listed source')),
    h('div', { class: 'grid two' }, field('Manufacturer', manufacturer), field('UFI code', ufi)),
    field('Used for', usedFor),
    h('div', { class: 'grid two' }, field('Where it is kept', location), field('Quantity in stock', quantity)),
    field('Amount stored (litres / kg)', amount, 'Used for the total of flammable products.'),
    h('div', { class: 'grid two' }, field('Signal word', signal), field('Data sheet revised', revised)),
    field('Hazard statements (H codes)', codes, 'Filled in from the data sheet when it is uploaded and the field is empty.'),
    field('Protective equipment', ppe),
    field('Risk assessment done', risk, 'When the work with this product was assessed (Working Environment Act § 4-5).'),
    field('Less hazardous alternative considered', subst, 'Product Control Act § 3a: required for the most hazardous products.'),
    field('About the alternatives', substNote),
    field('Note', note),
    h('div', { class: 'actions' }, save));
  const { close } = openDialog(c ? 'Edit chemical' : 'Add chemical', form, { wide: true });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!name.value.trim()) { name.focus(); return; }
    busy(save, async () => {
      const body = {
        name: name.value, product_no: productNo.value || null, barcode: barcode.value || null,
        source_id: source.value ? Number(source.value) : null, supplier: supplier.value || null,
        manufacturer: manufacturer.value || null, ufi: ufi.value || null, used_for: usedFor.value || null,
        location: location.value || null, quantity: quantity.value || null,
        amount: amount.value === '' ? null : Number(amount.value), signal_word: signal.value || null,
        h_codes: codes.value.split(/[,;\s]+/).filter(Boolean), ppe: ppe.value || null,
        sds_revised_on: revised.value || null, risk_assessed_on: risk.value || null, substitution_on: subst.value || null,
        substitution_note: substNote.value || null, note: note.value || null,
      };
      let id = c?.id;
      if (c) await api.put(`/hms/chemicals/${c.id}`, body); else ({ id } = await api.post('/hms/chemicals', body));
      if (labelFile) {
        const fd = new FormData();
        fd.append('file', labelFile);
        await api.postForm(`/hms/chemicals/${id}/label`, fd).catch(showError);
      }
      close();
      toast('Saved', 'success');
      if (c) refresh(); else location.hash = `#/hms/chemicals/${id}`;
    });
  });
}

// ---------------------------------------------------------------- print

async function printDialog() {
  const data = await api.get('/hms/chemicals');
  const doc = h('div', { class: 'report' },
    h('h1', {}, 'Chemical register'),
    h('p', { class: 'small' }, `Printed ${fmtDate(osloTodayIso(), false)} · ${data.chemicals.length} product(s)`),
    h('table', { class: 'table small' },
      h('thead', {}, h('tr', {}, ['Product', 'Supplier', 'Kept', 'Signal word', 'H codes', 'Data sheet'].map((t) => h('th', {}, t)))),
      h('tbody', {}, data.chemicals.map((c) => h('tr', {},
        h('td', {}, text(c.name), c.product_no ? h('div', { class: 'muted' }, text(c.product_no)) : null),
        h('td', {}, text(c.source_name || c.supplier || '')),
        h('td', {}, text(c.location || '')),
        h('td', {}, c.signal_word ? SIGNAL[c.signal_word] : ''),
        h('td', { class: 'mono' }, (c.h_codes || []).join(' ')),
        h('td', {}, c.has_sds ? (c.sds_revised_on ? fmtDate(c.sds_revised_on, false) : '✓') : '–'))))),
    h('p', { class: 'small' }, 'Keep the printed safety data sheets together with this list where the chemicals are used.'));
  openDialog('Chemical register', append(h('div', {}, doc,
    h('div', { class: 'actions no-print' }, h('button', { class: 'btn primary', type: 'button', onClick: () => window.print() }, '🖨 Print')))),
  { doc: true, wide: true });
}

// ---------------------------------------------------------------- product page

export async function hmsChemicalView(el, [id]) {
  const c = await api.get(`/hms/chemicals/${id}`);
  const q = c.product_no || c.barcode || c.name;
  const retired = !!c.deleted_at;
  const kv = (rows) => h('dl', { class: 'kv' }, rows.filter(([, v]) => v != null && v !== '').map(([k, v]) => [h('dt', {}, k), h('dd', {}, v)]));
  append(el,
    h('div', { class: 'page-head' },
      h('div', {}, h('h1', {}, text(c.name)),
        h('div', { class: 'badges' }, retired ? h('span', { class: 'badge' }, 'No longer in use') : null, hazardBadges(c), flagBadges(c))),
      h('div', { class: 'row-actions' },
        h('a', { class: 'btn', href: '#/hms?tab=chemicals' }, '← Chemical register'),
        c.editor ? h('button', { class: 'btn', type: 'button', onClick: () => chemicalDialog(c, c.sources) }, 'Edit') : null,
        c.editor ? h('button', {
          class: 'btn', type: 'button',
          onClick: async (e) => {
            if (!retired && !confirm('Mark as no longer in use? It leaves the register but is kept in the history.')) return;
            await busy(e.currentTarget, async () => { await api.post(`/hms/chemicals/${c.id}/in-use`, { in_use: retired }); refresh(); });
          },
        }, retired ? 'In use again' : 'No longer in use') : null,
        // Delete for good (0.70.3): only once it is out of use, never with people in the exposure register.
        c.editor && retired && !c.exposures_total ? h('button', {
          class: 'btn', type: 'button',
          onClick: async (e) => {
            if (!confirm('Delete this product for good, with its data sheet and label photo? This can’t be undone.')) return;
            await busy(e.currentTarget, async () => {
              await api.del(`/hms/chemicals/${c.id}`);
              toast('Deleted', 'success');
              location.hash = '#/hms?tab=chemicals';
            });
          },
        }, 'Delete for good') : null)),
    retired && c.exposures_total ? h('p', { class: 'notice small' }, 'Kept: people are registered as exposed to this product, '
      + 'and the exposure register must be kept for 60 years.') : null,
    sdsCard(c, q),
    h('section', { class: 'card' }, h('h2', {}, 'Product'), kv([
      ['Product no.', c.product_no && text(c.product_no)], ['Barcode (EAN)', c.barcode && text(c.barcode)],
      ['Source', (c.source_name || c.supplier) && text(c.source_name || c.supplier)],
      ['Manufacturer', c.manufacturer && text(c.manufacturer)], ['UFI code', c.ufi && text(c.ufi)],
      ['Used for', c.used_for && text(c.used_for)], ['Where it is kept', c.location && text(c.location)],
      ['Quantity in stock', c.quantity && text(c.quantity)], ['Amount stored (litres / kg)', c.amount != null ? fmtAmount(c.amount) : null],
      ['Note', c.note && h('span', { class: 'pre-line', translate: 'no' }, c.note)],
    ])),
    h('section', { class: 'card' }, h('h2', {}, 'Hazards'), kv([
      ['Signal word', c.signal_word ? SIGNAL[c.signal_word] : 'None recorded'],
      ['Hazard statements (H codes)', c.h_codes.length ? h('span', { class: 'mono' }, c.h_codes.join(' ')) : 'None recorded'],
      ['Protective equipment', c.ppe && h('span', { class: 'pre-line', translate: 'no' }, c.ppe)],
      ['Risk assessment done', c.risk_assessed_on ? fmtDate(c.risk_assessed_on, false) : 'Not recorded'],
      ['Less hazardous alternative considered', c.substitution_on ? fmtDate(c.substitution_on, false) : 'Not recorded'],
      ['About the alternatives', c.substitution_note && h('span', { class: 'pre-line', translate: 'no' }, c.substitution_note)],
    ]), h('p', { class: 'muted small' }, 'Read the whole safety data sheet before using the product. Section 8 lists the protective '
      + 'equipment, section 4 first aid. Poison information: 22 59 13 00.')),
    labelCard(c),
    c.cmr1 || c.exposures_total ? exposureCard(c) : null);
}

function sdsCard(c, q) {
  const upload = h('input', { type: 'file', accept: '.pdf,application/pdf,image/*', hidden: true });
  const uploadBtn = h('button', { class: 'btn', type: 'button', onClick: () => upload.click() }, '⬆ Upload data sheet');
  const linkBtn = h('button', { class: 'btn', type: 'button' }, '🔗 From a link');
  const told = (r) => {
    const found = [r.read?.revised_on && 'revision date', r.read?.h_codes?.length && 'H codes', r.read?.signal_word && 'signal word',
      r.read?.ufi && 'UFI'].filter(Boolean);
    toast(found.length ? `Data sheet saved. Read from it: ${found.map(tr).join(', ')}` : 'Data sheet saved', 'success');
    refresh();
  };
  upload.addEventListener('change', () => {
    if (!upload.files[0]) return;
    busy(uploadBtn, async () => {
      const fd = new FormData();
      fd.append('file', upload.files[0]);
      told(await api.postForm(`/hms/chemicals/${c.id}/sds`, fd));
    });
  });
  linkBtn.addEventListener('click', () => {
    const url = prompt('The address of the data sheet (PDF)', '');
    if (url && url.trim()) busy(linkBtn, async () => told(await api.post(`/hms/chemicals/${c.id}/sds-link`, { url: url.trim() })));
  });
  const sources = c.sources.filter((s) => s.url);
  return h('section', { class: 'card' },
    h('h2', {}, 'Safety data sheet'),
    c.has_sds ? h('div', {},
      h('p', {}, ext(`/api/hms/chemicals/${c.id}/sds`, ['📄 ', text(c.sds_name || 'Data sheet')])),
      h('p', { class: 'muted small' }, c.sds_revised_on ? `Revised ${fmtDate(c.sds_revised_on, false)}` : 'Revision date not known',
        c.sds_norwegian === false ? [' · ', h('span', {}, 'not in Norwegian')] : null,
        c.sds_added_at ? [' · ', h('span', {}, `added ${fmtDate(c.sds_added_at, false)}`)] : null))
      : h('p', { class: 'notice warn small' }, 'No safety data sheet yet. Get it from the supplier: they must provide it in Norwegian.'),
    c.editor ? h('div', { class: 'row-actions' }, upload, uploadBtn, linkBtn) : null,
    c.source_portal ? portalBox(c) : null,
    sources.length ? h('div', {}, h('h3', {}, 'Find the data sheet'),
      h('div', { class: 'chips' }, sources.map((s) =>
        h('a', { class: 'chip', href: sourceHref(s.url, q), target: '_blank', rel: 'noopener noreferrer' }, text(s.name), ' ↗')))) : null,
    h('p', { class: 'muted small' }, 'Data sheets revised before 01.01.2023 are in the old format: ask the supplier for a new one.'));
}

/** A product from a supplier's data sheet search: check for a newer data sheet and take it (0.70.0). */
function portalBox(c) {
  const name = c.source_name || 'the supplier';
  const take = c.editor ? h('button', { class: 'btn primary', type: 'button' },
    c.has_sds ? 'Use the newer data sheet' : `Get the data sheet from ${name}`) : null;
  take?.addEventListener('click', () => busy(take, async () => {
    await api.post(`/hms/chemicals/${c.id}/portal-update`);
    toast('Data sheet saved', 'success');
    refresh();
  }));
  const checkBtn = c.editor ? h('button', { class: 'btn', type: 'button' }, '↻ Check for a newer data sheet') : null;
  checkBtn?.addEventListener('click', () => busy(checkBtn, async () => {
    const r = await api.post(`/hms/chemicals/${c.id}/portal-check`);
    toast(r.newer ? 'A newer data sheet was found' : r.found ? 'The data sheet is up to date' : 'Not found at the supplier',
      r.newer ? 'info' : 'success');
    refresh();
  }));
  const newer = c.newer_url || c.newer_valid_on;
  return h('div', { class: 'portal-box' },
    newer ? h('p', { class: 'notice warn small' }, `${name} has a newer data sheet`,
      c.newer_valid_on ? [' ', h('span', {}, `(valid from ${fmtDate(c.newer_valid_on, false)})`)] : null, '.') : null,
    h('div', { class: 'row-actions' }, newer || !c.has_sds ? take : null, checkBtn),
    h('p', { class: 'muted small' }, c.portal_checked_at ? `Checked at ${name} ${fmtDate(c.portal_checked_at)}` : `Checked at ${name} every month`,
      c.portal_valid_on ? [' · ', h('span', {}, `in use: valid from ${fmtDate(c.portal_valid_on, false)}`)] : null));
}

function labelCard(c) {
  if (!c.has_label && !c.editor) return null;
  const file = h('input', { type: 'file', accept: 'image/*', capture: 'environment', hidden: true });
  const btn = h('button', { class: 'btn', type: 'button', onClick: () => file.click() }, c.has_label ? '📷 New photo' : '📷 Photo of the label');
  file.addEventListener('change', () => {
    if (!file.files[0]) return;
    busy(btn, async () => {
      const fd = new FormData();
      fd.append('file', file.files[0]);
      await api.postForm(`/hms/chemicals/${c.id}/label`, fd);
      refresh();
    });
  });
  const src = `/api/hms/chemicals/${c.id}/label`;
  return h('section', { class: 'card' }, h('h2', {}, 'Label'),
    c.has_label ? h('a', { href: src, target: '_blank', rel: 'noopener' }, h('img', { class: 'hms-photo', src, alt: 'Label' })) : null,
    c.editor ? h('div', { class: 'row-actions' }, file, btn) : null);
}

function exposureCard(c) {
  if (!c.exposures) {
    return h('section', { class: 'card' }, h('h2', {}, 'Exposure register'),
      h('p', { class: 'muted small' }, 'The HSE editors keep a register of who works with this product.'));
  }
  return h('section', { class: 'card' },
    h('h2', {}, 'Exposure register'),
    h('p', { class: 'muted small' }, 'Everyone who works with a carcinogenic, mutagenic or reprotoxic product must be registered, '
      + 'with the work and the period. The register is kept for at least 60 years after the exposure ended (Regulations '
      + 'concerning the performance of work § 31-1).'),
    c.exposures.length ? h('ul', { class: 'rows' }, c.exposures.map((x) => h('li', {},
      h('div', { class: 'grow' },
        h('div', { class: 'strong' }, text(x.display_name)),
        h('div', { class: 'muted small' }, [
          x.from_on || x.until_on ? `${x.from_on ? fmtDate(x.from_on, false) : '…'} – ${x.until_on ? fmtDate(x.until_on, false) : '…'}` : null,
        ].filter(Boolean), x.task ? [' · ', text(x.task)] : null, x.frequency ? [' · ', text(x.frequency)] : null),
        x.measures ? h('div', { class: 'small' }, h('span', { class: 'muted' }, 'Measures: '), text(x.measures)) : null),
      h('button', { class: 'link', type: 'button', onClick: () => exposureDialog(c, x) }, 'Edit'))))
      : h('p', { class: 'empty' }, 'Nobody registered yet.'),
    h('button', { class: 'btn', type: 'button', onClick: () => exposureDialog(c, null) }, '+ Add person'));
}

async function exposureDialog(c, x) {
  const { staff } = await api.get('/hms');
  const person = h('select', {}, staff.map((s) => h('option', { value: s.id, selected: x ? s.id === x.staff_id : false }, s.name)),
    h('option', { value: '', selected: x ? !x.staff_id : false }, 'Someone else (type the name)'));
  const name = h('input', { type: 'text', maxlength: 200, value: x?.name || '' });
  const nameField = field('Name', name);
  const showName = () => { nameField.hidden = person.value !== ''; };
  person.addEventListener('change', showName);
  showName();
  const from = dateInput({ value: x?.from_on || osloTodayIso() });
  const until = dateInput({ value: x?.until_on || '' });
  const task = h('input', { type: 'text', maxlength: 500, value: x?.task || '', placeholder: 'e.g. spray painting, brake cleaning' });
  const frequency = h('input', { type: 'text', maxlength: 200, value: x?.frequency || '', placeholder: 'e.g. about 2 hours a week' });
  const measures = h('textarea', { rows: 2, maxlength: 1000, placeholder: 'e.g. extraction, respirator A2' }, x?.measures || '');
  const save = h('button', { class: 'btn primary', type: 'submit' }, 'Save');
  const del = x ? h('button', { class: 'btn', type: 'button' }, 'Delete (mistake)') : null;
  const form = h('form', {}, field('Person', person), nameField,
    h('div', { class: 'grid two' }, field('From', from), field('Until', until, 'Empty = still working with it')),
    field('Work', task), field('How often and how long', frequency), field('Measures', measures),
    h('div', { class: 'actions' }, del, save));
  const { close } = openDialog(x ? 'Edit exposure' : 'Add to the exposure register', form);
  del?.addEventListener('click', () => {
    if (!confirm('Delete this row? Only for a row made by mistake: the register must be kept.')) return;
    busy(del, async () => { await api.del(`/hms/exposures/${x.id}`); close(); refresh(); });
  });
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    busy(save, async () => {
      const body = { staff_id: person.value ? Number(person.value) : null, name: person.value ? null : name.value || null,
        from_on: from.value || null, until_on: until.value || null, task: task.value || null,
        frequency: frequency.value || null, measures: measures.value || null };
      if (x) await api.put(`/hms/exposures/${x.id}`, body); else await api.post(`/hms/chemicals/${c.id}/exposures`, body);
      close();
      refresh();
    });
  });
}
