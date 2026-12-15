'use strict';

const config = require('../config');
const { db, settings, audit } = require('../db');
const { HttpError, nowIso, sha256, randomToken, safeEqual, haversineMeters } = require('../util');
const orders = require('./orders');
const billing = require('./billing');

const DEVICE_COOKIE = 'gd';
const YEAR_MS = 365 * 24 * 3600 * 1000;

// ------------------------------------------------------------ devices
function getDevice(req, res, { create = true } = {}) {
  const token = req.cookies && req.cookies[DEVICE_COOKIE];
  if (token && typeof token === 'string' && token.length >= 20 && token.length <= 100) {
    const dev = db.prepare('SELECT * FROM devices WHERE token_hash = ?').get(sha256(token));
    if (dev) {
      if (dev.blocked) throw new HttpError(403, 'This device has been blocked. Please speak to a team member.', 'DEVICE_BLOCKED');
      if (Date.now() - Date.parse(dev.last_seen_at) > 10 * 60000) {
        db.prepare('UPDATE devices SET last_seen_at = ? WHERE id = ?').run(nowIso(), dev.id);
      }
      return dev;
    }
  }
  if (!create) return null;
  const fresh = randomToken(32);
  const now = nowIso();
  const info = db.prepare('INSERT INTO devices (token_hash, created_at, last_seen_at) VALUES (?,?,?)').run(sha256(fresh), now, now);
  res.cookie(DEVICE_COOKIE, fresh, { httpOnly: true, sameSite: 'lax', secure: config.COOKIE_SECURE, path: '/', maxAge: YEAR_MS });
  return db.prepare('SELECT * FROM devices WHERE id = ?').get(info.lastInsertRowid);
}

/** The latest session this device belongs to (open sessions always; closed ones for 3 hours so a receipt can be shown). */
function currentSession(deviceId) {
  const s = db
    .prepare(
      `SELECT s.*, t.number AS table_number, t.section AS table_section, sd.trusted AS device_trusted
       FROM session_devices sd JOIN table_sessions s ON s.id = sd.session_id JOIN tables t ON t.id = s.table_id
       WHERE sd.device_id = ? ORDER BY s.id DESC LIMIT 1`
    )
    .get(deviceId);
  if (!s) return null;
  if (s.status === 'CLOSED' && Date.now() - Date.parse(s.closed_at || s.last_activity_at) > 3 * 3600 * 1000) return null;
  return s;
}

// ------------------------------------------------------------ PIN throttling (in memory)
const pinFailures = new Map(); // key -> [timestamps]
function checkPinThrottle(key) {
  const now = Date.now();
  const list = (pinFailures.get(key) || []).filter((t) => now - t < 10 * 60000);
  pinFailures.set(key, list);
  if (list.length >= 5)
    throw new HttpError(429, 'Too many wrong PIN attempts. Please wait a few minutes or ask a team member.', 'PIN_THROTTLED');
}
function recordPinFailure(key) {
  const list = pinFailures.get(key) || [];
  list.push(Date.now());
  pinFailures.set(key, list);
}
setInterval(() => {
  const now = Date.now();
  for (const [k, v] of pinFailures) {
    const keep = v.filter((t) => now - t < 10 * 60000);
    if (keep.length) pinFailures.set(k, keep);
    else pinFailures.delete(k);
  }
}, 5 * 60000).unref();

const cleanPhone = (p) => {
  if (!p) return null;
  const d = String(p).replace(/[\s()+-]/g, '');
  return /^\d{7,15}$/.test(d) ? d : null;
};

