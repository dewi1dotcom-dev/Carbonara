// Parts orders (0.48.0): parts collected for a customer's car. Open → ordered from the supplier → arrived → handed out
// (the stock goes down then), or cancelled; with history. Server: routers/parts_orders.py.
// 0.60.0: each line has a supply state (In stock / To order / Ordered / Arrived) and the order's status follows the lines;
// the list shows counter sales (no work order) by default, and a counter sale is invoiced from its page.
import {
  api, append, busy, canOpen, dateInput, debounce, descriptionGuide, fmtDate, h, listParams, listState, nameInput, openDialog, pager, showError,
  sortTable, toast, upperInput,
} from '../ui.js';
import {
  ORDER_STATUS, canEditOrders, carTitle, historyList, newOrderDialog, orderBadge, pickCustomer,
} from './customers.js';
import { field, fmtMoney, fmtQty, numInput, parseNum, qtyText } from './parts.js';

const ACTIVE = ['open', 'ordered', 'arrived'];

// ---------------------------------------------------------------- #/parts-orders

export async function partsOrdersView(el) {
  const saved = new URLSearchParams(location.hash.split('?')[1] || '');
  // 0.64.1: the Parts menu opens this page, showing all parts orders (counter sales and work orders') by default.
  const state = { show: saved.get('show') || 'active', scope: saved.get('scope') || 'all', q: saved.get('q') || '' };
  const list = listState(saved, 'parts-orders');   // page, lines per page, sort (0.80.13)
  const query = () => new URLSearchParams([...Object.entries(state)
    .filter(([k, v]) => v && !(k === 'show' && v === 'active') && !(k === 'scope' && v === 'all')), ...listParams(list)]).toString();
  const scopeSel = h('select', { 'aria-label': 'Which orders' },
    [['counter', 'Counter sales'], ['workshop', 'For work orders'], ['all', 'All parts orders']]
      .map(([v, t]) => h('option', { value: v, selected: v === state.scope }, t)));
  const showSel = h('select', { 'aria-label': 'Show' },
    [['active', 'Not handed out yet'], ['done', 'Handed out'], ['cancelled', 'Cancelled'], ['all', 'All orders']]
      .map(([v, t]) => h('option', { value: v, selected: v === state.show }, t)));
  const search = h('input', { type: 'search', value: state.q, placeholder: 'Order no., part no., customer, reg. no., work order…', 'aria-label': 'Search orders' });
  const listSlot = h('div');
  let seq = 0;
  const load = async () => {
    const my = ++seq;
    const q = query();
    if (location.hash.startsWith('#/parts-orders')) history.replaceState(null, '', `#/parts-orders${q ? `?${q}` : ''}`);
    const data = await api.get(`/parts-orders?show=${state.show}&scope=${state.scope}&q=${encodeURIComponent(state.q)}`
      + `&page=${list.page}&size=${list.size}` + (list.sort ? `&sort=${list.sort}&dir=${list.dir}` : ''));
    if (my !== seq) return;
    if (data.total && data.page > data.pages) { list.page = data.pages; return load(); }   // past the last page (an old link)
    listSlot.replaceChildren(ordersTable(data, {
      onSort: (sort, dir) => { Object.assign(list, { sort, dir, page: 1 }); reload(); },
      onPage: ({ page, size }) => { Object.assign(list, { page, size }); reload(); },
    }));
  };
  const reload = () => load().catch(showError);
  showSel.addEventListener('change', () => { state.show = showSel.value; list.page = 1; reload(); });
  scopeSel.addEventListener('change', () => { state.scope = scopeSel.value; list.page = 1; reload(); });
  search.addEventListener('input', debounce(() => { state.q = search.value.trim(); list.page = 1; reload(); }, 300));
  const guide = partsOrderGuide();
  append(el,
    // Like Work orders (0.88.1, the user's request): no heading or explanation line, the buttons on one line,
    // "ⓘ Description" explains the badges in a panel under the head.
    h('div', { class: 'page-head' },
      h('div', {}),
      h('div', { class: 'row-actions' },
        guide.button,
        canOpen('#/parts') ? h('a', { class: 'btn', href: '#/parts' }, '🔧 Parts store') : null,
        canEditOrders() ? h('button', { class: 'btn primary', type: 'button', onClick: () => newOrderDialog() }, '+ New parts order') : null)),
    guide.panel,
    h('div', { class: 'toolbar' }, search, scopeSel, showSel),
    listSlot);
  await load();
}

/** "ⓘ Description" on Parts orders (0.88.1, the user's request; like Work orders): every badge the list and an order's
 *  lines can show, and what it means. */
