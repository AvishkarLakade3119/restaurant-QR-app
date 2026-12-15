/* Shared helpers for the guest app and the admin portal. No dependencies. */
(function () {
  'use strict';

  /** Build a DOM element. h('div', {class:'x', onclick: fn}, 'text', child, [more]) */
  function h(tag, props, ...kids) {
    const el = document.createElement(tag);
    if (props) {
      for (const [k, v] of Object.entries(props)) {
        if (v === undefined || v === null || v === false) continue;
        if (k === 'class') el.className = v;
        else if (k === 'dataset') Object.assign(el.dataset, v);
        else if (k === 'style' && typeof v === 'object') Object.assign(el.style, v);
        else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2).toLowerCase(), v);
        else if (k === 'value') el.value = v;
        else if (k === 'checked' || k === 'disabled' || k === 'selected' || k === 'hidden' || k === 'required') el[k] = !!v;
        else el.setAttribute(k, v === true ? '' : String(v));
      }
    }
    append(el, kids);
    return el;
  }

  function append(el, kids) {
    for (const k of kids) {
      if (k === null || k === undefined || k === false) continue;
      if (Array.isArray(k)) append(el, k);
      else if (k instanceof Node) el.appendChild(k);
      else el.appendChild(document.createTextNode(String(k)));
    }
  }

  const $ = (sel, root) => (root || document).querySelector(sel);
  const $$ = (sel, root) => Array.from((root || document).querySelectorAll(sel));
  function clear(el) {
    while (el.firstChild) el.removeChild(el.firstChild);
    return el;
  }
  function mount(el, ...kids) {
    clear(el);
    append(el, kids);
  }

  /** Paise to a display string. Whole rupees drop the decimals. */
  function money(p, { always2 = false } = {}) {
    const n = (Number(p) || 0) / 100;
    const whole = Math.abs(n - Math.round(n)) < 1e-9;
    return '₹' + n.toLocaleString('en-IN', { minimumFractionDigits: whole && !always2 ? 0 : 2, maximumFractionDigits: 2 });
  }

  const rupeesToPaise = (v) => {
    const n = Number(String(v).replace(/[,\s₹]/g, ''));
    return Number.isFinite(n) ? Math.round(n * 100) : NaN;
  };

  class ApiError extends Error {
    constructor(message, status, code, extra) {
      super(message);
      this.status = status;
      this.code = code;
      this.extra = extra;
    }
  }

  async function api(method, url, body) {
    let res;
    try {
      res = await fetch(url, {
        method,
        credentials: 'same-origin',
        headers: body !== undefined ? { 'Content-Type': 'application/json' } : undefined,
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch (e) {
      throw new ApiError('No connection. Please check your internet and try again.', 0, 'OFFLINE');
    }
    let data = null;
    const ct = res.headers.get('content-type') || '';
    if (ct.includes('application/json')) {
      try {
        data = await res.json();
      } catch (_) {
        data = null;
      }
    }
    if (!res.ok)
      throw new ApiError((data && data.error) || `Something went wrong (${res.status})`, res.status, data && data.code, data && data.extra);
    return data;
  }
  const get = (u) => api('GET', u);
  const post = (u, b) => api('POST', u, b === undefined ? {} : b);
  const put = (u, b) => api('PUT', u, b);
  const patch = (u, b) => api('PATCH', u, b);
  const del = (u) => api('DELETE', u);

  // ---------------------------------------------------------------- toasts
  let toastHost;
  function toast(message, type = 'info', ms = 3500) {
    if (!toastHost) {
      toastHost = h('div', { class: 'toasts', role: 'status', 'aria-live': 'polite' });
      document.body.appendChild(toastHost);
    }
    for (const old of Array.from(toastHost.children)) if (old.textContent === message) old.remove();
    while (toastHost.children.length >= 2) toastHost.removeChild(toastHost.firstChild);
    const t = h('div', { class: 'toast ' + type }, message);
    toastHost.appendChild(t);
    setTimeout(() => {
      t.classList.add('out');
      setTimeout(() => t.remove(), 300);
    }, ms);
  }
  const fail = (e) => toast(e && e.message ? e.message : 'Something went wrong', 'error', 5000);

  // ---------------------------------------------------------------- modal / sheet
  /**
   * Opens a dialog. content(close) returns a node. Returns close().
   * opts.sheet = true shows it as a bottom sheet on phones.
   */
  function openModal(title, content, opts = {}) {
    const prevFocus = document.activeElement;
    let closed = false;
    const back = h('div', { class: 'backdrop' });
    const box = h('div', {
      class: 'modal' + (opts.sheet ? ' sheet' : '') + (opts.wide ? ' wide' : ''),
      role: 'dialog',
      'aria-modal': 'true',
      'aria-label': title,
    });
    function close(result) {
      if (closed) return;
      closed = true;
      back.remove();
      document.removeEventListener('keydown', onKey);
      document.body.classList.remove('modal-open');
      if (prevFocus && prevFocus.focus) prevFocus.focus();
      if (opts.onClose) opts.onClose(result);
    }
    function onKey(e) {
      if (e.key === 'Escape') close();
    }
    const head = h(
      'div',
      { class: 'modal-head' },
      h('h2', null, title),
      h('button', { class: 'icon-btn', 'aria-label': 'Close', onclick: () => close() }, '✕')
    );
    box.appendChild(head);
    const body = h('div', { class: 'modal-body' });
    body.appendChild(content(close));
    box.appendChild(body);
    back.appendChild(box);
    back.addEventListener('mousedown', (e) => {
      if (e.target === back) close();
    });
    document.addEventListener('keydown', onKey);
    document.body.classList.add('modal-open');
    document.body.appendChild(back);
    const focusable = box.querySelector('input,select,textarea,button.primary,button:not(.icon-btn)');
    if (focusable && !opts.noFocus) setTimeout(() => focusable.focus({ preventScroll: true }), 30);
    return close;
  }

  function confirmDialog(title, message, okLabel = 'Confirm', danger = false) {
    return new Promise((resolve) => {
      let answered = false;
      openModal(
        title,
        (close) =>
          h(
            'div',
            null,
            h('p', { class: 'pre' }, message),
            h(
              'div',
              { class: 'row end gap' },
              h('button', { class: 'btn', onclick: () => close(false) }, 'Cancel'),
              h(
                'button',
                {
                  class: 'btn ' + (danger ? 'danger' : 'primary'),
                  onclick: () => {
                    answered = true;
                    close(true);
                  },
                },
                okLabel
              )
            )
          ),
        { onClose: () => resolve(answered) }
      );
    });
  }

  function promptDialog(title, label, { initial = '', placeholder = '', okLabel = 'OK', required = false, multiline = false } = {}) {
    return new Promise((resolve) => {
      let value = null;
      openModal(
        title,
        (close) => {
          const input = multiline
            ? h('textarea', { rows: 3, placeholder, maxlength: 200 }, initial)
            : h('input', { type: 'text', value: initial, placeholder, maxlength: 200 });
          const submit = () => {
            const v = input.value.trim();
            if (required && !v) {
              input.focus();
              return;
            }
            value = v;
            close();
          };
          if (!multiline) input.addEventListener('keydown', (e) => e.key === 'Enter' && submit());
          return h(
            'div',
            null,
            h('label', { class: 'field' }, h('span', null, label), input),
            h(
              'div',
              { class: 'row end gap' },
              h('button', { class: 'btn', onclick: () => close() }, 'Cancel'),
              h('button', { class: 'btn primary', onclick: submit }, okLabel)
            )
          );
        },
        { onClose: () => resolve(value) }
      );
    });
  }

  // ---------------------------------------------------------------- time
  function ago(iso) {
    const s = Math.max(0, Math.round((Date.now() - Date.parse(iso)) / 1000));
    if (s < 60) return 'just now';
    const m = Math.floor(s / 60);
    if (m < 60) return m + ' min ago';
    const hr = Math.floor(m / 60);
    if (hr < 24) return hr + ' h ' + (m % 60) + ' min ago';
    return Math.floor(hr / 24) + ' d ago';
  }
  const minutesSince = (iso) => Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 60000));
  const clock = (iso) => new Date(iso).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit' });
  const dateTime = (iso) => new Date(iso).toLocaleString('en-IN', { day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' });

  // ---------------------------------------------------------------- live updates
  /**
   * Connects to a Server-Sent Events URL; calls onChange (debounced) on every hint.
   * Also polls as a safety net, and refreshes when the tab becomes visible again.
   */
  function live(url, onChange, { pollMs = 20000, onState } = {}) {
    let es = null;
    let timer = null;
    let poll = null;
    let stopped = false;
    const fire = () => {
      clearTimeout(timer);
      timer = setTimeout(() => !stopped && onChange(), 200);
    };
    function connect() {
      if (stopped || typeof EventSource === 'undefined') return;
      es = new EventSource(url);
      es.addEventListener('change', (e) => {
        let t = '';
        try {
          t = JSON.parse(e.data).type;
        } catch (_) {
          /* ignore */
        }
        if (t !== 'hello') fire();
      });
      es.onopen = () => onState && onState(true);
      es.onerror = () => onState && onState(false);
    }
    connect();
    poll = setInterval(() => !stopped && !document.hidden && onChange(), pollMs);
    const vis = () => {
      if (!document.hidden) fire();
    };
    document.addEventListener('visibilitychange', vis);
    return () => {
      stopped = true;
      clearTimeout(timer);
      clearInterval(poll);
      document.removeEventListener('visibilitychange', vis);
      if (es) es.close();
    };
  }

  const debounce = (fn, ms) => {
    let t;
    return (...a) => {
      clearTimeout(t);
      t = setTimeout(() => fn(...a), ms);
    };
  };

  function safeStorage() {
    try {
      const k = '__t';
      localStorage.setItem(k, '1');
      localStorage.removeItem(k);
      return {
        get: (key) => {
          try {
            return localStorage.getItem(key);
          } catch (_) {
            return null;
          }
        },
        set: (key, v) => {
          try {
            localStorage.setItem(key, v);
          } catch (_) {
            /* ignore */
          }
        },
        remove: (key) => {
          try {
            localStorage.removeItem(key);
          } catch (_) {
            /* ignore */
          }
        },
      };
    } catch (_) {
      const mem = new Map();
      return { get: (k) => (mem.has(k) ? mem.get(k) : null), set: (k, v) => mem.set(k, v), remove: (k) => mem.delete(k) };
    }
  }

  const vegDot = (isVeg) =>
    h('span', {
      class: 'vegdot ' + (isVeg ? 'veg' : 'nonveg'),
      title: isVeg ? 'Vegetarian' : 'Non-vegetarian',
      role: 'img',
      'aria-label': isVeg ? 'Vegetarian' : 'Non-vegetarian',
    });

  window.UI = {
    h,
    $,
    $$,
    clear,
    mount,
    money,
    rupeesToPaise,
    api,
    get,
    post,
    put,
    patch,
    del,
    ApiError,
    toast,
    fail,
    openModal,
    confirmDialog,
    promptDialog,
    ago,
    minutesSince,
    clock,
    dateTime,
    live,
    debounce,
    safeStorage,
    vegDot,
  };
})();