// ------------------------------------------------------------ guest: join a table
function joinTable(device, input) {
  const S = settings.get();
  if (!S.acceptOrders)
    throw new HttpError(403, 'Online ordering is paused right now. Please ask a team member for help.', 'ORDERING_PAUSED');

  const tableNo = String(input.table ?? '').trim();
  const table = db.prepare('SELECT * FROM tables WHERE number = ? AND active = 1').get(tableNo);
  if (!table) throw new HttpError(404, 'We could not find that table. Please check the number on your table stand.', 'NO_TABLE');

  let result = null;
  let wasNew = false;

  db.transaction(() => {
    // 1. already in a session?
    const cur = currentSession(device.id);
    if (cur && cur.status !== 'CLOSED') {
      if (cur.table_id === table.id) {
        result = cur.id;
        maybeStorePhone(cur.id, input.phone);
        return;
      }
      const real = db.prepare("SELECT COUNT(*) c FROM orders WHERE session_id = ? AND status != 'CANCELLED'").get(cur.id).c;
      if (real > 0) {
        throw new HttpError(
          409,
          `You already have an order at Table ${cur.table_number}. Please ask a team member if you need to change tables.`,
          'ACTIVE_SESSION',
          { table: cur.table_number }
        );
      }
      // nothing ordered yet: allow switching tables
      const others = db.prepare('SELECT COUNT(*) c FROM session_devices WHERE session_id = ?').get(cur.id).c;
      if (others <= 1) {
        db.prepare(
          "UPDATE table_sessions SET status = 'CLOSED', closed_at = ?, close_reason = 'switched', last_activity_at = ? WHERE id = ?"
        ).run(nowIso(), nowIso(), cur.id);
      }
    }

    // 2. location check
    let geoOk = false;
    if (S.geoMode !== 'off' && S.geoLat != null && S.geoLng != null) {
      const hasCoords = Number.isFinite(input.lat) && Number.isFinite(input.lng);
      if (hasCoords) geoOk = haversineMeters(S.geoLat, S.geoLng, input.lat, input.lng) <= S.geoRadiusM;
      if (S.geoMode === 'strict' && !geoOk) {
        throw new HttpError(
          403,
          hasCoords
            ? 'It looks like you are not at the restaurant, so ordering is not available.'
            : 'Please allow location access so we can confirm you are at the restaurant.',
          'GEO_FAILED'
        );
      }
    }

    // 3. table PIN
    const given = input.pin ? String(input.pin).trim() : '';
    let pinOk = false;
    const throttleKey = `${device.id}:${table.id}`;
    if (given) {
      checkPinThrottle(throttleKey);
      if (table.pin && safeEqual(given, table.pin)) pinOk = true;
      else {
        recordPinFailure(throttleKey);
        throw new HttpError(403, 'That PIN is not correct. Please check the card on your table.', 'BAD_PIN');
      }
    } else if (S.requirePin && table.pin) {
      throw new HttpError(403, 'Please enter the PIN printed on your table.', 'PIN_REQUIRED');
    }

    const trusted = pinOk || geoOk ? 1 : 0;
    const via = pinOk ? 'PIN' : geoOk ? 'GEO' : null;
    const now = nowIso();

    // 4. join the open session at this table or start one
    let open = db.prepare("SELECT * FROM table_sessions WHERE table_id = ? AND status IN ('OPEN','BILLED')").get(table.id);
    if (!open) {
      const info = db
        .prepare(
          'INSERT INTO table_sessions (table_id, status, verified, verified_via, opened_at, last_activity_at) VALUES (?, ?, ?, ?, ?, ?)'
        )
        .run(table.id, 'OPEN', trusted, via, now, now);
      open = { id: Number(info.lastInsertRowid) };
      wasNew = true;
    }
    db.prepare('INSERT OR IGNORE INTO session_devices (session_id, device_id, trusted, joined_at) VALUES (?,?,?,?)').run(
      open.id,
      device.id,
      trusted,
      now
    );
    if (trusted) db.prepare('UPDATE session_devices SET trusted = 1 WHERE session_id = ? AND device_id = ?').run(open.id, device.id);
    maybeStorePhone(open.id, input.phone);
    result = open.id;
  })();

  return { sessionId: result, wasNew };
}

function maybeStorePhone(sessionId, phone) {
  const p = cleanPhone(phone);
  if (p) db.prepare('UPDATE table_sessions SET guest_phone = COALESCE(guest_phone, ?) WHERE id = ?').run(p, sessionId);
}

// ------------------------------------------------------------ guest: summary
function openRequests(sessionId) {
  return db
    .prepare("SELECT id, type, created_at FROM service_requests WHERE session_id = ? AND status = 'OPEN' ORDER BY id")
    .all(sessionId)
    .map((r) => ({ id: r.id, type: r.type, createdAt: r.created_at }));
}