export function partsOrderGuide() {
  const b = (cls, text) => h('span', { class: `badge ${cls}`.trim() }, text);
  const supply = (k) => b(SUPPLY_CLASS[k] || '', SUPPLY[k]);
  return descriptionGuide([
    ['Status', [
      [orderBadge('open'), 'Something on it still has to be ordered from the supplier (or it has no lines yet).'],
      [orderBadge('ordered'), 'Everything that wasn’t on the shelf has been ordered from the supplier.'],
      [orderBadge('arrived'), 'All the parts are here (on the shelf or arrived), ready to hand out.'],
      [orderBadge('done'), 'The parts are handed out and taken out of the stock.'],
      [b('good', 'Invoiced'), 'A counter sale with its invoice made. The order is locked; a credit note puts the parts back in stock and opens it again.'],
      [orderBadge('cancelled'), 'Cancelled. Nothing more happens with it.'],
      [b('bad', 'Order parts (2)'), 'That many lines are still "To order": nobody has ordered them from the supplier yet.'],
    ]],
    ['Each line on an order', [
      [supply('stock'), 'On the shelf. Kept for this order (reserved), so it isn’t sold to someone else.'],
      [supply('order'), 'Not enough on the shelf: it must be ordered from the supplier. Parts typed in by hand start here.'],
      [supply('ordered'), 'Ordered from the supplier, with the expected date if one was given.'],
      [supply('arrived'), 'Came in from the supplier: added to the stock and kept for this order.'],
    ]],
    ['Columns', [
      [h('span', {}, '#60011'), 'Work order: the work order the parts belong to; – for a counter sale.'],
      [h('span', {}, 'Ola Nordmann'), 'Customer: the order’s customer, or the work order’s customer when the parts belong to one.'],
      [h('span', {}, '3'), 'Lines: how many parts lines the order has.'],
      [h('span', {}, '1 250,00'), 'Total inc VAT: what the order comes to with VAT, discounts taken off.'],
      [h('span', {}, '04.12.2026'), 'Created: the day the order was made, with its reference under it.'],
    ]],
  ], 'The status follows the lines by itself. Parts for a job are added, received and handed out on its work order.');
}

/** 0.64.1: a red "Order parts" when lines are still "To order" (nobody has ordered them from the supplier yet). */
function toOrderBadge(o) {
  const n = Number(o.to_order);
  if (!n || !ACTIVE.includes(o.status)) return null;
  return h('span', { class: 'block' }, h('span', { class: 'badge bad' }, n > 1 ? `Order parts (${n})` : 'Order parts'));
}

function ordersTable(data, { onSort, onPage } = {}) {
  const c = data.counts || {};
  const waiting = ACTIVE.filter((s) => c[s]);
  const summary = h('p', { class: 'muted small' }, waiting.length
    ? waiting.map((s, i) => [i ? ' · ' : '', h('span', {}, ORDER_STATUS[s]), `: ${c[s]}`]) : 'No orders waiting.');
  if (!data.orders.length) return h('div', {}, summary, h('p', { class: 'empty' }, 'No parts orders.'), pager(data, 'parts-orders', onPage));
  const row = (o) => {
    const tr = h('tr', { class: 'click-row', tabindex: '0' },
      h('td', {}, h('a', { href: `#/parts-orders/${o.id}` }, `#${o.order_no}`),
        // 0.88.3: when searching, the lines whose part number or name matched
        (o.matching_lines || []).map((l) => h('span', { class: 'muted small block', translate: 'no' },
          [l.part_number, l.name].filter(Boolean).join(' · '), ` × ${fmtQty(l.quantity)}`))),
      // 0.88.2 (the user's request): the work order in its own column; the customer column shows the work order's
      // customer when the parts order has none of its own.
      h('td', {}, o.work_order_id ? (canOpen(`#/work-orders/${o.work_order_id}`)
        ? h('a', { href: `#/work-orders/${o.work_order_id}` }, `#${o.work_order_number}`) : `#${o.work_order_number}`)
        : h('span', { class: 'muted' }, '–')),
      h('td', {}, (o.customer_name || o.work_order_customer_name)
        ? h('span', { translate: 'no' }, o.customer_name || o.work_order_customer_name)
        : h('span', { class: 'muted' }, o.work_order_id ? '–' : 'Deleted customer'),
        (o.customer_no || o.work_order_customer_no)
          ? h('span', { class: 'muted small block' }, String(o.customer_no || o.work_order_customer_no)) : null),
      h('td', {}, o.registration_number ? h('span', { class: 'mono' }, o.registration_number) : '–',
        o.make ? h('span', { class: 'muted small block', translate: 'no' }, carTitle(o)) : null),
      h('td', {}, o.invoice_id ? h('span', { class: 'badge good' }, 'Invoiced') : orderBadge(o.status), toOrderBadge(o)),
      h('td', { class: 'num' }, String(o.lines)),
      h('td', { class: 'num' }, fmtMoney(o.total_inc)),
      h('td', {}, fmtDate(o.created_at, false), o.reference ? h('span', { class: 'muted small block', translate: 'no' }, o.reference) : null));
    const go = () => { location.hash = `#/parts-orders/${o.id}`; };
    tr.addEventListener('click', (e) => { if (!e.target.closest('a')) go(); });
    tr.addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
    return tr;
  };
  const table = h('table', { class: 'price-table parts-table' },
    h('thead', {}, h('tr', {}, h('th', {}, 'Order'), h('th', {}, 'Work order'), h('th', {}, 'Customer'), h('th', {}, 'Car'), h('th', {}, 'Status'),
      h('th', { class: 'num' }, 'Lines'), h('th', { class: 'num' }, 'Total inc VAT'), h('th', {}, 'Created'))),
    h('tbody'));
  // Newest on top; the headings sort (0.80.13).
  const STATUS_SORT = ['open', 'ordered', 'arrived', 'done', 'cancelled'];
  sortTable(table, data.orders, row, [
    { name: 'order', v: (o) => o.order_no, first: 'desc' },
    { name: 'work_order', v: (o) => (o.work_order_number ? Number(o.work_order_number) : null), first: 'desc' },
    { name: 'customer', v: (o) => o.customer_name || o.work_order_customer_name },
    { name: 'car', v: (o) => o.registration_number },
    { name: 'status', v: (o) => (o.invoice_id ? 9 : STATUS_SORT.indexOf(o.status)) },
    { name: 'lines', v: (o) => Number(o.lines), first: 'desc' },
    { name: 'total', v: (o) => Number(o.total_inc), first: 'desc' },
    { name: 'created', v: (o) => o.created_at, first: 'desc' },
  ], { store: 'parts-orders', server: onSort ? { sort: data.sort, dir: data.dir, onSort } : null });
  return h('div', {}, summary, h('div', { class: 'table-wrap' }, table), pager(data, 'parts-orders', onPage));
}

