'use strict';

const { db, settings, audit } = require('../db');
const { HttpError, nowIso } = require('../util');

const ACTIVE_STATUSES = ['NEEDS_CONFIRMATION', 'PLACED', 'PREPARING', 'READY'];
const FLOW = ['PLACED', 'PREPARING', 'READY', 'SERVED'];

function parseOptions(s) {
  try {
    const v = JSON.parse(s);
    return Array.isArray(v) ? v : [];
  } catch (_) {
    return [];
  }
}

// ------------------------------------------------------------ validation
/**
 * Validate requested lines against the live menu and compute server-side prices.
 * Never trusts a price sent by the browser.
 */
function priceLines(rawItems) {
  if (!Array.isArray(rawItems) || rawItems.length === 0) throw new HttpError(400, 'Your cart is empty');
  if (rawItems.length > 40) throw new HttpError(400, 'Too many different items in one order');
  const get = db.prepare(`SELECT m.*, c.active AS cat_active FROM menu_items m JOIN categories c ON c.id = m.category_id WHERE m.id = ?`);
  const lines = [];
  let totalQty = 0;
  for (const raw of rawItems) {
    const itemId = Number(raw.itemId);
    const qty = Number(raw.qty);
    if (!Number.isInteger(itemId) || !Number.isInteger(qty) || qty < 1 || qty > 20) throw new HttpError(400, 'Invalid item or quantity');
    totalQty += qty;
    const item = get.get(itemId);
    if (!item || !item.active || !item.cat_active)
      throw new HttpError(409, 'An item in your cart is no longer on the menu', 'ITEM_UNAVAILABLE');
    if (!item.available) throw new HttpError(409, `${item.name} is sold out right now`, 'ITEM_UNAVAILABLE');

    const groups = parseOptions(item.options);
    const picked = Array.isArray(raw.options) ? raw.options : [];
    const chosen = [];
    for (const g of groups) {
      const sel = picked.filter((p) => p && p.group === g.name);
      const max = Number.isInteger(g.max) && g.max > 0 ? g.max : 1;
      if (g.required && sel.length === 0) throw new HttpError(400, `Please choose ${g.name} for ${item.name}`);
      if (sel.length > max) throw new HttpError(400, `Too many choices for ${g.name} on ${item.name}`);
      const seen = new Set();
      for (const s of sel) {
        const choice = (g.choices || []).find((c) => c.name === s.choice);
        if (!choice) throw new HttpError(400, `Invalid choice for ${g.name} on ${item.name}`);
        if (seen.has(choice.name)) continue;
        seen.add(choice.name);
        chosen.push({ group: g.name, choice: choice.name, price: Number(choice.price) || 0 });
      }
    }
    for (const p of picked) {
      if (!p || !groups.some((g) => g.name === p.group)) throw new HttpError(400, `Invalid option on ${item.name}`);
    }
    const notes = raw.notes ? String(raw.notes).trim().slice(0, 140) : null;
    const unit = item.price + chosen.reduce((a, c) => a + c.price, 0);
    lines.push({ item, qty, notes, options: chosen, unit });
  }
  if (totalQty > 100) throw new HttpError(400, 'Too many items in one order');
  return lines;
}

/**
 * Insert an order for an existing session. Caller must already have checked who may order.
 */
