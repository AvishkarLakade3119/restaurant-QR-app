'use strict';

/**
 * Ordering assistant for guests.
 *
 * A rule-based assistant: it needs no external AI service, no API key and no internet, so it is free,
 * fast and predictable. It understands plain English (plus a few common Hindi/Hinglish words) and can:
 * browse the menu, answer item questions, build a basket, place the order, show order status,
 * call a waiter, ask for water, request the bill and take the guest to payment.
 *
 * Safety: prices always come from the database, ordering goes through the same checks as the normal
 * order screen (services/guestOrders.js), and an order is only placed after the guest confirms it.
 */

const crypto = require('crypto');
const { db, settings } = require('../db');
const { HttpError, nowIso } = require('../util');
const hub = require('../hub');
const sessions = require('./sessions');
const orders = require('./orders');
const billing = require('./billing');
const guestOrders = require('./guestOrders');

const MAX_QTY = 20;
const MAX_CART_LINES = 30;

// ------------------------------------------------------------------ text helpers
const NUMBER_WORDS = {
  a: 1,
  an: 1,
  one: 1,
  ek: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
  eleven: 11,
  twelve: 12,
  dozen: 12,
  couple: 2,
};
const ORDINALS = {
  first: 1,
  '1st': 1,
  second: 2,
  '2nd': 2,
  third: 3,
  '3rd': 3,
  fourth: 4,
  '4th': 4,
  fifth: 5,
  '5th': 5,
  sixth: 6,
  last: -1,
};
const STOP = new Set([
  'i',
  'me',
  'my',
  'we',
  'us',
  'our',
  'want',
  'wants',
  'would',
  'like',
  'to',
  'order',
  'add',
  'get',
  'give',
  'bring',
  'need',
  'have',
  'take',
  'please',
  'pls',
  'plz',
  'can',
  'could',
  'may',
  'will',
  'shall',
  'the',
  'of',
  'some',
  'with',
  'for',
  'and',
  'also',
  'plus',
  'then',
  'ill',
  'id',
  'lets',
  'let',
  'us',
  'just',
  'only',
  'more',
  'another',
  'extra',
  'portion',
  'plate',
  'plates',
  'piece',
  'pieces',
  'pcs',
  'glass',
  'cup',
  'cups',
  'is',
  'are',
  'it',
  'its',
  'do',
  'does',
  'you',
  'your',
  'there',
  'any',
  'in',
  'on',
  'one',
  'chahiye',
  'dena',
  'do',
  'dedo',
  'kar',
  'karo',
  'mujhe',
  'hume',
  'hamein',
  'bhi',
  'aur',
  'ek',
  'this',
  'that',
  'what',
  'whats',
  'how',
  'much',
  'price',
  'cost',
  'tell',
  'about',
  'show',
  'see',
  'list',
  'be',
  'so',
  'if',
]);