// ---------------------------------------------------------------- #/parts-orders/:id

export async function partsOrderView(el, [id], host = el) {
  const o = await api.get(`/parts-orders/${id}`);
  const rerender = async () => {
    try {
      const fresh = h('div');
      await partsOrderView(fresh, [id], host);
      host.replaceChildren(...fresh.childNodes);
    } catch (e) { showError(e); }
  };
  const edit = canEditOrders();
  const editable = edit && ACTIVE.includes(o.status) && !o.invoice_id;
  const status = (to, label, cls = 'btn', ask = null) => {
    const b = h('button', { class: cls, type: 'button' }, label);
    b.addEventListener('click', () => busy(b, async () => {
      if (ask && !confirm(ask)) return;
      await api.post(`/parts-orders/${o.id}/status`, { status: to });
      toast('Saved', 'success');
      await rerender();
    }));
    return b;
  };
  // 0.60.0: the open statuses follow the lines (In stock / To order / Ordered / Arrived), so only hand out, undo and
  // cancel are left here. A work order's parts are handed out when the work order is invoiced.
  const cancel = status('cancelled', 'Cancel order', 'link danger', 'Cancel this order? The reserved parts are released.');
  const actions = !edit || o.invoice_id ? [] : o.work_order_id
    ? (ACTIVE.includes(o.status) ? [cancel] : [])
    : {
      open: [cancel],
      ordered: [cancel],
      arrived: [status('done', '✓ Hand out without invoice', 'btn', 'Hand out the parts without an invoice? They are taken out of the stock.'), cancel],
      done: [status('arrived', 'Undo hand-out', 'link danger', 'Undo the hand-out? The parts are put back into the stock.')],
      cancelled: [],
    }[o.status];

  const custLink = o.customer_id
    ? h('span', {}, canOpen(`#/customers/${o.customer_id}`) ? h('a', { href: `#/customers/${o.customer_id}`, translate: 'no' }, o.customer_name)
      : h('span', { translate: 'no' }, o.customer_name), ' ', h('span', { class: 'muted' }, `(${o.customer_no})`),
    o.customer_phone ? h('span', { class: 'muted small block', translate: 'no' }, o.customer_phone) : null)
    : h('span', { class: 'muted' }, o.work_order_id ? 'No customer' : 'Deleted customer');
  const carLink = o.car_id
    ? h('span', {}, h('a', { href: `#/customer-cars/${o.car_id}`, translate: 'no' }, carTitle(o)),
      ' ', h('span', { class: 'mono' }, o.registration_number || ''), o.vin ? h('span', { class: 'muted small block mono' }, o.vin) : null)
    // 0.80.5: a work order's car in stock (Vehicles) has no customer register page to link to: shown as text.
    : o.registration_number || o.vin || o.make
      ? h('span', {}, h('span', { translate: 'no' }, carTitle(o)), ' ', h('span', { class: 'mono' }, o.registration_number || ''),
        o.vin ? h('span', { class: 'muted small block mono' }, o.vin) : null)
      : h('span', { class: 'muted' }, 'No car');
  const row = (label, value) => (value ? [h('dt', {}, label), h('dd', {}, value)] : null);

  append(el,
    h('p', { class: 'small no-print' }, h('a', { href: '#/parts-orders' }, '← Parts orders')),
    h('div', { class: 'page-head' },
      h('div', {}, h('h1', {}, `Parts order #${o.order_no}`),
        o.invoice_id ? h('span', { class: 'badge good' }, 'Invoiced') : orderBadge(o.status), toOrderBadge(o)),
      h('div', { class: 'row-actions no-print' },
        h('button', { class: 'btn', type: 'button', onClick: () => window.print() }, '🖨 Print'),
        editable ? h('button', { class: 'btn', type: 'button', onClick: () => orderEditDialog(o, rerender) }, 'Edit') : null)),
    o.work_order_id ? h('div', { class: 'notice no-print' },
      h('span', {}, 'These parts belong to a work order. Add, change and receive them on the work order; they leave the stock when it is invoiced.'),
      ' ', canOpen(`#/work-orders/${o.work_order_id}`) ? h('a', { href: `#/work-orders/${o.work_order_id}` }, `Work order #${o.work_order_number}`) : null) : null,
    actions.length ? h('div', { class: 'actions left no-print' }, actions) : null,
    h('section', { class: 'card' },
      h('dl', { class: 'kv' },
        row('Customer', custLink),
        row('Work order', o.work_order_id && (canOpen(`#/work-orders/${o.work_order_id}`)
          ? h('a', { href: `#/work-orders/${o.work_order_id}` }, `#${o.work_order_number}`) : `#${o.work_order_number}`)),
        row('Car', carLink),
        row('Reference', o.reference && h('span', { translate: 'no' }, o.reference)),
        row('Note', o.note && h('span', { class: 'pre-line', translate: 'no' }, o.note)),
        row('Created', `${fmtDate(o.created_at)}${o.created_by_name ? ` · ${o.created_by_name}` : ''}`),
        row('Handed out', o.done_at && `${fmtDate(o.done_at)}${o.done_by_name ? ` · ${o.done_by_name}` : ''}`))),
    h('section', { class: 'card' },
      h('h2', {}, 'Parts on the order'),
      linesTable(o, editable, rerender),
      editable ? addLine(o, rerender) : null),
    o.work_order_id ? null : invoiceCard(o, edit, rerender),
    h('section', { class: 'card no-print' }, h('h2', {}, 'History'), historyList(o.events, { orderLinks: false })));
}

