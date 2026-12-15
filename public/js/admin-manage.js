/* Back-office views: bookings, menu, reports, tables & QR, coupons, staff, settings, activity, account. */
(function () {
  'use strict';
  const A = window.Admin;
  const { h, mount, get, post, put, patch, del, money, rupeesToPaise, openModal, confirmDialog, toast, dateTime, ago, vegDot } = UI;

  const field = (label, input, hint) =>
    h('label', { class: 'field' }, h('span', null, label), input, hint ? h('div', { class: 'hint' }, hint) : null);
  const todayIso = () => new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  const shiftDays = (n) => new Date(Date.now() - new Date().getTimezoneOffset() * 60000 + n * 86400000).toISOString().slice(0, 10);

  // ================================================================== bookings
  const RES_TYPE = { PENDING: 'warn', CONFIRMED: 'ok', SEATED: 'info', CANCELLED: 'gray', NO_SHOW: 'danger' };
  A.register({
    id: 'bookings',
    label: 'Bookings',
    title: 'Table bookings',
    icon: '📅',
    perm: 'reservations.manage',
    async render(container) {
      const date = h('input', { type: 'date', 'aria-label': 'Date' });
      const list = h('div');
      let tables = [];
      try {
        tables = (await get('/api/admin/tables')).tables;
      } catch (_) {
        /* assignment is optional */
      }
      mount(
        container,
        h(
          'div',
          { class: 'row wrap gap mb' },
          h('div', { style: { width: '180px' } }, date),
          h(
            'button',
            {
              class: 'btn',
              onclick: () => {
                date.value = '';
                load();
              },
            },
            'All upcoming'
          ),
          h('button', { class: 'btn primary', style: { marginLeft: 'auto' }, onclick: addBooking }, '+ New booking')
        ),
        list
      );
      date.addEventListener('change', load);
      async function setStatus(r, status) {
        await A.run(() => patch('/api/admin/reservations/' + r.id, { status }));
        load();
      }
      async function load() {
        let rows;
        try {
          rows = (await get('/api/admin/reservations' + (date.value ? '?date=' + date.value : ''))).reservations;
        } catch (e) {
          return A.fail(e);
        }
        A.setBadge('bookings', rows.filter((r) => r.status === 'PENDING').length);
        if (!rows.length) return mount(list, h('div', { class: 'empty' }, 'No bookings found.'));
        let lastDate = '';
        mount(
          list,
          rows.map((r) => {
            const head =
              r.date !== lastDate
                ? h(
                    'h3',
                    { style: { margin: '16px 0 8px' } },
                    new Date(r.date + 'T00:00:00').toLocaleDateString('en-IN', { weekday: 'long', day: 'numeric', month: 'long' })
                  )
                : null;
            lastDate = r.date;
            const sel = h(
              'select',
              { 'aria-label': 'Assign table', style: { width: 'auto', minHeight: '34px', padding: '4px 8px' } },
              h('option', { value: '' }, 'No table'),
              tables.map((t) => h('option', { value: t.id, selected: t.id === r.tableId }, 'Table ' + t.number))
            );
            sel.addEventListener('change', async () => {
              await A.run(
                () => patch('/api/admin/reservations/' + r.id, { tableId: sel.value ? Number(sel.value) : null }),
                'Table assigned'
              );
              load();
            });
            const btns = [];
            if (r.status === 'PENDING')
              btns.push(h('button', { class: 'btn small primary', onclick: () => setStatus(r, 'CONFIRMED') }, 'Confirm'));
            if (['PENDING', 'CONFIRMED'].includes(r.status)) {
              btns.push(h('button', { class: 'btn small', onclick: () => setStatus(r, 'SEATED') }, 'Seated'));
              btns.push(h('button', { class: 'btn small', onclick: () => setStatus(r, 'NO_SHOW') }, 'No-show'));
              btns.push(
                h(
                  'button',
                  {
                    class: 'btn small',
                    onclick: async () => {
                      if (await confirmDialog('Cancel booking?', `${r.name}, ${r.partySize} guests at ${r.time}`, 'Cancel booking', true))
                        setStatus(r, 'CANCELLED');
                    },
                  },
                  'Cancel'
                )
              );
            }
            return h(
              'div',
              null,
              head,
              h(
                'div',
                { class: 'card mb', style: { padding: '12px' } },
                h(
                  'div',
                  { class: 'row between wrap gap-s' },
                  h(
                    'div',
                    null,
                    h('span', { class: 'bold', style: { fontSize: '18px' } }, r.time),
                    ' ',
                    h('span', { class: 'bold' }, r.name),
                    ' · ' + r.partySize + ' guest' + (r.partySize > 1 ? 's' : '')
                  ),
                  h('span', { class: 'badge ' + RES_TYPE[r.status] }, r.status.replace('_', ' '))
                ),
                h(
                  'div',
                  { class: 'small muted' },
                  h('a', { href: 'tel:' + r.phone }, r.phone),
                  r.notes ? ' · ' + r.notes : '',
                  r.source === 'STAFF' ? ' · added by staff' : ''
                ),
                h('div', { class: 'row wrap gap-s', style: { marginTop: '10px' } }, btns, h('span', { style: { marginLeft: 'auto' } }, sel))
              )
            );
          })
        );
      }
      function addBooking() {
        openModal('New booking', (close) => {
          const f = {
            name: h('input', { type: 'text', maxlength: 60 }),
            phone: h('input', { type: 'tel', maxlength: 20 }),
            party: h('input', { type: 'number', min: 1, value: 2 }),
            date: h('input', { type: 'date', value: date.value || todayIso(), min: todayIso() }),
            time: h('input', { type: 'time', value: '20:00' }),
            notes: h('input', { type: 'text', maxlength: 200 }),
          };
          const err = h('div', { class: 'err', role: 'alert' });
          const go = h('button', { class: 'btn primary' }, 'Save booking');
          go.addEventListener('click', async () => {
            go.disabled = true;
            try {
              await post('/api/admin/reservations', {
                name: f.name.value.trim(),
                phone: f.phone.value.trim(),
                partySize: Number(f.party.value),
                date: f.date.value,
                time: f.time.value,
                notes: f.notes.value.trim() || undefined,
              });
              toast('Booking saved', 'success');
              close();
              load();
            } catch (e) {
              err.textContent = e.message;
              go.disabled = false;
            }
          });
          return h(
            'div',
            null,
            field('Name', f.name),
            field('Phone', f.phone),
            h('div', { class: 'grid3' }, field('Guests', f.party), field('Date', f.date), field('Time', f.time)),
            field('Notes', f.notes),
            err,
            h('div', { class: 'row end gap' }, h('button', { class: 'btn', onclick: () => close() }, 'Cancel'), go)
          );
        });
      }
      load();
      return { onLive: load };
    },
  });

  // ================================================================== menu
  async function uploadImage(file) {
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) throw new Error('Please choose a JPG, PNG or WebP image.');
    if (file.size > 3 * 1024 * 1024) throw new Error('That image is larger than 3 MB. Please choose a smaller one.');
    let res;
    try {
      res = await fetch('/api/admin/upload', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': file.type },
        body: file,
      });
    } catch (e) {
      throw new Error('Upload failed. Please check your connection.', { cause: e });
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || 'Upload failed');
    return data.url;
  }

  function itemEditor(item, categories, onSaved) {
    const isNew = !item;
    const it = item || {
      categoryId: categories[0] ? categories[0].id : 0,
      name: '',
      description: '',
      price: 0,
      imageUrl: null,
      isVeg: true,
      tags: '',
      options: [],
      prepMinutes: null,
      available: true,
      active: true,
    };
    openModal(
      isNew ? 'New dish' : 'Edit ' + it.name,
      (close) => {
        const f = {
          name: h('input', { type: 'text', maxlength: 80, value: it.name }),
          cat: h(
            'select',
            null,
            categories.map((c) => h('option', { value: c.id, selected: c.id === it.categoryId }, c.name))
          ),
          price: h('input', { type: 'number', min: 0, step: '0.01', inputmode: 'decimal', value: (it.price / 100).toFixed(2) }),
          desc: h('textarea', { rows: 2, maxlength: 300 }, it.description),
          veg: h('input', { type: 'checkbox', checked: it.isVeg }),
          tags: h('input', { type: 'text', maxlength: 80, value: it.tags, placeholder: 'Bestseller, Spicy' }),
          prep: h('input', { type: 'number', min: 0, max: 240, value: it.prepMinutes ?? '', placeholder: 'minutes' }),
          active: h('input', { type: 'checkbox', checked: it.active }),
          available: h('input', { type: 'checkbox', checked: it.available }),
        };
        let image = it.imageUrl;
        const preview = h('div');
        const drawImg = () =>
          mount(
            preview,
            image
              ? h(
                  'div',
                  { class: 'row gap' },
                  h('img', { src: image, alt: '', style: { width: '72px', height: '60px', objectFit: 'cover', borderRadius: '8px' } }),
                  h(
                    'button',
                    {
                      class: 'btn small',
                      type: 'button',
                      onclick: () => {
                        image = null;
                        drawImg();
                      },
                    },
                    'Remove photo'
                  )
                )
              : null
          );
        const file = h('input', { type: 'file', accept: 'image/jpeg,image/png,image/webp', 'aria-label': 'Dish photo' });
        file.addEventListener('change', async () => {
          if (!file.files[0]) return;
          try {
            image = await uploadImage(file.files[0]);
            drawImg();
          } catch (e) {
            UI.fail(e);
          }
        });
        drawImg();

        const groups = JSON.parse(JSON.stringify(it.options || [])).map((g) => ({
          ...g,
          choices: g.choices.map((c) => ({ name: c.name, price: c.price })),
        }));
        const optBox = h('div');
        const drawOpts = () => {
          mount(
            optBox,
            groups.map((g, gi) => {
              const gname = h('input', {
                type: 'text',
                value: g.name,
                placeholder: 'e.g. Size',
                maxlength: 40,
                'aria-label': 'Option group name',
              });
              gname.addEventListener('input', () => (g.name = gname.value));
              const req = h('input', { type: 'checkbox', checked: g.required });
              req.addEventListener('change', () => (g.required = req.checked));
              const max = h('input', {
                type: 'number',
                min: 1,
                max: 10,
                value: g.max || 1,
                style: { width: '70px' },
                'aria-label': 'Max choices',
              });
              max.addEventListener('input', () => (g.max = Math.max(1, Math.min(10, Number(max.value) || 1))));
              return h(
                'div',
                { class: 'optedit' },
                h(
                  'div',
                  { class: 'row gap wrap' },
                  h('div', { class: 'grow' }, gname),
                  h('label', { class: 'check', style: { padding: 0 } }, req, 'Required'),
                  h('label', { class: 'check', style: { padding: 0 } }, 'Max', max),
                  h(
                    'button',
                    {
                      class: 'btn small',
                      type: 'button',
                      onclick: () => {
                        groups.splice(gi, 1);
                        drawOpts();
                      },
                    },
                    'Remove'
                  )
                ),
                g.choices.map((c, ci) => {
                  const cn = h('input', { type: 'text', value: c.name, placeholder: 'Choice', maxlength: 40, 'aria-label': 'Choice name' });
                  const cp = h('input', {
                    type: 'number',
                    min: 0,
                    step: '0.01',
                    value: (c.price / 100).toFixed(2),
                    style: { width: '100px' },
                    'aria-label': 'Extra price in rupees',
                  });
                  cn.addEventListener('input', () => (c.name = cn.value));
                  cp.addEventListener('input', () => (c.price = Math.max(0, rupeesToPaise(cp.value) || 0)));
                  return h(
                    'div',
                    { class: 'row gap-s', style: { marginTop: '6px' } },
                    h('div', { class: 'grow' }, cn),
                    h('span', { class: 'muted' }, '+₹'),
                    cp,
                    h(
                      'button',
                      {
                        class: 'icon-btn',
                        type: 'button',
                        'aria-label': 'Remove choice',
                        onclick: () => {
                          g.choices.splice(ci, 1);
                          drawOpts();
                        },
                      },
                      '✕'
                    )
                  );
                }),
                h(
                  'button',
                  {
                    class: 'btn small',
                    type: 'button',
                    style: { marginTop: '8px' },
                    onclick: () => {
                      g.choices.push({ name: '', price: 0 });
                      drawOpts();
                    },
                  },
                  '+ Add choice'
                )
              );
            })
          );
        };
        drawOpts();
        const err = h('div', { class: 'err', role: 'alert' });
        const save = h('button', { class: 'btn primary' }, 'Save');
        save.addEventListener('click', async () => {
          err.textContent = '';
          const price = rupeesToPaise(f.price.value);
          if (!f.name.value.trim()) return (err.textContent = 'Please enter a name.');
          if (!Number.isFinite(price) || price < 0) return (err.textContent = 'Please enter a valid price.');
          const options = groups
            .filter((g) => g.name.trim() || g.choices.length)
            .map((g) => ({
              name: g.name.trim(),
              required: !!g.required,
              max: g.max || 1,
              choices: g.choices.filter((c) => c.name.trim()).map((c) => ({ name: c.name.trim(), price: c.price || 0 })),
            }));
          for (const g of options) {
            if (!g.name) return (err.textContent = 'Every option group needs a name.');
            if (!g.choices.length) return (err.textContent = `Add at least one choice to "${g.name}".`);
          }
          const body = {
            categoryId: Number(f.cat.value),
            name: f.name.value.trim(),
            description: f.desc.value.trim(),
            price,
            imageUrl: image,
            isVeg: f.veg.checked,
            tags: f.tags.value.trim(),
            options,
            prepMinutes: f.prep.value === '' ? null : Number(f.prep.value),
            available: f.available.checked,
            active: f.active.checked,
          };
          save.disabled = true;
          try {
            if (isNew) await post('/api/admin/items', body);
            else await put('/api/admin/items/' + it.id, body);
            toast('Saved', 'success');
            close();
            onSaved();
          } catch (e) {
            err.textContent = e.message;
            save.disabled = false;
          }
        });
        return h(
          'div',
          null,
          field('Name', f.name),
          h('div', { class: 'grid2' }, field('Category', f.cat), field('Price (₹, before GST unless prices include tax)', f.price)),
          field('Description', f.desc),
          h('div', { class: 'grid2' }, field('Tags', f.tags), field('Prep time (min)', f.prep)),
          field('Photo (JPG, PNG or WebP, up to 3 MB)', file),
          preview,
          h('label', { class: 'check' }, f.veg, 'Vegetarian'),
          h('label', { class: 'check' }, f.available, 'Available right now'),
          h('label', { class: 'check' }, f.active, 'Show on the menu'),
          h('h3', { style: { margin: '14px 0 8px' } }, 'Choices and add-ons'),
          optBox,
          h(
            'button',
            {
              class: 'btn small',
              type: 'button',
              onclick: () => {
                groups.push({ name: '', required: false, max: 1, choices: [{ name: '', price: 0 }] });
                drawOpts();
              },
            },
            '+ Add option group'
          ),
          err,
          h('div', { class: 'row end gap mt' }, h('button', { class: 'btn', onclick: () => close() }, 'Cancel'), save)
        );
      },
      { wide: true, noFocus: true }
    );
  }

  A.register({
    id: 'menu',
    label: 'Menu',
    title: 'Menu & availability',
    icon: '🍛',
    perm: 'orders.view',
    async render(container) {
      const canEdit = A.can('menu.manage');
      const list = h('div');
      mount(
        container,
        canEdit
          ? h(
              'div',
              { class: 'row gap mb' },
              h('button', { class: 'btn primary', onclick: () => data && itemEditor(null, data.categories, load) }, '+ New dish'),
              h('button', { class: 'btn', onclick: newCategory }, '+ New category')
            )
          : h('p', { class: 'muted' }, 'Switch a dish off when it runs out. Guests will see it as sold out straight away.'),
        list
      );
      let data = null;
      async function newCategory() {
        openModal('New category', (close) => {
          const name = h('input', { type: 'text', maxlength: 40, placeholder: 'e.g. Soups' });
          const go = async () => {
            if (!name.value.trim()) return;
            await A.run(() => post('/api/admin/categories', { name: name.value.trim() }), 'Category added');
            close();
            load();
          };
          name.addEventListener('keydown', (e) => e.key === 'Enter' && go());
          return h('div', null, field('Name', name), h('button', { class: 'btn primary', onclick: go }, 'Add'));
        });
      }
      async function load() {
        try {
          data = await get('/api/admin/menu');
        } catch (e) {
          return A.fail(e);
        }
        if (!data.categories.length)
          return mount(list, h('div', { class: 'empty' }, 'Your menu is empty. Add a category, then add dishes.'));
        mount(
          list,
          data.categories.map((c) => {
            const items = data.items.filter((i) => i.categoryId === c.id);
            return h(
              'div',
              { class: 'card mb' },
              h(
                'div',
                { class: 'row between wrap gap-s' },
                h('h3', null, c.name, !c.active ? h('span', { class: 'badge gray', style: { marginLeft: '8px' } }, 'hidden') : null),
                canEdit
                  ? h(
                      'div',
                      { class: 'row gap-s' },
                      h(
                        'button',
                        {
                          class: 'btn small',
                          onclick: async () => {
                            const nm = await UI.promptDialog('Rename category', 'Name', {
                              initial: c.name,
                              required: true,
                              okLabel: 'Save',
                            });
                            if (nm) {
                              await A.run(() => put('/api/admin/categories/' + c.id, { name: nm }));
                              load();
                            }
                          },
                        },
                        'Rename'
                      ),
                      h(
                        'button',
                        {
                          class: 'btn small',
                          onclick: async () => {
                            await A.run(() => put('/api/admin/categories/' + c.id, { active: !c.active }));
                            load();
                          },
                        },
                        c.active ? 'Hide' : 'Show'
                      ),
                      h(
                        'button',
                        {
                          class: 'btn small',
                          onclick: async () => {
                            if (
                              !(await confirmDialog(
                                'Delete category?',
                                `"${c.name}" and all dishes in it will be removed (dishes with past orders are kept hidden).`,
                                'Delete',
                                true
                              ))
                            )
                              return;
                            const r = await A.run(() => del('/api/admin/categories/' + c.id));
                            if (r && r.message) toast(r.message, 'info', 6000);
                            load();
                          },
                        },
                        'Delete'
                      )
                    )
                  : null
              ),
              items.length
                ? items.map((i) =>
                    h(
                      'div',
                      { class: 'mitem' },
                      i.imageUrl ? h('img', { src: i.imageUrl, alt: '' }) : null,
                      h(
                        'div',
                        { class: 'grow' },
                        h(
                          'div',
                          { class: 'bold' },
                          vegDot(i.isVeg),
                          ' ',
                          i.name,
                          !i.active ? h('span', { class: 'badge gray', style: { marginLeft: '6px' } }, 'hidden') : null
                        ),
                        h(
                          'div',
                          { class: 'muted small' },
                          money(i.price, { always2: true }) +
                            (i.options.length ? ' · ' + i.options.length + ' option group' + (i.options.length > 1 ? 's' : '') : '')
                        )
                      ),
                      h(
                        'label',
                        { class: 'switch', title: i.available ? 'Available' : 'Sold out' },
                        (() => {
                          const cb = h('input', {
                            type: 'checkbox',
                            checked: i.available,
                            'aria-label': (i.available ? 'Mark sold out: ' : 'Mark available: ') + i.name,
                          });
                          cb.addEventListener('change', async () => {
                            const r = await A.run(() => patch(`/api/admin/items/${i.id}/availability`, { available: cb.checked }));
                            if (!r) cb.checked = !cb.checked;
                            load();
                          });
                          return cb;
                        })(),
                        h('span')
                      ),
                      canEdit ? h('button', { class: 'btn small', onclick: () => itemEditor(i, data.categories, load) }, 'Edit') : null,
                      canEdit
                        ? h(
                            'button',
                            {
                              class: 'btn small',
                              'aria-label': 'Delete ' + i.name,
                              onclick: async () => {
                                if (!(await confirmDialog('Delete dish?', `"${i.name}" will be removed from the menu.`, 'Delete', true)))
                                  return;
                                const r = await A.run(() => del('/api/admin/items/' + i.id));
                                if (r && r.message) toast(r.message, 'info', 6000);
                                load();
                              },
                            },
                            '🗑'
                          )
                        : null
                    )
                  )
                : h('div', { class: 'muted small' }, 'No dishes in this category.')
            );
          })
        );
      }
      load();
      return { onLive: load };
    },
  });

  // ================================================================== reports
  A.register({
    id: 'reports',
    label: 'Reports',
    title: 'Sales reports',
    icon: '📊',
    perm: 'reports.view',
    async render(container) {
      const from = h('input', { type: 'date', value: shiftDays(-6), 'aria-label': 'From' });
      const to = h('input', { type: 'date', value: todayIso(), 'aria-label': 'To' });
      const out = h('div');
      const preset = (label, a, b) =>
        h(
          'button',
          {
            class: 'btn small',
            onclick: () => {
              from.value = shiftDays(a);
              to.value = shiftDays(b);
              load();
            },
          },
          label
        );
      mount(
        container,
        h(
          'div',
          { class: 'card mb' },
          h(
            'div',
            { class: 'row wrap gap' },
            h('label', { class: 'field', style: { margin: 0 } }, h('span', null, 'From'), from),
            h('label', { class: 'field', style: { margin: 0 } }, h('span', null, 'To'), to),
            h('button', { class: 'btn primary', style: { alignSelf: 'flex-end' }, onclick: load }, 'Show'),
            h(
              'button',
              {
                class: 'btn',
                style: { alignSelf: 'flex-end' },
                onclick: () => {
                  window.location.href = `/api/admin/reports/export.csv?from=${from.value}&to=${to.value}`;
                },
              },
              '⬇ Download CSV'
            )
          ),
          h(
            'div',
            { class: 'row wrap gap-s mt' },
            preset('Today', 0, 0),
            preset('Yesterday', -1, -1),
            preset('Last 7 days', -6, 0),
            preset('Last 30 days', -29, 0)
          )
        ),
        out
      );

      const bar = (rows, labelFn, valFn, tipFn) => {
        const max = Math.max(1, ...rows.map(valFn));
        return h(
          'div',
          null,
          h(
            'div',
            { class: 'bars', role: 'img', 'aria-label': 'Bar chart' },
            rows.map((r) => h('div', { class: 'bar', style: { height: Math.max(1, (valFn(r) / max) * 100) + '%' }, 'data-tip': tipFn(r) }))
          ),
          h('div', { class: 'axis' }, h('span', null, labelFn(rows[0])), h('span', null, labelFn(rows[rows.length - 1])))
        );
      };
      async function load() {
        mount(out, h('div', { class: 'spinner' }));
        let r;
        try {
          r = await get(`/api/admin/reports?from=${from.value}&to=${to.value}`);
        } catch (e) {
          mount(out, h('div', { class: 'empty' }, e.message));
          return;
        }
        const t = r.totals;
        const maxM = Math.max(1, ...r.methods.map((m) => m.amount));
        const maxI = Math.max(1, ...r.topItems.map((i) => i.qty));
        mount(
          out,
          h(
            'div',
            { class: 'kpis' },
            [
              ['Revenue', money(t.revenue, { always2: true })],
              ['Paid bills', t.bills],
              ['Average bill', money(t.avgBill, { always2: true })],
              ['GST collected', money(t.gst, { always2: true })],
              ['Discounts given', money(t.discount, { always2: true })],
              ['Tips', money(t.tips, { always2: true })],
              ['Refunded', money(r.refunded, { always2: true })],
            ].map(([l, v]) => h('div', { class: 'kpi' }, h('div', { class: 'v' }, v), h('div', { class: 'l' }, l)))
          ),
          h(
            'div',
            { class: 'charts' },
            h(
              'div',
              { class: 'card' },
              h('h3', null, 'Revenue by day'),
              t.bills
                ? bar(
                    r.byDay,
                    (d) => d.date.slice(5),
                    (d) => d.revenue,
                    (d) => `${d.date}: ${money(d.revenue)} (${d.bills} bills)`
                  )
                : h('div', { class: 'empty' }, 'No paid bills in this period')
            ),
            h(
              'div',
              { class: 'card' },
              h('h3', null, 'Busiest hours'),
              t.bills
                ? bar(
                    r.byHour,
                    (x) => x.hour + ':00',
                    (x) => x.orders,
                    (x) => `${x.hour}:00 – ${x.orders} bills, ${money(x.revenue)}`
                  )
                : h('div', { class: 'empty' }, 'No data yet')
            ),
            h(
              'div',
              { class: 'card' },
              h('h3', null, 'How guests paid'),
              r.methods.length
                ? r.methods.map((m) =>
                    h(
                      'div',
                      { class: 'hbar' },
                      h('span', { class: 'lab' }, A.METHOD_LABEL[m.method] || m.method),
                      h(
                        'span',
                        { class: 'track' },
                        h('span', { class: 'fill', style: { width: (m.amount / maxM) * 100 + '%', display: 'block' } })
                      ),
                      h('span', { class: 'val' }, money(m.amount))
                    )
                  )
                : h('div', { class: 'empty' }, 'No payments yet')
            ),
            h(
              'div',
              { class: 'card' },
              h('h3', null, 'Best sellers'),
              r.topItems.length
                ? r.topItems.map((i) =>
                    h(
                      'div',
                      { class: 'hbar' },
                      h(
                        'span',
                        { class: 'lab', title: i.name, style: { overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' } },
                        i.name
                      ),
                      h(
                        'span',
                        { class: 'track' },
                        h('span', { class: 'fill', style: { width: (i.qty / maxI) * 100 + '%', display: 'block' } })
                      ),
                      h('span', { class: 'val' }, i.qty + ' sold')
                    )
                  )
                : h('div', { class: 'empty' }, 'No sales yet')
            ),
            h(
              'div',
              { class: 'card' },
              h('h3', null, 'Guest feedback'),
              r.feedback.count
                ? h(
                    'div',
                    null,
                    h(
                      'div',
                      { style: { fontSize: '30px', fontWeight: 800 } },
                      '★ ' + r.feedback.average,
                      h(
                        'span',
                        { class: 'muted small', style: { fontWeight: 500 } },
                        '  from ' + r.feedback.count + ' rating' + (r.feedback.count > 1 ? 's' : '')
                      )
                    ),
                    r.feedback.low.length
                      ? h(
                          'div',
                          { class: 'mt' },
                          h('div', { class: 'bold small' }, 'Recent low ratings'),
                          r.feedback.low.map((f) =>
                            h(
                              'div',
                              { class: 'small', style: { padding: '4px 0' } },
                              '★'.repeat(f.rating) + ' Table ' + f.tableNumber + (f.comment ? ': ' + f.comment : '')
                            )
                          )
                        )
                      : null
                  )
                : h('div', { class: 'empty' }, 'No feedback yet')
            )
          )
        );
      }
      load();
      return {};
    },
  });

  // ================================================================== coupons
  A.register({
    id: 'coupons',
    label: 'Coupons',
    title: 'Coupons & offers',
    icon: '🏷',
    perm: 'coupons.manage',
    async render(container) {
      const list = h('div', { class: 'card scroll-x' });
      mount(
        container,
        h('div', { class: 'row mb' }, h('button', { class: 'btn primary', onclick: () => edit(null) }, '+ New coupon')),
        list
      );
      function edit(c) {
        openModal(c ? 'Edit coupon' : 'New coupon', (close) => {
          const f = {
            code: h('input', {
              type: 'text',
              maxlength: 20,
              value: c ? c.code : '',
              placeholder: 'WELCOME10',
              style: { textTransform: 'uppercase' },
            }),
            type: h(
              'select',
              null,
              h('option', { value: 'PERCENT', selected: !c || c.type === 'PERCENT' }, 'Percent (%)'),
              h('option', { value: 'FLAT', selected: c && c.type === 'FLAT' }, 'Flat amount (₹)')
            ),
            value: h('input', {
              type: 'number',
              min: 0,
              step: '0.01',
              value: c ? (c.type === 'FLAT' ? (c.value / 100).toFixed(2) : c.value) : 10,
            }),
            min: h('input', { type: 'number', min: 0, step: '1', value: c ? c.minAmount / 100 : 0 }),
            max: h('input', {
              type: 'number',
              min: 0,
              step: '1',
              value: c && c.maxDiscount ? c.maxDiscount / 100 : '',
              placeholder: 'No cap',
            }),
            until: h('input', { type: 'date', value: c ? c.validUntil || '' : '' }),
            limit: h('input', {
              type: 'number',
              min: 1,
              step: '1',
              value: c && c.usageLimit ? c.usageLimit : '',
              placeholder: 'Unlimited',
            }),
            active: h('input', { type: 'checkbox', checked: c ? c.active : true }),
          };
          const err = h('div', { class: 'err', role: 'alert' });
          const go = h('button', { class: 'btn primary' }, 'Save');
          go.addEventListener('click', async () => {
            const isFlat = f.type.value === 'FLAT';
            const val = isFlat ? rupeesToPaise(f.value.value) : Math.round(Number(f.value.value));
            if (!Number.isFinite(val) || val <= 0) return (err.textContent = 'Enter the discount value.');
            const body = {
              code: f.code.value.trim().toUpperCase(),
              type: f.type.value,
              value: val,
              minAmount: Math.max(0, rupeesToPaise(f.min.value) || 0),
              maxDiscount: f.max.value ? rupeesToPaise(f.max.value) : null,
              validUntil: f.until.value || null,
              usageLimit: f.limit.value ? Number(f.limit.value) : null,
              active: f.active.checked,
            };
            go.disabled = true;
            try {
              if (c) await put('/api/admin/coupons/' + c.id, body);
              else await post('/api/admin/coupons', body);
              toast('Coupon saved', 'success');
              close();
              load();
            } catch (e) {
              err.textContent = e.message;
              go.disabled = false;
            }
          });
          return h(
            'div',
            null,
            field('Code', f.code),
            h('div', { class: 'grid2' }, field('Type', f.type), field('Value', f.value)),
            h('div', { class: 'grid2' }, field('Minimum bill (₹)', f.min), field('Max discount (₹, for percent)', f.max)),
            h('div', { class: 'grid2' }, field('Valid until', f.until), field('Use limit', f.limit)),
            h('label', { class: 'check' }, f.active, 'Active'),
            err,
            h('div', { class: 'row end gap' }, h('button', { class: 'btn', onclick: () => close() }, 'Cancel'), go)
          );
        });
      }
      async function load() {
        let rows;
        try {
          rows = (await get('/api/admin/coupons')).coupons;
        } catch (e) {
          return A.fail(e);
        }
        if (!rows.length)
          return mount(list, h('div', { class: 'empty' }, 'No coupons yet. Cashiers can apply a coupon code when generating a bill.'));
        mount(
          list,
          h(
            'table',
            { class: 'tbl' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Code', 'Discount', 'Rules', 'Used', ''].map((x) => h('th', null, x))
              )
            ),
            h(
              'tbody',
              null,
              rows.map((c) =>
                h(
                  'tr',
                  null,
                  h('td', null, h('span', { class: 'bold' }, c.code), ' ', c.active ? null : h('span', { class: 'badge gray' }, 'off')),
                  h('td', null, c.type === 'PERCENT' ? c.value + '%' : money(c.value)),
                  h(
                    'td',
                    { class: 'small muted' },
                    [
                      c.minAmount ? 'min ' + money(c.minAmount) : '',
                      c.maxDiscount ? 'max ' + money(c.maxDiscount) : '',
                      c.validUntil ? 'until ' + c.validUntil : '',
                    ]
                      .filter(Boolean)
                      .join(' · ') || 'No conditions'
                  ),
                  h('td', null, c.usedCount + (c.usageLimit ? ' / ' + c.usageLimit : '')),
                  h(
                    'td',
                    { class: 'r' },
                    h('button', { class: 'btn small', onclick: () => edit(c) }, 'Edit'),
                    ' ',
                    h(
                      'button',
                      {
                        class: 'btn small',
                        onclick: async () => {
                          if (!(await confirmDialog('Delete coupon?', c.code, 'Delete', true))) return;
                          await A.run(() => del('/api/admin/coupons/' + c.id));
                          load();
                        },
                      },
                      'Delete'
                    )
                  )
                )
              )
            )
          )
        );
      }
      load();
      return {};
    },
  });

  // ================================================================== tables setup & QR printing
  function printNode(node, waitFor) {
    const area = document.getElementById('print-area');
    mount(area, node);
    const imgs = Array.from(area.querySelectorAll('img'));
    Promise.all(
      imgs.map((im) =>
        im.complete
          ? Promise.resolve()
          : new Promise((r) => {
              im.onload = r;
              im.onerror = r;
            })
      )
    ).then(() => {
      const cleanup = () => {
        mount(area);
        window.removeEventListener('afterprint', cleanup);
      };
      window.addEventListener('afterprint', cleanup);
      setTimeout(() => window.print(), 150);
    });
    void waitFor;
  }

  A.register({
    id: 'setup',
    label: 'Tables & QR',
    title: 'Tables & QR code',
    icon: '🔳',
    perm: 'tables.manage',
    async render(container) {
      const url = A.system.appUrl + '/order';
      const local = /localhost|127\.0\.0\.1/.test(url);
      const list = h('div', { class: 'card scroll-x' });
      let tables = [];
      const qrCard = h(
        'div',
        { class: 'card mb' },
        h(
          'div',
          { class: 'row wrap gap', style: { alignItems: 'flex-start' } },
          h('img', { class: 'qrpreview', src: '/qr.svg', alt: 'Master QR code for all tables' }),
          h(
            'div',
            { class: 'grow', style: { minWidth: '240px' } },
            h('h3', null, 'One QR code for every table'),
            h(
              'p',
              { class: 'muted' },
              'Print the same QR code on every table stand. Guests scan it, tap their table number, and order. Print it once; it never changes.'
            ),
            h('p', null, h('b', null, 'Links to: '), h('a', { href: url, target: '_blank', rel: 'noopener' }, url)),
            local
              ? h(
                  'div',
                  { class: 'notice danger', style: { margin: '8px 0' } },
                  'This QR points to "localhost", which will not work on guests’ phones. Set APP_URL to your real website address in the server settings, restart, and print the QR afterwards.'
                )
              : null,
            h(
              'div',
              { class: 'row wrap gap-s' },
              h('a', { class: 'btn', href: '/qr.svg', download: 'table-qr.svg' }, 'Download SVG'),
              h('a', { class: 'btn', href: '/qr.png', download: 'table-qr.png' }, 'Download PNG'),
              h('button', { class: 'btn', onclick: () => printStands(false, null) }, 'Print one poster')
            )
          )
        )
      );
      mount(
        container,
        qrCard,
        h(
          'div',
          { class: 'row wrap gap mb' },
          h('button', { class: 'btn primary', onclick: () => editTable(null) }, '+ Add table'),
          h(
            'button',
            {
              class: 'btn',
              onclick: () =>
                printStands(
                  true,
                  tables.filter((t) => t.active)
                ),
            },
            '🖨 Print table stands'
          ),
          h('button', { class: 'btn', onclick: regen }, 'New random PINs')
        ),
        list
      );

      function printStands(many, selected) {
        const name = A.system.restaurantName;
        if (!many) {
          const poster = h(
            'div',
            { class: 'standgrid' },
            h(
              'div',
              { class: 'stand' },
              h('div', { class: 'rn' }, name),
              h('div', { class: 'sc' }, 'Scan to order & pay'),
              h('img', { src: '/qr.svg', alt: '' }),
              h('div', { class: 'tl' }, 'Then choose your table'),
              h('div', { class: 'url' }, url)
            )
          );
          return printNode(poster);
        }
        openModal('Print table stands', (close) => {
          const showPin = h('input', { type: 'checkbox', checked: false });
          return h(
            'div',
            null,
            h(
              'p',
              { class: 'muted' },
              `A stand is printed for each of your ${selected.length} active tables: the same QR code plus a large table number. Cut and fold, or slot into an acrylic holder.`
            ),
            h('label', { class: 'check' }, showPin, 'Also print each table’s PIN (used when the PIN check is turned on)'),
            h(
              'div',
              { class: 'row end gap mt' },
              h('button', { class: 'btn', onclick: () => close() }, 'Cancel'),
              h(
                'button',
                {
                  class: 'btn primary',
                  onclick: () => {
                    close();
                    printNode(
                      h(
                        'div',
                        { class: 'standgrid' },
                        selected.map((t) =>
                          h(
                            'div',
                            { class: 'stand' },
                            h('div', { class: 'rn' }, name),
                            h('div', { class: 'sc' }, 'Scan to order & pay'),
                            h('img', { src: '/qr.svg', alt: '' }),
                            h('div', null, h('div', { class: 'tl' }, 'Table'), h('div', { class: 'tn' }, t.number)),
                            showPin.checked && t.pin ? h('div', { class: 'pin' }, 'PIN ' + t.pin) : h('div', { class: 'url' }, url)
                          )
                        )
                      )
                    );
                  },
                },
                'Print'
              )
            )
          );
        });
      }

      async function regen() {
        if (
          !(await confirmDialog(
            'Generate new PINs?',
            'Every table gets a new random 4-digit PIN. If you print PINs on the stands, reprint them.',
            'Generate'
          ))
        )
          return;
        await A.run(() => post('/api/admin/tables/pins/regenerate'), 'New PINs created');
        load();
      }
      function editTable(t) {
        openModal(t ? 'Edit table ' + t.number : 'Add table', (close) => {
          const f = {
            number: h('input', { type: 'text', maxlength: 20, value: t ? t.number : '' }),
            seats: h('input', { type: 'number', min: 1, max: 100, value: t ? t.seats : 4 }),
            section: h('input', { type: 'text', maxlength: 40, value: t ? t.section : '', placeholder: 'Indoor, Patio, Rooftop...' }),
            pin: h('input', {
              type: 'text',
              inputmode: 'numeric',
              maxlength: 4,
              value: t ? t.pin || '' : '',
              placeholder: 'Random if empty',
            }),
            active: h('input', { type: 'checkbox', checked: t ? t.active : true }),
          };
          const err = h('div', { class: 'err', role: 'alert' });
          const go = h('button', { class: 'btn primary' }, 'Save');
          go.addEventListener('click', async () => {
            const body = {
              number: f.number.value.trim(),
              seats: Number(f.seats.value) || 4,
              section: f.section.value.trim(),
              active: f.active.checked,
            };
            if (!body.number) return (err.textContent = 'Enter the table number or name.');
            if (f.pin.value.trim()) body.pin = f.pin.value.trim();
            else if (t) body.pin = null;
            go.disabled = true;
            try {
              if (t) await put('/api/admin/tables/' + t.id, body);
              else await post('/api/admin/tables', body);
              toast('Saved', 'success');
              close();
              load();
            } catch (e) {
              err.textContent = e.message;
              go.disabled = false;
            }
          });
          return h(
            'div',
            null,
            h('div', { class: 'grid2' }, field('Table number / name', f.number), field('Seats', f.seats)),
            field('Section', f.section),
            field('PIN (4 digits)', f.pin, 'Optional. Guests can enter it to skip staff confirmation.'),
            h('label', { class: 'check' }, f.active, 'In use'),
            err,
            h('div', { class: 'row end gap' }, h('button', { class: 'btn', onclick: () => close() }, 'Cancel'), go)
          );
        });
      }
      async function load() {
        try {
          tables = (await get('/api/admin/tables/manage')).tables;
        } catch (e) {
          return A.fail(e);
        }
        if (!tables.length) return mount(list, h('div', { class: 'empty' }, 'No tables yet.'));
        mount(
          list,
          h(
            'table',
            { class: 'tbl' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Table', 'Seats', 'Section', 'PIN', 'Status', ''].map((x) => h('th', null, x))
              )
            ),
            h(
              'tbody',
              null,
              tables.map((t) =>
                h(
                  'tr',
                  null,
                  h('td', { class: 'bold' }, t.number),
                  h('td', null, t.seats),
                  h('td', null, t.section || '—'),
                  h('td', null, h('code', null, t.pin || '—')),
                  h('td', null, h('span', { class: 'badge ' + (t.active ? 'ok' : 'gray') }, t.active ? 'In use' : 'Off')),
                  h(
                    'td',
                    { class: 'r' },
                    h('button', { class: 'btn small', onclick: () => editTable(t) }, 'Edit'),
                    ' ',
                    h(
                      'button',
                      {
                        class: 'btn small',
                        onclick: async () => {
                          if (
                            !(await confirmDialog(
                              'Remove table ' + t.number + '?',
                              'Tables with history are switched off instead of deleted.',
                              'Remove',
                              true
                            ))
                          )
                            return;
                          const r = await A.run(() => del('/api/admin/tables/' + t.id));
                          if (r) toast(r.disabled ? 'Table switched off' : 'Table removed', 'success');
                          load();
                        },
                      },
                      'Remove'
                    )
                  )
                )
              )
            )
          )
        );
      }
      load();
      return {};
    },
  });

  // ================================================================== staff
  A.register({
    id: 'staff',
    label: 'Staff',
    title: 'Staff accounts',
    icon: '👥',
    perm: 'users.manage',
    async render(container) {
      const ROLE_HELP = {
        OWNER: 'Everything, including staff accounts',
        ADMIN: 'Everything except staff accounts',
        CASHIER: 'Orders, billing, payments, small discounts',
        WAITER: 'Orders and tables, no prices or totals',
        KITCHEN: 'Sees and updates orders only',
      };
      const list = h('div', { class: 'card scroll-x' });
      mount(
        container,
        h('div', { class: 'row mb' }, h('button', { class: 'btn primary', onclick: () => edit(null) }, '+ Add staff member')),
        list
      );
      function edit(u) {
        openModal(u ? 'Edit ' + u.name : 'Add staff member', (close) => {
          const f = {
            name: h('input', { type: 'text', maxlength: 60, value: u ? u.name : '' }),
            email: h('input', { type: 'email', maxlength: 120, value: u ? u.email : '', autocomplete: 'off' }),
            role: h(
              'select',
              null,
              Object.keys(ROLE_HELP).map((r) =>
                h('option', { value: r, selected: u ? u.role === r : r === 'WAITER' }, r.charAt(0) + r.slice(1).toLowerCase())
              )
            ),
            pass: h('input', {
              type: 'password',
              autocomplete: 'new-password',
              placeholder: u ? 'Leave empty to keep the current password' : 'At least 8 characters',
            }),
            active: h('input', { type: 'checkbox', checked: u ? u.active : true }),
          };
          const help = h('div', { class: 'hint' }, ROLE_HELP[f.role.value]);
          f.role.addEventListener('change', () => (help.textContent = ROLE_HELP[f.role.value]));
          const err = h('div', { class: 'err', role: 'alert' });
          const go = h('button', { class: 'btn primary' }, 'Save');
          go.addEventListener('click', async () => {
            const body = { name: f.name.value.trim(), email: f.email.value.trim(), role: f.role.value, active: f.active.checked };
            if (f.pass.value) body.password = f.pass.value;
            if (!u && !body.password) return (err.textContent = 'Set a password of at least 8 characters.');
            go.disabled = true;
            try {
              if (u) await put('/api/admin/users/' + u.id, body);
              else await post('/api/admin/users', body);
              toast('Saved', 'success');
              close();
              load();
            } catch (e) {
              err.textContent = e.message;
              go.disabled = false;
            }
          });
          return h(
            'div',
            null,
            field('Full name', f.name),
            field('Email (used to sign in)', f.email),
            field('Role', f.role, null),
            help,
            field(u ? 'New password' : 'Password', f.pass),
            h('label', { class: 'check' }, f.active, 'Can sign in'),
            err,
            h('div', { class: 'row end gap' }, h('button', { class: 'btn', onclick: () => close() }, 'Cancel'), go)
          );
        });
      }
      async function load() {
        let rows;
        try {
          rows = (await get('/api/admin/users')).users;
        } catch (e) {
          return A.fail(e);
        }
        mount(
          list,
          h(
            'table',
            { class: 'tbl' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Name', 'Role', 'Last sign-in', 'Status', ''].map((x) => h('th', null, x))
              )
            ),
            h(
              'tbody',
              null,
              rows.map((u) =>
                h(
                  'tr',
                  null,
                  h('td', null, h('div', { class: 'bold' }, u.name), h('div', { class: 'muted small' }, u.email)),
                  h('td', null, h('span', { class: 'badge' }, u.role.charAt(0) + u.role.slice(1).toLowerCase())),
                  h('td', { class: 'small muted' }, u.lastLoginAt ? ago(u.lastLoginAt) : 'Never'),
                  h('td', null, h('span', { class: 'badge ' + (u.active ? 'ok' : 'gray') }, u.active ? 'Active' : 'Disabled')),
                  h(
                    'td',
                    { class: 'r' },
                    h('button', { class: 'btn small', onclick: () => edit(u) }, 'Edit'),
                    ' ',
                    u.id !== A.user.id && u.active
                      ? h(
                          'button',
                          {
                            class: 'btn small',
                            onclick: async () => {
                              if (
                                !(await confirmDialog(
                                  'Disable ' + u.name + '?',
                                  'They will be signed out and will not be able to sign in again.',
                                  'Disable',
                                  true
                                ))
                              )
                                return;
                              await A.run(() => del('/api/admin/users/' + u.id), 'Account disabled');
                              load();
                            },
                          },
                          'Disable'
                        )
                      : null
                  )
                )
              )
            )
          )
        );
      }
      load();
      return {};
    },
  });

  // ================================================================== settings
  A.register({
    id: 'settings',
    label: 'Settings',
    title: 'Settings',
    icon: '⚙️',
    perm: 'settings.manage',
    async render(container) {
      const r = await get('/api/admin/settings');
      const s = r.settings;
      A.settings = s;
      const F = {};
      const text = (key, props) => (F[key] = h('input', { type: 'text', value: s[key] ?? '', ...props }));
      const num = (key, props) => (F[key] = h('input', { type: 'number', value: s[key] ?? '', inputmode: 'decimal', ...props }));
      const sel = (key, opts) =>
        (F[key] = h(
          'select',
          null,
          opts.map(([v, l]) => h('option', { value: v, selected: String(s[key]) === v }, l))
        ));
      const chk = (key) => (F[key] = h('input', { type: 'checkbox', checked: s[key] === '1' }));
      const yesno = (key) =>
        (F[key] = h(
          'select',
          null,
          h('option', { value: '1', selected: s[key] === '1' }, 'Yes'),
          h('option', { value: '0', selected: s[key] !== '1' }, 'No')
        ));

      const mode = A.system.paymentMode;
      const payStatus =
        mode === 'razorpay'
          ? h(
              'div',
              { class: 'notice ok', style: { margin: '0 0 12px' } },
              'Razorpay is connected. UPI, cards, net banking and wallets are accepted online.'
            )
          : mode === 'demo'
            ? h(
                'div',
                { class: 'notice', style: { margin: '0 0 12px' } },
                'Demo payments are ON. No real money moves. Add your Razorpay keys on the server (see README) to accept real payments.'
              )
            : h(
                'div',
                { class: 'notice danger', style: { margin: '0 0 12px' } },
                'Online payments are OFF. Guests can still pay at the counter. Add your Razorpay keys on the server to turn them on.'
              );

      const geoBtn = h(
        'button',
        {
          class: 'btn small',
          type: 'button',
          onclick: () => {
            if (!navigator.geolocation) return UI.fail(new Error('Location is not available in this browser.'));
            navigator.geolocation.getCurrentPosition(
              (p) => {
                F.geo_lat.value = p.coords.latitude.toFixed(6);
                F.geo_lng.value = p.coords.longitude.toFixed(6);
                toast('Location filled in. Remember to save.', 'success');
              },
              () => UI.fail(new Error('Could not get your location. Allow location access or type it in.')),
              { enableHighAccuracy: true, timeout: 10000 }
            );
          },
        },
        '📍 Use my current location'
      );

      const section = (title, ...kids) => h('div', { class: 'card mb' }, h('h3', { style: { marginBottom: '12px' } }, title), kids);
      const msg = h('div', { class: 'err', role: 'alert' });
      const save = h('button', { class: 'btn primary' }, 'Save settings');
      save.addEventListener('click', async () => {
        msg.textContent = '';
        const body = {};
        for (const [k, el] of Object.entries(F)) body[k] = el.type === 'checkbox' ? (el.checked ? '1' : '0') : String(el.value).trim();
        save.disabled = true;
        try {
          await put('/api/admin/settings', body);
          A.settings = { ...s, ...body };
          toast('Settings saved', 'success');
        } catch (e) {
          msg.textContent = e.message;
        }
        save.disabled = false;
      });

      mount(
        container,
        section(
          'Restaurant details (printed on bills)',
          h(
            'div',
            { class: 'grid2' },
            field('Restaurant name', text('restaurant_name', { maxlength: 60 })),
            field('Tagline', text('tagline', { maxlength: 100 }))
          ),
          field('Address', text('address', { maxlength: 200 })),
          h(
            'div',
            { class: 'grid3' },
            field('Phone', text('phone', { maxlength: 30 })),
            field('GSTIN', text('gstin', { maxlength: 15, placeholder: '27AAAAA0000A1Z5' })),
            field('FSSAI licence no.', text('fssai', { maxlength: 20 }))
          ),
          field('Message at the bottom of bills', text('footer_note', { maxlength: 120 }))
        ),
        section(
          'Tax, discounts and tips',
          h(
            'div',
            { class: 'grid3' },
            field(
              'GST rate (%)',
              num('gst_rate', { min: 0, max: 40, step: '0.01' }),
              'Total GST, split equally into CGST and SGST. Confirm the correct rate with your accountant.'
            ),
            field('Menu prices already include GST?', yesno('prices_include_tax'), 'Choose Yes if your menu prices are final prices.'),
            field(
              'Service charge (%)',
              num('service_charge_pct', { min: 0, max: 25, step: '0.01' }),
              '0 to turn off. Must be disclosed to guests.'
            )
          ),
          h(
            'div',
            { class: 'grid2' },
            field('Cashier maximum discount (%)', num('cashier_max_discount_pct', { min: 0, max: 100 })),
            field('Tip choices shown to guests (%)', text('tip_presets', { placeholder: '5,10,15' }))
          )
        ),
        section(
          'Ordering and table checks (single QR for all tables)',
          h(
            'div',
            { class: 'grid2' },
            field(
              'Accept orders from guests',
              yesno('accept_orders'),
              'Turn off to pause ordering, for example when the kitchen is overloaded.'
            ),
            field(
              'Staff must confirm the first order of each table',
              yesno('require_confirmation'),
              'Recommended. Stops wrong-table and prank orders.'
            )
          ),
          h(
            'div',
            { class: 'grid2' },
            field('Always require the table PIN', yesno('require_pin'), 'Guests must enter the PIN printed on their table.'),
            field('Unconfirmed orders expire after (minutes)', num('unconfirmed_expiry_minutes', { min: 1, max: 120 }))
          ),
          h(
            'div',
            { class: 'grid3' },
            field(
              'Location check',
              sel('geo_mode', [
                ['off', 'Off'],
                ['trust', 'Trust guests who are nearby'],
                ['strict', 'Only allow guests inside the restaurant'],
              ])
            ),
            field('Latitude', num('geo_lat', { step: 'any' })),
            field('Longitude', num('geo_lng', { step: 'any' }))
          ),
          h(
            'div',
            { class: 'grid2' },
            field('Allowed distance (metres)', num('geo_radius_m', { min: 20, max: 5000 })),
            h('div', { style: { paddingTop: '22px' } }, geoBtn)
          ),
          field('Close empty tables after (minutes)', num('abandon_minutes', { min: 5, max: 1440 }))
        ),
        section(
          'Online payments',
          payStatus,
          h(
            'div',
            { class: 'grid2' },
            field(
              'Your UPI ID (optional)',
              text('upi_vpa', { placeholder: 'restaurant@bank' }),
              'Shows a UPI QR to guests. Payments go straight to you, so staff must mark the bill as paid.'
            ),
            field('UPI account name', text('upi_name', { maxlength: 60 }))
          ),
          h(
            'p',
            { class: 'hint' },
            'Razorpay webhook URL (add this in the Razorpay dashboard): ',
            h('code', null, A.system.appUrl + '/api/webhooks/razorpay'),
            A.system.webhookConfigured ? ' — secret configured' : ' — secret NOT configured yet'
          )
        ),
        section(
          'Table booking and time zone',
          h(
            'div',
            { class: 'grid3' },
            field('Allow online bookings', yesno('reservation_enabled')),
            field('Largest online group', num('reservation_max_party', { min: 1, max: 200 })),
            field('Time zone', text('timezone', { placeholder: 'Asia/Kolkata' }))
          )
        ),
        msg,
        h('div', { class: 'row end' }, save)
      );
      return {};
    },
  });

  // ================================================================== activity log
  A.register({
    id: 'activity',
    label: 'Activity',
    title: 'Activity log',
    icon: '📜',
    perm: 'audit.view',
    async render(container) {
      const box = h('div', { class: 'card scroll-x' });
      mount(
        container,
        h('p', { class: 'muted' }, 'The last 200 important actions: discounts, refunds, price changes, cancellations and sign-ins.'),
        box
      );
      async function load() {
        let rows;
        try {
          rows = (await get('/api/admin/audit')).entries;
        } catch (e) {
          return A.fail(e);
        }
        if (!rows.length) return mount(box, h('div', { class: 'empty' }, 'Nothing recorded yet.'));
        mount(
          box,
          h(
            'table',
            { class: 'tbl' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['When', 'Who', 'Action', 'Details'].map((x) => h('th', null, x))
              )
            ),
            h(
              'tbody',
              null,
              rows.map((e) =>
                h(
                  'tr',
                  null,
                  h('td', { class: 'small muted', style: { whiteSpace: 'nowrap' } }, dateTime(e.createdAt)),
                  h('td', null, e.user || 'system'),
                  h('td', null, h('code', null, e.action), e.entityId ? h('span', { class: 'muted small' }, ' #' + e.entityId) : null),
                  h('td', { class: 'small muted', style: { wordBreak: 'break-word' } }, e.detail || '')
                )
              )
            )
          )
        );
      }
      load();
      return { onLive: load };
    },
  });

  // ================================================================== account
  A.register({
    id: 'account',
    label: 'My account',
    title: 'My account',
    icon: '🔑',
    async render(container) {
      const cur = h('input', { type: 'password', autocomplete: 'current-password' });
      const next = h('input', { type: 'password', autocomplete: 'new-password', placeholder: 'At least 8 characters' });
      const again = h('input', { type: 'password', autocomplete: 'new-password' });
      const err = h('div', { class: 'err', role: 'alert' });
      const go = h('button', { class: 'btn primary' }, 'Change password');
      go.addEventListener('click', async () => {
        err.textContent = '';
        if (next.value.length < 8) return (err.textContent = 'The new password needs at least 8 characters.');
        if (next.value !== again.value) return (err.textContent = 'The two new passwords do not match.');
        go.disabled = true;
        try {
          await post('/api/admin/password', { current: cur.value, next: next.value });
          toast('Password changed', 'success');
          cur.value = next.value = again.value = '';
        } catch (e) {
          err.textContent = e.message;
        }
        go.disabled = false;
      });
      mount(
        container,
        h(
          'div',
          { class: 'card', style: { maxWidth: '420px' } },
          h('h3', { style: { marginBottom: '4px' } }, A.user.name),
          h('p', { class: 'muted' }, A.user.email + ' · ' + A.user.role.charAt(0) + A.user.role.slice(1).toLowerCase()),
          field('Current password', cur),
          field('New password', next),
          field('Repeat new password', again),
          err,
          go
        )
      );
      return {};
    },
  });
})();
