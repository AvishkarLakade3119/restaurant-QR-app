'use strict';

const { db, settings } = require('../db');
const { HttpError } = require('../util');
const hub = require('../hub');
const sessions = require('./sessions');
const orders = require('./orders');

/**
 * The one place that decides whether a guest may place an order and does it.
 * Used by the order screen (POST /guest/orders) and by the chat assistant.
 */
function placeGuestOrder(device, { items, note, idempotencyKey }) {
  const S = settings.get();
  const s = sessions.currentSession(device.id);
  if (!s || s.status === 'CLOSED') throw new HttpError(409, 'Please choose your table first.', 'NO_SESSION');
  if (!S.acceptOrders) throw new HttpError(403, 'Online ordering is paused right now. Please ask a team member.', 'ORDERING_PAUSED');
  if (s.status === 'BILLED') {
    throw new HttpError(
      409,
      'Your bill has already been prepared, so new items cannot be added. Please ask a team member if you would like to order more.',
      'BILLED'
    );
  }

  if (idempotencyKey) {
    const prev = db.prepare('SELECT id, status FROM orders WHERE device_id = ? AND idempotency_key = ?').get(device.id, idempotencyKey);
    if (prev) return { orderId: prev.id, status: prev.status, duplicate: true };
  }
  const recent = db
    .prepare('SELECT COUNT(*) c FROM orders WHERE device_id = ? AND created_at > ?')
    .get(device.id, new Date(Date.now() - 10 * 60000).toISOString()).c;
  if (recent >= 8) throw new HttpError(429, 'You have placed many orders in a short time. Please wait a few minutes or ask a team member.');
  const waiting = db.prepare("SELECT COUNT(*) c FROM orders WHERE session_id = ? AND status = 'NEEDS_CONFIRMATION'").get(s.id).c;
  if (waiting >= 3) throw new HttpError(429, 'Please wait until a team member confirms your earlier orders.', 'TOO_MANY_PENDING');

  const needsConfirm = S.requireConfirmation && !s.device_trusted;
  const orderId = orders.insertOrder({
    sessionId: s.id,
    deviceId: device.id,
    source: 'GUEST',
    status: needsConfirm ? 'NEEDS_CONFIRMATION' : 'PLACED',
    items,
    note,
    idempotencyKey: idempotencyKey || null,
  });
  hub.emitStaff('orders', 'tables');
  hub.emitSession(s.id);
  return { orderId, status: needsConfirm ? 'NEEDS_CONFIRMATION' : 'PLACED' };
}

module.exports = { placeGuestOrder };