function linesTable(o, editable, rerender) {
  if (!o.lines.length) return h('p', { class: 'empty' }, 'No parts on the order yet.');
  const rows = o.lines.map((l) => {
    const stock = l.part_id
      ? h('span', { class: 'muted small block' },
        l.part_deleted ? h('span', {}, 'Deleted from the parts store') : [h('span', {}, 'In stock:'), ' ', qtyText(l.stock, l.unit),
          l.location ? [' · ', h('span', { translate: 'no' }, l.location)] : null])
      : h('span', { class: 'muted small block' }, 'Not in the parts store');
    return h('tr', {},
      h('td', {}, h('span', { class: 'mono', translate: 'no' }, l.part_number || '–')),
      h('td', {}, h('span', { translate: 'no' }, l.name), o.status === 'done' ? null : stock),
      h('td', {}, o.status === 'done' ? h('span', { class: 'muted small' }, 'Handed out') : supplyCell(o.id, l, editable, rerender)),
      h('td', { class: 'num' }, qtyText(l.quantity, l.unit)),
      h('td', { class: 'num' }, fmtMoney(l.unit_price)),
      h('td', { class: 'num' }, discountText(l)),
      h('td', { class: 'num' }, fmtMoney(l.total_ex)),
      editable ? h('td', { class: 'no-print nowrap' },
        h('button', { class: 'link small', type: 'button', onClick: () => lineDialog(o, l, rerender) }, 'change'), ' ',
        h('button', {
          class: 'link danger small', type: 'button',
          onClick: async () => {
            if (!confirm('Remove this line?')) return;
            try { await api.del(`/parts-orders/${o.id}/lines/${l.id}`); await rerender(); } catch (e) { showError(e); }
          },
        }, 'remove')) : null);
  });
  return h('div', {},
    editable ? allArrivedButton(o.id, o.lines, rerender) : null,
    h('div', { class: 'table-wrap' }, h('table', { class: 'price-table parts-table' },
      h('thead', {}, h('tr', {}, h('th', {}, 'Part number'), h('th', {}, 'Name'), h('th', {}, 'Supply'), h('th', { class: 'num' }, 'Quantity'),
        h('th', { class: 'num' }, 'Price ex VAT'), h('th', { class: 'num' }, 'Discount'), h('th', { class: 'num' }, 'Total ex VAT'),
        editable ? h('th', { class: 'no-print' }) : null)),
      h('tbody', {}, rows))),
    customerDiscountNote(o.customer_discount),
    h('dl', { class: 'kv order-totals' },
      Number(o.billing?.total_discount_ex) > 0 ? [h('dt', {}, 'Total discount ex VAT'), h('dd', {}, `−${fmtMoney(o.billing.total_discount_ex)}`)] : null,
      h('dt', {}, 'Total ex VAT'), h('dd', {}, fmtMoney(o.total_ex)),
      h('dt', {}, 'VAT'), h('dd', {}, fmtMoney(o.vat)),
      h('dt', {}, 'Total inc VAT'), h('dd', {}, h('strong', {}, fmtMoney(o.total_inc)))));
}

