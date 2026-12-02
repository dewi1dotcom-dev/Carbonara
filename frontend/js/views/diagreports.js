// Diagnostic reports waiting for a work order (0.79.0; server: routers/diag_reports.py, app/diagimport.py). A report
// from a brand's folder waits here when it had no VIN, or its VIN matched no or several open work orders: pick the work
// order (and before / after) or discard it. Below: the latest reports filed on work orders by themselves.
import { api, busy, debounce, fmtDate, h, showError, toast } from '../ui.js';
import { lang } from '../i18n.js';
import { carTitle } from './customers.js';
import { woBadge } from './workorders.js';

const STAGE = { before: 'Before the work', after: 'After the work' };
const READ_BY = { name: 'from the file name', text: 'from the text in the file', ocr: 'read from the picture (OCR)' };
const reportName = (r) => (lang === 'no' && r.report_label_no ? r.report_label_no : r.report_label) || r.report;

export async function diagReportsView(el, _params = [], host = el) {
  const data = await api.get('/diag-reports');
  const redraw = async () => {
    const fresh = h('div');
    await diagReportsView(fresh, [], host);
    host.replaceChildren(...fresh.childNodes);
  };
  el.replaceChildren(
    h('div', { class: 'page-head' }, h('h1', {}, 'Diagnostic reports'),
      h('a', { class: 'btn', href: '#/work-orders' }, 'Work orders')),
    h('p', { class: 'muted' },
      'Reports from the diagnostic programs’ folder that could not be filed by themselves: no VIN found, or no or several '
      + 'open work orders for the car. Choose the work order, or discard the report.'),
    data.waiting.length ? h('div', {}, data.waiting.map((r) => waitingCard(r, redraw)))
      : h('section', { class: 'card' }, h('p', { class: 'empty' }, 'No reports are waiting.')),
    h('section', { class: 'card' },
      h('h2', {}, 'Filed recently'),
      data.recent.length ? h('ul', { class: 'rows' }, data.recent.map((r) => h('li', {},
        h('span', {},
          h('strong', { translate: 'no' }, reportName(r)), ' ',
          r.stage ? h('span', { class: 'badge' }, STAGE[r.stage]) : null, ' ',
          h('span', { class: 'mono', translate: 'no' }, r.vin || ''),
          h('span', { class: 'muted small block', translate: 'no' }, [r.file_name, r.printed_at ? fmtDate(r.printed_at) : null].filter(Boolean).join(' · '))),
        r.work_order_id ? h('a', { href: `#/work-orders/${r.work_order_id}` }, `#${r.work_order_number ?? ''}`) : null)))
        : h('p', { class: 'empty' }, 'Nothing filed yet.')));
}

function waitingCard(r, redraw) {
  let chosen = null;
  const stage = h('select', {},
    h('option', { value: '' }, r.stage ? `${STAGE[r.stage]} (from the file name)` : 'Before / after: by order on the work order'),
    h('option', { value: 'before' }, STAGE.before), h('option', { value: 'after' }, STAGE.after));
  const save = h('button', { class: 'btn primary', type: 'button', disabled: true }, 'File on the work order');
  const option = (o) => {
    const radio = h('input', { type: 'radio', name: `wo-${r.id}` });
    radio.addEventListener('change', () => { chosen = o; save.disabled = false; save.textContent = `File on work order #${o.number}`; });
    return h('label', { class: 'pick-row' }, radio, h('span', {},
      h('strong', {}, `#${o.number}`), ' ', woBadge(o.status), ' ',
      h('span', { translate: 'no' }, [o.title, o.registration_number, carTitle(o)].filter(Boolean).join(' · ')),
      h('br'),
      h('span', { class: 'muted small', translate: 'no' }, [o.customer_name, o.assigned_name, o.planned_at ? fmtDate(o.planned_at) : null].filter(Boolean).join(' · '))));
  };
  const found = h('div', { class: 'pick-list' });
  const search = h('input', { type: 'search', placeholder: 'Search: work order no., reg. no., VIN, customer' });
  search.addEventListener('input', debounce(async () => {
    const q = search.value.trim();
    if (!q) { found.replaceChildren(); return; }
    try {
      const { orders } = await api.get(`/work-orders?show=active&q=${encodeURIComponent(q)}`);
      const known = new Set((r.candidates || []).map((c) => c.id));
      const list = orders.filter((o) => !known.has(o.id)).slice(0, 20);
      found.replaceChildren(...(list.length ? list.map(option) : [h('p', { class: 'empty' }, 'No open work orders found')]));
    } catch (e) { showError(e); }
  }, 300));
  save.addEventListener('click', () => busy(save, async () => {
    await api.post(`/diag-reports/${r.id}/attach`, { work_order_id: chosen.id, stage: stage.value || null });
    toast('Report filed', 'success');
    await redraw();
  }));
  const discard = h('button', { class: 'link danger', type: 'button' }, 'Discard');
  discard.addEventListener('click', () => busy(discard, async () => {
    if (!confirm('Discard this report? The file in the folder is not touched.')) return;
    await api.post(`/diag-reports/${r.id}/discard`);
    await redraw();
  }));
  const why = !r.vin ? 'No VIN was found in the report.'
    : !r.candidates.length ? 'No open work order for this VIN. It is filed by itself once the car gets one.'
      : 'Several open work orders for this VIN.';
  return h('section', { class: 'card' },
    h('h2', {}, h('span', { translate: 'no' }, reportName(r)), ' · ', h('span', { translate: 'no' }, r.make)),
    h('p', {},
      h('a', { href: `/api/diag-reports/${r.id}/file`, target: '_blank', rel: 'noopener', translate: 'no' }, `📄 ${r.file_name}`),
      h('span', { class: 'muted small block' },
        r.vin ? h('span', { class: 'mono', translate: 'no' }, r.vin) : h('span', {}, 'No VIN'), ' · ',
        h('span', {}, r.printed_at ? `Printed ${fmtDate(r.printed_at)}` : ''), ' · ',
        h('span', {}, READ_BY[r.read_by] || ''))),
    h('div', { class: 'notice warn' }, why),
    (r.candidates || []).length ? h('div', { class: 'pick-list' }, r.candidates.map(option)) : null,
    h('div', { class: 'field' }, h('label', {}, 'Another work order'), search),
    found,
    h('div', { class: 'field' }, h('label', {}, 'Before or after'), stage),
    h('div', { class: 'actions spread' }, discard, save));
}
