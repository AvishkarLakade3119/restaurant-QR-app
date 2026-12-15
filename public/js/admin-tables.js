/* Tables floor view, table session (orders + billing + payments) and bill history. */
(function () {
  'use strict';
  const A = window.Admin;
  const { h, mount, get, post, patch, money, rupeesToPaise, openModal, confirmDialog, promptDialog, toast, ago, clock, dateTime, vegDot } =
    UI;

  const STATUS_TYPE = { NEEDS_CONFIRMATION: 'warn', PLACED: 'info', PREPARING: 'warn', READY: 'ok', SERVED: 'gray', CANCELLED: 'danger' };
  const STATUS_LABEL = {
    NEEDS_CONFIRMATION: 'Needs confirmation',
    PLACED: 'New',
    PREPARING: 'Preparing',
    READY: 'Ready',
    SERVED: 'Served',
    CANCELLED: 'Cancelled',
  };
  const METHOD_LABEL = {
    CASH: 'Cash',
    UPI: 'UPI',
    CARD: 'Card',
    NETBANKING: 'Net banking',
    WALLET: 'Wallet',
    ONLINE: 'Online',
    OTHER: 'Other',
  };
  A.METHOD_LABEL = METHOD_LABEL;

  const isKitchen = () => A.user.role === 'KITCHEN';

  // ================================================================== bill breakdown (shared)
  function billBreakdown(b) {
    const row = (l, r, cls) => h('div', { class: 'kv ' + (cls || '') }, h('span', null, l), h('span', null, r));
    return h(
      'div',
      null,
      b.lines.map((l) =>
        row(`${l.qty} × ${l.name}${l.options.length ? ' (' + l.options.map((o) => o.choice).join(', ') + ')' : ''}`, money(l.amount))
      ),
      h('hr', { style: { border: 0, borderTop: '1px dashed var(--line)', margin: '8px 0' } }),
      row('Subtotal', money(b.subtotal, { always2: true })),
      b.discount > 0 ? row(b.discountLabel || 'Discount', '−' + money(b.discount, { always2: true })) : null,
      b.serviceCharge > 0 ? row('Service charge', money(b.serviceCharge, { always2: true })) : null,
      b.pricesIncludeTax ? row('Taxable value', money(b.taxable, { always2: true })) : null,
      b.cgst + b.sgst > 0 ? row(`CGST ${b.gstRate / 2}%`, money(b.cgst, { always2: true })) : null,
      b.cgst + b.sgst > 0 ? row(`SGST ${b.gstRate / 2}%`, money(b.sgst, { always2: true })) : null,
      b.tip > 0 ? row('Tip', money(b.tip, { always2: true })) : null,
      b.roundOff !== 0 ? row('Round off', (b.roundOff < 0 ? '−' : '') + money(Math.abs(b.roundOff), { always2: true })) : null,
      row('Total', money(b.total), 'total')
    );
  }
  A.billBreakdown = billBreakdown;

  async function refundDialog(payment, onDone) {
    const refundable = payment.amount - (payment.refunded || 0);
    if (refundable <= 0) return toast('This payment is already fully refunded', 'error');
    openModal('Refund ' + (METHOD_LABEL[payment.method] || payment.method) + ' payment', (close) => {
      const amount = h('input', { type: 'number', step: '0.01', min: '0.01', value: (refundable / 100).toFixed(2), inputmode: 'decimal' });
      const reason = h('input', { type: 'text', maxlength: 200, placeholder: 'Reason (recommended)' });
      const err = h('div', { class: 'err', role: 'alert' });
      const go = h('button', { class: 'btn danger' }, 'Refund');
      go.addEventListener('click', async () => {
        const p = rupeesToPaise(amount.value);
        if (!Number.isFinite(p) || p <= 0 || p > refundable)
          return (err.textContent = `Enter an amount up to ${money(refundable, { always2: true })}.`);
        go.disabled = true;
        try {
          const r = await post(`/api/admin/payments/${payment.id}/refund`, { amount: p, reason: reason.value.trim() || undefined });
          toast(r.status === 'SUCCESS' ? 'Refund recorded' : 'Refund started with the gateway', 'success');
          close();
          if (onDone) onDone();
        } catch (e) {
          err.textContent = e.message;
          go.disabled = false;
        }
      });
      return h(
        'div',
        null,
        h(
          'p',
          { class: 'muted small' },
          payment.gateway === 'RAZORPAY'
            ? 'The money goes back to the customer through the payment gateway.'
            : 'Record that you have returned this amount to the customer.'
        ),
        h('label', { class: 'field' }, h('span', null, `Amount (up to ${money(refundable, { always2: true })})`), amount),
        h('label', { class: 'field' }, h('span', null, 'Reason'), reason),
        err,
        h('div', { class: 'row end gap' }, h('button', { class: 'btn', onclick: () => close() }, 'Cancel'), go)
      );
    });
  }

  function paymentsList(b, reload) {
    if (!b.payments.length) return null;
    return h(
      'div',
      { class: 'panel' },
      h('h3', null, 'Payments received'),
      b.payments.map((p) =>
        h(
          'div',
          { class: 'row between gap', style: { padding: '4px 0' } },
          h(
            'div',
            null,
            h('span', { class: 'bold' }, METHOD_LABEL[p.method] || p.method),
            ' ',
            h(
              'span',
              { class: 'muted small' },
              (p.gateway === 'RAZORPAY' ? 'online' : p.gateway === 'DEMO' ? 'demo' : 'at counter') +
                (p.reference ? ' · ' + p.reference : '') +
                (p.paidAt ? ' · ' + clock(p.paidAt) : '') +
                (p.receivedBy ? ' · ' + p.receivedBy : '')
            )
          ),
          h(
            'div',
            { class: 'row gap-s' },
            h('span', { class: 'bold' }, money(p.amount, { always2: true })),
            p.refunded ? h('span', { class: 'badge warn' }, 'refunded ' + money(p.refunded)) : null,
            A.can('payments.refund') && p.amount - (p.refunded || 0) > 0
              ? h('button', { class: 'btn small', onclick: () => refundDialog(p, reload) }, 'Refund')
              : null
          )
        )
      )
    );
  }
  A.paymentsList = paymentsList;

  // ================================================================== bill form & payment form
  function billForm(session, onDone) {
    openModal('Generate bill · Table ' + session.tableNumber, (close) => {
      const svcPct = Number((A.settings && A.settings.service_charge_pct) || 0);
      const canDiscount = A.can('bills.discount');
      const dtype = h(
        'select',
        null,
        h('option', { value: '' }, 'No discount'),
        h('option', { value: 'PERCENT' }, 'Percent (%)'),
        h('option', { value: 'FLAT' }, 'Flat amount (₹)')
      );
      const dval = h('input', { type: 'number', min: '0', step: '0.01', inputmode: 'decimal', placeholder: 'Value' });
      const coupon = h('input', { type: 'text', maxlength: 40, placeholder: 'Coupon code (optional)', autocapitalize: 'characters' });
      const svc = h('input', { type: 'checkbox', checked: svcPct > 0 });
      const tip = h('input', { type: 'number', min: '0', step: '1', inputmode: 'decimal', placeholder: '0' });
      const err = h('div', { class: 'err', role: 'alert' });
      const go = h('button', { class: 'btn primary' }, 'Generate bill');
      const limit = A.user.role === 'CASHIER' ? Number((A.settings && A.settings.cashier_max_discount_pct) || 10) : null;
      go.addEventListener('click', async () => {
        err.textContent = '';
        const body = {};
        if (canDiscount) {
          if (coupon.value.trim()) body.couponCode = coupon.value.trim();
          if (dtype.value) {
            const v = Number(dval.value);
            if (!Number.isFinite(v) || v <= 0) return (err.textContent = 'Enter the discount value.');
            body.discount = dtype.value === 'PERCENT' ? { type: 'PERCENT', value: v } : { type: 'FLAT', value: Math.round(v * 100) };
          }
          if (body.couponCode && body.discount) return (err.textContent = 'Use either a coupon or a discount, not both.');
        }
        if (svcPct > 0) body.applyService = svc.checked;
        if (tip.value) body.tip = Math.max(0, Math.round(Number(tip.value) * 100));
        go.disabled = true;
        try {
          await post(`/api/admin/sessions/${session.id}/bill`, body);
          toast('Bill generated', 'success');
          close();
          onDone();
        } catch (e) {
          err.textContent = e.message;
          go.disabled = false;
        }
      });
      return h(
        'div',
        null,
        h('div', { class: 'kv' }, h('span', null, 'Items total'), h('b', null, money(session.estimate, { always2: true }))),
        canDiscount
          ? h(
              'div',
              { class: 'grid2 mt' },
              h('label', { class: 'field' }, h('span', null, 'Discount'), dtype),
              h('label', { class: 'field' }, h('span', null, 'Value'), dval)
            )
          : null,
        canDiscount ? h('label', { class: 'field' }, h('span', null, 'Coupon'), coupon) : null,
        limit !== null && canDiscount
          ? h('p', { class: 'hint', style: { marginTop: '-6px' } }, `Cashiers can discount up to ${limit}%.`)
          : null,
        svcPct > 0 ? h('label', { class: 'check' }, svc, h('span', null, `Add service charge (${svcPct}%)`)) : null,
        h('label', { class: 'field' }, h('span', null, 'Tip (₹, optional)'), tip),
        h('p', { class: 'hint' }, 'GST is added automatically using the rate in Settings.'),
        err,
        h('div', { class: 'row end gap' }, h('button', { class: 'btn', onclick: () => close() }, 'Cancel'), go)
      );
    });
  }

  function paymentForm(bill, onDone) {
    const wrap = h('div', { class: 'panel' }, h('h3', null, 'Take payment · ' + money(bill.remaining, { always2: true }) + ' due'));
    let method = 'CASH';
    const chipsBox = h('div', { class: 'paymethods' });
    const amount = h('input', {
      type: 'number',
      step: '0.01',
      min: '0.01',
      inputmode: 'decimal',
      value: (bill.remaining / 100).toFixed(2),
      'aria-label': 'Amount received in rupees',
    });
    const ref = h('input', { type: 'text', maxlength: 80, placeholder: 'Reference / last 4 digits (optional)' });
    const changeEl = h('div', { class: 'bold', style: { color: 'var(--ok)', margin: '4px 0' } });
    const err = h('div', { class: 'err', role: 'alert' });
    const go = h('button', { class: 'btn ok block' }, 'Record payment');
    const drawChips = () =>
      mount(
        chipsBox,
        ['CASH', 'UPI', 'CARD', 'NETBANKING', 'WALLET', 'OTHER'].map((m) =>
          h(
            'button',
            {
              class: 'chip' + (method === m ? ' on' : ''),
              type: 'button',
              onclick: () => {
                method = m;
                drawChips();
                upd();
              },
            },
            METHOD_LABEL[m]
          )
        )
      );
    const amountLabel = h('span', null, 'Cash received (₹)');
    const upd = () => {
      const p = rupeesToPaise(amount.value);
      const change = method === 'CASH' && Number.isFinite(p) ? p - bill.remaining : 0;
      changeEl.textContent = change > 0 ? `Return change: ${money(change, { always2: true })}` : '';
      ref.classList.toggle('hidden', method === 'CASH');
      amountLabel.textContent = method === 'CASH' ? 'Cash received (₹)' : 'Amount (₹)';
    };
    amount.addEventListener('input', upd);
    go.addEventListener('click', async () => {
      err.textContent = '';
      const p = rupeesToPaise(amount.value);
      if (!Number.isFinite(p) || p <= 0) return (err.textContent = 'Enter the amount received.');
      if (method !== 'CASH' && p > bill.remaining) return (err.textContent = 'That is more than the amount due.');
      go.disabled = true;
      try {
        const r = await post(`/api/admin/bills/${bill.id}/payments`, { method, amount: p, reference: ref.value.trim() || undefined });
        if (r.paidNow) {
          toast('Bill fully paid. Table closed.', 'success');
          if (r.change > 0)
            openModal(
              'Give change',
              (close) =>
                h(
                  'div',
                  { class: 'center' },
                  h('p', { class: 'muted' }, 'Return to the customer'),
                  h('div', { style: { fontSize: '40px', fontWeight: 850 } }, money(r.change, { always2: true })),
                  h('button', { class: 'btn primary', onclick: () => close() }, 'Done')
                ),
              { noFocus: true }
            );
        } else
          toast(`Recorded ${money(r.applied, { always2: true })}. ${money(r.bill.remaining, { always2: true })} still due.`, 'success');
        onDone();
      } catch (e) {
        err.textContent = e.message;
        go.disabled = false;
      }
    });
    drawChips();
    upd();
    wrap.append(
      chipsBox,
      h('label', { class: 'field' }, amountLabel, amount),
      ref,
      changeEl,
      err,
      go,
      h('p', { class: 'hint' }, 'To split a bill, record each person’s payment one after another.')
    );
    return wrap;
  }

  // ================================================================== staff order picker
  async function orderPicker(getSessionId, tableNumber, onDone) {
    let menu;
    try {
      menu = await get('/api/admin/menu');
    } catch (e) {
      return A.fail(e);
    }
    const cats = menu.categories.filter((c) => c.active);
    const items = menu.items.filter((i) => i.active && i.available && cats.some((c) => c.id === i.categoryId));
    const cart = [];
    openModal(
      'Add items · Table ' + tableNumber,
      (close) => {
        const search = h('input', { type: 'search', placeholder: 'Search the menu', 'aria-label': 'Search the menu' });
        const list = h('div', { style: { maxHeight: '48vh', overflowY: 'auto', margin: '8px 0' } });
        const summary = h('div', { class: 'panel', style: { marginTop: '8px' } });
        const note = h('input', { type: 'text', maxlength: 200, placeholder: 'Note for the kitchen (optional)' });
        const err = h('div', { class: 'err', role: 'alert' });
        const send = h('button', { class: 'btn primary' }, 'Send to kitchen');
        const lineKey = (l) =>
          l.itemId +
          '#' +
          l.options
            .map((o) => o.group + ':' + o.choice)
            .sort()
            .join('|') +
          '#' +
          l.notes;
        const addLine = (item, options, notes, qty = 1) => {
          const line = { itemId: item.id, name: item.name, options, notes: notes || '', qty };
          const ex = cart.find((l) => lineKey(l) === lineKey(line));
          if (ex) ex.qty = Math.min(20, ex.qty + qty);
          else cart.push(line);
          drawSummary();
        };
        const drawList = () => {
          const q = search.value.trim().toLowerCase();
          const shown = items.filter((i) => !q || i.name.toLowerCase().includes(q));
          mount(
            list,
            cats.map((c) => {
              const its = shown.filter((i) => i.categoryId === c.id);
              if (!its.length) return null;
              return h(
                'div',
                null,
                h('div', { class: 'bold small muted', style: { margin: '10px 0 2px', textTransform: 'uppercase' } }, c.name),
                its.map((i) =>
                  h(
                    'div',
                    { class: 'row between gap', style: { padding: '6px 0', borderBottom: '1px solid var(--line)' } },
                    h('span', null, vegDot(i.isVeg), ' ', i.name),
                    h(
                      'span',
                      { class: 'row gap-s' },
                      h('span', { class: 'muted' }, money(i.price)),
                      h('button', { class: 'btn small', onclick: () => (i.options.length ? chooseOptions(i) : addLine(i, [])) }, '+ Add')
                    )
                  )
                )
              );
            })
          );
        };
        function chooseOptions(item) {
          openModal(
            item.name,
            (c2) => {
              const picks = new Map(
                item.options.map((g) => [g.name, new Set(g.required && g.max === 1 && g.choices.length ? [g.choices[0].name] : [])])
              );
              const notes = h('input', { type: 'text', maxlength: 140, placeholder: 'Special request (optional)' });
              const err2 = h('div', { class: 'err' });
              const boxes = item.options.map((g) => {
                const box = h('div', { class: 'optgroup' });
                const draw = () =>
                  mount(
                    box,
                    h('h3', { style: { fontSize: '15px' } }, g.name, g.required ? ' (required)' : ''),
                    g.choices.map((ch) => {
                      const single = g.max === 1;
                      const inp = h('input', {
                        type: single ? 'radio' : 'checkbox',
                        name: 's-' + g.name,
                        checked: picks.get(g.name).has(ch.name),
                      });
                      inp.addEventListener('click', () => {
                        const set = picks.get(g.name);
                        if (single) {
                          if (set.has(ch.name) && !g.required) set.clear();
                          else {
                            set.clear();
                            set.add(ch.name);
                          }
                        } else if (set.has(ch.name)) set.delete(ch.name);
                        else if (set.size < g.max) set.add(ch.name);
                        draw();
                      });
                      return h(
                        'label',
                        { class: 'check' },
                        inp,
                        h('span', { class: 'grow' }, ch.name),
                        ch.price ? h('span', { class: 'muted' }, '+' + money(ch.price)) : null
                      );
                    })
                  );
                draw();
                return box;
              });
              return h(
                'div',
                null,
                boxes,
                h('label', { class: 'field' }, h('span', null, 'Special request'), notes),
                err2,
                h(
                  'button',
                  {
                    class: 'btn primary block',
                    onclick: () => {
                      for (const g of item.options)
                        if (g.required && picks.get(g.name).size === 0) return (err2.textContent = `Choose ${g.name}.`);
                      const opts = [];
                      for (const g of item.options)
                        for (const ch of g.choices) if (picks.get(g.name).has(ch.name)) opts.push({ group: g.name, choice: ch.name });
                      addLine(item, opts, notes.value.trim());
                      c2();
                    },
                  },
                  'Add'
                )
              );
            },
            { noFocus: true }
          );
        }
        function drawSummary() {
          if (!cart.length) return mount(summary, h('span', { class: 'muted' }, 'Nothing added yet'));
          mount(
            summary,
            cart.map((l, idx) =>
              h(
                'div',
                { class: 'row between gap-s', style: { padding: '3px 0' } },
                h(
                  'span',
                  { class: 'grow' },
                  l.name,
                  l.options.length ? h('span', { class: 'muted small' }, ' (' + l.options.map((o) => o.choice).join(', ') + ')') : null,
                  l.notes ? h('span', { class: 'muted small' }, ' “' + l.notes + '”') : null
                ),
                h(
                  'span',
                  { class: 'row gap-s' },
                  h(
                    'button',
                    {
                      class: 'btn small',
                      'aria-label': 'Less ' + l.name,
                      onclick: () => {
                        l.qty -= 1;
                        if (l.qty <= 0) cart.splice(idx, 1);
                        drawSummary();
                      },
                    },
                    '−'
                  ),
                  h('b', null, l.qty),
                  h(
                    'button',
                    {
                      class: 'btn small',
                      'aria-label': 'More ' + l.name,
                      onclick: () => {
                        l.qty = Math.min(20, l.qty + 1);
                        drawSummary();
                      },
                    },
                    '+'
                  )
                )
              )
            )
          );
        }
        send.addEventListener('click', async () => {
          if (!cart.length) return (err.textContent = 'Add at least one item.');
          err.textContent = '';
          send.disabled = true;
          try {
            const sid = await getSessionId();
            await post(`/api/admin/sessions/${sid}/orders`, {
              items: cart.map((l) => ({ itemId: l.itemId, qty: l.qty, notes: l.notes || undefined, options: l.options })),
              note: note.value.trim() || undefined,
            });
            toast('Order sent to the kitchen', 'success');
            close();
            onDone(sid);
          } catch (e) {
            err.textContent = e.message;
            send.disabled = false;
          }
        });
        search.addEventListener('input', drawList);
        drawList();
        drawSummary();
        return h(
          'div',
          null,
          search,
          list,
          summary,
          h('label', { class: 'field mt' }, note),
          err,
          h('div', { class: 'row end gap' }, h('button', { class: 'btn', onclick: () => close() }, 'Cancel'), send)
        );
      },
      { wide: true, noFocus: true }
    );
  }

  // ================================================================== move / merge
  async function moveDialog(session, onDone) {
    let tables;
    try {
      tables = (await get('/api/admin/tables')).tables;
    } catch (e) {
      return A.fail(e);
    }
    openModal('Move Table ' + session.tableNumber, (close) =>
      h(
        'div',
        null,
        h('p', { class: 'muted small' }, 'Choose the correct table. If it already has guests, the two tables are merged into one bill.'),
        h(
          'div',
          { class: 'tgrid', style: { gridTemplateColumns: 'repeat(auto-fill, minmax(84px, 1fr))' } },
          tables
            .filter((t) => t.id !== session.tableId)
            .map((t) =>
              h(
                'button',
                {
                  class: 'tcard ' + t.state,
                  style: { minHeight: '70px' },
                  onclick: async () => {
                    if (
                      t.state !== 'FREE' &&
                      !(await confirmDialog(
                        'Merge tables?',
                        `Table ${t.number} already has an open order. Both tables will share one bill.`,
                        'Merge'
                      ))
                    )
                      return;
                    try {
                      await post(`/api/admin/sessions/${session.id}/move`, { tableId: t.id });
                      toast(t.state === 'FREE' ? 'Moved to table ' + t.number : 'Tables merged', 'success');
                      close();
                      onDone();
                    } catch (e) {
                      A.fail(e);
                    }
                  },
                },
                h('div', { class: 'num', style: { fontSize: '22px' } }, t.number),
                h('div', { class: 'tiny muted' }, t.state === 'FREE' ? 'free' : 'merge')
              )
            )
        )
      )
    );
  }

  // ================================================================== session modal
  async function openSession(sessionId, tableNumber, afterClose) {
    let off = null;
    let alive = true;
    openModal(
      'Table ' + tableNumber,
      (close) => {
        const body = h('div', null, h('div', { class: 'spinner' }));
        async function load() {
          if (!alive) return;
          let d;
          try {
            d = await get(`/api/admin/sessions/${sessionId}`);
          } catch (e) {
            if (e.status === 404) return close();
            return A.fail(e);
          }
          if (!alive) return;
          render(d);
        }
        function render(d) {
          const parts = [];
          const open = d.status !== 'CLOSED';
          parts.push(
            h(
              'div',
              { class: 'row wrap gap-s' },
              h(
                'span',
                { class: 'badge ' + (d.status === 'OPEN' ? '' : d.status === 'BILLED' ? 'info' : 'gray') },
                d.status === 'OPEN' ? 'Open' : d.status === 'BILLED' ? 'Bill issued' : 'Closed'
              ),
              d.verified
                ? h('span', { class: 'badge ok' }, 'Verified' + (d.verifiedVia ? ' (' + d.verifiedVia.toLowerCase() + ')' : ''))
                : h('span', { class: 'badge warn' }, 'Not verified'),
              h(
                'span',
                { class: 'muted small' },
                'Opened ' +
                  ago(d.openedAt) +
                  ' · ' +
                  d.devices +
                  ' phone' +
                  (d.devices === 1 ? '' : 's') +
                  (d.guestPhone ? ' · ' + d.guestPhone : '')
              )
            )
          );
          if (d.requests.length)
            parts.push(
              h(
                'div',
                { class: 'notice', style: { margin: '10px 0 0' } },
                d.requests
                  .map((r) => ({ WAITER: 'Waiter called. ', WATER: 'Water requested. ', BILL: 'Bill requested. ' })[r.type])
                  .join('')
              )
            );

          // orders
          const live = d.orders.filter((o) => o.status !== 'CANCELLED');
          const cancelled = d.orders.length - live.length;
          parts.push(h('h3', { style: { margin: '16px 0 8px' } }, 'Orders'));
          if (!live.length) parts.push(h('div', { class: 'muted' }, 'No orders on this table yet.'));
          parts.push(
            h(
              'div',
              { class: 'sess-orders' },
              live.map((o) =>
                h(
                  'div',
                  {
                    class:
                      'ocard ' +
                      { NEEDS_CONFIRMATION: 'confirm', PLACED: 'placed', PREPARING: 'preparing', READY: 'ready', SERVED: 'served' }[
                        o.status
                      ],
                  },
                  h(
                    'div',
                    { class: 'row between' },
                    h('span', { class: 'bold' }, '#' + o.id + ' · ' + clock(o.createdAt)),
                    h('span', { class: 'badge ' + STATUS_TYPE[o.status] }, STATUS_LABEL[o.status])
                  ),
                  h(
                    'div',
                    { class: 'oitems' },
                    o.items.map((i) =>
                      h(
                        'div',
                        { class: 'oitem' },
                        h('b', null, i.qty + '×'),
                        h(
                          'div',
                          { class: 'grow' },
                          i.name,
                          i.options.length
                            ? h('span', { class: 'muted small' }, ' (' + i.options.map((x) => x.choice).join(', ') + ')')
                            : null,
                          i.notes ? h('div', { class: 'onote' }, '“' + i.notes + '”') : null
                        ),
                        i.amount !== undefined ? h('span', { class: 'muted' }, money(i.amount)) : null
                      )
                    ),
                    o.note ? h('div', { class: 'onote' }, 'Note: ' + o.note) : null
                  ),
                  open && d.status === 'OPEN' ? h('div', { class: 'obtns' }, orderButtons(o, load)) : null
                )
              ),
              cancelled
                ? h('div', { class: 'muted small' }, cancelled + ' cancelled order' + (cancelled > 1 ? 's' : '') + ' not shown')
                : null
            )
          );

          // table actions
          if (open) {
            const acts = [];
            if (A.can('orders.create') && d.status === 'OPEN')
              acts.push(
                h('button', { class: 'btn', onclick: () => orderPicker(async () => sessionId, d.tableNumber, load) }, '+ Add items')
              );
            if (A.can('sessions.manage'))
              acts.push(
                h(
                  'button',
                  {
                    class: 'btn',
                    onclick: () =>
                      moveDialog(d, () => {
                        close();
                      }),
                  },
                  'Move / merge table'
                )
              );
            if (A.can('sessions.manage'))
              acts.push(h('button', { class: 'btn', onclick: () => closeDialog(d, close) }, 'Close without payment'));
            if (acts.length) parts.push(h('div', { class: 'row wrap gap mt' }, acts));
          }

          // money
          if (d.bill !== undefined) {
            if (d.bill) {
              const b = d.bill;
              parts.push(
                h(
                  'div',
                  { class: 'panel' },
                  h(
                    'div',
                    { class: 'row between mb' },
                    h('h3', { style: { margin: 0 } }, b.status === 'PAID' ? 'Paid · ' + (b.invoiceNo || '') : 'Bill'),
                    b.status === 'PAID'
                      ? h('span', { class: 'badge ok' }, 'PAID')
                      : h('span', { class: 'badge warn' }, 'DUE ' + money(b.remaining, { always2: true }))
                  ),
                  billBreakdown(b),
                  h(
                    'p',
                    { style: { margin: '10px 0 0' } },
                    h('a', { href: `/r/${b.id}/${b.receiptToken}`, target: '_blank', rel: 'noopener' }, 'Open receipt / print')
                  )
                )
              );
              const pl = paymentsList(b, load);
              if (pl) parts.push(pl);
              if (b.status === 'ISSUED') {
                if (A.can('payments.record')) parts.push(paymentForm(b, load));
                const bb = [];
                if (A.can('bills.void') && b.paid === 0)
                  bb.push(
                    h(
                      'button',
                      {
                        class: 'btn',
                        onclick: async () => {
                          const reason = await promptDialog('Cancel this bill', 'Reason', {
                            initial: 'Bill needs changes',
                            required: true,
                            okLabel: 'Cancel bill',
                          });
                          if (reason === null) return;
                          await A.run(
                            () => post(`/api/admin/bills/${b.id}/void`, { reason }),
                            'Bill cancelled. You can add items or generate a new bill.'
                          );
                          load();
                        },
                      },
                      'Cancel bill'
                    )
                  );
                if (A.can('bills.issue') && b.paid === 0)
                  bb.push(h('button', { class: 'btn', onclick: () => billForm(d, load) }, 'Change discount / tip'));
                if (bb.length) parts.push(h('div', { class: 'row wrap gap mt' }, bb));
              }
            } else if (d.status === 'OPEN') {
              const waiting = live.filter((o) => o.status === 'NEEDS_CONFIRMATION').length;
              parts.push(
                h(
                  'div',
                  { class: 'panel' },
                  h('h3', null, 'Billing'),
                  h('div', { class: 'kv' }, h('span', null, 'Items so far'), h('b', null, money(d.estimate, { always2: true }))),
                  waiting
                    ? h('div', { class: 'notice', style: { margin: '8px 0' } }, `${waiting} order(s) need confirmation before billing.`)
                    : null,
                  A.can('bills.issue')
                    ? h(
                        'button',
                        { class: 'btn primary block', disabled: d.estimate <= 0 || waiting > 0, onclick: () => billForm(d, load) },
                        'Generate bill'
                      )
                    : h('p', { class: 'muted small' }, 'A cashier or manager will prepare the bill.')
                )
              );
            }
          }
          mount(body, parts);
        }
        function orderButtons(o, reload) {
          const b = [];
          const go = async (fn) => {
            await A.run(fn);
            A.refreshOrders();
            reload();
          };
          if (o.status === 'NEEDS_CONFIRMATION' && A.can('orders.confirm'))
            b.push(
              h('button', { class: 'btn primary small', onclick: () => go(() => post(`/api/admin/orders/${o.id}/confirm`)) }, 'Confirm')
            );
          if (o.status === 'PLACED' && A.can('orders.update'))
            b.push(
              h(
                'button',
                { class: 'btn small', onclick: () => go(() => patch(`/api/admin/orders/${o.id}/status`, { status: 'PREPARING' })) },
                'Preparing'
              )
            );
          if (['PLACED', 'PREPARING'].includes(o.status) && A.can('orders.update'))
            b.push(
              h(
                'button',
                { class: 'btn small', onclick: () => go(() => patch(`/api/admin/orders/${o.id}/status`, { status: 'READY' })) },
                'Ready'
              )
            );
          if (['PLACED', 'PREPARING', 'READY'].includes(o.status) && A.can('orders.update') && !isKitchen())
            b.push(
              h(
                'button',
                { class: 'btn small', onclick: () => go(() => patch(`/api/admin/orders/${o.id}/status`, { status: 'SERVED' })) },
                'Served'
              )
            );
          if (A.can('orders.cancel') && (o.status !== 'SERVED' || A.can('orders.cancel_served')))
            b.push(
              h(
                'button',
                {
                  class: 'btn small',
                  onclick: async () => {
                    const reason = await promptDialog('Cancel order #' + o.id, 'Reason', {
                      initial: 'Cancelled by staff',
                      required: true,
                      okLabel: 'Cancel order',
                    });
                    if (reason === null) return;
                    go(() => post(`/api/admin/orders/${o.id}/cancel`, { reason }));
                  },
                },
                'Cancel'
              )
            );
          return b;
        }
        async function closeDialog(d, closeFn) {
          const hasOrders = d.orders.some((o) => o.status !== 'CANCELLED');
          const reason = await promptDialog(
            'Close Table ' + d.tableNumber + ' without payment',
            hasOrders ? 'Reason (required, orders will be cancelled)' : 'Reason (optional)',
            { initial: hasOrders ? '' : 'Guests left', required: hasOrders, okLabel: 'Close table' }
          );
          if (reason === null) return;
          const r = await A.run(() => post(`/api/admin/sessions/${d.id}/close`, { reason: reason || undefined }), 'Table closed');
          if (r) closeFn();
        }
        off = A.onLive(load);
        load();
        return body;
      },
      {
        wide: true,
        noFocus: true,
        onClose: () => {
          alive = false;
          if (off) off();
          if (afterClose) afterClose();
        },
      }
    );
  }
  A.openSession = openSession;

  // ================================================================== tables view
  A.register({
    id: 'tables',
    label: 'Tables',
    title: 'Tables',
    icon: '🪑',
    perm: 'tables.view',
    async render(container) {
      const grid = h('div', { class: 'tgrid' });
      const legend = h(
        'div',
        { class: 'legend' },
        h('span', null, h('i', { style: { borderStyle: 'dashed' } }), 'Free'),
        h('span', null, h('i', { style: { borderColor: 'var(--primary)', background: 'var(--primary-soft)' } }), 'Occupied'),
        h('span', null, h('i', { style: { borderColor: 'var(--info)', background: 'var(--info-soft)' } }), 'Bill issued'),
        h('span', null, h('i', { style: { boxShadow: '0 0 0 2px var(--warn)' } }), 'Needs attention')
      );
      mount(container, legend, grid);
      let alive = true;
      async function load() {
        let t;
        try {
          t = (await get('/api/admin/tables')).tables;
        } catch (e) {
          return A.fail(e);
        }
        if (!alive) return;
        const attention = t.filter((x) => x.needsConfirmation || x.requests.length || x.billRequested).length;
        A.setBadge('tables', attention);
        if (!t.length)
          return mount(grid, h('div', { class: 'empty', style: { gridColumn: '1 / -1' } }, 'No tables yet. Add them under Tables & QR.'));
        mount(
          grid,
          t.map((x) => {
            const alert = x.needsConfirmation > 0 || x.requests.length > 0 || (x.billRequested && x.state !== 'BILLED');
            return h(
              'button',
              {
                class: 'tcard ' + x.state + (alert ? ' alert' : ''),
                'aria-label': `Table ${x.number}, ${x.state.toLowerCase()}`,
                onclick: () => clickTable(x, load),
              },
              h(
                'div',
                { class: 'row between' },
                h('span', { class: 'num' }, x.number),
                h('span', { class: 'tiny muted' }, x.seats + ' seats')
              ),
              h('div', { class: 'tiny muted' }, x.section),
              x.state === 'FREE'
                ? h('div', { class: 'small muted', style: { marginTop: '10px' } }, 'Free')
                : h(
                    'div',
                    { style: { marginTop: '8px' } },
                    x.needsConfirmation ? h('span', { class: 'badge warn' }, x.needsConfirmation + ' to confirm') : null,
                    x.requests.length
                      ? h(
                          'span',
                          { class: 'badge warn' },
                          x.requests.map((r) => ({ WAITER: '🛎', WATER: '💧', BILL: '🧾' })[r.type]).join(' ')
                        )
                      : null,
                    x.state === 'BILLED'
                      ? h('span', { class: 'badge info' }, 'Bill ' + (x.billTotal !== undefined ? money(x.billTotal) : 'issued'))
                      : x.billRequested
                        ? h('span', { class: 'badge warn' }, 'Wants bill')
                        : null,
                    x.estimate !== undefined && x.state === 'OCCUPIED'
                      ? h('div', { class: 'bold', style: { marginTop: '4px' } }, money(x.estimate))
                      : null,
                    h('div', { class: 'tiny muted' }, ago(x.openedAt))
                  )
            );
          })
        );
      }
      function clickTable(x, reload) {
        if (x.sessionId) return openSession(x.sessionId, x.number, reload);
        if (!A.can('sessions.manage')) return toast('Table ' + x.number + ' is free', 'info');
        openModal('Table ' + x.number + ' is free', (close) =>
          h(
            'div',
            null,
            h('p', { class: 'muted' }, 'Open this table to take an order for walk-in guests, or just to start a bill.'),
            h(
              'div',
              { class: 'row end gap' },
              h('button', { class: 'btn', onclick: () => close() }, 'Cancel'),
              h(
                'button',
                {
                  class: 'btn primary',
                  onclick: async () => {
                    close();
                    const r = await A.run(() => post(`/api/admin/tables/${x.id}/open`));
                    if (r) {
                      await reload();
                      openSession(r.sessionId, x.number, reload);
                    }
                  },
                },
                'Open table'
              )
            )
          )
        );
      }
      load();
      return {
        cleanup: () => {
          alive = false;
        },
        onLive: load,
      };
    },
  });

  // ================================================================== bills history
  A.register({
    id: 'bills',
    label: 'Bills',
    title: 'Bills & invoices',
    icon: '💳',
    perm: 'bills.view',
    async render(container) {
      const today = new Date();
      const iso = (d) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
      const from = h('input', { type: 'date', value: iso(new Date(today.getTime() - 6 * 86400000)), 'aria-label': 'From date' });
      const to = h('input', { type: 'date', value: iso(today), 'aria-label': 'To date' });
      const status = h(
        'select',
        { 'aria-label': 'Status' },
        h('option', { value: '' }, 'All'),
        h('option', { value: 'PAID' }, 'Paid'),
        h('option', { value: 'ISSUED' }, 'Unpaid'),
        h('option', { value: 'VOID' }, 'Cancelled')
      );
      const q = h('input', { type: 'search', placeholder: 'Invoice or table', 'aria-label': 'Search' });
      const out = h('div', { class: 'card scroll-x' });
      const sum = h('div', { class: 'muted small mb' });
      mount(
        container,
        h(
          'div',
          { class: 'card mb' },
          h(
            'div',
            { class: 'grid3' },
            h('label', { class: 'field' }, h('span', null, 'From'), from),
            h('label', { class: 'field' }, h('span', null, 'To'), to),
            h('label', { class: 'field' }, h('span', null, 'Status'), status)
          ),
          h('div', { class: 'row gap' }, h('div', { class: 'grow' }, q), h('button', { class: 'btn primary', onclick: load }, 'Search'))
        ),
        sum,
        out
      );
      q.addEventListener('keydown', (e) => e.key === 'Enter' && load());
      async function load() {
        const p = new URLSearchParams({ from: from.value, to: to.value });
        if (status.value) p.set('status', status.value);
        if (q.value.trim()) p.set('q', q.value.trim());
        let r;
        try {
          r = await get('/api/admin/bills?' + p);
        } catch (e) {
          return A.fail(e);
        }
        const paid = r.bills.filter((b) => b.status === 'PAID');
        mount(
          sum,
          `${r.bills.length} bill${r.bills.length === 1 ? '' : 's'} · paid total ${money(
            paid.reduce((a, b) => a + b.total, 0),
            { always2: true }
          )}`
        );
        if (!r.bills.length) return mount(out, h('div', { class: 'empty' }, 'No bills found for these filters.'));
        mount(
          out,
          h(
            'table',
            { class: 'tbl' },
            h(
              'thead',
              null,
              h(
                'tr',
                null,
                ['Invoice', 'Table', 'Time', 'Status', 'Total', ''].map((x, i) => h('th', { class: i === 4 ? 'r' : '' }, x))
              )
            ),
            h(
              'tbody',
              null,
              r.bills.map((b) =>
                h(
                  'tr',
                  null,
                  h('td', null, b.invoiceNo || h('span', { class: 'muted' }, '#' + b.id)),
                  h('td', null, b.tableNumber),
                  h('td', null, dateTime(b.paidAt || b.issuedAt)),
                  h(
                    'td',
                    null,
                    h(
                      'span',
                      { class: 'badge ' + (b.status === 'PAID' ? 'ok' : b.status === 'VOID' ? 'gray' : 'warn') },
                      b.status === 'ISSUED' ? 'UNPAID' : b.status === 'VOID' ? 'CANCELLED' : 'PAID'
                    ),
                    b.refunded ? h('span', { class: 'badge danger', style: { marginLeft: '4px' } }, 'refund ' + money(b.refunded)) : null
                  ),
                  h('td', { class: 'r bold' }, money(b.total, { always2: true })),
                  h('td', { class: 'r' }, h('button', { class: 'btn small', onclick: () => billDetail(b.id, load) }, 'Open'))
                )
              )
            )
          )
        );
      }
      async function billDetail(id, reload) {
        let r;
        try {
          r = await get('/api/admin/bills/' + id);
        } catch (e) {
          return A.fail(e);
        }
        const b = r.bill;
        openModal(
          (b.invoiceNo || 'Bill #' + b.id) + ' · Table ' + b.tableNumber,
          (close) =>
            h(
              'div',
              null,
              billBreakdown(b),
              paymentsList(b, () => {
                close();
                billDetail(id, reload);
                reload();
              }),
              h(
                'p',
                { class: 'mt' },
                h('a', { href: `/r/${b.id}/${b.receiptToken}`, target: '_blank', rel: 'noopener' }, 'Open receipt / print')
              )
            ),
          { wide: true, noFocus: true }
        );
      }
      load();
      return {};
    },
  });
})();