function insertOrder({ sessionId, deviceId = null, source, userId = null, status, items, note, idempotencyKey = null }) {
  const lines = priceLines(items);
  const now = nowIso();
  return db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO orders (session_id, device_id, source, status, note, idempotency_key, created_by, created_at, updated_at)
         VALUES (?,?,?,?,?,?,?,?,?)`
      )
      .run(sessionId, deviceId, source, status, note ? String(note).trim().slice(0, 200) : null, idempotencyKey, userId, now, now);
    const orderId = Number(info.lastInsertRowid);
    const ins = db.prepare(
      'INSERT INTO order_items (order_id, item_id, name, unit_price, qty, notes, options, is_veg) VALUES (?,?,?,?,?,?,?,?)'
    );
    for (const l of lines)
      ins.run(orderId, l.item.id, l.item.name, l.unit, l.qty, l.notes, JSON.stringify(l.options), l.item.is_veg ? 1 : 0);
    db.prepare('UPDATE table_sessions SET last_activity_at = ? WHERE id = ?').run(now, sessionId);
    return orderId;
  })();
}

// ------------------------------------------------------------ reading
/**
 * Load orders with their items. `where` is a trusted SQL fragment (never user text).
 */
function loadOrders(where, params, { prices = false } = {}) {
  const rows = db
    .prepare(
      `SELECT o.*, t.number AS table_number, t.id AS table_id, s.status AS session_status, s.verified AS session_verified
       FROM orders o JOIN table_sessions s ON s.id = o.session_id JOIN tables t ON t.id = s.table_id
       WHERE ${where} ORDER BY o.created_at ASC, o.id ASC`
    )
    .all(...params);
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.id);
  const itemRows = db.prepare(`SELECT * FROM order_items WHERE order_id IN (${ids.map(() => '?').join(',')}) ORDER BY id`).all(...ids);
  const byOrder = new Map();
  for (const it of itemRows) {
    if (!byOrder.has(it.order_id)) byOrder.set(it.order_id, []);
    byOrder.get(it.order_id).push(it);
  }
  return rows.map((o) => {
    const items = (byOrder.get(o.id) || []).map((it) => {
      const out = {
        id: it.id,
        name: it.name,
        qty: it.qty,
        notes: it.notes,
        options: parseOptions(it.options),
        isVeg: !!it.is_veg,
      };
      if (prices) {
        out.unitPrice = it.unit_price;
        out.amount = it.unit_price * it.qty;
      }
      return out;
    });
    const out = {
      id: o.id,
      sessionId: o.session_id,
      tableId: o.table_id,
      tableNumber: o.table_number,
      status: o.status,
      source: o.source,
      note: o.note,
      cancelReason: o.cancel_reason,
      createdAt: o.created_at,
      updatedAt: o.updated_at,
      sessionStatus: o.session_status,
      items,
    };
    if (prices) out.total = items.reduce((a, i) => a + i.amount, 0);
    return out;
  });
}

// ------------------------------------------------------------ transitions
function getOrder(orderId) {
  const o = db
    .prepare('SELECT o.*, s.status AS session_status FROM orders o JOIN table_sessions s ON s.id = o.session_id WHERE o.id = ?')
    .get(orderId);
  if (!o) throw new HttpError(404, 'Order not found');
  return o;
}

function setStatus(user, orderId, newStatus) {
  const o = getOrder(orderId);
  if (!FLOW.includes(newStatus)) throw new HttpError(400, 'Invalid status');
  if (o.status === 'NEEDS_CONFIRMATION') throw new HttpError(409, 'Confirm this order first', 'NEEDS_CONFIRMATION');
  if (o.status === 'CANCELLED') throw new HttpError(409, 'This order was cancelled');
  if (o.session_status === 'CLOSED') throw new HttpError(409, 'This table is already closed');
  if (user.role === 'KITCHEN' && !['PREPARING', 'READY'].includes(newStatus)) {
    throw new HttpError(403, 'Kitchen staff can only mark orders as preparing or ready', 'FORBIDDEN');
  }
  db.prepare('UPDATE orders SET status = ?, updated_at = ? WHERE id = ?').run(newStatus, nowIso(), o.id);
  db.prepare('UPDATE table_sessions SET last_activity_at = ? WHERE id = ?').run(nowIso(), o.session_id);
  return o.session_id;
}

function confirmOrder(user, orderId) {
  return db.transaction(() => {
    const o = getOrder(orderId);
    if (o.status !== 'NEEDS_CONFIRMATION') throw new HttpError(409, 'This order does not need confirmation');
    if (o.session_status !== 'OPEN') throw new HttpError(409, 'This table is not open for new orders');
    const now = nowIso();
    db.prepare("UPDATE orders SET status = 'PLACED', confirmed_by = ?, updated_at = ? WHERE id = ?").run(user.id, now, o.id);
    db.prepare(
      "UPDATE table_sessions SET verified = 1, verified_via = COALESCE(verified_via, 'STAFF'), verified_by = COALESCE(verified_by, ?), last_activity_at = ? WHERE id = ?"
    ).run(user.id, now, o.session_id);
    if (o.device_id)
      db.prepare('UPDATE session_devices SET trusted = 1 WHERE session_id = ? AND device_id = ?').run(o.session_id, o.device_id);
    audit(user, 'order.confirm', 'order', o.id);
    return o.session_id;
  })();
}

function cancelOrder(user, orderId, reason, canCancelServed) {
  return db.transaction(() => {
    const o = getOrder(orderId);
    if (o.status === 'CANCELLED') throw new HttpError(409, 'Order is already cancelled');
    if (o.status === 'SERVED' && !canCancelServed)
      throw new HttpError(403, 'Only a manager can cancel an order that was already served', 'FORBIDDEN');
    if (o.session_status === 'BILLED')
      throw new HttpError(409, 'A bill is already issued. Cancel the bill first, then cancel the order.', 'BILLED');
    if (o.session_status === 'CLOSED') throw new HttpError(409, 'This table is already closed');
    db.prepare("UPDATE orders SET status = 'CANCELLED', cancel_reason = ?, updated_at = ? WHERE id = ?").run(
      reason ? String(reason).slice(0, 200) : 'Cancelled by staff',
      nowIso(),
      o.id
    );
    audit(user, 'order.cancel', 'order', o.id, { reason, was: o.status });
    return o.session_id;
  })();
}

/** Cancels guest orders nobody confirmed in time. Returns affected session ids. */
function expireUnconfirmed() {
  const mins = settings.get().unconfirmedExpiryMinutes;
  const cutoff = new Date(Date.now() - mins * 60000).toISOString();
  const rows = db.prepare("SELECT id, session_id FROM orders WHERE status = 'NEEDS_CONFIRMATION' AND created_at < ?").all(cutoff);
  if (rows.length === 0) return [];
  const up = db.prepare(
    "UPDATE orders SET status = 'CANCELLED', cancel_reason = 'Not confirmed by staff in time', updated_at = ? WHERE id = ?"
  );
  const now = nowIso();
  db.transaction(() => rows.forEach((r) => up.run(now, r.id)))();
  return [...new Set(rows.map((r) => r.session_id))];
}

module.exports = {
  ACTIVE_STATUSES,
  FLOW,
  priceLines,
  insertOrder,
  loadOrders,
  setStatus,
  confirmOrder,
  cancelOrder,
  expireUnconfirmed,
  parseOptions,
};
