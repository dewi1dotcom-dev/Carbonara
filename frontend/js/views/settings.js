import { api, busy, fmtDate, h, nameInput, openDialog, session, showError, spotLabel, toast } from '../ui.js';
import { renderPdiSheetSettings, signatureCard } from './pdisheet.js';
import { renderRecallSources, sidekickCard } from './recalls.js';

export async function settingsView(el) {
  const staffBox = h('div');
  const locBox = h('div');
  const registryBox = h('div');
  const retentionBox = h('div');
  const pdiBox = h('div');
  const plateBox = h('div');
  const sheetBox = h('div'); // PDI sheets: each model's PDF form + company stamps
  // Customer car delivery has its own page (deliveries + kiosk setup); linked from here.
  const deliveryBox = h('section', { class: 'card' },
    h('h2', {}, 'Customer car delivery'),
    h('p', { class: 'muted small' },
      'The kiosk form where customers register the car they drop off: maps, key places, tick boxes and kiosk tablets.'),
    h('a', { href: '#/deliveries' }, 'Open Customer deliveries →'));
  const recallBox = h('div'); // Recall sources: where cars are checked for recalls (views/recalls.js)
  const woBox = h('div'); // who gets every work order reminder (0.61.0)
  const approvalBox = h('div'); // the texts customers approve before work starts (0.67.0)
  const itemsBox = h('div'); // items received with the car, checked at the arrival inspection (0.85.0)
  el.append(h('div', { class: 'page-head' }, h('h1', {}, 'Settings')), signatureCard(), sidekickCard(), staffBox, locBox, itemsBox, plateBox, pdiBox, sheetBox,
    recallBox, woBox, approvalBox, deliveryBox, registryBox, retentionBox);
  await Promise.all([renderStaff(), renderLocations(), renderPlates(), renderPdiLists(), renderPdiSheetSettings(sheetBox),
    renderRecallSources(recallBox), renderRegistry(), renderRetention(), renderWoReminders(), renderApprovalTexts(), renderInspectionItems()]);

  // Arrival inspection (0.85.0, the user's request): the items checked as received with the car, one list for
  // factory-new cars and one for used cars. Admins add, rename, order and remove them (English and Norwegian name:
  // admin data isn't translated). Finished inspections keep a copy.
  async function renderInspectionItems() {
    if (!session.me?.is_admin) return;
    let all;
    try { all = await api.get('/inspection-items'); } catch { return; }
    const listEditor = (condition, title) => {
      let rows = all.filter((r) => r.condition === condition).map((r) => ({ ...r }));
      const body = h('div');
      const save = h('button', { class: 'btn primary', type: 'button' }, 'Save');
      const draw = () => {
        body.replaceChildren(...[
          rows.length ? h('ul', { class: 'plain rows list-edit' }, rows.map((r, i) => {
            const en = h('input', { type: 'text', value: r.label_en, maxlength: 80, placeholder: 'English', translate: 'no' });
            const no = h('input', { type: 'text', value: r.label_no, maxlength: 80, placeholder: 'Norwegian', translate: 'no' });
            en.addEventListener('input', () => { r.label_en = en.value; });
            no.addEventListener('input', () => { r.label_no = no.value; });
            const move = (d) => { const j = i + d; if (j < 0 || j >= rows.length) return; [rows[i], rows[j]] = [rows[j], rows[i]]; draw(); };
            return h('li', {},
              h('span', { class: 'inline' }, en, no),
              h('span', { class: 'row-actions' },
                h('button', { class: 'link', type: 'button', title: 'Up', onClick: () => move(-1) }, '↑'),
                h('button', { class: 'link', type: 'button', title: 'Down', onClick: () => move(1) }, '↓'),
                h('button', { class: 'link', type: 'button', onClick: () => { rows.splice(i, 1); draw(); } }, 'Remove')));
          })) : h('p', { class: 'empty' }, 'No items: the arrival inspection asks for none.'),
          h('div', { class: 'actions left' },
            h('button', { class: 'btn', type: 'button', onClick: () => { rows.push({ id: null, label_en: '', label_no: '', active: true }); draw(); } }, '+ Add item'),
            save),
        ]);
      };
      save.addEventListener('click', () => busy(save, async () => {
        const items = rows.map((r) => ({ id: r.id, label_en: r.label_en.trim(), label_no: r.label_no.trim(), active: true }));
        if (items.some((r) => !r.label_en || !r.label_no)) { toast('Give every item an English and a Norwegian name', 'error'); return; }
        all = await api.put(`/inspection-items/${condition}`, { items });
        rows = all.filter((r) => r.condition === condition).map((r) => ({ ...r }));
        draw();
        toast('Saved', 'success');
      }));
      draw();
      return h('div', {}, h('h3', {}, title), body);
    };
    itemsBox.replaceChildren(h('section', { class: 'card' },
      h('h2', {}, 'Arrival inspection'),
      h('p', { class: 'muted small' }, 'Items checked as received with the car at the arrival inspection (each answered Received / Not received). Finished inspections keep what they answered.'),
      listEditor('new', 'Factory-new cars'),
      listEditor('used', 'Used cars')));
  }

  // Customer approval (0.67.0): the text the customer signs before the work starts, and the extra text for warranty /
  // recall work. {pris}, {arbeidsordre} and {regnr} are filled in. Empty = the built-in text.
  async function renderApprovalTexts() {
    if (!session.me?.is_admin) return;
    let t;
    try { t = await api.get('/approval-texts'); } catch { return; }
    const text = h('textarea', { rows: 6, maxlength: 4000, translate: 'no' }, t.text);
    const warranty = h('textarea', { rows: 4, maxlength: 4000, translate: 'no' }, t.warranty_text);
    const save = h('button', { class: 'btn primary', type: 'button' }, 'Save');
    save.addEventListener('click', () => busy(save, async () => {
      await api.put('/approval-texts', {
        text: text.value.trim() === t.default_text ? null : text.value,
        warranty_text: warranty.value.trim() === t.default_warranty ? null : warranty.value,
      });
      toast('Saved', 'success');
      await renderApprovalTexts();
    }));
    const reset = (area, def) => h('button', { class: 'link small', type: 'button', onClick: () => { area.value = def; } }, 'Use the built-in text');
    approvalBox.replaceChildren(h('section', { class: 'card' },
      h('h2', {}, 'Customer approval of work orders'),
      h('p', { class: 'muted small' }, 'The customer signs this on the kiosk or on a printed document before the work starts. Needed for job types marked “Customer must sign” (warranty / recall) and when ticked on a work order. {pris} = the estimated price, {arbeidsordre} = the work order number, {regnr} = the registration number.'),
      h('div', { class: 'field' }, h('label', {}, 'The text the customer approves'), text, reset(text, t.default_text)),
      h('div', { class: 'field' }, h('label', {}, 'Added for warranty and recall work'), warranty, reset(warranty, t.default_warranty)),
      h('div', { class: 'actions left' }, save)));
  }

  // Work order reminders (0.61.0, the user's rule): each work order's creator gets the morning notification about
  // follow-ups due, quiet orders and work not invoiced; the people ticked here get it about every work order.
  async function renderWoReminders() {
    if (!session.me?.is_admin) return;
    let people;
    try { people = await api.get('/work-orders/reminder-staff'); } catch { return; }
    const boxes = people.map((p) => h('input', { type: 'checkbox', value: p.id, checked: p.chosen }));
    const save = h('button', { class: 'btn primary', type: 'button' }, 'Save');
    save.addEventListener('click', () => busy(save, async () => {
      await api.put('/work-orders/reminder-staff', { staff_ids: boxes.filter((b) => b.checked).map((b) => Number(b.value)) });
      toast('Saved', 'success');
    }));
    woBox.replaceChildren(h('section', { class: 'card' },
      h('h2', {}, 'Work order reminders'),
      h('p', { class: 'muted small' }, 'Every working day, when their work period starts, whoever made a work order gets a notification when it needs a look: follow-up date reached, nothing happened for a while (System page → Work orders), or done but not invoiced. The people ticked here get it about every work order.'),
      h('div', { class: 'chips' }, people.map((p, i) => h('label', { class: 'chip' }, boxes[i], h('span', { translate: 'no' }, p.name)))),
      h('div', { class: 'actions left' }, save)));
  }

  // Trade plates (prøvekjennemerker) for test drives. Named freely, so a set can
  // be renamed when a plate is replaced. A set is on at most one car at a time.
  async function renderPlates() {
    const plates = await api.get('/trade-plates?include_inactive=true');
    const admin = !!session.me?.is_admin;
    const patch = async (p, body) => {
      try { await api.patch(`/trade-plates/${p.id}`, body); await renderPlates(); } catch (e) { showError(e); }
    };
    const where = (p) => (p.drive_id
      ? h('a', { href: `#/vehicles/${p.vehicle_id}`, class: 'small' },
        ` – on ${p.registration_number || [p.make, p.model].filter(Boolean).join(' ')} (test drive)`)
      : h('span', { class: 'muted small' }, p.active ? ' – free' : ' (removed)'));
    const name = h('input', { type: 'text', placeholder: 'Name, e.g. Plates 1 (P 12345)', required: true, maxlength: 60 });
    const addBtn = h('button', { class: 'btn primary', type: 'submit' }, 'Add');
    const form = h('form', { class: 'inline-form' }, name, addBtn);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      busy(addBtn, async () => { await api.post('/trade-plates', { name: name.value }); await renderPlates(); });
    });
    plateBox.replaceChildren(h('section', { class: 'card' },
      h('h2', {}, 'Trade plates'),
      h('p', { class: 'muted small' }, admin
        ? 'The trade plates chosen when a test drive starts. A set can only be on one car at a time. Rename a set when a plate is replaced.'
        : 'The trade plates chosen when a test drive starts. Only an administrator can change this list.'),
      plates.length
        ? h('ul', { class: 'plain rows list-edit' }, plates.map((p) => h('li', { class: p.active ? '' : 'inactive' },
          h('span', {}, p.name, where(p)),
          admin ? h('span', { class: 'row-actions' },
            h('button', {
              class: 'link', type: 'button',
              onClick: () => {
                const n = prompt(`New name for ${p.name}`, p.name);
                if (n != null && n.trim() && n.trim() !== p.name) patch(p, { name: n.trim() });
              },
            }, 'Rename'),
            h('button', { class: 'link', type: 'button', onClick: () => patch(p, { active: !p.active }) }, p.active ? 'Remove' : 'Restore'))
            : null)))
        : h('p', { class: 'empty' }, 'No trade plates yet.'),
      admin ? form : null));
  }

  // PDI order lists: items the customer can order, tyre companies, e-mail recipients.
  async function renderPdiLists() {
    const rows = await api.get('/pdi/lists');
    const admin = !!session.me?.is_admin;
    const patch = async (r, body) => {
      try { await api.patch(`/pdi/lists/${r.id}`, body); await renderPdiLists(); } catch (e) { showError(e); }
    };
    const section = (kind, title, help, describe, addForm) => {
      const list = rows.filter((r) => r.kind === kind);
      return h('div', {},
        h('h3', {}, title),
        h('p', { class: 'muted small' }, help),
        h('ul', { class: 'plain rows list-edit' }, list.map((r) => h('li', { class: r.active ? '' : 'inactive' },
          h('span', {}, describe(r), r.active ? '' : ' (removed)'),
          admin ? h('span', { class: 'row-actions' },
            kind === 'recipient' && r.active && !r.is_default
              ? h('button', { class: 'link', type: 'button', onClick: () => patch(r, { is_default: true }) }, 'Make default') : null,
            h('button', {
              class: 'link', type: 'button',
              onClick: () => {
                const label = prompt('Name', r.label);
                if (label == null || !label.trim()) return;
                const body = { label };
                if (kind === 'recipient') {
                  const email = prompt('E-mail address', r.email);
                  if (email == null) return;
                  body.email = email;
                }
                if (kind === 'item') {
                  const choices = prompt('Choices, separated by commas (empty = none)', (r.choices || []).join(', '));
                  if (choices == null) return;
                  body.choices = choices.split(',').map((c) => c.trim()).filter(Boolean);
                }
                patch(r, body);
              },
            }, 'Edit'),
            h('button', { class: 'link', type: 'button', onClick: () => patch(r, { active: !r.active }) }, r.active ? 'Remove' : 'Restore'))
            : null))),
        admin ? addForm : null);
    };
    const addForm = (kind, inputs, toBody) => {
      const btn = h('button', { class: 'btn primary', type: 'submit' }, 'Add');
      const f = h('form', { class: 'inline-form wrap' }, ...inputs, btn);
      f.addEventListener('submit', (e) => {
        e.preventDefault();
        busy(btn, async () => { await api.post('/pdi/lists', { kind, ...toBody() }); await renderPdiLists(); });
      });
      return f;
    };
    const itemName = h('input', { type: 'text', placeholder: 'Item, e.g. Takboks', required: true, maxlength: 80 });
    const itemChoices = h('input', { type: 'text', placeholder: 'Choices (optional), e.g. Gummi, Tekstil', maxlength: 200 });
    const tyreName = h('input', { type: 'text', placeholder: 'Tyre company', required: true, maxlength: 80 });
    const recName = h('input', { type: 'text', placeholder: 'Name, e.g. the workshop', required: true, maxlength: 80 });
    const recEmail = h('input', { type: 'email', placeholder: 'E-mail address', required: true, maxlength: 200 });

    pdiBox.replaceChildren(h('section', { class: 'card' },
      h('h2', {}, 'PDI order lists'),
      admin ? null : h('p', { class: 'muted small' }, 'Only an administrator can change these lists.'),
      section('item', 'Items the customer can order',
        'Shown as tick boxes on the PDI order. Names go to the workshop as written (Norwegian is fine).',
        (r) => [r.label, r.choices?.length ? h('span', { class: 'muted small' }, ` (${r.choices.join(' / ')})`) : null],
        addForm('item', [itemName, itemChoices], () => ({
          label: itemName.value, choices: itemChoices.value.split(',').map((c) => c.trim()).filter(Boolean),
        }))),
      section('tyre_company', 'Tyre companies', 'Who the workshop orders winter tyres from.',
        (r) => r.label, addForm('tyre_company', [tyreName], () => ({ label: tyreName.value }))),
      section('recipient', 'E-mail recipients', 'Who PDI orders can be sent to. The default is preselected when sending.',
        (r) => [r.label, h('span', { class: 'muted small' }, ` – ${r.email}`), r.is_default ? h('span', { class: 'badge' }, ' Default') : null],
        addForm('recipient', [recName, recEmail], () => ({ label: recName.value, email: recEmail.value })))));
  }

  async function renderRetention() {
    const r = await api.get('/retention');
    retentionBox.replaceChildren(h('section', { class: 'card' },
      h('h2', {}, 'Data retention'),
      h('ul', { class: 'plain rows' },
        // One <span>: the rows are flex lines, so loose text + link would become columns.
        h('li', {}, h('span', {}, 'Deleted cars stay in ', h('a', { href: '#/vehicles/deleted' }, 'Recently deleted'),
          ` for ${r.trash_days} days and can be restored. After that they are removed for good, with all photos.`)),
        h('li', {}, r.retention_years > 0
          ? `Cars that are off site (sold/delivered) and have had no activity for ${r.retention_years} years are deleted automatically — they go to Recently deleted first. Cars in storage are never deleted automatically.`
          : 'Automatic deletion of old cars is turned off.'),
        h('li', {}, `In Recently deleted now: ${r.in_trash}`
          + (r.retention_years > 0 ? ` · Due for automatic deletion within 30 days: ${r.due_within_30_days}` : ''))),
      h('p', { class: 'muted small' }, session.me?.is_superadmin
        ? ['Change the periods on the ', h('a', { href: '#/system' }, 'System'), ' page → Data retention.']
        : 'A system admin can change the periods on the System page.')));
  }

  async function renderRegistry() {
    const s = await api.get('/registry/status');
    registryBox.replaceChildren(h('section', { class: 'card' },
      h('h2', {}, 'Statens vegvesen sync'),
      s.configured
        ? h('p', {},
          `API key configured${s.key_hint ? ` (ending in …${s.key_hint})` : ''}. `,
          `Registered vehicles are re-synced every ${s.sync_days} days.`)
        : h('div', { class: 'notice warn' }, 'No API key configured yet.'),
      h('p', { class: 'muted small' }, session.me?.is_superadmin
        ? ['To add or replace the key: ', h('a', { href: '#/system' }, 'System'), ' → Statens vegvesen → API key.']
        : 'A system admin can add or replace the key on the System page.'),
      h('dl', { class: 'kv' },
        [['Synced OK', s.ok], ['Waiting', s.pending], ['Not found in registry', s.not_found], ['Errors', s.error],
          ['Due for sync now', s.due]].map(([k, val]) => [h('dt', {}, k), h('dd', {}, String(val))])),
      s.last_error ? h('p', { class: 'muted small' },
        `Latest error (${fmtDate(s.last_error.last_attempt_at)}): ${s.last_error.last_error}`) : null));
  }

  async function renderStaff() {
    const staff = await api.get('/staff?include_inactive=true');
    const me = session.me;
    const admin = !!me?.is_admin;
    const first = nameInput({ placeholder: 'First name', required: true, maxlength: 60 });
    const last = nameInput({ placeholder: 'Last name', required: true, maxlength: 60 });
    const phone = h('input', { type: 'tel', placeholder: 'Phone number', required: true, maxlength: 20, inputmode: 'tel', autocomplete: 'off' });
    const addBtn = h('button', { class: 'btn primary', type: 'submit' }, 'Add');
    const form = h('form', { class: 'inline-form wrap' }, first, last, phone, addBtn);
    form.addEventListener('submit', (e) => {
      e.preventDefault();
      busy(addBtn, async () => {
        const s = await api.post('/staff', { first_name: first.value, last_name: last.value, phone: phone.value });
        await renderStaff();
        pinDialog(s); // a new person needs a PIN to log in
      });
    });
    const patch = async (s, body) => {
      try { await api.patch(`/staff/${s.id}`, body); await renderStaff(); } catch (e) { showError(e); }
    };
    const missing = (s) => [!s.last_name && 'last name', !s.phone && 'phone'].filter(Boolean);
    const actions = (s) => (!admin ? null : h('span', { class: 'row-actions' },
      h('button', { class: 'link', type: 'button', onClick: () => editDialog(s) }, 'Edit'),
      h('button', { class: 'link', type: 'button', onClick: () => pinDialog(s) }, s.has_pin ? 'Reset PIN' : 'Set PIN'),
      s.id === me.id ? null : h('button', { class: 'link', type: 'button', onClick: () => patch(s, { is_admin: !s.is_admin }) },
        s.is_admin ? 'Remove admin' : 'Make admin'),
      s.id === me.id || !me.is_superadmin ? null : h('button', {
        class: 'link', type: 'button',
        onClick: () => {
          if (!s.is_superadmin && !confirm(`Make ${s.name} system admin? They can change all system settings (API key, e-mail server…).`)) return;
          patch(s, { is_superadmin: !s.is_superadmin });
        },
      }, s.is_superadmin ? 'Remove system admin' : 'Make system admin'),
      s.id === me.id ? null : h('button', { class: 'link', type: 'button', onClick: () => patch(s, { active: !s.active }) },
        s.active ? 'Deactivate' : 'Activate'),
      // Only after deactivating. History keeps their name (see delete_staff).
      !s.active && s.id !== me.id ? h('button', {
        class: 'link danger', type: 'button',
        onClick: async () => {
          if (!confirm(`Delete ${s.name}?\n\nThey are removed from the staff list and their phone number and PIN are deleted. `
            + 'Their name stays on the history they are part of (inspections, storage checks…). This cannot be undone.')) return;
          try {
            await api.del(`/staff/${s.id}`);
            toast(`${s.name} deleted`, 'success');
            await renderStaff();
          } catch (e) { showError(e); }
        },
      }, 'Delete') : null));

    staffBox.replaceChildren(h('section', { class: 'card' },
      h('h2', {}, 'Staff / inspectors'),
      h('p', { class: 'muted small' }, admin
        ? 'Everyone logs in with a personal PIN. Give new staff a PIN here; reset it if someone forgets theirs (that also unlocks the account and logs out their devices).'
        : 'Only an administrator can add staff or change PINs.'),
      h('ul', { class: 'plain rows' }, staff.map((s) => h('li', { class: s.active ? '' : 'inactive' },
        h('span', {}, s.name, s.id === me?.id ? ' (you)' : '', s.active ? '' : ' (inactive)', ' ',
          s.is_superadmin ? h('span', { class: 'badge good' }, 'System admin') : s.is_admin ? h('span', { class: 'badge' }, 'Admin') : null, ' ',
          s.active && !s.has_pin ? h('span', { class: 'badge warn' }, 'No PIN — can’t log in') : null, ' ',
          missing(s).length ? h('span', { class: 'badge warn' }, `Missing: ${missing(s).join(', ')}`) : null,
          s.phone ? h('span', { class: 'small block' }, h('a', { href: `tel:${s.phone}` }, s.phone)) : null,
          s.last_login_at ? h('span', { class: 'muted small block' }, `Last login ${fmtDate(s.last_login_at)}`) : null),
        actions(s)))),
      admin ? form : null));

    function editDialog(s) {
      const fn = nameInput({ id: 'ed-first', required: true, maxlength: 60, value: s.first_name ?? '' });
      const ln = nameInput({ id: 'ed-last', required: true, maxlength: 60, value: s.last_name ?? '' });
      const ph = h('input', { type: 'tel', id: 'ed-phone', required: true, maxlength: 20, inputmode: 'tel', value: s.phone ?? '' });
      const save = h('button', { class: 'btn primary', type: 'submit' }, 'Save');
      const f = h('form', {},
        h('div', { class: 'grid' },
          h('div', { class: 'field' }, h('label', { for: 'ed-first' }, 'First name'), fn),
          h('div', { class: 'field' }, h('label', { for: 'ed-last' }, 'Last name'), ln),
          h('div', { class: 'field' }, h('label', { for: 'ed-phone' }, 'Phone number'), ph)),
        h('div', { class: 'actions' }, save));
      f.addEventListener('submit', (e) => {
        e.preventDefault();
        busy(save, async () => {
          await api.patch(`/staff/${s.id}`, { first_name: fn.value, last_name: ln.value, phone: ph.value });
          close();
          toast('Saved', 'success');
          await renderStaff();
        });
      });
      const { close } = openDialog(`Edit ${s.name}`, f);
    }

    function pinDialog(s) {
      const pin = h('input', { type: 'password', id: 'set-pin', inputmode: 'numeric', pattern: '[0-9]*', minlength: 4, maxlength: 8, required: true, autocomplete: 'new-password' });
      const save = h('button', { class: 'btn primary', type: 'submit' }, 'Save PIN');
      const f = h('form', {},
        h('p', {}, `New PIN for ${s.name}. Tell them the PIN in person; they can change it themselves afterwards (their name at the top → Change PIN).`),
        h('div', { class: 'field' }, h('label', { for: 'set-pin' }, 'PIN (4–8 digits)'), pin),
        h('div', { class: 'actions' }, save));
      f.addEventListener('submit', (e) => {
        e.preventDefault();
        if (!/^\d{4,8}$/.test(pin.value)) { showError(new Error('The PIN must be 4–8 digits')); return; }
        busy(save, async () => {
          await api.post(`/staff/${s.id}/pin`, { pin: pin.value });
          close();
          toast(`PIN saved for ${s.name}`, 'success');
          await renderStaff();
        });
      });
      const { close } = openDialog(s.has_pin ? 'Reset PIN' : 'Set PIN', f);
      pin.focus();
    }
  }

  async function renderLocations() {
    const locs = await api.get('/storage-locations?include_inactive=true');
    const admin = !!session.me?.is_admin; // deleting spots is admin-only

    const code = h('input', { type: 'text', placeholder: 'Code, e.g. A-12', required: true, maxlength: 30 });
    const desc = h('input', { type: 'text', placeholder: 'Description (optional)', maxlength: 200 });
    const cap = h('input', { type: 'number', placeholder: 'Max cars (empty = no limit)', min: 1, max: 10000, inputmode: 'numeric' });
    const addBtn = h('button', { class: 'btn primary', type: 'submit' }, 'Add spot');
    const single = h('form', { class: 'inline-form wrap' }, code, desc, cap, addBtn);
    single.addEventListener('submit', (e) => {
      e.preventDefault();
      busy(addBtn, async () => {
        await api.post('/storage-locations', {
          code: code.value, description: desc.value || null,
          capacity: cap.value ? Number(cap.value) : null,
        });
        await renderLocations();
      });
    });

    // Description is edited in place too: type and leave the field to save.
    const descInput = (l) => {
      const input = h('input', {
        type: 'text', class: 'desc-input', maxlength: 200, value: l.description ?? '',
        placeholder: 'Description (optional)', 'aria-label': `Description for ${l.code}`,
      });
      input.addEventListener('change', async () => {
        try {
          await api.patch(`/storage-locations/${l.id}`, { description: input.value.trim() || null });
          toast(`Description saved for ${l.code}`, 'success');
          await renderLocations();
        } catch (err) {
          input.value = l.description ?? '';
          showError(err);
        }
      });
      return input;
    };

    // Capacity is edited in place: change the number and leave the field to save.
    const capacityInput = (l) => {
      const input = h('input', {
        type: 'number', class: 'cap-input', min: 1, max: 10000, inputmode: 'numeric',
        value: l.capacity ?? '', placeholder: 'No limit', 'aria-label': `Capacity for ${l.code}`,
      });
      input.addEventListener('change', async () => {
        try {
          await api.patch(`/storage-locations/${l.id}`, { capacity: input.value ? Number(input.value) : null });
          toast(`${l.code}: ${input.value ? `max ${input.value} cars` : 'no limit'}`, 'success');
          await renderLocations();
        } catch (err) {
          input.value = l.capacity ?? '';
          showError(err);
        }
      });
      return input;
    };

    const prefix = h('input', { type: 'text', placeholder: 'Prefix, e.g. A-', maxlength: 20 });
    const from = h('input', { type: 'number', placeholder: 'From', min: 0, value: 1 });
    const to = h('input', { type: 'number', placeholder: 'To', min: 0, value: 20 });
    const rangeBtn = h('button', { class: 'btn', type: 'submit' }, 'Add range');
    const range = h('form', { class: 'inline-form wrap' }, prefix, from, to, rangeBtn);
    range.addEventListener('submit', (e) => {
      e.preventDefault();
      const a = Number(from.value);
      const b = Number(to.value);
      if (!(b >= a) || b - a > 500) { toast('Range must be 1–500 spots', 'error'); return; }
      busy(rangeBtn, async () => {
        const width = String(b).length;
        let added = 0;
        for (let n = a; n <= b; n++) {
          try {
            await api.post('/storage-locations', {
              code: `${prefix.value}${String(n).padStart(width, '0')}`,
            });
            added++;
          } catch (err) { if (err.status !== 409) throw err; }
        }
        toast(`Added ${added} spots`, 'success');
        await renderLocations();
      });
    });

    // Add a sub-zone (e.g. RAD 1) inside a top-level spot.
    const subZoneDialog = (parent) => {
      const sCode = h('input', { type: 'text', id: 'sz-code', required: true, maxlength: 30, placeholder: 'e.g. RAD 1' });
      const sCap = h('input', { type: 'number', id: 'sz-cap', min: 1, max: 10000, inputmode: 'numeric', placeholder: 'Empty = no limit' });
      const sDesc = h('input', { type: 'text', id: 'sz-desc', maxlength: 200, placeholder: 'Optional' });
      const ok = h('button', { class: 'btn primary', type: 'submit' }, 'Add sub-zone');
      const form = h('form', { class: 'form' },
        !parent.child_count && parent.vehicle_count
          ? h('div', { class: 'notice warn' },
            `The ${parent.vehicle_count} ${parent.vehicle_count === 1 ? 'car' : 'cars'} already in ${parent.code} stay there `
            + 'as "not in a sub-zone" until moved into one. New cars must go into a sub-zone.')
          : null,
        h('label', { for: 'sz-code' }, 'Sub-zone name'), sCode,
        h('label', { for: 'sz-cap' }, 'Max cars'), sCap,
        h('label', { for: 'sz-desc' }, 'Description'), sDesc,
        h('div', { class: 'actions' }, ok));
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        busy(ok, async () => {
          await api.post('/storage-locations', {
            code: sCode.value, parent_id: parent.id, description: sDesc.value || null,
            capacity: sCap.value ? Number(sCap.value) : null,
          });
          close();
          toast(`Added ${parent.code} › ${sCode.value.toUpperCase()}`, 'success');
          await renderLocations();
        });
      });
      const { close } = openDialog(`Sub-zone in ${parent.code}`, form);
    };

    const toggleActive = async (l) => {
      if (l.active && l.child_count && !confirm(`Deactivate ${l.code} and all its sub-zones?`)) return;
      try { await api.patch(`/storage-locations/${l.id}`, { active: !l.active }); await renderLocations(); } catch (e) { showError(e); }
    };
    const carsLink = (l, n) => h('a', { href: `#/storage/${l.id}` }, n ? `${n} ${n === 1 ? 'car' : 'cars'} →` : 'empty →');

    const rename = async (l) => {
      const next = prompt(`New code for ${l.code}`, l.own_code);
      if (next == null || !next.trim() || next.trim().toUpperCase() === l.own_code) return;
      try {
        await api.patch(`/storage-locations/${l.id}`, { code: next.trim() });
        toast(`${l.code} renamed to ${next.trim().toUpperCase()}`, 'success');
        await renderLocations();
      } catch (e) { showError(e); }
    };

    // Delete a spot; cars still in it (or its sub-zones) are moved to another spot first.
    const remove = async (l) => {
      const n = l.parent_id ? l.vehicle_count : l.total_count;
      const what = `${l.code}${!l.parent_id && l.child_count ? ` and its ${l.child_count} sub-zone${l.child_count === 1 ? '' : 's'}` : ''}`;
      if (!n) {
        if (!confirm(`Delete ${what}?`)) return;
        try { await api.del(`/storage-locations/${l.id}`); toast(`${l.code} deleted`, 'success'); await renderLocations(); } catch (e) { showError(e); }
        return;
      }
      let spots;
      try { spots = await api.get('/storage-locations?available_only=true'); } catch (e) { showError(e); return; }
      const targets = spots.filter((s) => s.id !== l.id && s.parent_id !== l.id
        && (s.capacity == null || s.capacity - s.vehicle_count >= n));
      const sel = h('select', { id: 'move-to', required: true }, h('option', { value: '' }, 'Choose a spot…'),
        targets.map((s) => h('option', { value: s.id }, spotLabel(s))));
      const ok = h('button', { class: 'btn danger', type: 'submit' }, `Move ${n} ${n === 1 ? 'car' : 'cars'} and delete`);
      const form = h('form', {},
        h('p', {}, `${what} has ${n} ${n === 1 ? 'car' : 'cars'}. Move ${n === 1 ? 'it' : 'all of them'} to:`),
        targets.length ? sel : h('p', { class: 'notice warn' }, `No spot has room for ${n} cars. Add a spot or raise a capacity first, or move the cars one by one.`),
        h('p', { class: 'muted small' }, 'Each move is written to the car’s history.'),
        h('div', { class: 'actions' }, h('a', { class: 'btn', href: `#/storage/${l.id}` }, 'See the cars'), targets.length ? ok : null));
      form.addEventListener('submit', (e) => {
        e.preventDefault();
        busy(ok, async () => {
          const r = await api.del(`/storage-locations/${l.id}?move_to=${sel.value}`);
          close();
          toast(`${r.moved} ${r.moved === 1 ? 'car' : 'cars'} moved to ${r.moved_to}; ${r.deleted} deleted`, 'success');
          await renderLocations();
        });
      });
      const { close } = openDialog(`Delete ${l.code}`, form);
    };

    // Each top-level spot followed by its sub-zones.
    const tops = locs.filter((l) => !l.parent_id);
    const rows = tops.flatMap((p) => {
      const kids = locs.filter((c) => c.parent_id === p.id).sort((a, b) => a.own_code.localeCompare(b.own_code, 'nb'));
      return [
        h('tr', { class: p.active ? '' : 'inactive' },
          h('td', { class: 'mono strong' }, p.code),
          h('td', {}, descInput(p)),
          h('td', {}, p.child_count
            ? h('span', { class: 'muted', title: 'Sum of the sub-zones' }, p.total_capacity ? `${p.total_capacity} total` : 'No limit')
            : capacityInput(p)),
          h('td', {}, carsLink(p, p.total_count)),
          h('td', { class: 'row-actions' },
            p.active ? h('button', { class: 'link', type: 'button', onClick: () => subZoneDialog(p) }, '+ Sub-zone') : null,
            h('button', { class: 'link', type: 'button', onClick: () => rename(p) }, 'Rename'),
            h('button', { class: 'link', type: 'button', onClick: () => toggleActive(p) }, p.active ? 'Deactivate' : 'Activate'),
            admin ? h('button', { class: 'link danger', type: 'button', onClick: () => remove(p) }, 'Delete') : null)),
        ...kids.map((c) => h('tr', { class: `sub-row${c.active ? '' : ' inactive'}` },
          h('td', { class: 'mono' }, `↳ ${c.own_code}`),
          h('td', {}, descInput(c)),
          h('td', {}, capacityInput(c)),
          h('td', {}, carsLink(c, c.vehicle_count)),
          h('td', { class: 'row-actions' },
            h('button', { class: 'link', type: 'button', onClick: () => rename(c) }, 'Rename'),
            p.active ? h('button', { class: 'link', type: 'button', onClick: () => toggleActive(c) }, c.active ? 'Deactivate' : 'Activate') : null,
            admin ? h('button', { class: 'link danger', type: 'button', onClick: () => remove(c) }, 'Delete') : null))),
      ];
    });

    locBox.replaceChildren(h('section', { class: 'card' },
      h('h2', {}, `Storage spots (${tops.filter((l) => l.active).length} active)`),
      h('p', { class: 'muted small' }, 'Split a spot into sub-zones (rows, areas) with "+ Sub-zone"; cars are then placed in a sub-zone.'),
      locs.length
        ? h('div', { class: 'table-wrap' }, h('table', {},
          h('thead', {}, h('tr', {}, ['Code', 'Description', 'Capacity', 'Cars', ''].map((t) => h('th', {}, t)))),
          h('tbody', {}, rows)))
        : h('p', { class: 'empty' }, 'No storage spots yet.'),
      h('h3', {}, 'Add a spot'), single,
      h('h3', {}, 'Add a numbered range'), range));
  }
}