function guestSummary(device) {
  const s = currentSession(device.id);
  if (!s) return { session: null };
  const list = orders.loadOrders('o.session_id = ?', [s.id], { prices: true });
  const bill = billing.activeBillForSession(s.id);
  const detail = bill ? billing.getBillDetail(bill.id) : null;
  const fb = bill ? db.prepare('SELECT rating FROM feedback WHERE bill_id = ?').get(bill.id) : null;
  const S = settings.get();
  const estimate = list.filter((o) => billing.BILLABLE.includes(o.status)).reduce((a, o) => a + o.total, 0);
  return {
    session: {
      id: s.id,
      table: { number: s.table_number, section: s.table_section },
      status: s.status,
      trusted: !!s.device_trusted,
      verified: !!s.verified,
      billRequested: !!s.bill_requested_at,
      openedAt: s.opened_at,
      closedAt: s.closed_at,
    },
    orders: list.map((o) => ({
      id: o.id,
      status: o.status,
      note: o.note,
      cancelReason: o.cancelReason,
      createdAt: o.createdAt,
      items: o.items,
      total: o.total,
      source: o.source,
    })),
    estimate,
    bill: detail,
    feedbackGiven: Boolean(fb),
    requests: s.status === 'CLOSED' ? [] : openRequests(s.id),
    tipPresets: S.tipPresets,
  };
}

// ------------------------------------------------------------ requests (waiter / water / bill)
function createRequest(sessionId, type) {
  const s = db.prepare('SELECT * FROM table_sessions WHERE id = ?').get(sessionId);
  if (!s || s.status === 'CLOSED') throw new HttpError(409, 'This table session is closed');
  const dup = db.prepare("SELECT id FROM service_requests WHERE table_id = ? AND type = ? AND status = 'OPEN'").get(s.table_id, type);
  if (!dup) {
    db.prepare('INSERT INTO service_requests (table_id, session_id, type, created_at) VALUES (?,?,?,?)').run(
      s.table_id,
      s.id,
      type,
      nowIso()
    );
  }
  if (type === 'BILL')
    db.prepare('UPDATE table_sessions SET bill_requested_at = COALESCE(bill_requested_at, ?) WHERE id = ?').run(nowIso(), s.id);
  return { created: !dup };
}

// ------------------------------------------------------------ staff views
const natural = (a, b) => String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' });

function listTablesForStaff({ money }) {
  const rows = db
    .prepare(
      `SELECT t.*, s.id AS sid, s.status AS sstatus, s.opened_at, s.verified, s.bill_requested_at
       FROM tables t LEFT JOIN table_sessions s ON s.table_id = t.id AND s.status IN ('OPEN','BILLED')
       WHERE t.active = 1`
    )
    .all();
  const result = rows.map((t) => {
    const out = {
      id: t.id,
      number: t.number,
      seats: t.seats,
      section: t.section,
      sortOrder: t.sort_order,
      state: !t.sid ? 'FREE' : t.sstatus === 'BILLED' ? 'BILLED' : 'OCCUPIED',
      sessionId: t.sid || null,
      openedAt: t.opened_at || null,
      verified: !!t.verified,
      billRequested: !!t.bill_requested_at,
      needsConfirmation: 0,
      activeOrders: 0,
      requests: [],
    };
    if (t.sid) {
      const c = db
        .prepare(
          `SELECT SUM(status = 'NEEDS_CONFIRMATION') nc, SUM(status IN ('PLACED','PREPARING','READY')) ao FROM orders WHERE session_id = ?`
        )
        .get(t.sid);
      out.needsConfirmation = c.nc || 0;
      out.activeOrders = c.ao || 0;
      out.requests = db.prepare("SELECT id, type FROM service_requests WHERE table_id = ? AND status = 'OPEN'").all(t.id);
      if (money) {
        out.estimate = billing.sessionSubtotal(t.sid);
        const b = billing.activeBillForSession(t.sid);
        if (b) out.billTotal = b.total;
      }
    }
    return out;
  });
  result.sort((a, b) => a.sortOrder - b.sortOrder || natural(a.number, b.number));
  return result;
}