// ---------------------------------------------------------------- invoice preview (0.65.2)

/** "👁 Preview" (opens the draft PDF to print) and "⬇ Download preview": the invoice as it would be issued now, marked
 *  as a draft. `url` = the preview endpoint; `noteInput` (optional) = the note typed in the dialog. */
export function previewButtons(url, noteInput = null) {
  const href = (download) => {
    const p = new URLSearchParams();
    const note = noteInput?.value.trim();
    if (note) p.set('note', note);
    if (download) p.set('download', '1');
    return `/api${url}${p.toString() ? `?${p}` : ''}`;
  };
  const view = h('a', { class: 'btn', href: href(false), target: '_blank', rel: 'noopener' }, '👁 Preview');
  const dl = h('a', { class: 'btn', href: href(true), download: '' }, '⬇ Download preview');
  // The note may change after the buttons are drawn: build the address when tapped.
  view.addEventListener('click', () => { view.href = href(false); });
  dl.addEventListener('click', () => { dl.href = href(true); });
  return h('span', { class: 'preview-buttons' }, view, dl);
}

// ---------------------------------------------------------------- discounts (0.63.0)

/** "12,5 %" (Norwegian number format). */
export const pctText = (n) => `${Number(n).toLocaleString('nb-NO', { maximumFractionDigits: 2 })} %`;

/** A part line's discount: its own, or the customer's (marked), or "–". */
export function discountText(l) {
  const d = l.discount ?? l.discount_used;
  if (d == null || Number(d) === 0) return '–';
  return l.discount != null ? pctText(d)
    : h('span', { title: 'The customer\'s discount' }, pctText(d), h('span', { class: 'muted small block' }, 'customer'));
}

/** "Customer discount: parts 10 % · labour 5 %" under a lines table, when the customer has one. */
export function customerDiscountNote(cd, { labour = false } = {}) {
  if (!cd) return null;
  const parts = Number(cd.parts) > 0 ? [h('span', {}, 'parts'), ` ${pctText(cd.parts)}`] : null;
  const lab = labour && Number(cd.labour) > 0 ? [h('span', {}, 'labour'), ` ${pctText(cd.labour)}`] : null;
  if (!parts && !lab) return null;
  return h('p', { class: 'muted small' }, h('span', {}, 'Customer discount:'), ' ', parts, parts && lab ? ' · ' : '', lab,
    ' ', h('span', {}, '(used where a line has no discount of its own)'));
}