function norm(s) {
  return String(s || '')
    .toLowerCase()
    .replace(/[’']/g, '')
    .replace(/&/g, ' and ')
    .replace(/(\d+)\s*x\b/g, '$1 ')
    .replace(/\bx\s*(\d+)/g, '$1 ')
    .replace(/₹|rs\.?|inr/g, ' rs ')
    .replace(/[^\u0900-\u097fa-z0-9]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}
function stem(t) {
  if (t.length > 4 && t.endsWith('ies')) return t.slice(0, -3) + 'y';
  if (t.length > 4 && t.endsWith('es') && /(ch|sh|x|s|z)es$/.test(t)) return t.slice(0, -2);
  if (t.length > 3 && t.endsWith('s') && !t.endsWith('ss')) return t.slice(0, -1);
  return t;
}
const toks = (s) => norm(s).split(' ').filter(Boolean);
const contentToks = (s) =>
  toks(s)
    .filter((t) => !STOP.has(t) && !/^\d+$/.test(t))
    .map(stem);

function lev(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > max) return max + 1;
    for (let j = 0; j <= b.length; j++) prev[j] = cur[j];
  }
  return prev[b.length];
}
/** How well one typed word matches one menu word: 1 exact, ~0.85 typo, ~0.7 prefix, else 0. */
function tokenScore(q, w) {
  if (q === w) return 1;
  if (q.length >= 4 && w.length >= 4) {
    const max = q.length >= 8 ? 2 : 1;
    if (lev(q, w, max) <= max) return 0.85;
  } else if (q.length >= 3 && w.length >= 3 && q[0] === w[0] && lev(q, w, 1) <= 1) {
    return 0.8;
  }
  if (q.length >= 3 && w.startsWith(q)) return 0.7;
  return 0;
}

const rs = (p) => {
  const n = (Number(p) || 0) / 100;
  const whole = Math.abs(n - Math.round(n)) < 1e-9;
  return '₹' + n.toLocaleString('en-IN', { minimumFractionDigits: whole ? 0 : 2, maximumFractionDigits: 2 });
};

// ------------------------------------------------------------------ menu access
/** Dish names that contain a number ("Chicken 65") keep it: "chicken 65" must not be read as 65 chickens. */
const protectNum = (s) => s.replace(/\b(\d+)\b/g, 'n$1');
function protectDigits(menu, text) {
  let t = text;
  for (const nm of menu.numNames) t = t.split(nm.raw).join(nm.safe);
  return t;
}

function loadMenu() {
  const cats = db.prepare('SELECT * FROM categories WHERE active = 1 ORDER BY sort_order, id').all();
  const catName = new Map(cats.map((c) => [c.id, c.name]));
  const rows = db.prepare('SELECT * FROM menu_items WHERE active = 1 ORDER BY sort_order, id').all();
  const items = [];
  for (const it of rows) {
    if (!catName.has(it.category_id)) continue;
    let options = [];
    try {
      const v = JSON.parse(it.options);
      if (Array.isArray(v)) options = v;
    } catch (_) {
      /* ignore */
    }
    items.push({
      id: it.id,
      name: it.name,
      desc: it.description || '',
      price: it.price,
      isVeg: !!it.is_veg,
      tags: it.tags
        ? it.tags
            .split(',')
            .map((t) => t.trim())
            .filter(Boolean)
        : [],
      options,
      prep: it.prep_minutes,
      available: !!it.available,
      category: catName.get(it.category_id),
      categoryId: it.category_id,
      nameNorm: /\d/.test(norm(it.name)) ? protectNum(norm(it.name)) : norm(it.name),
      nameToks: contentToks(/\d/.test(norm(it.name)) ? protectNum(norm(it.name)) : it.name),
      optWords: new Set(
        options
          .flatMap((g) => [g.name].concat((g.choices || []).map((c) => c.name)))
          .flatMap((x) => contentToks(x))
          .filter((w) => w.length >= 3 && w !== 'pcs')
      ),
    });
  }
  const numNames = items
    .filter((i) => /\bn\d+\b/.test(i.nameNorm))
    .map((i) => ({ raw: i.nameNorm.replace(/\bn(\d+)\b/g, '$1'), safe: i.nameNorm }))
    .sort((a, b) => b.raw.length - a.raw.length);
  return { cats: cats.map((c) => ({ id: c.id, name: c.name, toks: contentToks(c.name) })), items, numNames };
}

/** Rank menu items against typed words. coverage = how much of the typed text is explained by the item. */
function rankItems(menu, text) {
  const q = contentToks(text);
  if (!q.length) return [];
  const full = norm(text);
  const out = [];
  for (const it of menu.items) {
    if (!it.nameToks.length) continue;
    if (it.nameNorm === full) {
      out.push({ item: it, score: 3, coverage: 1, precision: 1, exact: true });
      continue;
    }
    let matched = 0;
    const used = new Set();
    // words that only describe a size/spice choice of this dish ("half", "large") are not part of the dish name
    const qi = q.filter((t) => !it.optWords.has(t) || it.nameToks.includes(t));
    if (!qi.length) continue;
    for (const t of qi) {
      let best = 0;
      let bi = -1;
      it.nameToks.forEach((w, i) => {
        if (used.has(i)) return;
        const s = tokenScore(t, w);
        if (s > best) {
          best = s;
          bi = i;
        }
      });
      if (best > 0) {
        matched += best;
        used.add(bi);
      }
    }
    const coverage = matched / qi.length;
    if (coverage < 0.5) continue;
    const precision = used.size / it.nameToks.length;
    out.push({ item: it, score: coverage * 0.75 + precision * 0.25, coverage, precision, exact: false });
  }
  out.sort((a, b) => b.score - a.score || a.item.name.length - b.item.name.length);
  return out;
}

/** Decide between "this exact item", "which of these?" and "nothing found". */
function resolveItem(menu, text) {
  const ranked = rankItems(menu, text);
  if (!ranked.length) return { kind: 'none', near: [] };
  const top = ranked[0];
  if (top.exact || (top.coverage >= 0.99 && top.precision >= 0.99)) return { kind: 'one', item: top.item };
  const close = ranked.filter((r) => r.coverage >= 0.8 && r.score >= top.score - 0.12);
  if (top.coverage >= 0.8 && close.length === 1) return { kind: 'one', item: top.item };
  if (top.coverage >= 0.8) return { kind: 'pick', items: close.slice(0, 6).map((r) => r.item) };
  return { kind: 'none', near: ranked.slice(0, 3).map((r) => r.item) };
}

/** Find the basket line a guest is talking about ("the garlic naan"). Requires the words to really match. */
function findInCart(st, menu, lines, text) {
  let best = null;
  for (const l of lines) {
    const item = menu.items.find((i) => i.id === l.itemId);
    const r = item && rankItems({ items: [item] }, text)[0];
    if (r && r.coverage >= 0.8 && (!best || r.score > best.score)) best = { line: l, score: r.score };
  }
  return best ? best.line : null;
}

/** Keep only the words of a sentence that appear somewhere in dish names ("is chicken 65 spicy" -> "chicken 65"). */
function menuWordsOnly(menu, text) {
  const all = new Set(menu.items.flatMap((i) => i.nameToks));
  const keep = contentToks(text).filter((t) => [...all].some((w) => tokenScore(t, w) >= 0.85));
  return keep.join(' ');
}

function findCategory(menu, text) {
  const q = contentToks(text);
  if (!q.length) return null;
  let best = null;
  for (const c of menu.cats) {
    if (!c.toks.length) continue;
    let hit = 0;
    for (const t of q) if (c.toks.some((w) => tokenScore(t, w) >= 0.85)) hit++;
    if (hit === q.length && (!best || c.toks.length < best.toks.length)) best = c;
  }
  return best;
}

// ------------------------------------------------------------------ state
function loadState(device, session) {
  const row = db.prepare('SELECT * FROM chat_state WHERE device_id = ?').get(device.id);
  const blank = { deviceId: device.id, sessionId: session.id, cart: [], ctx: {}, orderKey: null };
  if (!row || row.session_id !== session.id) return blank;
  try {
    const cart = JSON.parse(row.cart);
    const ctx = JSON.parse(row.ctx);
    return {
      deviceId: device.id,
      sessionId: session.id,
      cart: Array.isArray(cart) ? cart : [],
      ctx: ctx && typeof ctx === 'object' ? ctx : {},
      orderKey: row.order_key,
    };
  } catch (_) {
    return blank;
  }
}
function saveState(st) {
  db.prepare(
    `INSERT INTO chat_state (device_id, session_id, cart, ctx, order_key, updated_at) VALUES (?,?,?,?,?,?)
     ON CONFLICT(device_id) DO UPDATE SET session_id = excluded.session_id, cart = excluded.cart, ctx = excluded.ctx,
       order_key = excluded.order_key, updated_at = excluded.updated_at`
  ).run(st.deviceId, st.sessionId, JSON.stringify(st.cart), JSON.stringify(st.ctx), st.orderKey, nowIso());
}
const touchCart = (st) => {
  st.orderKey = null;
};

// ------------------------------------------------------------------ cart
const lineKey = (l) =>
  l.itemId +
  '|' +
  (l.options || [])
    .map((o) => o.group + ':' + o.choice)
    .sort()
    .join(',') +
  '|' +
  (l.notes || '');

function cartLines(st, menu) {
  const byId = new Map(menu.items.map((i) => [i.id, i]));
  const lines = [];
  for (const l of st.cart) {
    const it = byId.get(l.itemId);
    if (!it) continue;
    let unit = it.price;
    for (const o of l.options || []) {
      const g = it.options.find((x) => x.name === o.group);
      const c = g && (g.choices || []).find((x) => x.name === o.choice);
      unit += c ? Number(c.price) || 0 : 0;
    }
    lines.push({
      key: lineKey(l),
      itemId: it.id,
      name: it.name,
      qty: l.qty,
      unit,
      amount: unit * l.qty,
      options: l.options || [],
      notes: l.notes || null,
      isVeg: it.isVeg,
    });
  }
  return lines;
}
function cartView(st, menu) {
  const lines = cartLines(st, menu);
  return {
    count: lines.reduce((a, l) => a + l.qty, 0),
    total: lines.reduce((a, l) => a + l.amount, 0),
    lines: lines.map((l) => ({ name: l.name, qty: l.qty, amount: l.amount, detail: describeDetail(l) })),
    note: st.ctx.note || null,
  };
}
function describeDetail(l) {
  const parts = (l.options || []).map((o) => o.choice);
  if (l.notes) parts.push(l.notes);
  return parts.join(', ');
}
function lineText(l) {
  const d = describeDetail(l);
  return `${l.qty} × ${l.name}${d ? ' (' + d + ')' : ''} — ${rs(l.amount)}`;
}
function cartText(st, menu) {
  const lines = cartLines(st, menu);
  if (!lines.length) return 'Your basket is empty.';
  const S = settings.get();
  const total = lines.reduce((a, l) => a + l.amount, 0);
  let t = 'Your basket:\n' + lines.map((l) => '• ' + lineText(l)).join('\n') + `\nTotal: ${rs(total)}`;
  t += S.pricesIncludeTax ? ' (taxes included)' : ' (GST is added on the bill)';
  if (st.ctx.note) t += `\nNote for kitchen: ${st.ctx.note}`;
  return t;
}
/** Drop basket lines whose dish is no longer available; tell the guest. */
function sanitizeCart(st, menu) {
  const byId = new Map(menu.items.map((i) => [i.id, i]));
  const removed = [];
  st.cart = st.cart.filter((l) => {
    const it = byId.get(l.itemId);
    if (it && it.available) return true;
    removed.push(it ? it.name : 'An item');
    return false;
  });
  if (removed.length) touchCart(st);
  return removed;
}
function addToCart(st, item, qty, options, notes) {
  const line = { itemId: item.id, qty, options: options || [], notes: notes || null };
  const key = lineKey(line);
  const ex = st.cart.find((l) => lineKey(l) === key);
  if (ex) ex.qty = Math.min(MAX_QTY, ex.qty + qty);
  else {
    if (st.cart.length >= MAX_CART_LINES) throw new HttpError(400, 'Your basket is full. Please place this order first.');
    st.cart.push(line);
  }
  touchCart(st);
  st.ctx.lastItemId = item.id;
}

// ------------------------------------------------------------------ replies
const chip = (label, text) => ({ label, text: text || label });
const BASE_CHIPS = [chip('Show menu'), chip('My basket'), chip('Order status'), chip('Call waiter'), chip('Get bill')];

function itemLine(it) {
  return `${it.isVeg ? '🟢' : '🔴'} ${it.name} — ${rs(it.price)}${it.available ? '' : ' (sold out)'}`;
}
function listItems(items, max = 10) {
  const shown = items.slice(0, max);
  let t = shown.map(itemLine).join('\n');
  if (items.length > max) t += `\n…and ${items.length - max} more.`;
  return t;
}
function addChips(items, n = 4) {
  return items
    .filter((i) => i.available)
    .slice(0, n)
    .map((i) => chip('Add ' + i.name, 'add 1 ' + i.name));
}

// ------------------------------------------------------------------ adding items (task queue)
/**
 * A task is { t:'add', qty, text, notes }. Resolving it may need an answer from the guest:
 *   pending = { t:'pick', task, items:[ids] }                      which dish?
 *   pending = { t:'opt',  task, itemId, gi, chosen:[{group,choice}] } which size/spice?
 */
function runTasks(st, menu, tasks, out) {
  const queue = tasks.slice();
  while (queue.length) {
    const task = queue.shift();
    const r = resolveItem(menu, task.text);
    if (r.kind === 'none') {
      out.notFound.push({ text: task.text, near: r.near });
      continue;
    }
    if (r.kind === 'pick') {
      st.ctx.pending = { t: 'pick', task, items: r.items.map((i) => i.id) };
      st.ctx.queue = queue;
      out.chips = r.items.map((i) => chip(i.name));
      out.texts.push(
        `Which one would you like${task.qty > 1 ? ' (' + task.qty + ')' : ''}?\n` +
          r.items.map((i, k) => `${k + 1}. ${itemLine(i)}`).join('\n')
      );
      return;
    }
    if (!continueItem(st, menu, task, r.item, [], 0, queue, out)) return;
  }
  st.ctx.pending = null;
  st.ctx.queue = [];
}

/** Resolve option groups for one item. Returns false when it stopped to ask a question. */
function continueItem(st, menu, task, item, chosen, startGroup, queue, out) {
  if (!item.available) {
    out.soldOut.push(item.name);
    return true;
  }
  const textToks = new Set(toks(task.text));
  for (let gi = startGroup; gi < item.options.length; gi++) {
    const g = item.options[gi];
    const choices = g.choices || [];
    // Try to read the choice from the guest's own words ("large chai", "half paneer tikka").
    const hits = choices.filter((c) => {
      const sig = toks(c.name).filter((w) => w.length >= 3 && !/^\d+$/.test(w) && w !== 'pcs');
      return sig.length > 0 && sig.every((w) => textToks.has(w));
    });
    if (hits.length === 1) {
      chosen.push({ group: g.name, choice: hits[0].name });
      continue;
    }
    if (g.required) {
      st.ctx.pending = { t: 'opt', task, itemId: item.id, gi, chosen };
      st.ctx.queue = queue;
      out.chips = choices.map((c) => chip(c.name + (c.price ? ` +${rs(c.price)}` : ''), c.name));
      out.texts.push(
        `${item.name}: please choose ${g.name.toLowerCase()}.\n` +
          choices.map((c, k) => `${k + 1}. ${c.name}${c.price ? ' (+' + rs(c.price) + ')' : ''}`).join('\n')
      );
      return false;
    }
  }
  try {
    addToCart(st, item, task.qty, chosen, task.notes);
    out.added.push({ item, qty: task.qty, chosen });
  } catch (e) {
    if (e instanceof HttpError) out.errors.push(e.message);
    else throw e;
  }
  return true;
}

function finishAdd(st, menu, out) {
  const lines = [];
  if (out.added.length) {
    lines.push(
      'Added to your basket:\n' +
        out.added
          .map((a) => `• ${a.qty} × ${a.item.name}${a.chosen.length ? ' (' + a.chosen.map((c) => c.choice).join(', ') + ')' : ''}`)
          .join('\n')
    );
  }
  for (const n of out.soldOut) lines.push(`Sorry, ${n} is sold out right now.`);
  for (const e of out.errors) lines.push(e);
  for (const nf of out.notFound) {
    const q = nf.text.trim();
    lines.push(
      nf.near && nf.near.length
        ? `I couldn't find "${q}" on the menu. Did you mean ${nf.near.map((i) => i.name).join(' or ')}?`
        : `I couldn't find "${q}" on the menu.`
    );
    if (nf.near && nf.near.length && !out.chips.length)
      out.chips = nf.near.filter((i) => i.available).map((i) => chip('Add ' + i.name, 'add 1 ' + i.name));
  }
  if (st.ctx.pending) {
    // a question is waiting; show what was added so far first
    return [...(lines.length ? [lines.join('\n')] : []), ...out.texts];
  }
  const view = cartLines(st, menu);
  if (view.length) {
    const total = view.reduce((a, l) => a + l.amount, 0);
    lines.push(`Basket total: ${rs(total)}. Anything else, or shall I place the order?`);
    if (!out.chips.length) out.chips = [chip('Place order'), chip('Show menu'), chip('My basket'), chip('Clear basket')];
  } else if (!lines.length) {
    lines.push('I did not add anything.');
  }
  return [lines.join('\n'), ...out.texts];
}

function newOut() {
  return { texts: [], chips: [], added: [], notFound: [], soldOut: [], errors: [] };
}

// ------------------------------------------------------------------ parsing orders
function parseQty(tokens) {
  // leading quantity: "2", "two", "a"
  if (tokens.length) {
    const f = tokens[0];
    if (/^\d+$/.test(f)) return { qty: parseInt(f, 10), rest: tokens.slice(1) };
    if (NUMBER_WORDS[f] && tokens.length > 1 && f !== 'a' && f !== 'an') return { qty: NUMBER_WORDS[f], rest: tokens.slice(1) };
    if ((f === 'a' || f === 'an' || f === 'one' || f === 'ek') && tokens.length > 1) return { qty: 1, rest: tokens.slice(1) };
  }
  const last = tokens[tokens.length - 1];
  if (tokens.length > 1 && /^\d+$/.test(last)) return { qty: parseInt(last, 10), rest: tokens.slice(0, -1) };
  // "chai x 2" already normalised; quantity after verbs: "add 2 chai"
  for (let i = 0; i < Math.min(tokens.length, 6); i++) {
    if (/^\d+$/.test(tokens[i]) && i + 1 < tokens.length)
      return { qty: parseInt(tokens[i], 10), rest: tokens.slice(0, i).concat(tokens.slice(i + 1)) };
    if (
      NUMBER_WORDS[tokens[i]] &&
      !['a', 'an'].includes(tokens[i]) &&
      i + 1 < tokens.length &&
      i > 0 &&
      ['add', 'get', 'order', 'want', 'have', 'need', 'give', 'bring', 'like'].includes(tokens[i - 1])
    )
      return { qty: NUMBER_WORDS[tokens[i]], rest: tokens.slice(0, i).concat(tokens.slice(i + 1)) };
  }
  return { qty: 1, rest: tokens };
}

const NOTE_RE = /\b(without|no|less|not too)\s+([a-z]+)\b/;

function splitSegments(text) {
  let t = norm(text);
  // pull out kitchen notes such as "without onion" so they are not read as dishes
  const notes = [];
  t = t.replace(new RegExp(NOTE_RE.source, 'g'), (m) => {
    notes.push(m);
    return ' ';
  });
  const parts = t
    .split(/\b(?:and|also|plus|then|aur)\b|,/)
    .map((s) => s.trim())
    .filter(Boolean);
  return { parts, notes };
}

function buildTasks(text) {
  const { parts, notes } = splitSegments(text);
  const tasks = [];
  for (const p of parts) {
    const { qty, rest } = parseQty(p.split(' '));
    const q = Math.max(1, Math.min(qty, MAX_QTY));
    const clean = rest.filter(
      (w) =>
        ![
          'add',
          'order',
          'get',
          'want',
          'need',
          'give',
          'bring',
          'have',
          'take',
          'like',
          'please',
          'pls',
          'plz',
          'i',
          'me',
          'we',
          'can',
          'could',
          'may',
          'ill',
          'id',
          'lets',
          'let',
          'us',
          'to',
          'would',
          'for',
          'some',
          'my',
          'basket',
          'cart',
          'in',
          'into',
          'chahiye',
          'dena',
          'dedo',
          'kar',
          'karo',
          'mujhe',
          'hume',
          'hamein',
          'bhi',
          'the',
          'also',
          'just',
          'one',
          'a',
          'an',
        ].includes(w) || /^\d+$/.test(w)
    );
    const textOut = clean.join(' ').trim();
    if (!textOut || !contentToks(textOut).length) continue;
    tasks.push({ t: 'add', qty: q, text: textOut, notes: notes.length === 1 && parts.length === 1 ? notes[0] : null, over: qty > MAX_QTY });
  }
  if (notes.length > 1 && tasks.length) tasks[tasks.length - 1].notes = notes.join(', ');
  else if (notes.length === 1 && tasks.length > 1) tasks[tasks.length - 1].notes = notes[0];
  return tasks;
}

// ------------------------------------------------------------------ intents
const RE = {
  greet: /^(hi|hii+|hello|hey|heya|hola|namaste|namaskar|good (morning|afternoon|evening)|yo|sup)\b/,
  thanks: /^(thanks|thank you|thankyou|thx|ty|shukriya|dhanyavad|great thanks|ok thanks|okay thanks)\b/,
  bye: /^(bye|goodbye|see you|that is all|thats all|thats it|nothing else|no thanks|no thank you|im done|i am done|done)\b/,
  help: /\b(help|what can you do|how does this work|how do i|commands|options available)\b/,
  menu: /\b(menu|categories|category|what do you (have|serve|sell)|what is available|whats available|what all|show everything|full menu)\b/,
  veg: /\b(non veg|nonveg|non vegetarian|veg|vegetarian|vegan|pure veg)\b/,
  recommend:
    /\b(recommend|suggest|popular|bestseller|best seller|best sellers|special|specialty|famous|favourite|favorite|must try|signature|chefs|what should i)\b/,
  cartShow:
    /\b(basket|cart|my order so far|ordered so far|what have i (added|ordered)|what did i add|review (my )?order|show (my )?order)\b/,
  cartClear: /\b(clear|empty|reset|flush)\b.*\b(basket|cart|order|everything)\b|\b(start over|start again|cancel (my )?(basket|cart))\b/,
  place: /\b(place|submit|finali[sz]e|confirm|checkout|check out|proceed|go ahead)\b|\b(order now|order it|done ordering)\b/,
  status:
    /\b(status|track|where is|wheres|where are|how long|how much time|when will|when is|eta|taking long|late|delay|not (yet )?(come|arrived|received|served)|order ready|is it ready|ready yet)\b/,
  waiter: /\b(waiter|server|staff|manager|someone|attendant|captain|team member)\b|\bcall (a |the )?(person|someone)\b|\bneed help\b/,
  water: /\b(water|paani|pani)\b/,
  bill: /\b(bill|check please|the check|pay|payment|paying|invoice|receipt|settle)\b/,
  total: /\b(total|how much (do i|will i|is it|have i)|amount|so far)\b/,
  contact: /\b(address|where are you|location|phone number|contact|call you|timings|hours|open until|close at|opening)\b/,
  allergy: /\b(allerg|nut free|gluten|jain|no onion no garlic|lactose|diabet|spice level|halal)\b/,
  remove: /\b(remove|delete|drop|cancel|hata|nikal|take off|take out|undo)\b/,
  change: /\b(make it|change|update|set|make that|reduce|increase|instead of)\b/,
  yes: /^(yes|yep|yeah|yup|y|ok|okay|sure|confirm|confirmed|correct|right|haan|han|ha|ji|place it|do it|go ahead|please do|yes please|sounds good|perfect)\b/,
  no: /^(no|nope|nah|n|cancel|dont|do not|not now|nevermind|never mind|stop|na|nahi)\b/,
  orderVerb: /\b(add|order|get|give|bring|want|need|have|take|like|ill|id|lets|chahiye|dena|dedo|send)\b/,
  question: /^(what|whats|which|is|are|does|do you|do u|tell me|how much|how many|price|cost|any|got|have you|can you tell|whos|who)\b|\?$/,
};

const startsWithNumberEarly = (n) => /^\d+\b/.test(n);

function statusLabel(s) {
  return (
    {
      NEEDS_CONFIRMATION: 'waiting for staff to confirm',
      PLACED: 'received by the kitchen',
      PREPARING: 'being prepared',
      READY: 'ready and on its way',
      SERVED: 'served',
      CANCELLED: 'cancelled',
    }[s] || s
  );
}

function ordersText(session, menu) {
  const list = orders.loadOrders('o.session_id = ?', [session.id]).filter((o) => o.status !== 'CANCELLED');
  if (!list.length) return null;
  const prep = new Map(menu.items.map((i) => [i.name, i.prep]));
  const lines = list.map((o) => {
    let eta = '';
    if (o.status === 'PLACED' || o.status === 'PREPARING') {
      const mins = Math.max(...o.items.map((i) => prep.get(i.name) || 15));
      const elapsed = Math.floor((Date.now() - Date.parse(o.createdAt)) / 60000);
      const left = Math.max(2, mins - elapsed);
      eta = ` (about ${left} min to go)`;
    }
    return `• Order #${o.id}: ${statusLabel(o.status)}${eta}\n   ${o.items.map((i) => i.qty + ' × ' + i.name).join(', ')}`;
  });
  return lines.join('\n');
}

function openRequestFor(session, type) {
  return sessions.createRequest(session.id, type);
}

// ------------------------------------------------------------------ main handler
function handle(device, session, rawMessage) {
  const S = settings.get();
  const menu = loadMenu();
  const st = loadState(device, session);
  const msg = String(rawMessage || '')
    .trim()
    .slice(0, 300);
  const n = protectDigits(menu, norm(msg));
  const result = { texts: [], chips: [], ui: null, placed: null };
  const done = (r) => {
    result.texts = r.texts;
    result.chips = r.chips && r.chips.length ? r.chips : BASE_CHIPS;
    if (r.ui) result.ui = r.ui;
    if (r.placed) result.placed = r.placed;
    saveState(st);
    result.cart = cartView(st, menu);
    return result;
  };

  const removed = sanitizeCart(st, menu);
  const prefix = removed.length
    ? [
        `${removed.join(', ')} ${removed.length > 1 ? 'are' : 'is'} no longer available, so I removed ${removed.length > 1 ? 'them' : 'it'} from your basket.`,
      ]
    : [];
  const say = (text, chips, extra) => done({ texts: [...prefix, ...(Array.isArray(text) ? text : [text])], chips, ...(extra || {}) });

  if (!n) return say('Type what you would like, for example "2 masala chai and 1 paneer tikka".', BASE_CHIPS);

  if (session.status === 'CLOSED') {
    return say('This table session is finished. Please scan the QR code again to order.', [chip('Get bill')]);
  }

  // ---- 1. an answer to a question the assistant just asked
  const pending = st.ctx.pending;
  if (pending) {
    const queue = Array.isArray(st.ctx.queue) ? st.ctx.queue : [];
    const out = newOut();
    if (pending.t === 'confirm_order') {
      if (RE.yes.test(n) || /\b(place|confirm|yes)\b/.test(n)) {
        st.ctx.pending = null;
        return placeOrder(st, menu, device, session, say);
      }
      st.ctx.pending = null;
      if (RE.no.test(n) || /\b(edit|add more|more|change|wait)\b/.test(n)) {
        return say('No problem, I have not placed it. What would you like to add or change?', [
          chip('Show menu'),
          chip('My basket'),
          chip('Clear basket'),
        ]);
      }
      // anything else is a new request: fall through
    } else if (pending.t === 'pick') {
      st.ctx.pending = null;
      st.ctx.queue = [];
      if (RE.no.test(n) && n.split(' ').length <= 3) {
        runTasks(st, menu, queue, out);
        return say(['Okay, skipped that one.', ...finishAdd(st, menu, out)], out.chips);
      }
      const byNum = parseChoiceNumber(n, pending.items.length);
      let chosenItem = null;
      if (byNum) chosenItem = menu.items.find((i) => i.id === pending.items[byNum - 1]);
      if (!chosenItem) {
        const cands = { items: pending.items.map((id) => menu.items.find((i) => i.id === id)).filter(Boolean) };
        const ranked = rankItems(cands, n);
        if (ranked.length && ranked[0].coverage >= 0.8 && (ranked.length === 1 || ranked[0].score > ranked[1].score + 0.05))
          chosenItem = ranked[0].item;
      }
      if (chosenItem) {
        const task = { ...pending.task, text: pending.task.text + ' ' + chosenItem.name };
        if (continueItem(st, menu, task, chosenItem, [], 0, queue, out)) runTasks(st, menu, queue, out);
        return say(finishAdd(st, menu, out), out.chips);
      }
      // not an answer: treat as a fresh message below
    } else if (pending.t === 'opt') {
      const item = menu.items.find((i) => i.id === pending.itemId);
      const g = item && item.options[pending.gi];
      st.ctx.pending = null;
      st.ctx.queue = [];
      if (item && g) {
        if (RE.no.test(n) && n.split(' ').length <= 3) {
          runTasks(st, menu, queue, out);
          return say(['Okay, I did not add that.', ...finishAdd(st, menu, out)], out.chips);
        }
        const choices = g.choices || [];
        let pick = null;
        const byNum = parseChoiceNumber(n, choices.length);
        if (byNum) pick = choices[byNum - 1];
        if (!pick) {
          const exact = choices.filter((c) => norm(c.name) === n);
          if (exact.length === 1) pick = exact[0];
        }
        if (!pick) {
          const hits = choices.filter((c) => {
            const sig = toks(c.name).filter((w) => w.length >= 3 && !/^\d+$/.test(w) && w !== 'pcs');
            return sig.length > 0 && sig.some((w) => toks(n).some((t) => tokenScore(t, w) >= 0.85));
          });
          if (hits.length === 1) pick = hits[0];
        }
        if (pick) {
          const chosen = pending.chosen.concat([{ group: g.name, choice: pick.name }]);
          if (continueItem(st, menu, pending.task, item, chosen, pending.gi + 1, queue, out)) runTasks(st, menu, queue, out);
          return say(finishAdd(st, menu, out), out.chips);
        }
      }
      // not an answer: treat as a fresh message below
    } else {
      st.ctx.pending = null;
    }
    st.ctx.queue = [];
  }

  // ---- 2. conversational basics
  if (RE.greet.test(n) && n.split(' ').length <= 4) {
    return say(
      `Hello! Welcome to ${S.restaurantName}. I can help you order from Table ${session.table_number}. Tell me what you would like, for example "2 masala chai and 1 paneer tikka", or tap an option.`,
      BASE_CHIPS
    );
  }
  if (RE.thanks.test(n)) return say('You are welcome! Let me know if you need anything else.', BASE_CHIPS);
  if (RE.bye.test(n) && n.split(' ').length <= 5) {
    return st.cart.length
      ? say('Your basket still has items in it. Shall I place the order?', [chip('Place order'), chip('My basket'), chip('Clear basket')])
      : say('Great! Enjoy your meal. I am here if you need anything.', BASE_CHIPS);
  }
  if (RE.help.test(n) && !RE.waiter.test(n)) {
    return say(
      'I can take your whole order here. Try:\n• "2 masala chai and 1 paneer tikka"\n• "show veg starters" or "under 200"\n• "what do you recommend?"\n• "remove chai" or "make it 3 samosa"\n• "place order", "order status"\n• "call waiter", "water please", "get bill"',
      BASE_CHIPS
    );
  }

  // ---- 3. basket and ordering actions
  if (RE.cartClear.test(n)) {
    st.cart = [];
    st.ctx.note = null;
    touchCart(st);
    return say('Done, your basket is empty.', [chip('Show menu'), chip('What do you recommend?')]);
  }
  const noteMatch = msg.match(/^\s*(?:note|notes|instruction|instructions|special request|request)\s*[:-]\s*(.{2,200})$/i);
  if (noteMatch) {
    st.ctx.note = noteMatch[1].trim();
    return say(`Got it. I will pass this note to the kitchen: "${st.ctx.note}"`, [chip('Place order'), chip('My basket')]);
  }
  if (
    (RE.cartShow.test(n) && !RE.orderVerb.test(n.replace(/\b(show|review)\b/, ''))) ||
    /^(my )?(basket|cart)$/.test(n) ||
    n === 'whats in my basket'
  ) {
    if (!st.cart.length)
      return say('Your basket is empty. What would you like to order?', [chip('Show menu'), chip('What do you recommend?')]);
    return say(cartText(st, menu), [chip('Place order'), chip('Show menu'), chip('Clear basket')]);
  }
  if (RE.remove.test(n) && !/\b(order|booking)\b.*\b(placed|already)\b/.test(n)) {
    const tasks = buildTasks(n.replace(RE.remove, ' '));
    const lines = cartLines(st, menu);
    if (tasks.length && lines.length) {
      const gone = [];
      const miss = [];
      for (const t of tasks) {
        const hit = findInCart(st, menu, lines, t.text);
        if (!hit) {
          miss.push(t.text);
          continue;
        }
        const cartLine = st.cart.find((c) => lineKey(c) === hit.key);
        const explicit = /\b\d+\b/.test(n) || /\bone\b/.test(n);
        if (explicit && cartLine.qty > t.qty) {
          cartLine.qty -= t.qty;
          gone.push(`${t.qty} × ${hit.name}`);
        } else {
          st.cart = st.cart.filter((c) => c !== cartLine);
          gone.push(hit.name);
        }
      }
      touchCart(st);
      const parts = [];
      if (gone.length) parts.push('Removed: ' + gone.join(', ') + '.');
      if (miss.length) parts.push(`I could not find "${miss.join('", "')}" in your basket.`);
      parts.push(st.cart.length ? cartText(st, menu) : 'Your basket is now empty.');
      return say(parts.join('\n'), st.cart.length ? [chip('Place order'), chip('Show menu')] : BASE_CHIPS);
    }
    if (!st.cart.length)
      return say(
        'Your basket is empty, so there is nothing to remove. Orders that are already placed can only be cancelled by staff. I can call a waiter if you like.',
        [chip('Call waiter'), chip('Show menu')]
      );
    return say(
      'Which item should I remove?\n' + lines.map((l) => '• ' + l.name).join('\n'),
      lines.slice(0, 5).map((l) => chip('Remove ' + l.name, 'remove ' + l.name))
    );
  }
  if (RE.change.test(n) && /\d|\b(one|two|three|four|five)\b/.test(n) && st.cart.length) {
    const m = n.match(
      /\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b(?!.*\b(\d+|one|two|three|four|five|six|seven|eight|nine|ten)\b)/
    );
    const qty = m ? (/^\d+$/.test(m[1]) ? parseInt(m[1], 10) : NUMBER_WORDS[m[1]]) : 0;
    const rest = n
      .replace(RE.change, ' ')
      .replace(/\b(to|it|that|into|of)\b/g, ' ')
      .replace(m ? m[0] : '', ' ')
      .replace(/\s+/g, ' ')
      .trim();
    const lines = cartLines(st, menu);
    let target = null;
    if (rest && contentToks(rest).length) {
      target = findInCart(st, menu, lines, rest);
    } else if (st.ctx.lastItemId) {
      target = lines.find((l) => l.itemId === st.ctx.lastItemId);
    }
    if (target && qty >= 0 && qty <= MAX_QTY) {
      const cartLine = st.cart.find((c) => lineKey(c) === target.key);
      if (qty === 0) st.cart = st.cart.filter((c) => c !== cartLine);
      else cartLine.qty = qty;
      touchCart(st);
      return say((qty === 0 ? `Removed ${target.name}.` : `Updated: ${qty} × ${target.name}.`) + '\n' + cartText(st, menu), [
        chip('Place order'),
        chip('Show menu'),
      ]);
    }
  }
  if (RE.status.test(n) && !RE.bill.test(n) && !/\bready to order\b/.test(n)) {
    const t = ordersText(session, menu);
    if (!t)
      return say(
        'You have not placed any order yet.' + (st.cart.length ? ' Your basket has items, shall I place it?' : ' What would you like?'),
        st.cart.length ? [chip('Place order'), chip('My basket')] : [chip('Show menu'), chip('What do you recommend?')]
      );
    return say(['Here is where your orders are:\n' + t], [chip('Call waiter'), chip('Show menu'), chip('Get bill')]);
  }
  if (RE.waiter.test(n)) {
    const r = openRequestFor(session, 'WAITER');
    hub.emitStaff('requests', 'tables');
    hub.emitSession(session.id);
    return say(
      r.created
        ? 'I have called a team member to your table. They will be with you shortly.'
        : 'A team member has already been called and is on the way.',
      BASE_CHIPS
    );
  }
  if (RE.bill.test(n) && !startsWithNumberEarly(n)) {
    return billFlow(st, menu, session, say);
  }
  if (RE.place.test(n) && !/\bbill\b/.test(n) && !/\b\d+\b/.test(n)) {
    if (st.cart.length || !/\b(checkout|check out)\b/.test(n)) return askConfirm(st, menu, say);
    return billFlow(st, menu, session, say);
  }

  // ---- 4. browsing the menu
  const hasOrderVerb = RE.orderVerb.test(n);
  const startsWithNumber = /^\d+\b/.test(n) || (NUMBER_WORDS[n.split(' ')[0]] && n.split(' ').length > 1 && n.split(' ')[0] !== 'a');
  const isQuestion = RE.question.test(n) || /\?\s*$/.test(msg);

  const budget = n.match(/\b(under|below|less than|within|upto|up to|max|maximum|budget|cheaper than)\s+(?:rs\s*)?(\d{2,5})\b/);
  if (budget && !startsWithNumber) {
    const limit = parseInt(budget[2], 10) * 100;
    let pool = menu.items.filter((i) => i.available && i.price <= limit);
    if (/\bnon veg|nonveg\b/.test(n)) pool = pool.filter((i) => !i.isVeg);
    else if (/\bveg\b|vegetarian/.test(n)) pool = pool.filter((i) => i.isVeg);
    const cat = findCategory(menu, n.replace(budget[0], ' ').replace(/\b(veg|non|show|items|dishes|food)\b/g, ' '));
    if (cat) pool = pool.filter((i) => i.categoryId === cat.id);
    pool.sort((a, b) => b.price - a.price);
    if (!pool.length) return say(`I could not find anything available under ${rs(limit)}.`, BASE_CHIPS);
    return say(`Options under ${rs(limit)}:\n` + listItems(pool, 12), addChips(pool));
  }
  if (RE.recommend.test(n) && !startsWithNumber) {
    let pool = menu.items.filter((i) => i.available && i.tags.some((t) => /best|popular|special|signature|chef|recommend/i.test(t)));
    if (/\bnon veg|nonveg\b/.test(n)) pool = pool.filter((i) => !i.isVeg);
    else if (/\bveg\b|vegetarian/.test(n)) pool = pool.filter((i) => i.isVeg);
    if (pool.length < 3) {
      const top = db
        .prepare(`SELECT item_id, SUM(qty) q FROM order_items WHERE item_id IS NOT NULL GROUP BY item_id ORDER BY q DESC LIMIT 12`)
        .all()
        .map((r) => menu.items.find((i) => i.id === r.item_id))
        .filter((i) => i && i.available && !pool.includes(i));
      pool = pool.concat(top);
    }
    if (pool.length < 3) pool = pool.concat(menu.items.filter((i) => i.available && !pool.includes(i)).slice(0, 6 - pool.length));
    return say('Guests love these:\n' + listItems(pool, 8), addChips(pool));
  }
  if (
    RE.veg.test(n) &&
    !startsWithNumber &&
    !/^(is|are|does)\b/.test(n) &&
    !(hasOrderVerb && !/\b(show|list|see|what|which|any)\b/.test(n))
  ) {
    const nonVeg = /\bnon veg|nonveg|non vegetarian\b/.test(n);
    const cat = findCategory(
      menu,
      n.replace(/\b(non|veg|vegetarian|vegan|nonveg|pure|show|list|options|items|dishes|food|any|what|which|do|you|have)\b/g, ' ')
    );
    let pool = menu.items.filter((i) => (nonVeg ? !i.isVeg : i.isVeg));
    if (cat) pool = pool.filter((i) => i.categoryId === cat.id);
    if (!pool.length) return say(`I could not find any ${nonVeg ? 'non-veg' : 'veg'} items${cat ? ' in ' + cat.name : ''}.`, BASE_CHIPS);
    return say(`${nonVeg ? 'Non-veg' : 'Vegetarian'} options${cat ? ' in ' + cat.name : ''}:\n` + listItems(pool, 12), addChips(pool));
  }
  if (RE.menu.test(n) && !startsWithNumber) {
    const menuCat = findCategory(
      menu,
      n.replace(RE.menu, ' ').replace(/\b(in|the|of|on|for|your|to|show|me|see|all|from|under|have|you|what)\b/g, ' ')
    );
    if (menuCat) {
      const pool = menu.items.filter((i) => i.categoryId === menuCat.id);
      return say(`${menuCat.name}:\n` + listItems(pool, 14), addChips(pool, 5));
    }
    const catsWithCount = menu.cats
      .map((c) => ({ c, count: menu.items.filter((i) => i.categoryId === c.id && i.available).length }))
      .filter((x) => x.count > 0);
    if (!catsWithCount.length) return say('The menu is empty right now. Please ask a team member.', [chip('Call waiter')]);
    return say(
      'Here is our menu. Tap a category to see the dishes:\n' +
        catsWithCount.map((x) => `• ${x.c.name} (${x.count})`).join('\n') +
        '\n\nOr just tell me what you want to order.',
      catsWithCount.map((x) => chip(x.c.name))
    );
  }
  if (RE.contact.test(n)) {
    const bits = [S.address && `📍 ${S.address}`, S.phone && `📞 ${S.phone}`].filter(Boolean);
    return say(bits.length ? bits.join('\n') : 'Please ask a team member for the address and timings.', BASE_CHIPS);
  }
  if (RE.allergy.test(n)) {
    return say(
      'For allergies or special diets, please tell a team member so the kitchen can be careful. You can also add a note, for example:\n"note: no nuts, severe allergy"\nShall I call a waiter?',
      [chip('Call waiter'), chip('Show menu')]
    );
  }

  // a category name on its own
  const cat = !startsWithNumber && toks(n).length <= 4 ? findCategory(menu, n) : null;
  if (cat) {
    const exactItem = rankItems(menu, n)[0];
    if (!(exactItem && exactItem.exact)) {
      const pool = menu.items.filter((i) => i.categoryId === cat.id);
      return say(`${cat.name}:\n` + listItems(pool, 14), addChips(pool, 5));
    }
  }

  // ---- 5. questions about a dish
  if (isQuestion && !startsWithNumber && !(hasOrderVerb && /^(can|could|may|will|shall)\b/.test(n))) {
    let r = resolveItem(menu, n);
    if (r.kind === 'none') {
      const reduced = menuWordsOnly(menu, n);
      if (reduced) r = resolveItem(menu, reduced);
    }
    if (r.kind === 'none') {
      // questions are looser: "is paneer tikka veg" still clearly means Paneer Tikka
      const rk = rankItems(menu, n);
      if (rk.length && rk[0].coverage >= 0.6 && (rk.length === 1 || rk[0].score - rk[1].score >= 0.1))
        r = { kind: 'one', item: rk[0].item };
    }

    const pickItem = r.kind === 'one' ? r.item : r.kind === 'pick' ? r.items[0] : null;
    if (pickItem) {
      if (r.kind === 'pick' && r.items.length > 1) {
        return say('I found these:\n' + listItems(r.items, 6), addChips(r.items, 5));
      }
      return say(
        itemInfo(pickItem),
        pickItem.available ? [chip('Add ' + pickItem.name, 'add 1 ' + pickItem.name), chip('Show menu')] : [chip('Show menu')]
      );
    }
    if (RE.total.test(n) && st.cart.length) return say(cartText(st, menu), [chip('Place order'), chip('Show menu')]);
    const found = keywordSearch(menu, n);
    if (found.length) return say('Here is what I found:\n' + listItems(found, 8), addChips(found));
  }
  if (RE.total.test(n) && !hasOrderVerb && !startsWithNumber) {
    if (st.cart.length) return say(cartText(st, menu), [chip('Place order'), chip('Show menu')]);
    const est = orders
      .loadOrders('o.session_id = ?', [session.id], { prices: true })
      .filter((o) => billing.BILLABLE.includes(o.status))
      .reduce((a, o) => a + o.total, 0);
    if (est)
      return say(`So far your orders come to ${rs(est)} before taxes and charges. Final amount will be on your bill.`, [
        chip('Get bill'),
        chip('Show menu'),
      ]);
  }

  if (
    RE.water.test(n) &&
    !/\b\d+\b/.test(n) &&
    contentToks(n).every((t) =>
      ['water', 'paani', 'pani', 'drinking', 'cold', 'normal', 'jug', 'fresh', 'tap', 'plain', 'free'].includes(t)
    )
  ) {
    const r = openRequestFor(session, 'WATER');
    hub.emitStaff('requests', 'tables');
    hub.emitSession(session.id);
    return say(r.created ? 'Sure, water is on its way to your table.' : 'Water has already been requested and is on its way.', BASE_CHIPS);
  }

  // ---- 6. adding dishes
  const tasks = buildTasks(n.replace(/^(hi+|hello|hey|namaste|hola)\b\s*/, ''));
  if (!tasks.length && (hasOrderVerb || startsWithNumber)) {
    return say('Sure! What would you like to order? You can say something like "2 masala chai and 1 paneer tikka", or browse the menu.', [
      chip('Show menu'),
      chip('What do you recommend?'),
    ]);
  }
  if (tasks.length) {
    const out = newOut();
    const overs = tasks.filter((t) => t.over);
    runTasks(st, menu, tasks, out);
    const texts = finishAdd(st, menu, out);
    if (overs.length) texts.unshift(`I can add up to ${MAX_QTY} of one dish at a time, so I used ${MAX_QTY}.`);
    const nothingMatched = !out.added.length && !st.ctx.pending && !out.soldOut.length && !out.errors.length;
    if (!nothingMatched || hasOrderVerb || startsWithNumber) {
      if (nothingMatched) {
        const found = keywordSearch(menu, n);
        if (found.length) return say(['I could not find an exact match, but these might work:\n' + listItems(found, 6)], addChips(found));
      }
      return say(texts, out.chips);
    }
  }

  // ---- 7. loose requests
  if (RE.water.test(n)) {
    const r = openRequestFor(session, 'WATER');
    hub.emitStaff('requests', 'tables');
    hub.emitSession(session.id);
    return say(r.created ? 'Sure, water is on its way to your table.' : 'Water has already been requested and is on its way.', BASE_CHIPS);
  }
  const found = keywordSearch(menu, n);
  if (found.length) return say('Here is what I found:\n' + listItems(found, 8), addChips(found));
  if (RE.yes.test(n) || RE.no.test(n)) return say('Okay. What would you like to do next?', BASE_CHIPS);
  return say(
    'Sorry, I did not understand that. You can tell me what to order (for example "2 butter naan and 1 paneer butter masala"), ask for the menu, or I can call a waiter.',
    [chip('Show menu'), chip('What do you recommend?'), chip('Call waiter')]
  );
}

function parseChoiceNumber(n, max) {
  const w = n.split(' ');
  if (w.length > 3) return 0;
  for (const t of w) {
    if (/^\d+$/.test(t)) {
      const v = parseInt(t, 10);
      if (v >= 1 && v <= max) return v;
    }
    if (ORDINALS[t]) return ORDINALS[t] === -1 ? max : ORDINALS[t] <= max ? ORDINALS[t] : 0;
    if (NUMBER_WORDS[t] && t !== 'a' && t !== 'an' && NUMBER_WORDS[t] <= max && w.length === 1) return NUMBER_WORDS[t];
  }
  return 0;
}

function itemInfo(it) {
  const bits = [`${it.isVeg ? '🟢 Veg' : '🔴 Non-veg'} · ${rs(it.price)}`];
  if (it.desc) bits.push(it.desc);
  if (it.tags.length) bits.push('Tags: ' + it.tags.join(', '));
  for (const g of it.options) {
    bits.push(
      `${g.name}${g.required ? ' (choose one)' : ' (optional)'}: ` +
        (g.choices || []).map((c) => c.name + (c.price ? ` +${rs(c.price)}` : '')).join(', ')
    );
  }
  if (it.prep) bits.push(`Usually ready in about ${it.prep} min.`);
  if (!it.available) bits.push('Sorry, this is sold out right now.');
  return `${it.name}\n` + bits.join('\n');
}

/** Free-text search across names, descriptions, tags and categories ("something sweet", "chicken"). */
const GENERIC = new Set([
  'food',
  'dish',
  'item',
  'eat',
  'something',
  'anything',
  'show',
  'menu',
  'good',
  'nice',
  'nothing',
  'thing',
  'order',
  'want',
  'hungry',
  'best',
  'tasty',
]);
function keywordSearch(menu, text) {
  const q = contentToks(text).filter((t) => t.length >= 3 && !GENERIC.has(t));
  if (!q.length) return [];
  const out = [];
  for (const it of menu.items) {
    const hay = contentToks([it.name, it.desc, it.tags.join(' '), it.category].join(' '));
    if (q.every((t) => hay.some((w) => tokenScore(t, w) >= 0.85))) out.push(it);
  }
  return out;
}

// ------------------------------------------------------------------ order + bill
function askConfirm(st, menu, say) {
  if (!st.cart.length)
    return say('Your basket is empty. What would you like to order?', [chip('Show menu'), chip('What do you recommend?')]);
  st.ctx.pending = { t: 'confirm_order' };
  return say(cartText(st, menu) + '\n\nShall I place this order?', [
    chip('Yes, place order', 'yes'),
    chip('Add more', 'no'),
    chip('Clear basket'),
  ]);
}

function placeOrder(st, menu, device, session, say) {
  if (!st.cart.length) return say('Your basket is empty, so there is nothing to place.', [chip('Show menu')]);
  if (!st.orderKey) st.orderKey = crypto.randomBytes(12).toString('hex');
  const lines = cartLines(st, menu);
  let res;
  try {
    res = guestOrders.placeGuestOrder(device, {
      items: st.cart.map((l) => ({ itemId: l.itemId, qty: l.qty, notes: l.notes || undefined, options: l.options || [] })),
      note: st.ctx.note || undefined,
      idempotencyKey: st.orderKey,
    });
  } catch (e) {
    if (e instanceof HttpError) {
      return say(`I could not place the order: ${e.message}`, [chip('My basket'), chip('Call waiter')]);
    }
    throw e;
  }
  const total = lines.reduce((a, l) => a + l.amount, 0);
  const summary = lines.map((l) => '• ' + l.qty + ' × ' + l.name + (describeDetail(l) ? ' (' + describeDetail(l) + ')' : '')).join('\n');
  st.cart = [];
  st.ctx = {};
  st.orderKey = null;
  const wait =
    res.status === 'NEEDS_CONFIRMATION'
      ? 'A team member will confirm it in a moment, and the kitchen starts right after.'
      : 'The kitchen has received it.';
  return say(
    `✅ Order #${res.orderId} placed (${rs(total)} before taxes).\n${summary}\n${wait} I will keep you posted on the status.`,
    [chip('Order status'), chip('Show menu'), chip('Get bill')],
    {
      placed: { orderId: res.orderId, status: res.status },
    }
  );
}

function billFlow(st, menu, session, say) {
  const bill = billing.activeBillForSession(session.id);
  if (bill) {
    const d = billing.getBillDetail(bill.id);
    if (d.status === 'PAID')
      return say(
        `Your bill ${d.invoiceNo ? '(' + d.invoiceNo + ') ' : ''}is fully paid. Thank you for dining with us!`,
        [chip('Open bill', 'open bill')],
        { ui: { tab: 'bill' } }
      );
    return say(
      `Your bill is ready: ${rs(d.total)} total${d.remaining !== d.total ? `, ${rs(d.remaining)} left to pay` : ''}. I opened the bill page so you can pay by UPI or card.`,
      [chip('Open bill', 'open bill')],
      { ui: { tab: 'bill' } }
    );
  }
  const list = orders
    .loadOrders('o.session_id = ?', [session.id], { prices: true })
    .filter((o) => billing.BILLABLE.includes(o.status) || o.status === 'NEEDS_CONFIRMATION');
  if (!list.length)
    return say('You have not placed any order yet, so there is no bill. What would you like to order?', [
      chip('Show menu'),
      chip('What do you recommend?'),
    ]);
  const r = openRequestFor(session, 'BILL');
  hub.emitStaff('requests', 'tables');
  hub.emitSession(session.id);
  const est = list.filter((o) => billing.BILLABLE.includes(o.status)).reduce((a, o) => a + o.total, 0);
  return say(
    (r.created ? 'I have asked the team to prepare your bill.' : 'The bill has already been requested.') +
      (est ? ` Your orders come to about ${rs(est)} before taxes and charges.` : '') +
      ' It will appear here and on the Bill tab as soon as it is ready, and you can pay by UPI or card.',
    [chip('Open bill', 'open bill'), chip('Order status')],
    { ui: { tab: 'bill' } }
  );
}

// ------------------------------------------------------------------ public API
function greeting(device, session) {
  const S = settings.get();
  const menu = loadMenu();
  const st = loadState(device, session);
  const view = cartView(st, menu);
  return {
    texts: [
      `Hi! I am the ${S.restaurantName} assistant for Table ${session.table_number}. I can take your order, show the menu, call a waiter and help with the bill. Try "2 masala chai and 1 paneer tikka".`,
    ],
    chips: BASE_CHIPS,
    cart: view,
  };
}

module.exports = { handle, greeting, _internals: { norm, resolveItem, buildTasks, loadMenu, rankItems } };