function getSessionDetail(sessionId, { money }) {
  const s = db
    .prepare(
      `SELECT s.*, t.number AS table_number, t.section AS table_section FROM table_sessions s
       JOIN tables t ON t.id = s.table_id WHERE s.id = ?`
    )
    .get(sessionId);
  if (!s) throw new HttpError(404, 'Table session not found');
  const list = orders.loadOrders('o.session_id = ?', [s.id], { prices: money });
  const bill = billing.activeBillForSession(s.id);
  const lastVoid = bill
    ? null
    : db.prepare("SELECT id FROM bills WHERE session_id = ? AND status = 'VOID' ORDER BY id DESC LIMIT 1").get(s.id);
  const out = {
    id: s.id,
    tableId: s.table_id,
    tableNumber: s.table_number,
    section: s.table_section,
    status: s.status,
    verified: !!s.verified,
    verifiedVia: s.verified_via,
    guestPhone: s.guest_phone,
    openedAt: s.opened_at,
    closedAt: s.closed_at,
    closeReason: s.close_reason,
    billRequestedAt: s.bill_requested_at,
    devices: db.prepare('SELECT COUNT(*) c FROM session_devices WHERE session_id = ?').get(s.id).c,
    orders: list,
    requests: db
      .prepare("SELECT id, type, created_at FROM service_requests WHERE session_id = ? AND status = 'OPEN'")
      .all(s.id)
      .map((r) => ({ id: r.id, type: r.type, createdAt: r.created_at })),
    hasVoidedBill: Boolean(lastVoid),
  };
  if (money) {
    out.estimate = billing.sessionSubtotal(s.id);
    out.bill = bill ? billing.getBillDetail(bill.id, { forStaff: true }) : null;
  }
  return out;
}

// ------------------------------------------------------------ staff actions
function openTableForStaff(user, tableId) {
  return db.transaction(() => {
    const t = db.prepare('SELECT * FROM tables WHERE id = ? AND active = 1').get(tableId);
    if (!t) throw new HttpError(404, 'Table not found');
    const open = db.prepare("SELECT id FROM table_sessions WHERE table_id = ? AND status IN ('OPEN','BILLED')").get(t.id);
    if (open) return open.id;
    const now = nowIso();
    const info = db
      .prepare(
        "INSERT INTO table_sessions (table_id, status, verified, verified_via, verified_by, opened_at, last_activity_at) VALUES (?, 'OPEN', 1, 'STAFF', ?, ?, ?)"
      )
      .run(t.id, user.id, now, now);
    audit(user, 'session.open', 'table', t.id);
    return Number(info.lastInsertRowid);
  })();
}

/** Move a session to a free table, or merge it into the session already open at the target table. */
function moveSession(user, sessionId, toTableId) {
  return db.transaction(() => {
    const s = db.prepare('SELECT * FROM table_sessions WHERE id = ?').get(sessionId);
    if (!s || s.status === 'CLOSED') throw new HttpError(404, 'Table session not found or already closed');
    if (s.table_id === toTableId) throw new HttpError(400, 'That is already this table');
    const target = db.prepare('SELECT * FROM tables WHERE id = ? AND active = 1').get(toTableId);
    if (!target) throw new HttpError(404, 'Target table not found');
    const targetSession = db.prepare("SELECT * FROM table_sessions WHERE table_id = ? AND status IN ('OPEN','BILLED')").get(target.id);
    const now = nowIso();

    if (!targetSession) {
      db.prepare('UPDATE table_sessions SET table_id = ?, last_activity_at = ? WHERE id = ?').run(target.id, now, s.id);
      db.prepare("UPDATE service_requests SET table_id = ? WHERE session_id = ? AND status = 'OPEN'").run(target.id, s.id);
      audit(user, 'session.move', 'session', s.id, { to: target.number });
      return { sessionId: s.id, merged: false };
    }
    // merge
    if (s.status !== 'OPEN' || targetSession.status !== 'OPEN') {
      throw new HttpError(409, 'Cancel any issued bills before merging tables', 'BILLED');
    }
    db.prepare('UPDATE orders SET session_id = ? WHERE session_id = ?').run(targetSession.id, s.id);
    db.prepare(
      'INSERT OR IGNORE INTO session_devices (session_id, device_id, trusted, joined_at) SELECT ?, device_id, trusted, joined_at FROM session_devices WHERE session_id = ?'
    ).run(targetSession.id, s.id);
    db.prepare('DELETE FROM session_devices WHERE session_id = ?').run(s.id);
    db.prepare("UPDATE service_requests SET session_id = ?, table_id = ? WHERE session_id = ? AND status = 'OPEN'").run(
      targetSession.id,
      target.id,
      s.id
    );
    db.prepare("UPDATE table_sessions SET status = 'CLOSED', closed_at = ?, close_reason = ?, last_activity_at = ? WHERE id = ?").run(
      now,
      `merged into table ${target.number}`,
      now,
      s.id
    );
    db.prepare('UPDATE table_sessions SET last_activity_at = ?, verified = MAX(verified, ?) WHERE id = ?').run(
      now,
      s.verified,
      targetSession.id
    );
    audit(user, 'session.merge', 'session', s.id, { into: targetSession.id, table: target.number });
    return { sessionId: targetSession.id, merged: true, fromSessionId: s.id };
  })();
}