/** The discount on the whole order ex VAT: none / percent / kr. `url` = the PUT endpoint. */
export function totalDiscountBox(url, b, editable, rerender) {
  const has = b.total_discount_kind && Number(b.total_discount) > 0;
  const shown = has ? (b.total_discount_kind === 'percent' ? pctText(b.total_discount) : `${fmtMoney(b.total_discount)}`) : null;
  if (!editable) {
    return has ? h('p', {}, h('span', {}, 'Total discount ex VAT:'), ` ${shown}`,
      b.total_discount_kind === 'percent' ? ` (−${fmtMoney(b.total_discount_ex)})` : '') : null;
  }
  const kind = h('select', { 'aria-label': 'Total discount' },
    [['', 'No total discount'], ['percent', 'Percent (%)'], ['amount', 'Amount (kr ex VAT)']]
      .map(([v, t]) => h('option', { value: v, selected: v === (b.total_discount_kind || '') }, t)));
  const value = numInput(has ? b.total_discount : null, { qty: true, class: 'num-input', 'aria-label': 'Discount' });
  const sync = () => { value.hidden = !kind.value; };
  kind.addEventListener('change', sync);
  sync();
  const save = h('button', { class: 'btn small', type: 'button' }, 'Save');
  save.addEventListener('click', () => busy(save, async () => {
    const v = parseNum(value.value.replace('%', ''));
    if (kind.value && (v == null || Number.isNaN(v) || v < 0 || (kind.value === 'percent' && v > 100))) {
      toast('Check the discount', 'error'); value.focus(); return;
    }
    await api.put(url, { kind: kind.value || null, value: kind.value ? v : null });
    toast('Saved', 'success');
    await rerender();
  }));
  return h('div', { class: 'no-print' },
    h('h3', {}, 'Total discount ex VAT'),
    h('div', { class: 'toolbar total-discount' }, kind, value, save),
    has && b.total_discount_kind === 'percent' ? h('p', { class: 'muted small' }, `−${fmtMoney(b.total_discount_ex)}`) : null);
}

// ---------------------------------------------------------------- supply per line (0.60.0)

export const SUPPLY = { stock: 'In stock', order: 'To order', ordered: 'Ordered', arrived: 'Arrived' };
const SUPPLY_CLASS = { stock: 'good', order: 'warn', ordered: '', arrived: 'good' };

/** A line's supply state: a dropdown when it can be changed (Ordered asks for an expected date), else a badge.
 *  Shared by the parts order page and the work order page. */
export function supplyCell(orderId, l, editable, rerender) {
  const expected = l.supply === 'ordered' && l.expected_date
    ? h('span', { class: 'muted small block' }, h('span', {}, 'Expected'), ` ${fmtDate(l.expected_date)}`) : null;
  if (!editable) return h('span', {}, h('span', { class: `badge ${SUPPLY_CLASS[l.supply] || ''}` }, SUPPLY[l.supply] || l.supply), expected);
  const sel = h('select', { class: `supply-select supply-${l.supply}`, 'aria-label': 'Supply' },
    Object.entries(SUPPLY).map(([v, t]) => h('option', { value: v, selected: v === l.supply, disabled: v === 'stock' && !l.part_id }, t)));
  const save = async (supply, expectedDate = null) => {
    try {
      await api.put(`/parts-orders/${orderId}/lines/${l.id}/supply`, { supply, expected_date: expectedDate });
      await rerender();
    } catch (e) { sel.value = l.supply; showError(e); }
  };
  sel.addEventListener('change', () => {
    if (sel.value !== 'ordered') { save(sel.value); return; }
    const when = dateInput({});
    const ok = h('button', { class: 'btn primary', type: 'submit' }, 'Save');
    const form = h('form', {},
      h('p', {}, h('strong', { class: 'mono', translate: 'no' }, l.part_number || ''), ' ', h('span', { translate: 'no' }, l.name)),
      field('Expected (optional)', when),
      h('div', { class: 'actions' }, ok));
    let saved = false;
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      saved = true;
      busy(ok, async () => { close(); await save('ordered', when.value || null); });
    });
    const { dialog, close } = openDialog('Ordered from the supplier', form);
    dialog.addEventListener('close', () => { if (!saved) sel.value = l.supply; });
  });
  return h('span', {}, sel, expected);
}

/** "✓ All arrived" when some lines are still to order or ordered: one tap for the whole delivery. */
export function allArrivedButton(orderId, lines, rerender) {
  const waiting = lines.filter((l) => l.supply === 'order' || l.supply === 'ordered').length;
  if (!waiting) return null;
  const b = h('button', { class: 'btn', type: 'button' }, `✓ All arrived (${waiting})`);
  b.addEventListener('click', () => busy(b, async () => {
    await api.post(`/parts-orders/${orderId}/arrived`);
    toast('Saved', 'success');
    await rerender();
  }));
  return h('div', { class: 'actions left no-print' }, b,
    h('span', { class: 'muted small' }, 'Parts from the store that arrive are added to the stock.'));
}

// ---------------------------------------------------------------- invoice for a counter sale (0.60.0)

