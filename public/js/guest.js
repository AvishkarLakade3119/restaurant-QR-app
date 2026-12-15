/* Guest ordering app: table pick, menu, cart, order tracking, bill, payment, booking. */
(function () {
  'use strict';
  const { h, mount, money, get, post, toast, fail, openModal, confirmDialog, ago, clock, live, vegDot, safeStorage } = UI;
  const store = safeStorage();
  const root = document.getElementById('app');

  const STATUS_LABEL = {
    NEEDS_CONFIRMATION: 'Waiting for staff to confirm',
    PLACED: 'Order received',
    PREPARING: 'Being prepared',
    READY: 'Ready, on its way',
    SERVED: 'Served',
    CANCELLED: 'Cancelled',
  };
  const STATUS_TYPE = { NEEDS_CONFIRMATION: 'warn', PLACED: 'info', PREPARING: 'warn', READY: 'ok', SERVED: 'gray', CANCELLED: 'danger' };
  const STEP_INDEX = { NEEDS_CONFIRMATION: 0, PLACED: 1, PREPARING: 2, READY: 3, SERVED: 4 };

  const S = {
    info: null,
    me: null, // guest summary
    menu: null,
    view: 'loading', // loading | landing | booking | app
    tab: 'menu',
    cart: [],
    cat: null,
    search: '',
    vegOnly: false,
    tables: null,
    stopLive: null,
    pendingKey: null, // idempotency key for the order being sent
    placing: false,
    lastStatuses: new Map(),
    menuTimer: null,
    paying: false,
  };

  const session = () => (S.me && S.me.session) || null;
  const isOpen = () => session() && session().status !== 'CLOSED';
  const cartKey = () => 'cart:' + (session() ? session().id : 'none');

  // ------------------------------------------------------------------ cart persistence
  function saveCart() {
    if (session()) store.set(cartKey(), JSON.stringify(S.cart));
  }
  function loadCart() {
    try {
      const v = JSON.parse(store.get(cartKey()) || '[]');
      S.cart = Array.isArray(v) ? v.filter((l) => l && Number.isInteger(l.itemId) && Number.isInteger(l.qty) && l.qty > 0) : [];
    } catch (_) {
      S.cart = [];
    }
  }
  const lineKey = (l) =>
    [
      l.itemId,
      (l.options || [])
        .map((o) => o.group + ':' + o.choice)
        .sort()
        .join('|'),
      (l.notes || '').trim(),
    ].join('#');
  const cartCount = () => S.cart.reduce((a, l) => a + l.qty, 0);
  const cartTotal = () => S.cart.reduce((a, l) => a + l.qty * l.unit, 0);
  const findItem = (id) => {
    if (!S.menu) return null;
    for (const c of S.menu.categories) for (const i of c.items) if (i.id === id) return i;
    return null;
  };

  // ------------------------------------------------------------------ boot
  async function boot() {
    try {
      const [info, me] = await Promise.all([get('/api/public/info'), get('/api/guest/me')]);
      S.info = info;
      S.me = me;
      document.title = info.name + ' | Order from your table';
    } catch (e) {
      mount(root, errorScreen(e.message, boot));
      return;
    }
    if (session() && (isOpen() || (S.me.bill && S.me.bill.status === 'PAID'))) {
      enterApp(S.me.bill && S.me.bill.status === 'PAID' ? 'bill' : 'menu');
    } else {
      S.me = null;
      showLanding();
    }
  }

  function errorScreen(message, retry) {
    return h(
      'div',
      { class: 'empty' },
      h('p', { class: 'bold' }, 'We could not load the page'),
      h('p', null, message),
      h('button', { class: 'btn primary', onclick: retry }, 'Try again')
    );
  }

  // ------------------------------------------------------------------ landing
  async function showLanding(notice) {
    S.view = 'landing';
    if (window.GuestChat) window.GuestChat.hide();
    stopLive();
    mount(root, h('div', { class: 'spinner', role: 'status' }));
    try {
      S.tables = (await get('/api/public/tables')).tables;
    } catch (e) {
      mount(
        root,
        errorScreen(e.message, () => showLanding(notice))
      );
      return;
    }
    renderLanding(notice);
  }

  function renderLanding(notice) {
    const info = S.info;
    const sections = new Map();
    for (const t of S.tables) {
      const k = t.section || 'Tables';
      if (!sections.has(k)) sections.set(k, []);
      sections.get(k).push(t);
    }
    const grids = [];
    for (const [name, list] of sections) {
      if (sections.size > 1) grids.push(h('div', { class: 'section-title' }, name));
      grids.push(
        h(
          'div',
          { class: 'tables', role: 'list' },
          list.map((t) =>
            h(
              'button',
              {
                class: 'tbtn' + (t.inUse ? ' busy' : ''),
                role: 'listitem',
                'aria-label': `Table ${t.number}${t.inUse ? ', already in use' : ''}`,
                onclick: () => pickTable(t),
              },
              t.number,
              h('small', null, t.inUse ? 'in use' : t.seats + ' seats')
            )
          )
        )
      );
    }
    mount(
      root,
      h(
        'div',
        { class: 'hero' },
        h('div', { class: 'logo', 'aria-hidden': 'true' }, '🍽'),
        h('h1', null, info.name),
        h('p', null, info.tagline || 'Scan, order and pay from your table')
      ),
      notice ? h('div', { class: 'notice ' + (notice.type || 'info') }, notice.text) : null,
      !info.acceptOrders
        ? h('div', { class: 'notice' }, 'Online ordering is paused right now. Please ask a team member to take your order.')
        : null,
      h('div', { class: 'section-title' }, 'Tap your table number'),
      h('p', { class: 'muted small', style: { margin: '-4px 20px 10px' } }, 'You will find it on the stand next to the QR code.'),
      S.tables.length ? grids : h('div', { class: 'empty' }, 'No tables have been set up yet.'),
      h(
        'div',
        { class: 'linkbar' },
        info.reservationEnabled ? h('button', { class: 'btn grow', onclick: showBooking }, '📅 Book a table') : null,
        h('button', { class: 'btn grow', onclick: () => viewMenuOnly() }, '📖 View menu')
      ),
      info.address || info.phone
        ? h('p', { class: 'muted small center', style: { padding: '0 20px' } }, [info.address, info.phone].filter(Boolean).join(' · '))
        : null
    );
  }

  async function viewMenuOnly() {
    try {
      if (!S.menu) S.menu = await get('/api/public/menu');
    } catch (e) {
      return fail(e);
    }
    openModal(
      'Menu',
      () =>
        h(
          'div',
          null,
          S.menu.categories.map((c) =>
            h(
              'div',
              null,
              h('h3', { class: 'cat-title', style: { margin: '14px 0 6px' } }, c.name),
              c.items.map((i) =>
                h(
                  'div',
                  { class: 'line' },
                  h('span', null, vegDot(i.isVeg), ' ', i.name, i.available ? '' : ' (sold out)'),
                  h('span', { class: 'bold' }, money(i.price))
                )
              )
            )
          ),
          h('p', { class: 'muted small mt' }, 'Scan the QR code on your table and choose your table number to order.')
        ),
      { wide: true, noFocus: true }
    );
  }

  function askLocation() {
    return new Promise((resolve) => {
      if (!navigator.geolocation) return resolve(null);
      navigator.geolocation.getCurrentPosition(
        (p) => resolve({ lat: p.coords.latitude, lng: p.coords.longitude }),
        () => resolve(null),
        { enableHighAccuracy: true, timeout: 8000, maximumAge: 60000 }
      );
    });
  }

  function pickTable(t) {
    const info = S.info;
    openModal(
      'Table ' + t.number,
      (close) => {
        const pin = h('input', {
          type: 'text',
          inputmode: 'numeric',
          pattern: '[0-9]*',
          maxlength: 4,
          placeholder: '4-digit PIN',
          autocomplete: 'off',
          'aria-label': 'Table PIN',
        });
        const phone = h('input', {
          type: 'tel',
          inputmode: 'tel',
          maxlength: 20,
          placeholder: 'Optional, for updates',
          autocomplete: 'tel',
        });
        const err = h('div', { class: 'err', role: 'alert' });
        const go = h('button', { class: 'btn primary block' }, 'Start ordering');
        async function submit() {
          err.textContent = '';
          go.disabled = true;
          go.textContent = 'Please wait...';
          try {
            const body = { table: t.number };
            if (pin.value.trim()) body.pin = pin.value.trim();
            if (phone.value.trim()) body.phone = phone.value.trim();
            if (info.geoMode !== 'off') {
              go.textContent = 'Checking location...';
              const loc = await askLocation();
              if (loc) Object.assign(body, loc);
            }
            S.me = await post('/api/guest/session', body);
            close();
            loadCart();
            enterApp('menu');
          } catch (e) {
            err.textContent = e.message;
            go.disabled = false;
            go.textContent = 'Start ordering';
            if (e.code === 'ACTIVE_SESSION') {
              setTimeout(() => {
                close();
                boot();
              }, 2500);
            }
          }
        }
        go.addEventListener('click', submit);
        for (const el of [pin, phone]) el.addEventListener('keydown', (e) => e.key === 'Enter' && submit());
        return h(
          'div',
          null,
          t.inUse
            ? h(
                'div',
                { class: 'notice info', style: { margin: '0 0 12px' } },
                'This table already has an open order. If you are with that group, you will join it and a team member may confirm your first order.'
              )
            : null,
          info.requirePin
            ? h('label', { class: 'field' }, h('span', null, 'Table PIN (printed on your table)'), pin)
            : h(
                'label',
                { class: 'field' },
                h('span', null, 'Table PIN (optional)'),
                pin,
                h('div', { class: 'hint' }, 'If your table has a PIN card, enter it to skip staff confirmation.')
              ),
          h('label', { class: 'field' }, h('span', null, 'Phone number'), phone),
          err,
          go
        );
      },
      { sheet: true, noFocus: true }
    );
  }

  // ------------------------------------------------------------------ booking
  function showBooking() {
    S.view = 'booking';
    if (window.GuestChat) window.GuestChat.hide();
    const today = new Date();
    const iso = (d) => new Date(d.getTime() - d.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
    const f = {
      name: h('input', { type: 'text', maxlength: 60, autocomplete: 'name', required: true }),
      phone: h('input', { type: 'tel', maxlength: 20, autocomplete: 'tel', required: true }),
      party: h('input', { type: 'number', min: 1, max: S.info.reservationMaxParty, value: 2, inputmode: 'numeric' }),
      date: h('input', { type: 'date', min: iso(today), max: iso(new Date(today.getTime() + 60 * 86400000)), value: iso(today) }),
      time: h('input', { type: 'time', value: '20:00' }),
      notes: h('textarea', { rows: 2, maxlength: 200, placeholder: 'Birthday, high chair, window seat...' }),
    };
    const err = h('div', { class: 'err', role: 'alert' });
    const btn = h('button', { class: 'btn primary block' }, 'Request booking');
    btn.addEventListener('click', async () => {
      err.textContent = '';
      if (!f.name.value.trim() || !f.phone.value.trim()) {
        err.textContent = 'Please enter your name and phone number.';
        return;
      }
      btn.disabled = true;
      try {
        await post('/api/public/reservations', {
          name: f.name.value.trim(),
          phone: f.phone.value.trim(),
          partySize: Number(f.party.value),
          date: f.date.value,
          time: f.time.value,
          notes: f.notes.value.trim(),
        });
        mount(
          root,
          h(
            'div',
            { class: 'success', style: { paddingTop: '60px' } },
            h('div', { class: 'tick' }, '✓'),
            h('h2', null, 'Booking requested'),
            h(
              'p',
              { class: 'muted' },
              `Thank you, ${f.name.value.trim()}. We will confirm your table for ${f.party.value} on ${f.date.value} at ${f.time.value}${S.info.phone ? ' by phone. You can also call ' + S.info.phone : ' by phone'}.`
            ),
            h('button', { class: 'btn primary', onclick: () => showLanding() }, 'Back to home')
          )
        );
      } catch (e) {
        err.textContent = e.message;
        btn.disabled = false;
      }
    });
    mount(
      root,
      h(
        'div',
        { class: 'content' },
        h('button', { class: 'btn ghost small', onclick: () => showLanding() }, '← Back'),
        h('h1', { style: { fontSize: '24px', margin: '8px 0 14px' } }, 'Book a table'),
        h('label', { class: 'field' }, h('span', null, 'Your name'), f.name),
        h('label', { class: 'field' }, h('span', null, 'Phone number'), f.phone),
        h(
          'div',
          { class: 'grid3' },
          h('label', { class: 'field' }, h('span', null, 'Guests'), f.party),
          h('label', { class: 'field' }, h('span', null, 'Date'), f.date),
          h('label', { class: 'field' }, h('span', null, 'Time'), f.time)
        ),
        h('label', { class: 'field' }, h('span', null, 'Notes (optional)'), f.notes),
        err,
        btn
      )
    );
  }

  // ------------------------------------------------------------------ app shell
  const chrome = { top: null, content: null, cart: null };

  async function enterApp(tab) {
    S.view = 'app';
    S.tab = tab || 'menu';
    if (!S.menu) {
      try {
        S.menu = await get('/api/public/menu');
      } catch (e) {
        mount(
          root,
          errorScreen(e.message, () => enterApp(tab))
        );
        return;
      }
    }
    if (!S.cart.length) loadCart();
    S.lastStatuses = new Map((S.me.orders || []).map((o) => [o.id, o.status]));
    chrome.top = h('div', { class: 'topbar' });
    chrome.content = h('div', { class: 'content' });
    chrome.cart = h('div', { class: 'cartbar hidden' });
    mount(root, chrome.top, chrome.content, chrome.cart);
    renderChrome();
    renderTab();
    startLive();
    clearInterval(S.menuTimer);
    S.menuTimer = setInterval(refreshMenu, 60000);
  }

  function stopLive() {
    if (S.stopLive) S.stopLive();
    S.stopLive = null;
    clearInterval(S.menuTimer);
  }

  function startLive() {
    stopLive();
    if (!isOpen()) return;
    S.stopLive = live('/api/guest/events', refreshMe, { pollMs: 15000 });
  }

  async function refreshMenu() {
    if (document.hidden || S.view !== 'app') return;
    try {
      S.menu = await get('/api/public/menu');
      if (S.tab === 'menu' && !document.querySelector('.modal')) renderTab();
    } catch (_) {
      /* keep the old menu */
    }
  }

  async function refreshMe() {
    if (S.view !== 'app') return;
    let me;
    try {
      me = await get('/api/guest/me');
    } catch (_) {
      return;
    }
    const before = S.me;
    S.me = me;
    if (!me.session) {
      S.me = null;
      return showLanding({ type: 'info', text: 'Your table session has ended. Choose your table to order again.' });
    }
    // notify about status changes
    for (const o of me.orders) {
      const prev = S.lastStatuses.get(o.id);
      if (prev && prev !== o.status) {
        if (o.status === 'PREPARING') toast('Your order is being prepared', 'info');
        if (o.status === 'READY') toast('Your order is ready!', 'success');
        if (o.status === 'CANCELLED') toast('An order was cancelled' + (o.cancelReason ? ': ' + o.cancelReason : ''), 'error', 6000);
      }
      S.lastStatuses.set(o.id, o.status);
    }
    if (me.bill && (!before || !before.bill) && me.bill.status === 'ISSUED') {
      toast('Your bill is ready', 'success');
      S.tab = 'bill';
    }
    if (me.bill && me.bill.status === 'PAID' && (!before || !before.bill || before.bill.status !== 'PAID')) S.tab = 'bill';
    if (!isOpen()) stopLive();
    renderChrome();
    if (S.tab !== 'menu' && !document.querySelector('.modal')) renderTab();
    else if (S.tab === 'menu' && me.session.status !== (before && before.session && before.session.status)) renderTab();
  }

  function renderChrome() {
    const s = session();
    if (!s) return;
    const active = (S.me.orders || []).filter((o) => o.status !== 'CANCELLED').length;
    const bill = S.me.bill;
    const tab = (id, label, count) =>
      h(
        'button',
        {
          class: 'tab' + (S.tab === id ? ' on' : ''),
          role: 'tab',
          'aria-selected': S.tab === id ? 'true' : 'false',
          onclick: () => setTab(id),
        },
        label,
        count ? h('span', { class: 'count' }, count) : null
      );
    mount(
      chrome.top,
      h(
        'div',
        { class: 'row between' },
        h('span', { class: 'name' }, S.info.name),
        h(
          'span',
          { class: 'row', style: { gap: '8px' } },
          s.status !== 'CLOSED' && window.GuestChat
            ? h(
                'button',
                { class: 'chatbtn', type: 'button', onclick: () => window.GuestChat.open(), 'aria-label': 'Order by chat' },
                '💬 Chat'
              )
            : null,
          h('span', { class: 'tablechip' }, 'Table ' + s.table.number)
        )
      ),
      h(
        'div',
        { class: 'tabs', role: 'tablist' },
        tab('menu', 'Menu'),
        tab('orders', 'My orders', active || ''),
        tab('bill', bill ? 'Bill' : 'Bill', bill && bill.status === 'ISSUED' ? '1' : '')
      )
    );
    const showCart = S.tab === 'menu' && isOpen() && cartCount() > 0 && s.status === 'OPEN';
    chrome.cart.classList.toggle('hidden', !showCart);
    if (showCart) {
      mount(
        chrome.cart,
        h(
          'button',
          { onclick: openCart, 'aria-label': 'View cart' },
          h('span', null, `${cartCount()} item${cartCount() > 1 ? 's' : ''} | ${money(cartTotal())}`),
          h('span', null, 'View cart →')
        )
      );
    }
  }

  function setTab(t) {
    S.tab = t;
    renderChrome();
    renderTab();
    window.scrollTo({ top: 0 });
    if (t === 'menu') refreshMenu();
  }

  function renderTab() {
    if (!chrome.content) return;
    if (S.tab === 'menu') renderMenu();
    else if (S.tab === 'orders') renderOrders();
    else renderBill();
  }

  // ------------------------------------------------------------------ menu
  function renderMenu() {
    const s = session();
    const parts = [];
    if (s.status === 'BILLED')
      parts.push(
        h(
          'div',
          { class: 'notice info', style: { margin: '0 0 12px' } },
          'Your bill has been prepared, so new items cannot be added. Please ask a team member if you would like to order more.'
        )
      );
    if (s.status === 'OPEN' && window.GuestChat) {
      parts.push(
        h(
          'button',
          { class: 'chatbanner', type: 'button', onclick: () => window.GuestChat.open() },
          h('span', { class: 'ico', 'aria-hidden': 'true' }, '💬'),
          h('span', null, h('strong', null, 'Order by chat'), h('small', null, 'Just type "2 masala chai and 1 paneer tikka"'))
        )
      );
    }
    if (s.status === 'CLOSED') {
      parts.push(
        h(
          'div',
          { class: 'empty' },
          h('p', { class: 'bold' }, 'This table has been closed'),
          h('button', { class: 'btn primary', onclick: newVisit }, 'Order again')
        )
      );
      return mount(chrome.content, parts);
    }
    if (!S.info.acceptOrders)
      parts.push(
        h('div', { class: 'notice', style: { margin: '0 0 12px' } }, 'Online ordering is paused right now. Please ask a team member.')
      );
    if (s.status === 'OPEN' && !s.trusted && S.info.geoMode !== 'strict') {
      /* untrusted device: first order will be confirmed by staff */
    }

    const q = S.search.trim().toLowerCase();
    const cats = S.menu.categories
      .map((c) => ({
        ...c,
        items: c.items.filter(
          (i) => (!S.vegOnly || i.isVeg) && (!q || (i.name + ' ' + i.description + ' ' + i.tags.join(' ')).toLowerCase().includes(q))
        ),
      }))
      .filter((c) => c.items.length);

    const search = h('input', {
      type: 'search',
      placeholder: 'Search dishes',
      value: S.search,
      'aria-label': 'Search dishes',
      style: { flex: '1' },
    });
    let t;
    search.addEventListener('input', () => {
      clearTimeout(t);
      t = setTimeout(() => {
        S.search = search.value;
        renderMenu();
        const el = chrome.content.querySelector('input[type=search]');
        if (el) {
          el.focus();
          el.setSelectionRange(el.value.length, el.value.length);
        }
      }, 250);
    });
    const veg = h(
      'button',
      {
        class: 'chip' + (S.vegOnly ? ' on' : ''),
        'aria-pressed': S.vegOnly ? 'true' : 'false',
        onclick: () => {
          S.vegOnly = !S.vegOnly;
          renderMenu();
        },
      },
      vegDot(true),
      ' Veg'
    );
    parts.push(h('div', { class: 'searchbar' }, search, veg));
    parts.push(
      h(
        'div',
        { class: 'catbar chips' },
        cats.map((c) =>
          h(
            'button',
            {
              class: 'chip',
              onclick: () => {
                const el = document.getElementById('cat-' + c.id);
                if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
              },
            },
            c.name
          )
        )
      )
    );
    if (!cats.length) parts.push(h('div', { class: 'empty' }, 'No dishes match your search.'));
    for (const c of cats) {
      parts.push(h('h2', { class: 'cat-title', id: 'cat-' + c.id }, c.name));
      for (const i of c.items) parts.push(itemRow(i, s.status === 'OPEN' && S.info.acceptOrders));
    }
    mount(chrome.content, parts);
    renderChrome();
  }

  function simpleQty(itemId) {
    return S.cart.filter((l) => l.itemId === itemId && !l.options.length && !l.notes).reduce((a, l) => a + l.qty, 0);
  }
  function totalQtyOf(itemId) {
    return S.cart.filter((l) => l.itemId === itemId).reduce((a, l) => a + l.qty, 0);
  }

  function itemRow(i, canOrder) {
    const hasOptions = i.options.length > 0;
    let control;
    if (!i.available) control = h('span', { class: 'badge danger' }, 'Sold out');
    else if (!canOrder) control = null;
    else if (hasOptions) {
      const n = totalQtyOf(i.id);
      control = h(
        'button',
        { class: 'add', onclick: () => openItem(i) },
        n ? `ADD (${n})` : 'ADD',
        h('div', { class: 'tiny muted', style: { fontWeight: 500 } }, 'customisable')
      );
    } else {
      const n = simpleQty(i.id);
      control = n
        ? h(
            'div',
            { class: 'stepper' },
            h('button', { 'aria-label': 'Remove one ' + i.name, onclick: () => changeSimple(i, -1) }, '−'),
            h('span', { 'aria-live': 'polite' }, n),
            h('button', { 'aria-label': 'Add one ' + i.name, onclick: () => changeSimple(i, 1) }, '+')
          )
        : h('button', { class: 'add', onclick: () => changeSimple(i, 1), 'aria-label': 'Add ' + i.name }, 'ADD');
    }
    return h(
      'div',
      { class: 'item' + (i.available ? '' : ' sold') },
      h(
        'div',
        { class: 'info' },
        h(
          'div',
          { class: 'nm' },
          vegDot(i.isVeg),
          i.name,
          i.tags.slice(0, 2).map((t) => h('span', { class: 'tag' }, t))
        ),
        i.description ? h('div', { class: 'ds' }, i.description) : null,
        h(
          'div',
          { class: 'pr' },
          money(i.price),
          i.prepMinutes ? h('span', { class: 'muted small', style: { fontWeight: 500 } }, ' · ~' + i.prepMinutes + ' min') : null
        )
      ),
      h('div', { class: 'side' }, i.image ? h('img', { src: i.image, alt: '', loading: 'lazy' }) : null, control)
    );
  }

  function changeSimple(item, delta) {
    const line = S.cart.find((l) => l.itemId === item.id && !l.options.length && !l.notes);
    if (line) {
      line.qty += delta;
      if (line.qty <= 0) S.cart.splice(S.cart.indexOf(line), 1);
      if (line && line.qty > 20) line.qty = 20;
    } else if (delta > 0) {
      S.cart.push({ itemId: item.id, name: item.name, isVeg: item.isVeg, unit: item.price, qty: 1, options: [], notes: '' });
    }
    saveCart();
    const y = window.scrollY;
    renderMenu();
    window.scrollTo({ top: y });
  }

  function openItem(item) {
    openModal(
      item.name,
      (close) => {
        const picks = new Map(); // group -> Set(choice)
        for (const g of item.options) {
          picks.set(g.name, new Set());
          if (g.required && g.max === 1 && g.choices.length) picks.get(g.name).add(g.choices[0].name);
        }
        let qty = 1;
        const notes = h('input', {
          type: 'text',
          maxlength: 140,
          placeholder: 'Any special request? (optional)',
          'aria-label': 'Special request',
        });
        const err = h('div', { class: 'err', role: 'alert' });
        const addBtn = h('button', { class: 'btn primary grow' });
        const qtyEl = h('span', { 'aria-live': 'polite' }, qty);
        const unit = () => {
          let u = item.price;
          for (const g of item.options) for (const c of g.choices) if (picks.get(g.name).has(c.name)) u += c.price;
          return u;
        };
        const update = () => {
          qtyEl.textContent = qty;
          addBtn.textContent = `Add to cart · ${money(unit() * qty)}`;
        };
        const groups = item.options.map((g) => {
          const single = g.max === 1;
          const box = h('div', { class: 'optgroup' });
          const draw = () => {
            mount(
              box,
              h(
                'h3',
                null,
                g.name,
                ' ',
                h(
                  'span',
                  { class: 'muted small', style: { fontWeight: 500 } },
                  g.required ? '(required)' : single ? '(optional)' : `(choose up to ${g.max})`
                )
              ),
              g.choices.map((c) => {
                const on = picks.get(g.name).has(c.name);
                const input = h('input', { type: single ? 'radio' : 'checkbox', name: 'g-' + g.name, checked: on, 'aria-label': c.name });
                const row = h(
                  'label',
                  { class: 'opt' },
                  input,
                  h('span', { class: 'nm' }, c.name),
                  c.price ? h('span', { class: 'muted' }, '+' + money(c.price)) : null
                );
                input.addEventListener('click', (e) => {
                  const set = picks.get(g.name);
                  if (single) {
                    if (set.has(c.name) && !g.required) set.clear();
                    else {
                      set.clear();
                      set.add(c.name);
                    }
                  } else if (set.has(c.name)) set.delete(c.name);
                  else if (set.size < g.max) set.add(c.name);
                  else {
                    e.preventDefault();
                    toast(`You can choose up to ${g.max} for ${g.name}`, 'error');
                    return;
                  }
                  draw();
                  update();
                });
                return row;
              })
            );
          };
          draw();
          return box;
        });
        addBtn.addEventListener('click', () => {
          for (const g of item.options) {
            if (g.required && picks.get(g.name).size === 0) {
              err.textContent = `Please choose ${g.name}.`;
              return;
            }
          }
          const options = [];
          for (const g of item.options)
            for (const c of g.choices) if (picks.get(g.name).has(c.name)) options.push({ group: g.name, choice: c.name, price: c.price });
          const line = { itemId: item.id, name: item.name, isVeg: item.isVeg, unit: unit(), qty, options, notes: notes.value.trim() };
          const existing = S.cart.find((l) => lineKey(l) === lineKey(line));
          if (existing) existing.qty = Math.min(20, existing.qty + qty);
          else S.cart.push(line);
          saveCart();
          close();
          toast('Added to cart', 'success', 1500);
          const y = window.scrollY;
          renderMenu();
          window.scrollTo({ top: y });
        });
        update();
        return h(
          'div',
          null,
          item.description ? h('p', { class: 'muted' }, item.description) : null,
          groups,
          h('label', { class: 'field' }, h('span', null, 'Special request'), notes),
          err,
          h(
            'div',
            { class: 'row gap' },
            h(
              'div',
              { class: 'stepper' },
              h(
                'button',
                {
                  'aria-label': 'Less',
                  onclick: () => {
                    qty = Math.max(1, qty - 1);
                    update();
                  },
                },
                '−'
              ),
              qtyEl,
              h(
                'button',
                {
                  'aria-label': 'More',
                  onclick: () => {
                    qty = Math.min(20, qty + 1);
                    update();
                  },
                },
                '+'
              )
            ),
            addBtn
          )
        );
      },
      { sheet: true, noFocus: true }
    );
  }

  // ------------------------------------------------------------------ cart
  function openCart() {
    let note = S.cartNote || '';
    openModal(
      'Your order · Table ' + session().table.number,
      (close) => {
        const list = h('div');
        const totalEl = h('div', { class: 'billrow total' });
        const err = h('div', { class: 'err', role: 'alert' });
        const noteEl = h(
          'textarea',
          { rows: 2, maxlength: 200, placeholder: 'Note for the kitchen (optional)', 'aria-label': 'Note for the kitchen' },
          note
        );
        noteEl.addEventListener('input', () => {
          note = noteEl.value;
          S.cartNote = note;
        });
        const place = h('button', { class: 'btn primary block' });
        const draw = () => {
          if (!S.cart.length) return close();
          mount(
            list,
            S.cart.map((l, idx) =>
              h(
                'div',
                { class: 'row top gap', style: { padding: '10px 0', borderBottom: '1px solid var(--line)' } },
                h(
                  'div',
                  { class: 'grow' },
                  h('div', { class: 'bold' }, vegDot(l.isVeg), ' ', l.name),
                  l.options.length ? h('div', { class: 'muted small' }, l.options.map((o) => o.choice).join(', ')) : null,
                  l.notes ? h('div', { class: 'muted small' }, '“' + l.notes + '”') : null,
                  h('div', { class: 'muted small' }, money(l.unit) + ' each')
                ),
                h(
                  'div',
                  { class: 'stepper' },
                  h(
                    'button',
                    {
                      'aria-label': 'Less ' + l.name,
                      onclick: () => {
                        l.qty -= 1;
                        if (l.qty <= 0) S.cart.splice(idx, 1);
                        saveCart();
                        draw();
                        renderChrome();
                      },
                    },
                    '−'
                  ),
                  h('span', null, l.qty),
                  h(
                    'button',
                    {
                      'aria-label': 'More ' + l.name,
                      onclick: () => {
                        l.qty = Math.min(20, l.qty + 1);
                        saveCart();
                        draw();
                        renderChrome();
                      },
                    },
                    '+'
                  )
                ),
                h('div', { class: 'bold', style: { minWidth: '64px', textAlign: 'right' } }, money(l.unit * l.qty))
              )
            )
          );
          mount(totalEl, h('span', null, 'Total'), h('span', null, money(cartTotal())));
          const confirmNeeded = S.info && !session().trusted && !session().verified;
          place.textContent = S.placing ? 'Sending...' : 'Place order';
          place.disabled = S.placing;
          hint.textContent = confirmNeeded
            ? 'A team member will confirm your first order. GST is added on your final bill.'
            : 'GST is added on your final bill. You pay after your meal.';
        };
        const hint = h('p', { class: 'muted small center', style: { margin: '8px 0 0' } });
        place.addEventListener('click', async () => {
          err.textContent = '';
          if (S.placing) return;
          S.placing = true;
          draw();
          if (!S.pendingKey) S.pendingKey = 'k' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10);
          try {
            await post('/api/guest/orders', {
              items: S.cart.map((l) => ({
                itemId: l.itemId,
                qty: l.qty,
                notes: l.notes || undefined,
                options: l.options.map((o) => ({ group: o.group, choice: o.choice })),
              })),
              note: note.trim() || undefined,
              idempotencyKey: S.pendingKey,
            });
            S.pendingKey = null;
            S.cart = [];
            S.cartNote = '';
            saveCart();
            S.placing = false;
            close();
            toast('Order sent to the kitchen', 'success');
            await refreshMe();
            setTab('orders');
          } catch (e) {
            S.placing = false;
            if (e.status && e.status < 500 && e.status !== 429) S.pendingKey = null; // a rejected order may be edited and retried
            err.textContent = e.message;
            if (e.code === 'ITEM_UNAVAILABLE') {
              refreshMenu();
            }
            if (e.code === 'BILLED' || e.code === 'NO_SESSION') refreshMe();
            draw();
          }
        });
        draw();
        return h('div', null, list, h('label', { class: 'field mt' }, noteEl), totalEl, err, place, hint);
      },
      { sheet: true, noFocus: true, onClose: renderChrome }
    );
  }

  // ------------------------------------------------------------------ orders tab
  function orderCard(o) {
    const idx = STEP_INDEX[o.status];
    return h(
      'div',
      { class: 'card order' },
      h(
        'div',
        { class: 'row between' },
        h('span', { class: 'bold' }, 'Order #' + o.id),
        h('span', { class: 'muted small' }, clock(o.createdAt))
      ),
      h(
        'div',
        { class: 'row between', style: { margin: '8px 0 0' } },
        h('span', { class: 'badge ' + (STATUS_TYPE[o.status] || '') }, STATUS_LABEL[o.status] || o.status)
      ),
      o.status !== 'CANCELLED'
        ? h(
            'div',
            { class: 'steps', 'aria-hidden': 'true' },
            [1, 2, 3, 4].map((n) => h('i', { class: n < idx ? 'on' : n === idx ? 'cur' : '' }))
          )
        : o.cancelReason
          ? h('p', { class: 'muted small' }, o.cancelReason)
          : null,
      h(
        'div',
        { style: { marginTop: '8px' } },
        o.items.map((i) =>
          h(
            'div',
            { class: 'line' },
            h(
              'span',
              null,
              i.qty + ' × ' + i.name,
              i.options.length ? h('span', { class: 'muted small' }, ' (' + i.options.map((x) => x.choice).join(', ') + ')') : null,
              i.notes ? h('div', { class: 'muted small' }, '“' + i.notes + '”') : null
            ),
            h('span', { class: 'muted' }, money(i.amount))
          )
        )
      ),
      o.note ? h('p', { class: 'muted small', style: { margin: '6px 0 0' } }, 'Note: ' + o.note) : null
    );
  }

  function renderOrders() {
    const s = session();
    const orders = [...S.me.orders].reverse();
    const req = new Set((S.me.requests || []).map((r) => r.type));
    const open = s.status !== 'CLOSED';
    const reqBtn = (type, icon, label, doneLabel) =>
      h(
        'button',
        { class: 'btn' + (req.has(type) ? ' done' : ''), disabled: !open || req.has(type), onclick: () => sendRequest(type) },
        h('span', { class: 'ic', 'aria-hidden': 'true' }, icon),
        req.has(type) ? doneLabel : label
      );
    const parts = [];
    if (open)
      parts.push(
        h(
          'div',
          { class: 'actions' },
          reqBtn('WAITER', '🛎', 'Call waiter', 'Waiter called'),
          reqBtn('WATER', '💧', 'Need water', 'Water on the way'),
          reqBtn('BILL', '🧾', 'Request bill', 'Bill requested')
        )
      );
    if (!orders.length)
      parts.push(
        h(
          'div',
          { class: 'empty' },
          h('p', { class: 'bold' }, 'No orders yet'),
          h('p', null, 'Add dishes from the menu to get started.'),
          open && s.status === 'OPEN' ? h('button', { class: 'btn primary', onclick: () => setTab('menu') }, 'Browse menu') : null
        )
      );
    for (const o of orders) parts.push(orderCard(o));
    if (orders.length && S.me.estimate > 0 && !S.me.bill)
      parts.push(
        h(
          'div',
          { class: 'card' },
          h('div', { class: 'billrow bold' }, h('span', null, 'Total so far'), h('span', null, money(S.me.estimate))),
          h('div', { class: 'muted small' }, 'GST is added when your final bill is prepared.')
        )
      );
    mount(chrome.content, parts);
  }

  async function sendRequest(type) {
    try {
      await post('/api/guest/requests', { type });
      toast(
        type === 'BILL'
          ? 'We will bring your bill shortly'
          : type === 'WATER'
            ? 'Water is on the way'
            : 'A team member will be with you shortly',
        'success'
      );
      await refreshMe();
      renderTab();
    } catch (e) {
      fail(e);
    }
  }

  // ------------------------------------------------------------------ bill tab
  function newVisit() {
    S.cart = [];
    S.me = null;
    stopLive();
    showLanding();
  }

  function renderBill() {
    const b = S.me.bill;
    const s = session();
    if (!b) {
      if (s.status === 'CLOSED') {
        return mount(
          chrome.content,
          h(
            'div',
            { class: 'empty' },
            h('p', { class: 'bold' }, 'This table has been closed'),
            h('button', { class: 'btn primary', onclick: newVisit }, 'Order again')
          )
        );
      }
      return mount(
        chrome.content,
        h(
          'div',
          { class: 'empty' },
          h('p', { class: 'bold' }, 'Your bill is not ready yet'),
          h('p', null, 'When you are finished, tap below and a team member will prepare it.'),
          h(
            'button',
            {
              class: 'btn primary',
              disabled: !!(S.me.requests || []).find((r) => r.type === 'BILL') || s.billRequested,
              onclick: () => sendRequest('BILL'),
            },
            s.billRequested ? 'Bill requested' : 'Request bill'
          )
        )
      );
    }
    const parts = [];
    if (b.status === 'PAID') parts.push(paidScreen(b));
    const rows = [
      ...b.lines.map((l) =>
        h(
          'div',
          { class: 'billrow' },
          h(
            'span',
            null,
            l.qty + ' × ' + l.name,
            l.options.length ? h('span', { class: 'muted small' }, ' (' + l.options.map((o) => o.choice).join(', ') + ')') : null
          ),
          h('span', null, money(l.amount))
        )
      ),
      h('div', { class: 'billrow muted' }, h('span', null, 'Subtotal'), h('span', null, money(b.subtotal, { always2: true }))),
      b.discount > 0
        ? h(
            'div',
            { class: 'billrow ok-text', style: { color: 'var(--ok)' } },
            h('span', null, b.discountLabel || 'Discount'),
            h('span', null, '−' + money(b.discount, { always2: true }))
          )
        : null,
      b.serviceCharge > 0
        ? h(
            'div',
            { class: 'billrow muted' },
            h('span', null, 'Service charge'),
            h('span', null, money(b.serviceCharge, { always2: true }))
          )
        : null,
      b.cgst + b.sgst > 0
        ? h('div', { class: 'billrow muted' }, h('span', null, `CGST ${b.gstRate / 2}%`), h('span', null, money(b.cgst, { always2: true })))
        : null,
      b.cgst + b.sgst > 0
        ? h('div', { class: 'billrow muted' }, h('span', null, `SGST ${b.gstRate / 2}%`), h('span', null, money(b.sgst, { always2: true })))
        : null,
      b.tip > 0 ? h('div', { class: 'billrow muted' }, h('span', null, 'Tip'), h('span', null, money(b.tip, { always2: true }))) : null,
      b.roundOff !== 0
        ? h(
            'div',
            { class: 'billrow muted' },
            h('span', null, 'Round off'),
            h('span', null, (b.roundOff < 0 ? '−' : '') + money(Math.abs(b.roundOff), { always2: true }))
          )
        : null,
      h('div', { class: 'billrow total' }, h('span', null, 'Total'), h('span', null, money(b.total))),
    ];
    if (b.paid > 0) {
      rows.push(h('div', { class: 'billrow', style: { color: 'var(--ok)' } }, h('span', null, 'Paid'), h('span', null, money(b.paid))));
      if (b.status === 'ISSUED')
        rows.push(h('div', { class: 'billrow bold' }, h('span', null, 'Still to pay'), h('span', null, money(b.remaining))));
    }
    parts.push(
      h(
        'div',
        { class: 'card' },
        h(
          'div',
          { class: 'row between mb' },
          h('span', { class: 'bold' }, 'Table ' + b.tableNumber),
          b.status === 'PAID' ? h('span', { class: 'badge ok' }, 'PAID') : h('span', { class: 'badge warn' }, 'DUE')
        ),
        rows
      )
    );
    if (b.status === 'ISSUED') parts.push(payBox(b));
    if (b.status === 'PAID' || b.paid > 0)
      parts.push(
        h(
          'p',
          { class: 'center' },
          h('a', { href: `/r/${b.id}/${b.receiptToken}`, target: '_blank', rel: 'noopener' }, 'View / print receipt')
        )
      );
    mount(chrome.content, parts);
  }

  function paidScreen(b) {
    const box = h(
      'div',
      { class: 'card success' },
      h('div', { class: 'tick', 'aria-hidden': 'true' }, '✓'),
      h('h2', null, 'Payment complete'),
      h('p', { class: 'muted' }, `Thank you for dining with us! Invoice ${b.invoiceNo || ''}`)
    );
    if (!S.me.feedbackGiven) {
      let rating = 0;
      const comment = h('input', {
        type: 'text',
        maxlength: 300,
        placeholder: 'Anything we could do better? (optional)',
        'aria-label': 'Feedback comment',
      });
      const stars = h('div', { class: 'stars', role: 'radiogroup', 'aria-label': 'Rate your meal' });
      const submit = h('button', { class: 'btn primary', disabled: true }, 'Send feedback');
      const draw = () => {
        mount(
          stars,
          [1, 2, 3, 4, 5].map((n) =>
            h(
              'button',
              {
                class: n <= rating ? 'on' : '',
                role: 'radio',
                'aria-checked': n === rating ? 'true' : 'false',
                'aria-label': n + ' star' + (n > 1 ? 's' : ''),
                onclick: () => {
                  rating = n;
                  submit.disabled = false;
                  draw();
                },
              },
              '★'
            )
          )
        );
      };
      submit.addEventListener('click', async () => {
        submit.disabled = true;
        try {
          S.me = await post('/api/guest/feedback', { rating, comment: comment.value.trim() || undefined });
          toast('Thank you for your feedback!', 'success');
          renderTab();
        } catch (e) {
          fail(e);
          submit.disabled = false;
        }
      });
      draw();
      box.appendChild(
        h(
          'div',
          { style: { marginTop: '8px' } },
          h('div', { class: 'bold' }, 'How was your meal?'),
          stars,
          h('div', { style: { marginBottom: '10px' } }, comment),
          submit
        )
      );
    }
    box.appendChild(h('div', { style: { marginTop: '14px' } }, h('button', { class: 'btn', onclick: newVisit }, 'Start a new order')));
    return box;
  }

  // ------------------------------------------------------------------ payments
  function payBox(b) {
    const mode = S.info.payments.mode;
    const wrap = h('div', { class: 'paybox' });
    // tip (only before any payment)
    if (b.paid === 0 && S.info.tipPresets.length) {
      const base = b.subtotal - b.discount;
      const chips = [h('button', { class: 'chip' + (b.tip === 0 ? ' on' : ''), onclick: () => setTip(0) }, 'No tip')];
      for (const pct of S.info.tipPresets) {
        const amt = Math.round((base * pct) / 100 / 100) * 100;
        chips.push(
          h('button', { class: 'chip' + (b.tip === amt && amt > 0 ? ' on' : ''), onclick: () => setTip(amt) }, `${pct}% (${money(amt)})`)
        );
      }
      chips.push(h('button', { class: 'chip', onclick: customTip }, 'Other'));
      wrap.appendChild(
        h('div', { class: 'card' }, h('div', { class: 'bold mb' }, 'Add a tip for the team?'), h('div', { class: 'pillrow' }, chips))
      );
    }
    if (mode !== 'off') {
      wrap.appendChild(
        h(
          'button',
          { class: 'btn primary block', disabled: S.paying, onclick: () => payOnline(b.remaining) },
          `Pay ${money(b.remaining)} online`
        )
      );
      wrap.appendChild(
        h('button', { class: 'btn block', disabled: S.paying, onclick: () => splitPay(b) }, 'Pay only my share (split the bill)')
      );
      wrap.appendChild(
        h(
          'p',
          { class: 'muted small center', style: { margin: 0 } },
          mode === 'demo' ? 'Demo mode: no real money is charged.' : 'UPI, cards, net banking and wallets are accepted.'
        )
      );
    }
    if (S.info.payments.upi)
      wrap.appendChild(h('button', { class: 'btn block', onclick: () => showUpiQr(b) }, 'Pay with any UPI app (scan QR)'));
    wrap.appendChild(
      h(
        'div',
        { class: 'notice info', style: { margin: 0 } },
        'Prefer cash or card machine? Just tell a team member and they will take your payment at the table or counter.'
      )
    );
    return wrap;
  }

  async function setTip(amount) {
    try {
      S.me = await post('/api/guest/tip', { amount });
      renderTab();
    } catch (e) {
      fail(e);
    }
  }
  function customTip() {
    openModal(
      'Add a tip',
      (close) => {
        const input = h('input', {
          type: 'number',
          min: 0,
          step: 1,
          inputmode: 'numeric',
          placeholder: 'Amount in rupees',
          'aria-label': 'Tip amount in rupees',
        });
        const go = () => {
          const v = Math.round(Number(input.value) * 100);
          if (!Number.isFinite(v) || v < 0) return;
          close();
          setTip(v);
        };
        input.addEventListener('keydown', (e) => e.key === 'Enter' && go());
        return h(
          'div',
          null,
          h('label', { class: 'field' }, h('span', null, 'Tip (₹)'), input),
          h('button', { class: 'btn primary block', onclick: go }, 'Add tip')
        );
      },
      { sheet: true }
    );
  }

  function splitPay(b) {
    openModal(
      'Pay your share',
      (close) => {
        const input = h('input', {
          type: 'number',
          min: 1,
          step: 'any',
          inputmode: 'decimal',
          value: (b.remaining / 100).toFixed(2),
          'aria-label': 'Amount to pay in rupees',
        });
        const err = h('div', { class: 'err', role: 'alert' });
        const half = h(
          'div',
          { class: 'pillrow' },
          [2, 3, 4].map((n) =>
            h(
              'button',
              {
                class: 'chip',
                onclick: () => {
                  input.value = Math.ceil(b.remaining / n / 100).toFixed(2);
                },
              },
              `1/${n} (${money(Math.ceil(b.remaining / n / 100) * 100)})`
            )
          )
        );
        const go = () => {
          const paise = Math.round(Number(input.value) * 100);
          if (!Number.isFinite(paise) || paise < 100) return (err.textContent = 'The minimum is ₹1.');
          if (paise > b.remaining) return (err.textContent = 'That is more than the amount due.');
          close();
          payOnline(paise);
        };
        return h(
          'div',
          null,
          h(
            'p',
            { class: 'muted' },
            `Amount due: ${money(b.remaining)}. Other guests can pay the rest from their own phones or at the counter.`
          ),
          half,
          h('label', { class: 'field mt' }, h('span', null, 'Amount (₹)'), input),
          err,
          h('button', { class: 'btn primary block', onclick: go }, 'Continue to pay')
        );
      },
      { sheet: true }
    );
  }

  let rzScript = null;
  function loadRazorpay() {
    if (window.Razorpay) return Promise.resolve();
    if (rzScript) return rzScript;
    rzScript = new Promise((resolve, reject) => {
      const s = document.createElement('script');
      s.src = 'https://checkout.razorpay.com/v1/checkout.js';
      s.onload = resolve;
      s.onerror = () => {
        rzScript = null;
        reject(new Error('Could not load the payment window. Please check your internet connection or pay at the counter.'));
      };
      document.head.appendChild(s);
    });
    return rzScript;
  }

  async function payOnline(amount) {
    if (S.paying) return;
    S.paying = true;
    try {
      const order = await post('/api/guest/pay/create', { amount });
      if (order.mode === 'razorpay') {
        await loadRazorpay();
        await new Promise((resolve) => {
          let finished = false;
          const done = () => {
            if (!finished) {
              finished = true;
              resolve();
            }
          };
          const rz = new window.Razorpay({
            key: order.keyId,
            amount: order.amount,
            currency: order.currency,
            order_id: order.orderId,
            name: S.info.name,
            description: 'Table ' + order.tableNumber,
            theme: { color: '#c2410c' },
            retry: { enabled: true, max_count: 3 },
            handler: async (resp) => {
              try {
                S.me = await post('/api/guest/pay/verify', {
                  paymentId: order.paymentId,
                  razorpay_order_id: resp.razorpay_order_id,
                  razorpay_payment_id: resp.razorpay_payment_id,
                  razorpay_signature: resp.razorpay_signature,
                });
                toast('Payment received. Thank you!', 'success');
                S.tab = 'bill';
                renderChrome();
                renderTab();
              } catch (e) {
                toast(
                  e.message + ' If money was deducted, it will be confirmed automatically. Please check with a team member.',
                  'error',
                  9000
                );
                refreshMe();
              }
              done();
            },
            modal: {
              ondismiss: () => {
                toast('Payment cancelled', 'info');
                done();
              },
            },
          });
          rz.on('payment.failed', (r) => {
            toast((r && r.error && r.error.description) || 'The payment did not go through. You can try again.', 'error', 6000);
          });
          rz.open();
        });
      } else {
        await demoPayment(order);
      }
    } catch (e) {
      fail(e);
    } finally {
      S.paying = false;
      if (S.view === 'app' && S.tab === 'bill') renderTab();
    }
  }

  function demoPayment(order) {
    return new Promise((resolve) => {
      openModal(
        'Demo payment · ' + money(order.amount),
        (close) => {
          const info = h(
            'p',
            { class: 'muted small' },
            'This is a test screen. No real money moves. In production this opens Razorpay with UPI, cards, net banking and wallets.'
          );
          const err = h('div', { class: 'err', role: 'alert' });
          const run = async (method, outcome) => {
            err.textContent = '';
            try {
              S.me = await post('/api/guest/pay/demo', { paymentId: order.paymentId, method, outcome });
              close();
              if (outcome === 'fail') toast('Payment failed (simulated). You can try again.', 'error');
              else toast('Payment received. Thank you!', 'success');
              S.tab = 'bill';
              renderChrome();
              renderTab();
            } catch (e) {
              err.textContent = e.message;
            }
          };
          return h(
            'div',
            null,
            info,
            h(
              'div',
              { class: 'stack' },
              [
                ['UPI', 'Pay with UPI'],
                ['CARD', 'Pay with debit / credit card'],
                ['NETBANKING', 'Net banking'],
                ['WALLET', 'Wallet'],
              ].map(([m, label]) => h('button', { class: 'btn block', onclick: () => run(m, 'success') }, label))
            ),
            err,
            h('button', { class: 'btn ghost block mt', onclick: () => run('UPI', 'fail') }, 'Simulate a failed payment')
          );
        },
        { sheet: true, noFocus: true, onClose: resolve }
      );
    });
  }

  async function showUpiQr(b) {
    try {
      const r = await get('/api/guest/upi-qr?amount=' + b.remaining);
      openModal(
        'Pay ' + money(r.amount) + ' by UPI',
        () =>
          h(
            'div',
            { class: 'center' },
            h('img', { class: 'upiqr', src: r.qr, alt: 'UPI payment QR code' }),
            h('p', { class: 'muted small' }, 'Scan with any UPI app, or on this phone tap the button below. UPI ID: ' + r.vpa),
            h('a', { class: 'btn primary block', href: r.link }, 'Open UPI app'),
            h(
              'div',
              { class: 'notice info', style: { margin: '12px 0 0' } },
              'This pays the restaurant directly. After paying, please show the success screen to a team member so they can mark your bill as paid.'
            )
          ),
        { sheet: true, noFocus: true }
      );
    } catch (e) {
      fail(e);
    }
  }

  // small bridge so the chat assistant can refresh the screen and switch tabs
  window.GuestApp = {
    session: () => session(),
    refresh: () => refreshMe(),
    setTab: (t) => {
      if (S.view === 'app') setTab(t);
    },
  };

  // ------------------------------------------------------------------ go
  window.addEventListener('pageshow', (e) => {
    if (e.persisted) boot();
  });
  boot();
})();
