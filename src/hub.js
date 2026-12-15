'use strict';

/**
 * Tiny Server-Sent Events hub.
 * Staff screens subscribe to one channel; each guest session has its own channel.
 * Messages are only "something changed" hints; clients re-fetch the data they need.
 */
const MAX_STAFF = 300;
const MAX_GUESTS = 3000;

const staff = new Set();
const guests = new Map(); // sessionId -> Set<res>
let guestCount = 0;

function open(req, res) {
  res.status(200).set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  res.write('retry: 3000\n\n');
}

function send(res, type) {
  try {
    res.write(`event: change\ndata: ${JSON.stringify({ type })}\n\n`);
  } catch (_) {
    /* connection closed; cleanup happens on 'close' */
  }
}

function addStaff(req, res) {
  if (staff.size >= MAX_STAFF) return res.status(503).json({ error: 'Too many live connections' });
  open(req, res);
  staff.add(res);
  send(res, 'hello');
  req.on('close', () => staff.delete(res));
}

function addGuest(req, res, sessionId) {
  if (guestCount >= MAX_GUESTS) return res.status(503).json({ error: 'Too many live connections' });
  open(req, res);
  let set = guests.get(sessionId);
  if (!set) guests.set(sessionId, (set = new Set()));
  set.add(res);
  guestCount++;
  send(res, 'hello');
  req.on('close', () => {
    set.delete(res);
    guestCount--;
    if (set.size === 0) guests.delete(sessionId);
  });
}

/** Notify all staff screens. `type` is a hint such as 'orders', 'tables', 'requests', 'reservations', 'menu'. */
function emitStaff(...types) {
  for (const t of types) for (const res of staff) send(res, t);
}

function emitSession(sessionId) {
  const set = guests.get(sessionId);
  if (!set) return;
  for (const res of set) send(res, 'update');
}

const heartbeat = setInterval(() => {
  for (const res of staff) {
    try {
      res.write(': ping\n\n');
    } catch (_) {
      /* ignore */
    }
  }
  for (const set of guests.values()) {
    for (const res of set) {
      try {
        res.write(': ping\n\n');
      } catch (_) {
        /* ignore */
      }
    }
  }
}, 25000);
heartbeat.unref();

function closeAll() {
  clearInterval(heartbeat);
  for (const res of staff) res.end();
  for (const set of guests.values()) for (const res of set) res.end();
  staff.clear();
  guests.clear();
  guestCount = 0;
}

/** Live connection counts, for metrics. */
function stats() {
  return { staff: staff.size, guests: guestCount };
}

module.exports = { stats, addStaff, addGuest, emitStaff, emitSession, closeAll };