function invoiceCard(o, edit, rerender) {
  if (o.invoice_id) {
    return h('section', { class: 'card' }, h('h2', {}, 'Invoice'),
      h('p', {}, canOpen(`#/invoices/${o.invoice_id}`)
        ? h('a', { href: `#/invoices/${o.invoice_id}` }, `Invoice no. ${o.invoice_number}`) : `Invoice no. ${o.invoice_number}`));
  }
  if (o.status === 'cancelled' || !o.billing) return null;
  const b = o.billing;
  const btn = edit && !b.missing.length ? h('button', { class: 'btn primary', type: 'button' }, '🧾 Make invoice') : null;
  btn?.addEventListener('click', () => busy(btn, async () => {
    if (!confirm('Make the invoice now? The parts are handed out (taken out of the stock) and the order can\'t be changed afterwards.')) return;
    const r = await api.post(`/parts-orders/${o.id}/invoice`, {});
    toast(`Invoice no. ${r.number} made`, 'success');
    location.hash = `#/invoices/${r.id}`;
  }));
  return h('section', { class: 'card no-print' },
    h('h2', {}, 'Invoice'),
    totalDiscountBox(`/parts-orders/${o.id}/total-discount`, b, edit && ACTIVE.includes(o.status), rerender),
    h('dl', { class: 'kv order-totals' },
      Number(b.total_discount_ex) > 0 ? [h('dt', {}, 'Total discount ex VAT'), h('dd', {}, `−${fmtMoney(b.total_discount_ex)}`)] : null,
      h('dt', {}, 'Total ex VAT'), h('dd', {}, fmtMoney(b.total_ex)),
      h('dt', {}, 'VAT'), h('dd', {}, fmtMoney(b.vat)),
      h('dt', {}, 'Total inc VAT'), h('dd', {}, h('strong', {}, fmtMoney(b.total_inc)))),
    b.missing.length ? h('div', { class: 'notice warn' }, h('strong', {}, 'Missing before invoicing:'),
      h('ul', {}, b.missing.map((m) => h('li', {}, m)))) : null,
    h('div', { class: 'actions left' }, btn, previewButtons(`/parts-orders/${o.id}/invoice-preview`)),
    h('p', { class: 'muted small' }, 'The preview is a draft marked “UTKAST – IKKE EN FAKTURA”: nothing is saved or sent.'));
}

/** Add a line: search the parts store, or a free text line for a part that is not in it. */
function addLine(o, rerender) {
  const search = h('input', { type: 'search', placeholder: 'Find a part: number or name…', 'aria-label': 'Find a part' });
  const results = h('div');
  let seq = 0;
  search.addEventListener('input', debounce(async () => {
    const q = search.value.trim();
    const my = ++seq;
    if (!q) { results.replaceChildren(); return; }
    try {
      const data = await api.get(`/parts?q=${encodeURIComponent(q)}`);
      if (my !== seq) return;
      results.replaceChildren(data.parts.length ? h('ul', { class: 'rows pick-list' }, data.parts.slice(0, 12).map((p) => h('li', {},
        h('button', { class: 'link pick', type: 'button', onClick: () => lineDialog(o, { part: p }, rerender) },
          h('span', { class: 'mono', translate: 'no' }, p.part_number), ' ', h('span', { translate: 'no' }, p.name),
          h('span', { class: 'muted small block' }, h('span', {}, 'In stock:'), ' ', qtyText(p.quantity, p.unit),
            Number(p.reserved) > 0 ? ` (${fmtQty(p.reserved)} reserved)` : '',
            p.location ? [' · ', h('span', { translate: 'no' }, p.location)] : null, ` · ${fmtMoney(p.sale_price)}`)))))
        : h('p', { class: 'empty' }, 'No parts match.'));
    } catch (e) { showError(e); }
  }, 250));
  return h('div', { class: 'add-line no-print' },
    h('h3', {}, 'Add a part'),
    h('div', { class: 'toolbar' }, search,
      h('button', { class: 'btn', type: 'button', onClick: () => lineDialog(o, { free: true }, rerender) }, '+ Part not in the store')),
    results);
}

