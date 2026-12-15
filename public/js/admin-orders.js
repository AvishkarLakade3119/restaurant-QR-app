/* Live orders board (kitchen / waiter / cashier view). */
(function () {
  'use strict';
  const A = window.Admin;
  const { h, mount, get, post, patch, money, clock, minutesSince, promptDialog, confirmDialog, toast, vegDot } = UI;

  A.data = { orders: [], requests: [], loaded: false };
  const subs = new Set();
  const known = new Set();
  const knownReq = new Set();
  let busy = false;
  let again = false;

  /** Fetches orders and service requests, alerts on new ones, updates nav badges. */
  A.refreshOrders = async function refreshOrders() {
    if (busy) {
      again = true;
      return;
    }
    busy = true;
    try {
      const [o, r] = await Promise.all([
        get('/api/admin/orders'),
        A.can('requests.manage') ? get('/api/admin/requests') : Promise.resolve({ requests: [] }),
      ]);
      let fresh = 0;
      for (const ord of o.orders) {
        if (!known.has(ord.id)) {
          if (A.data.loaded && (ord.status === 'NEEDS_CONFIRMATION' || ord.status === 'PLACED')) fresh++;
          known.add(ord.id);
        }
      }
      for (const q of r.requests) {
        if (!knownReq.has(q.id)) {
          if (A.data.loaded) fresh++;
          knownReq.add(q.id);
        }
      }
      A.data = { orders: o.orders, requests: r.requests, loaded: true };
      if (fresh) A.alert(fresh);
      const waiting = o.orders.filter((x) => x.status === 'NEEDS_CONFIRMATION' || x.status === 'PLACED').length;
      A.setBadge('orders', waiting + r.requests.length);
      for (const fn of subs) fn();
    } catch (e) {
      if (e.status === 401) A.fail(e);
    } finally {
      busy = false;
      if (again) {
        again = false;
        A.refreshOrders();
      }
    }
  };

  A.afterStart = () => {
    known.clear();
    knownReq.clear();
    A.data = { orders: [], requests: [], loaded: false };
    A.onLive(A.refreshOrders);
    A.refreshOrders();
  };

  const LATE_MIN = 15;
  const isKitchen = () => A.user.role === 'KITCHEN';

  async function setStatus(o, status) {
    await A.run(() => patch(`/api/admin/orders/${o.id}/status`, { status }));
    A.refreshOrders();
  }

  async function confirmOrder(o) {
    await A.run(() => post(`/api/admin/orders/${o.id}/confirm`));
    A.refreshOrders();
  }

  async function rejectOrder(o) {
    const reason = await promptDialog('Reject order from Table ' + o.tableNumber, 'Reason (shown to the guest)', {
      initial: 'Not available right now',
      okLabel: 'Reject order',
      required: true,
    });
    if (reason === null) return;
    await A.run(() => post(`/api/admin/orders/${o.id}/cancel`, { reason }));
    A.refreshOrders();
  }

  async function cancelOrder(o) {
    const ok = await confirmDialog('Cancel this order?', `Table ${o.tableNumber}, order #${o.id}`, 'Cancel order', true);
    if (!ok) return;
    const reason = await promptDialog('Reason', 'Why is it being cancelled?', {
      initial: 'Cancelled by staff',
      okLabel: 'Save',
      required: true,
    });
    if (reason === null) return;
    await A.run(() => post(`/api/admin/orders/${o.id}/cancel`, { reason }));
    A.refreshOrders();
  }

  function card(o) {
    const mins = minutesSince(o.createdAt);
    const late = ['PLACED', 'PREPARING', 'READY'].includes(o.status) && mins >= LATE_MIN;
    const cls = { NEEDS_CONFIRMATION: 'confirm', PLACED: 'placed', PREPARING: 'preparing', READY: 'ready', SERVED: 'served' }[o.status];
    const btns = [];
    if (o.status === 'NEEDS_CONFIRMATION') {
      if (A.can('orders.confirm')) btns.push(h('button', { class: 'btn primary', onclick: () => confirmOrder(o) }, '✓ Confirm'));
      if (A.can('orders.cancel')) btns.push(h('button', { class: 'btn', onclick: () => rejectOrder(o) }, 'Reject'));
    } else if (o.status === 'PLACED') {
      if (A.can('orders.update'))
        btns.push(h('button', { class: 'btn primary', onclick: () => setStatus(o, 'PREPARING') }, 'Start preparing'));
      if (A.can('orders.cancel') && !isKitchen()) btns.push(h('button', { class: 'btn small', onclick: () => cancelOrder(o) }, 'Cancel'));
    } else if (o.status === 'PREPARING') {
      if (A.can('orders.update')) btns.push(h('button', { class: 'btn ok', onclick: () => setStatus(o, 'READY') }, 'Mark ready'));
    } else if (o.status === 'READY') {
      if (A.can('orders.update') && !isKitchen())
        btns.push(h('button', { class: 'btn primary', onclick: () => setStatus(o, 'SERVED') }, 'Mark served'));
    }
    return h(
      'article',
      { class: 'ocard ' + cls + (late ? ' late' : ''), 'aria-label': `Order ${o.id} for table ${o.tableNumber}` },
      h(
        'div',
        { class: 'row between top' },
        h('div', { class: 'tnum' }, h('small', null, 'Table'), o.tableNumber),
        h(
          'div',
          { class: 'right' },
          h('div', { class: 'bold' }, '#' + o.id + ' · ' + clock(o.createdAt)),
          h('span', { class: 'badge ' + (late ? 'danger' : 'gray') }, mins + ' min'),
          o.source === 'STAFF' ? h('span', { class: 'badge info', style: { marginLeft: '4px' } }, 'staff') : null
        )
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
              null,
              vegDot(i.isVeg),
              ' ',
              i.name,
              i.options.length ? h('div', { class: 'muted small' }, i.options.map((x) => x.choice).join(', ')) : null,
              i.notes ? h('div', { class: 'onote' }, '“' + i.notes + '”') : null
            )
          )
        ),
        o.note ? h('div', { class: 'onote' }, 'Note: ' + o.note) : null
      ),
      o.total !== undefined ? h('div', { class: 'muted small mb' }, 'Order value ' + money(o.total)) : null,
      btns.length ? h('div', { class: 'obtns' }, btns) : null
    );
  }

  A.register({
    id: 'orders',
    label: 'Orders',
    title: 'Live orders',
    icon: '🧾',
    perm: 'orders.view',
    async render(container) {
      const reqBox = h('div', { class: 'reqstrip' });
      const board = h('div', { class: 'board' });
      mount(container, reqBox, board);

      function draw() {
        const { orders, requests } = A.data;
        const cols = [];
        const by = (s) => orders.filter((o) => o.status === s);
        const col = (title, list, empty) =>
          h(
            'section',
            { class: 'col' },
            h('h2', null, title, h('span', { class: 'n' }, list.length)),
            list.length ? list.map(card) : h('div', { class: 'muted small', style: { padding: '6px 2px' } }, empty)
          );
        if (A.can('orders.confirm')) cols.push(col('Needs confirmation', by('NEEDS_CONFIRMATION'), 'Nothing waiting'));
        cols.push(col('New', by('PLACED'), 'No new orders'));
        cols.push(col('Preparing', by('PREPARING'), 'Nothing cooking'));
        cols.push(col('Ready to serve', by('READY'), 'Nothing ready'));
        if (!isKitchen()) cols.push(col('Served (last hour)', by('SERVED'), 'Nothing yet'));
        mount(board, cols);

        mount(
          reqBox,
          requests.map((r) =>
            h(
              'div',
              { class: 'req' },
              r.type === 'WAITER'
                ? '🛎 Table ' + r.tableNumber + ' needs a waiter'
                : r.type === 'WATER'
                  ? '💧 Table ' + r.tableNumber + ' needs water'
                  : '🧾 Table ' + r.tableNumber + ' wants the bill',
              h(
                'button',
                {
                  onclick: async () => {
                    await A.run(() => post(`/api/admin/requests/${r.id}/resolve`));
                    A.refreshOrders();
                  },
                },
                'Done'
              )
            )
          )
        );
        if (!orders.length && !requests.length) {
          mount(
            board,
            h(
              'div',
              { class: 'empty', style: { gridColumn: '1 / -1' } },
              h('p', { class: 'bold' }, 'No active orders'),
              h('p', null, 'New orders from your tables will appear here instantly. Turn on sound to hear a chime.')
            )
          );
        }
      }
      subs.add(draw);
      const tick = setInterval(draw, 30000); // keep the elapsed minutes fresh
      if (A.data.loaded) draw();
      A.refreshOrders();
      return {
        cleanup() {
          subs.delete(draw);
          clearInterval(tick);
        },
      };
    },
  });
})();