/** Close a table without payment (void). Cancels unserved orders and any unpaid bill. */
function closeSession(user, sessionId, reason, canVoidOrders) {
  return db.transaction(() => {
    const s = db.prepare('SELECT * FROM table_sessions WHERE id = ?').get(sessionId);
    if (!s) throw new HttpError(404, 'Table session not found');
    if (s.status === 'CLOSED') throw new HttpError(409, 'Already closed');
    const real = db.prepare("SELECT COUNT(*) c FROM orders WHERE session_id = ? AND status != 'CANCELLED'").get(s.id).c;
    if (real > 0 && !canVoidOrders)
      throw new HttpError(403, 'Only a manager can close a table that has orders and no payment', 'FORBIDDEN');
    if (real > 0 && !reason) throw new HttpError(400, 'Please give a reason for closing this table without payment');
    const bill = billing.activeBillForSession(s.id);
    if (bill && bill.status === 'PAID') throw new HttpError(409, 'Already paid');
    if (bill) billing.voidBill(user, bill.id, reason || 'Table closed');
    const now = nowIso();
    db.prepare(
      "UPDATE orders SET status = 'CANCELLED', cancel_reason = ?, updated_at = ? WHERE session_id = ? AND status IN ('NEEDS_CONFIRMATION','PLACED','PREPARING','READY')"
    ).run(reason || 'Table closed', now, s.id);
    db.prepare("UPDATE service_requests SET status = 'DONE', resolved_at = ? WHERE session_id = ? AND status = 'OPEN'").run(now, s.id);
    db.prepare("UPDATE table_sessions SET status = 'CLOSED', closed_at = ?, close_reason = ?, last_activity_at = ? WHERE id = ?").run(
      now,
      reason || 'closed by staff',
      now,
      s.id
    );
    audit(user, 'session.close', 'session', s.id, { reason, hadOrders: real });
    return s.id;
  })();
}

/** Background job: close empty sessions nobody used. Returns affected ids. */
function abandonStale() {
  const cutoff = new Date(Date.now() - settings.get().abandonMinutes * 60000).toISOString();
  const rows = db
    .prepare(
      `SELECT s.id FROM table_sessions s WHERE s.status = 'OPEN' AND s.last_activity_at < ?
       AND NOT EXISTS (SELECT 1 FROM orders o WHERE o.session_id = s.id AND o.status != 'CANCELLED')`
    )
    .all(cutoff);
  if (!rows.length) return [];
  const now = nowIso();
  const up = db.prepare("UPDATE table_sessions SET status = 'CLOSED', closed_at = ?, close_reason = 'abandoned' WHERE id = ?");
  db.transaction(() => rows.forEach((r) => up.run(now, r.id)))();
  return rows.map((r) => r.id);
}

module.exports = {
  DEVICE_COOKIE,
  getDevice,
  currentSession,
  joinTable,
  guestSummary,
  createRequest,
  openRequests,
  listTablesForStaff,
  getSessionDetail,
  openTableForStaff,
  moveSession,
  closeSession,
  abandonStale,
  cleanPhone,
};
