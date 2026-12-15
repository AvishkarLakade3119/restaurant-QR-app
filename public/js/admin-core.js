/* Staff portal core: state, shell, routing, live updates, sound. */
(function () {
  'use strict';
  const { h, mount, get, post, toast, openModal, live, safeStorage } = UI;
  const store = safeStorage();

  const A = {
    user: null,
    system: null,
    perms: new Set(),
    views: [],
    current: null,
    cleanup: null,
    handlers: new Set(),
    stopLive: null,
    liveOk: false,
    badges: { orders: 0, tables: 0 },
    sound: store.get('sound') === '1',
    audio: null,
    unseen: 0,
  };
  window.Admin = A;

  A.can = (p) => A.perms.has(p);
  A.register = (view) => A.views.push(view);

  /** Run an async action, showing errors as toasts. Signs out on 401. */
  A.run = async (fn, okMsg) => {
    try {
      const r = await fn();
      if (okMsg) toast(okMsg, 'success');
      return r;
    } catch (e) {
      A.fail(e);
      return undefined;
    }
  };
  A.fail = (e) => {
    if (e && e.status === 401) {
      A.user = null;
      A.showLogin('Your session has ended. Please sign in again.');
      return;
    }
    UI.fail(e);
  };

  // ------------------------------------------------------------------ sound
  function beep(times = 2) {
    if (!A.sound) return;
    try {
      A.audio = A.audio || new (window.AudioContext || window.webkitAudioContext)();
      const ctx = A.audio;
      if (ctx.state === 'suspended') ctx.resume();
      for (let i = 0; i < times; i++) {
        const o = ctx.createOscillator();
        const g = ctx.createGain();
        o.type = 'sine';
        o.frequency.value = i % 2 ? 660 : 880;
        g.gain.setValueAtTime(0.0001, ctx.currentTime + i * 0.22);
        g.gain.exponentialRampToValueAtTime(0.35, ctx.currentTime + i * 0.22 + 0.02);
        g.gain.exponentialRampToValueAtTime(0.0001, ctx.currentTime + i * 0.22 + 0.2);
        o.connect(g);
        g.connect(ctx.destination);
        o.start(ctx.currentTime + i * 0.22);
        o.stop(ctx.currentTime + i * 0.22 + 0.22);
      }
    } catch (_) {
      /* audio not available */
    }
  }
  A.alert = (count = 1) => {
    beep(count > 1 ? 3 : 2);
    if (document.hidden) {
      A.unseen += count;
      document.title = `(${A.unseen}) New order | ${A.system ? A.system.restaurantName : 'Staff'}`;
    }
  };
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) {
      A.unseen = 0;
      document.title = 'Staff portal';
    }
  });

  // ------------------------------------------------------------------ live
  A.onLive = (fn) => {
    A.handlers.add(fn);
    return () => A.handlers.delete(fn);
  };

  function startLive() {
    if (A.stopLive) A.stopLive();
    A.stopLive = live(
      '/api/admin/events',
      () => {
        for (const fn of A.handlers) {
          try {
            fn();
          } catch (e) {
            console.error(e);
          }
        }
      },
      {
        pollMs: 20000,
        onState: (ok) => {
          A.liveOk = ok;
          const d = document.getElementById('livedot');
          if (d) {
            d.classList.toggle('on', ok);
            d.title = ok ? 'Live: updates appear instantly' : 'Reconnecting...';
          }
        },
      }
    );
  }

  // ------------------------------------------------------------------ login
  A.showLogin = function (message) {
    if (A.stopLive) A.stopLive();
    A.stopLive = null;
    if (A.cleanup) A.cleanup();
    A.cleanup = null;
    A.handlers.clear();
    const root = document.getElementById('root');
    const email = h('input', { type: 'email', autocomplete: 'username', required: true, 'aria-label': 'Email', inputmode: 'email' });
    const pass = h('input', { type: 'password', autocomplete: 'current-password', required: true, 'aria-label': 'Password' });
    const err = h('div', { class: 'err', role: 'alert' }, message || '');
    const btn = h('button', { class: 'btn primary block', type: 'submit' }, 'Sign in');
    const form = h(
      'form',
      { class: 'card login-card', novalidate: true },
      h('h1', null, 'Staff sign in'),
      h('p', { class: 'muted' }, 'Orders, tables and billing'),
      h('label', { class: 'field' }, h('span', null, 'Email'), email),
      h('label', { class: 'field' }, h('span', null, 'Password'), pass),
      err,
      btn
    );
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      err.textContent = '';
      if (!email.value.trim() || !pass.value) {
        err.textContent = 'Please enter your email and password.';
        return;
      }
      btn.disabled = true;
      btn.textContent = 'Signing in...';
      try {
        await post('/api/admin/login', { email: email.value.trim(), password: pass.value });
        await A.start();
      } catch (ex) {
        err.textContent = ex.message;
        btn.disabled = false;
        btn.textContent = 'Sign in';
      }
    });
    mount(root, h('div', { class: 'login-wrap' }, form));
    setTimeout(() => email.focus(), 50);
  };

  // ------------------------------------------------------------------ shell
  A.start = async function () {
    const me = await get('/api/admin/me');
    A.user = me.user;
    A.system = me.system;
    A.perms = new Set(me.user.permissions);
    try {
      A.settings = (await get('/api/admin/settings')).settings;
    } catch (_) {
      A.settings = {};
    }
    document.title = 'Staff portal | ' + me.system.restaurantName;
    renderShell();
    startLive();
    if (A.afterStart) A.afterStart();
    route();
  };

  function visibleViews() {
    return A.views.filter((v) => !v.perm || A.can(v.perm));
  }

  function renderShell() {
    const root = document.getElementById('root');
    const nav = h('nav', { class: 'side', 'aria-label': 'Main' });
    nav.appendChild(h('div', { class: 'brand' }, A.system.restaurantName));
    for (const v of visibleViews()) {
      nav.appendChild(
        h(
          'button',
          { class: 'navbtn', id: 'nav-' + v.id, onclick: () => (location.hash = '#/' + v.id) },
          h('span', { 'aria-hidden': 'true' }, v.icon),
          v.label,
          h('span', { class: 'dot hidden', id: 'dot-' + v.id }, '0')
        )
      );
    }
    nav.appendChild(
      h(
        'div',
        { class: 'foot' },
        h('div', { class: 'bold' }, A.user.name),
        h('div', { class: 'muted' }, A.user.role.charAt(0) + A.user.role.slice(1).toLowerCase()),
        h('button', { class: 'btn small block mt', onclick: signOut }, 'Sign out')
      )
    );
    const soundBtn = h('button', { class: 'btn small', id: 'soundbtn', onclick: toggleSound, 'aria-pressed': A.sound ? 'true' : 'false' });
    const head = h(
      'div',
      { class: 'mainhead' },
      h('h1', { id: 'viewtitle' }, ''),
      h('span', { class: 'livedot' + (A.liveOk ? ' on' : ''), id: 'livedot', title: 'Live updates' }),
      soundBtn
    );
    mount(root, h('div', { class: 'shell' }, nav, h('main', { class: 'main' }, head, h('div', { class: 'view', id: 'view' }))));
    paintSound();
    if (!window.__adminHash) {
      window.__adminHash = true;
      window.addEventListener('hashchange', route);
    }
  }

  function paintSound() {
    const b = document.getElementById('soundbtn');
    if (!b) return;
    b.textContent = A.sound ? '🔔 Sound on' : '🔕 Sound off';
    b.setAttribute('aria-pressed', A.sound ? 'true' : 'false');
  }
  function toggleSound() {
    A.sound = !A.sound;
    store.set('sound', A.sound ? '1' : '0');
    paintSound();
    if (A.sound) beep(1);
  }

  async function signOut() {
    try {
      await post('/api/admin/logout');
    } catch (_) {
      /* ignore */
    }
    A.user = null;
    A.showLogin();
  }

  A.setBadge = (id, n) => {
    const el = document.getElementById('dot-' + id);
    if (!el) return;
    el.textContent = String(n);
    el.classList.toggle('hidden', !n);
  };

  function route() {
    if (!A.user) return;
    const id = (location.hash.replace(/^#\//, '') || '').split('?')[0];
    const views = visibleViews();
    const view = views.find((v) => v.id === id) || views[0];
    if (!view) return;
    if (id !== view.id) {
      history.replaceState(null, '', '#/' + view.id);
    }
    if (A.cleanup) {
      try {
        A.cleanup();
      } catch (_) {
        /* ignore */
      }
      A.cleanup = null;
    }
    A.handlers.delete(A.viewHandler);
    A.current = view.id;
    for (const b of document.querySelectorAll('.navbtn')) b.classList.toggle('on', b.id === 'nav-' + view.id);
    const title = document.getElementById('viewtitle');
    if (title) title.textContent = view.title || view.label;
    const container = document.getElementById('view');
    mount(container, h('div', { class: 'spinner', role: 'status' }));
    window.scrollTo({ top: 0 });
    Promise.resolve(view.render(container))
      .then((res) => {
        if (A.current !== view.id) {
          if (res && res.cleanup) res.cleanup();
          return;
        }
        A.cleanup = res && res.cleanup ? res.cleanup : null;
        if (res && res.onLive) {
          A.viewHandler = res.onLive;
          A.handlers.add(res.onLive);
        }
      })
      .catch((e) => {
        A.fail(e);
        mount(
          container,
          h(
            'div',
            { class: 'empty' },
            h('p', { class: 'bold' }, 'Could not load this page'),
            h('p', null, e.message),
            h('button', { class: 'btn primary', onclick: route }, 'Try again')
          )
        );
      });
  }
  A.route = route;

  A.openModal = openModal;
})();
