'use strict';

/**
 * Operations endpoints for load balancers, Kubernetes and Prometheus.
 *   GET /livez    process is up (restart me if this fails)
 *   GET /readyz   safe to send traffic (fails while shutting down or if the database is unreachable)
 *   GET /version  build info
 *   GET /metrics  Prometheus text format. Needs "Authorization: Bearer <METRICS_TOKEN>".
 *                 In production with no METRICS_TOKEN set the endpoint is switched off (404).
 * Keep /metrics, /livez and /readyz off the public internet (the Caddyfile and ingress rules do this).
 */
const fs = require('fs');
const express = require('express');
const config = require('../config');
const { db } = require('../db');
const hub = require('../hub');
const lifecycle = require('../lifecycle');
const { registry } = require('../metrics');
const { safeEqual } = require('../util');
const pkg = require('../../package.json');

const router = express.Router();

// ------------------------------------------------------------------ business gauges, refreshed on every scrape
const g = {
  orders: registry.gauge('rqa_orders_open', 'Orders not yet served or cancelled', ['status']),
  oldestUnconfirmed: registry.gauge('rqa_oldest_unconfirmed_order_age_seconds', 'Age of the oldest order waiting for staff confirmation'),
  sessions: registry.gauge('rqa_table_sessions', 'Table sessions by status', ['status']),
  requests: registry.gauge('rqa_service_requests_open', 'Open waiter / water / bill requests'),
  paymentsPending: registry.gauge('rqa_payments_pending', 'Online payments started in the last 24h and not yet completed'),
  sse: registry.gauge('rqa_sse_connections', 'Open live-update connections', ['kind']),
  draining: registry.gauge('rqa_draining', '1 while the process is shutting down'),
  dbBytes: registry.gauge('rqa_db_size_bytes', 'SQLite file size', ['file']),
  freeBytes: registry.gauge('rqa_data_dir_free_bytes', 'Free space on the data volume'),
};

registry.onCollect(() => {
  const open = ['NEEDS_CONFIRMATION', 'PLACED', 'PREPARING', 'READY'];
  const counts = Object.fromEntries(open.map((s) => [s, 0]));
  for (const r of db
    .prepare(`SELECT status, COUNT(*) c FROM orders WHERE status IN (${open.map(() => '?').join(',')}) GROUP BY status`)
    .all(...open))
    counts[r.status] = r.c;
  for (const s of open) g.orders.set({ status: s }, counts[s]);

  const oldest = db.prepare("SELECT MIN(created_at) m FROM orders WHERE status = 'NEEDS_CONFIRMATION'").get().m;
  g.oldestUnconfirmed.set({}, oldest ? Math.max(0, (Date.now() - Date.parse(oldest)) / 1000) : 0);

  const sess = { OPEN: 0, BILLED: 0 };
  for (const r of db.prepare("SELECT status, COUNT(*) c FROM table_sessions WHERE status IN ('OPEN','BILLED') GROUP BY status").all())
    sess[r.status] = r.c;
  for (const [s, c] of Object.entries(sess)) g.sessions.set({ status: s }, c);

  g.requests.set({}, db.prepare("SELECT COUNT(*) c FROM service_requests WHERE status = 'OPEN'").get().c);
  const since = new Date(Date.now() - 24 * 3600 * 1000).toISOString();
  g.paymentsPending.set({}, db.prepare("SELECT COUNT(*) c FROM payments WHERE status = 'PENDING' AND created_at >= ?").get(since).c);

  const s = hub.stats();
  g.sse.set({ kind: 'staff' }, s.staff);
  g.sse.set({ kind: 'guest' }, s.guests);
  g.draining.set({}, lifecycle.isDraining() ? 1 : 0);

  for (const [label, file] of [
    ['db', config.DB_PATH],
    ['wal', config.DB_PATH + '-wal'],
  ]) {
    try {
      g.dbBytes.set({ file: label }, fs.statSync(file).size);
    } catch (_) {
      g.dbBytes.set({ file: label }, 0);
    }
  }
  try {
    const st = fs.statfsSync(config.DATA_DIR);
    g.freeBytes.set({}, Number(st.bavail) * Number(st.bsize));
  } catch (_) {
    /* statfs not available on this platform */
  }
});

// ------------------------------------------------------------------ endpoints
router.get('/livez', (req, res) => {
  res.set('Cache-Control', 'no-store').json({ ok: true });
});

router.get('/readyz', (req, res) => {
  res.set('Cache-Control', 'no-store');
  if (lifecycle.isDraining()) return res.status(503).json({ ok: false, reason: 'draining' });
  try {
    db.prepare('SELECT 1').get();
    res.json({ ok: true });
  } catch (_) {
    res.status(503).json({ ok: false, reason: 'database' });
  }
});

router.get('/version', (req, res) => {
  res
    .set('Cache-Control', 'no-store')
    .json({ name: pkg.name, version: pkg.version, commit: process.env.GIT_SHA || 'unknown', node: process.version });
});

function metricsGuard(req, res, next) {
  const token = config.METRICS_TOKEN;
  if (!token) {
    if (config.isProd) return res.status(404).json({ error: 'Not found' });
    return next(); // development and tests: open
  }
  const m = /^Bearer (.+)$/.exec(req.get('authorization') || '');
  if (!m || !safeEqual(m[1], token)) return res.status(401).set('WWW-Authenticate', 'Bearer').json({ error: 'Unauthorized' });
  next();
}

router.get('/metrics', metricsGuard, (req, res) => {
  res.set({ 'Cache-Control': 'no-store', 'Content-Type': 'text/plain; version=0.0.4; charset=utf-8' }).send(registry.render());
});

module.exports = router;