/** New line (from a part or free text) or a change of an existing line (quantity, price). */
export function lineDialog(o, l, done) {
  const isNew = !l.id;
  const part = l.part;
  const qty = numInput(isNew ? 1 : l.quantity, { qty: true });
  const price = numInput(isNew ? (part ? part.sale_price : null) : l.unit_price);
  const name = l.free ? nameInput({ maxlength: 200 }) : null;
  const number = l.free ? upperInput({ maxlength: 60, class: 'mono' }) : null;
  const vat = l.free ? numInput(25, { qty: true }) : null;
  // 0.63.0: empty = the customer's parts discount (if any).
  const cd = o.customer_discount?.parts;
  const discount = numInput(isNew ? null : l.discount, {
    qty: true, placeholder: Number(cd) > 0 ? `${pctText(cd)} (customer)` : '0',
  });
  const ok = h('button', { class: 'btn primary', type: 'submit' }, isNew ? 'Add' : 'Save');
  const title = part ? [h('strong', { class: 'mono', translate: 'no' }, part.part_number), ' ', h('span', { translate: 'no' }, part.name)]
    : !l.free ? [h('strong', { class: 'mono', translate: 'no' }, l.part_number || ''), ' ', h('span', { translate: 'no' }, l.name)] : null;
  const form = h('form', {},
    title ? h('p', {}, title) : null,
    part && Number(part.quantity) - Number(part.reserved || 0) <= 0
      ? h('div', { class: 'notice warn' }, 'Not available in stock now: order it from the supplier.') : null,
    l.free ? h('div', { class: 'grid' }, field('Name *', name), field('Part number', number)) : null,
    h('div', { class: 'grid' }, field('Quantity *', qty), field('Price per unit ex VAT (kr)', price), vat ? field('VAT (%)', vat) : null),
    h('div', { class: 'grid' }, field('Discount (%)', discount)),
    h('p', { class: 'muted small' }, 'Leave the discount empty to use the customer\'s discount.'),
    h('div', { class: 'actions' }, ok));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    const n = parseNum(qty.value);
    const p = parseNum(price.value);
    const d = parseNum(discount.value.replace('%', ''));
    if (n == null || Number.isNaN(n) || n <= 0) { toast('Enter the quantity', 'error'); qty.focus(); return; }
    if (Number.isNaN(p) || p < 0) { toast('Check the price', 'error'); price.focus(); return; }
    if (Number.isNaN(d) || (d != null && (d < 0 || d > 100))) { toast('Check the discount', 'error'); discount.focus(); return; }
    if (l.free && !name.value.trim()) { toast('Type the name of the part', 'error'); name.focus(); return; }
    busy(ok, async () => {
      if (!isNew) {
        await api.patch(`/parts-orders/${o.id}/lines/${l.id}`, { quantity: n, unit_price: p, discount: d });
      } else if (part) {
        await api.post(`/parts-orders/${o.id}/lines`, { part_id: part.id, quantity: n, unit_price: p, discount: d });
      } else {
        const v = parseNum(vat.value);
        await api.post(`/parts-orders/${o.id}/lines`, {
          name: name.value.trim(), part_number: number.value.trim() || null, quantity: n, unit_price: p,
          vat_rate: v == null || Number.isNaN(v) ? 25 : v, discount: d,
        });
      }
      close();
      await done();
    });
  });
  const { close } = openDialog(isNew ? (l.free ? 'Part not in the store' : 'Add part') : 'Change line', form);
  setTimeout(() => (l.free ? name : qty).focus(), 0);
}

/** Edit customer, car, reference and note of an order. */
async function orderEditDialog(o, done) {
  let customer = o.customer_id ? { id: o.customer_id, name: o.customer_name, customer_no: o.customer_no } : null;
  const custText = h('strong', { translate: 'no' });
  const carSel = h('select', {});
  const loadCars = async () => {
    custText.textContent = customer ? `${customer.name} (${customer.customer_no})` : '–';
    const cars = customer ? (await api.get(`/customers/${customer.id}`)).cars.filter((c) => !c.owned_until) : [];
    const ids = cars.map((c) => c.id);
    const extra = o.car_id && !ids.includes(o.car_id) && customer?.id === o.customer_id
      ? [{ id: o.car_id, registration_number: o.registration_number, make: o.make, model: o.model }] : [];
    carSel.replaceChildren(h('option', { value: '' }, 'No car'),
      ...[...extra, ...cars].map((c) => h('option', { value: c.id, selected: c.id === o.car_id },
        [c.registration_number, carTitle(c)].filter(Boolean).join(' · '))));
  };
  const ref = h('input', { type: 'text', maxlength: 60, autocomplete: 'off', value: o.reference || '' });
  const note = h('textarea', { rows: 2, maxlength: 1000 }, o.note || '');
  const ok = h('button', { class: 'btn primary', type: 'submit' }, 'Save');
  const form = h('form', {},
    h('div', { class: 'field' }, h('label', {}, 'Customer'),
      h('div', { class: 'inline' }, custText,
        h('button', {
          class: 'link small', type: 'button',
          onClick: () => pickCustomer('Customer for the order', async (c) => { customer = c; try { await loadCars(); } catch (e) { showError(e); } }),
        }, 'change'))),
    field('Car', carSel),
    field('Reference', ref),
    field('Note', note),
    h('div', { class: 'actions' }, ok));
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!customer && !o.work_order_id) { toast('Choose a customer', 'error'); return; }
    busy(ok, async () => {
      await api.patch(`/parts-orders/${o.id}`, {
        customer_id: customer?.id ?? null, car_id: carSel.value ? Number(carSel.value) : null,
        reference: ref.value.trim() || null, note: note.value.trim() || null,
      });
      close();
      toast('Saved', 'success');
      await done();
    });
  });
  const { close } = openDialog(`Parts order #${o.order_no}`, form);
  try { await loadCars(); } catch (e) { showError(e); }
}
