/* Order assistant: a chat panel on top of the guest app. Talks to /api/guest/chat. */
(function () {
  'use strict';
  const { h, get, post, fail, toast, money, safeStorage } = UI;
  const store = safeStorage();
  const MAX_SAVED = 60;

  const C = {
    el: null, // panel root
    list: null,
    chips: null,
    basket: null,
    input: null,
    sendBtn: null,
    micBtn: null,
    sessionId: null,
    messages: [], // {who:'bot'|'me', text}
    chipsData: [],
    cart: { count: 0, total: 0, lines: [] },
    busy: false,
    openState: false,
    recog: null,
  };

  const app = () => window.GuestApp;
  const key = () => 'chat:' + C.sessionId;

  function save() {
    if (!C.sessionId) return;
    store.set(key(), JSON.stringify({ m: C.messages.slice(-MAX_SAVED), c: C.chipsData }));
  }
  function load() {
    C.messages = [];
    C.chipsData = [];
    try {
      const v = JSON.parse(store.get(key()) || 'null');
      if (v && Array.isArray(v.m)) {
        C.messages = v.m.filter((x) => x && (x.who === 'bot' || x.who === 'me') && typeof x.text === 'string').slice(-MAX_SAVED);
        C.chipsData = Array.isArray(v.c) ? v.c.filter((x) => x && typeof x.label === 'string' && typeof x.text === 'string') : [];
      }
    } catch (_) {
      /* start fresh */
    }
  }

  // ------------------------------------------------------------------ DOM
  function build() {
    if (C.el) return;
    C.list = h('div', { class: 'chat-list', role: 'log', 'aria-live': 'polite', 'aria-label': 'Conversation' });
    C.chips = h('div', { class: 'chat-chips' });
    C.basket = h('div', { class: 'chat-basket hidden' });
    C.input = h('input', {
      class: 'chat-input',
      type: 'text',
      maxlength: '300',
      placeholder: 'Type your order, e.g. 2 masala chai',
      autocomplete: 'off',
      autocapitalize: 'sentences',
      enterkeyhint: 'send',
      'aria-label': 'Message',
    });
    C.sendBtn = h('button', { class: 'chat-send', type: 'submit', 'aria-label': 'Send' }, '➤');
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    C.micBtn = SR
      ? h('button', { class: 'chat-mic', type: 'button', 'aria-label': 'Speak your order', onclick: () => listen(SR) }, '🎤')
      : null;
    const form = h(
      'form',
      {
        class: 'chat-form',
        onsubmit: (e) => {
          e.preventDefault();
          const t = C.input.value.trim();
          if (t) {
            C.input.value = '';
            send(t);
          }
        },
      },
      C.micBtn,
      C.input,
      C.sendBtn
    );
    C.el = h(
      'div',
      { class: 'chat-panel hidden', role: 'dialog', 'aria-modal': 'true', 'aria-label': 'Order assistant' },
      h(
        'div',
        { class: 'chat-head' },
        h('div', null, h('div', { class: 'chat-title' }, 'Order assistant'), h('div', { class: 'chat-sub', id: 'chat-sub' }, '')),
        h('button', { class: 'chat-close', type: 'button', 'aria-label': 'Close chat', onclick: close }, '✕')
      ),
      C.list,
      C.basket,
      C.chips,
      form
    );
    document.body.appendChild(C.el);
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && C.openState) close();
    });
  }

  function renderMessages() {
    while (C.list.firstChild) C.list.removeChild(C.list.firstChild);
    for (const m of C.messages) C.list.appendChild(h('div', { class: 'chat-msg ' + (m.who === 'me' ? 'me' : 'bot') }, m.text));
    if (C.busy)
      C.list.appendChild(h('div', { class: 'chat-msg bot typing', 'aria-label': 'Assistant is typing' }, h('span'), h('span'), h('span')));
    C.list.scrollTop = C.list.scrollHeight;
  }

  function renderChips() {
    while (C.chips.firstChild) C.chips.removeChild(C.chips.firstChild);
    for (const c of C.chipsData.slice(0, 8)) {
      C.chips.appendChild(h('button', { class: 'chat-chip', type: 'button', disabled: C.busy, onclick: () => send(c.text) }, c.label));
    }
  }

  function renderBasket() {
    const cart = C.cart;
    C.basket.classList.toggle('hidden', !cart.count);
    while (C.basket.firstChild) C.basket.removeChild(C.basket.firstChild);
    if (!cart.count) return;
    C.basket.appendChild(
      h(
        'button',
        { class: 'chat-basket-btn', type: 'button', disabled: C.busy, onclick: () => send('place order') },
        h('span', null, `🛒 ${cart.count} item${cart.count > 1 ? 's' : ''} · ${money(cart.total)}`),
        h('span', null, 'Place order →')
      )
    );
  }

  function renderAll() {
    renderMessages();
    renderChips();
    renderBasket();
    const s = app() && app().session();
    const sub = document.getElementById('chat-sub');
    if (sub && s) sub.textContent = 'Table ' + s.table.number;
  }

  // ------------------------------------------------------------------ talking
  function addBot(texts) {
    for (const t of texts || []) if (t) C.messages.push({ who: 'bot', text: t });
  }

  async function ensureSession() {
    const s = app() && app().session();
    if (!s) return false;
    if (C.sessionId !== s.id) {
      C.sessionId = s.id;
      load();
      C.cart = { count: 0, total: 0, lines: [] };
      if (!C.messages.length) {
        try {
          const g = await get('/api/guest/chat');
          addBot(g.texts);
          C.chipsData = g.chips || [];
          C.cart = g.cart || C.cart;
          save();
        } catch (e) {
          fail(e);
          return false;
        }
      } else {
        // refresh the basket summary from the server (it may have changed on another screen)
        try {
          const g = await get('/api/guest/chat');
          C.cart = g.cart || C.cart;
        } catch (_) {
          /* ignore */
        }
      }
    }
    return true;
  }

  async function send(text) {
    if (C.busy) return;
    const t = String(text || '').trim();
    if (!t) return;
    C.messages.push({ who: 'me', text: t });
    C.busy = true;
    renderAll();
    try {
      const r = await post('/api/guest/chat', { message: t });
      addBot(r.texts);
      C.chipsData = r.chips || [];
      C.cart = r.cart || C.cart;
      if (r.placed && app()) app().refresh();
      if (r.ui && r.ui.tab && app()) {
        // take the guest to the bill, but leave the conversation reachable
        setTimeout(() => {
          close();
          app().setTab(r.ui.tab);
        }, 900);
      }
    } catch (e) {
      if (e && e.code === 'NO_SESSION') {
        addBot(['Your table session has ended. Please scan the QR code again to order.']);
        C.chipsData = [];
      } else if (e && e.status === 429) {
        addBot([e.message || 'You are sending messages too fast. Please wait a moment.']);
      } else {
        addBot(['Sorry, something went wrong. Please try again, or ask a team member.']);
        fail(e);
      }
    } finally {
      C.busy = false;
      save();
      renderAll();
      if (C.openState && C.input) C.input.focus({ preventScroll: true });
    }
  }

  function listen(SR) {
    if (C.recog) {
      try {
        C.recog.stop();
      } catch (_) {
        /* ignore */
      }
      return;
    }
    try {
      const rec = new SR();
      C.recog = rec;
      rec.lang = 'en-IN';
      rec.interimResults = false;
      rec.maxAlternatives = 1;
      C.micBtn.classList.add('on');
      rec.onresult = (ev) => {
        const t = ev.results && ev.results[0] && ev.results[0][0] && ev.results[0][0].transcript;
        if (t) send(t);
      };
      rec.onerror = () => toast('Could not hear you. Please try again or type.', 'error');
      rec.onend = () => {
        C.recog = null;
        C.micBtn.classList.remove('on');
      };
      rec.start();
    } catch (_) {
      C.recog = null;
      toast('Voice input is not available on this device.', 'error');
    }
  }

  // ------------------------------------------------------------------ open / close
  async function open() {
    build();
    if (!(await ensureSession())) return;
    C.openState = true;
    C.el.classList.remove('hidden');
    document.body.classList.add('chat-open');
    renderAll();
    setTimeout(() => C.input && C.input.focus({ preventScroll: true }), 50);
  }
  function close() {
    if (!C.el) return;
    C.openState = false;
    C.el.classList.add('hidden');
    document.body.classList.remove('chat-open');
    if (C.recog) {
      try {
        C.recog.stop();
      } catch (_) {
        /* ignore */
      }
    }
  }
  /** Called by the guest app when the guest leaves the ordering screens. */
  function hide() {
    close();
    C.sessionId = null;
  }

  window.GuestChat = { open, close, hide };
})();
