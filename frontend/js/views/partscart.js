// Parts from a web shop's cart (0.76.0): Carbonara Sidekick sends the cart; when the car (by the reg. no. / VIN the
// shop shows) has exactly one open work order the parts go straight onto it. Otherwise Sidekick opens this page to
// pick the work order and the lines. Server: routers/parts_cart.py.
import { api, busy, debounce, fmtDate, h, showError, toast } from '../ui.js';
import { carTitle } from './customers.js';
import { fmtMoney, fmtQty } from './parts.js';
import { woBadge } from './workorders.js';

const key = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');

export async function partsCartView(el, [id]) {
  const imp = await api.get(`/parts-cart/${id}`);
  const head = [
    h('h1', {}, 'Parts from the web shop'),
    h('p', { class: 'muted' },
      imp.shop ? h('span', { translate: 'no' }, imp.shop) : null, imp.shop ? ' · ' : null,
      h('span', {}, `Sent ${fmtDate(imp.created_at)}`)),
  ];
  if (imp.applied_at) {
    el.replaceChildren(...head, h('div', { class: 'notice good' },
      h('span', {}, `These parts were added to work order #${imp.applied_to?.number ?? ''}.`), ' ',
      imp.applied_to ? h('a', { href: `#/work-orders/${imp.applied_to.id}` }, 'Open work order') : null));
    return;
  }

  // The lines: all ticked, except deposits (pant), which are only charged when the old part isn't returned.
  const ticks = imp.lines.map((l) => h('input', { type: 'checkbox', checked: !l.deposit }));
  const marks = imp.lines.map(() => h('span'));
  const rows = imp.lines.map((l, i) => h('tr', {},
    h('td', {}, ticks[i]),
    h('td', { class: 'mono', translate: 'no' }, l.part_number || '–'),
    h('td', { translate: 'no' }, l.name, ' ', marks[i]),
    h('td', { class: 'num' }, fmtQty(l.quantity)),
    h('td', { class: 'num' }, fmtMoney(l.unit_price))));
  const linesCard = h('section', { class: 'card' },
    h('h2', {}, 'Parts'),
    h('div', { class: 'table-wrap' }, h('table', { class: 'price-table parts-table' },
      h('thead', {}, h('tr', {}, h('th', {}), h('th', {}, 'Part number'), h('th', {}, 'Name'),
        h('th', { class: 'num' }, 'Quantity'), h('th', { class: 'num' }, 'Price ex VAT'))),
      h('tbody', {}, rows))),
    h('p', { class: 'muted small' },
      'They are added as ordered from the supplier. A part number already on the work order is not added again.'));

  // The work order: the car's open ones first, any other open one by search.
  let chosen = null;
  let onOrder = new Set();
  const save = h('button', { class: 'btn primary', type: 'button', disabled: true }, 'Add the parts');
  const refresh = () => {
    let n = 0;
    imp.lines.forEach((l, i) => {
      const there = chosen && l.part_number && !l.deposit && onOrder.has(key(l.part_number));
      marks[i].replaceChildren(...(there ? [h('span', { class: 'badge' }, 'Already on this work order')] : []));
      if (ticks[i].checked && !there) n += 1;
    });
    save.disabled = !chosen || !n;
    save.textContent = chosen ? `Add ${n} parts to work order #${chosen.number}` : 'Choose the work order';
  };
  ticks.forEach((t) => t.addEventListener('change', refresh));

  const choose = async (o, radio) => {
    chosen = o;
    radio.checked = true;
    onOrder = new Set((o.on_order ?? await api.get(`/parts-cart/${id}/on-order/${o.id}`).catch(() => [])).map(key));
    refresh();
  };
  const option = (o) => {
    const radio = h('input', { type: 'radio', name: 'wo' });
    radio.addEventListener('change', () => choose(o, radio).catch(showError));
    return h('label', { class: 'pick-row' }, radio,
      h('span', {},
        h('strong', {}, `#${o.number}`), ' ', woBadge(o.status), ' ',
        h('span', { translate: 'no' }, [o.title, o.registration_number, carTitle(o)].filter(Boolean).join(' · ')),
        h('br'),
        h('span', { class: 'muted small', translate: 'no' },
          [o.customer_name, o.assigned_name, o.planned_at ? fmtDate(o.planned_at) : null].filter(Boolean).join(' · '))));
  };

  const car = [imp.registration_number, imp.vin].filter(Boolean).join(' · ');
  const matchList = h('div', { class: 'pick-list' }, imp.matches.map(option));
  const found = h('div', { class: 'pick-list' });
  const search = h('input', { type: 'search', placeholder: 'Search: work order no., reg. no., customer' });
  search.addEventListener('input', debounce(async () => {
    const q = search.value.trim();
    if (!q) { found.replaceChildren(); return; }
    try {
      const { orders } = await api.get(`/work-orders?show=active&q=${encodeURIComponent(q)}`);
      const known = new Set(imp.matches.map((m) => m.id));
      const list = orders.filter((o) => !known.has(o.id)).slice(0, 20);
      found.replaceChildren(...(list.length ? list.map(option) : [h('p', { class: 'empty' }, 'No open work orders found')]));
    } catch (e) { showError(e); }
  }, 300));

  const woCard = h('section', { class: 'card' },
    h('h2', {}, 'Work order'),
    !car ? h('div', { class: 'notice warn' }, 'The shop page showed no registration number or VIN. Choose the work order.')
      : !imp.matches.length ? h('div', { class: 'notice warn' },
        h('span', {}, `No open work order for ${car}.`), ' ', h('span', {}, 'Choose another one, or make the work order first and send the parts again.'))
        : h('p', {}, h('span', {}, `Open work orders for ${car}:`)),
    matchList,
    h('div', { class: 'field' }, h('label', {}, 'Another work order'), search),
    found,
    h('div', { class: 'actions' }, save));

  save.addEventListener('click', () => busy(save, async () => {
    const lines = ticks.map((t, i) => (t.checked ? i : null)).filter((i) => i !== null);
    const r = await api.post(`/parts-cart/${id}/apply`, { work_order_id: chosen.id, lines });
    toast(r.skipped ? `${r.added} parts added, ${r.skipped} already there` : `${r.added} parts added`, 'success');
    location.hash = `#/work-orders/${r.work_order.id}`;
  }));

  el.replaceChildren(...head, linesCard, woCard);
  refresh();
}
