'use strict';

const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('../config');
const { db, settings, audit } = require('../db');
const { HttpError, z, parse, nowIso, localDateToUtcMs, localHour, localDateKey, addDays, hashPassword } = require('../util');
const auth = require('../auth');
const hub = require('../hub');

const router = express.Router();
const { requireStaff } = auth;

const idOf = (req) => {
  const n = Number(req.params.id);
  if (!Number.isInteger(n) || n <= 0) throw new HttpError(400, 'Invalid id');
  return n;
};

// ============================================================ menu
const optionSchema = z
  .array(
    z.object({
      name: z.string().trim().min(1).max(40),
      required: z.boolean().default(false),
      max: z.number().int().min(1).max(10).default(1),
      choices: z
        .array(z.object({ name: z.string().trim().min(1).max(40), price: z.number().int().min(0).max(10000000).default(0) }))
        .min(1)
        .max(20),
    })
  )
  .max(6);

const itemSchema = z.object({
  categoryId: z.number().int().positive(),
  name: z.string().trim().min(1).max(80),
  description: z.string().trim().max(300).default(''),
  price: z.number().int().min(0).max(100000000),
  imageUrl: z.string().max(300).nullable().optional(),
  isVeg: z.boolean().default(true),
  tags: z.string().trim().max(80).default(''),
  options: optionSchema.default([]),
  prepMinutes: z.number().int().min(0).max(240).nullable().optional(),
  available: z.boolean().default(true),
  active: z.boolean().default(true),
  sortOrder: z.number().int().min(0).max(100000).optional(),
});

function itemRow(i) {
  let options = [];
  try {
    options = JSON.parse(i.options);
  } catch (_) {
    /* ignore */
  }
  return {
    id: i.id,
    categoryId: i.category_id,
    name: i.name,
    description: i.description,
    price: i.price,
    imageUrl: i.image_url,
    isVeg: !!i.is_veg,
    tags: i.tags,
    options,
    prepMinutes: i.prep_minutes,
    available: !!i.available,
    active: !!i.active,
    sortOrder: i.sort_order,
  };
}

router.get('/menu', requireStaff('orders.view'), (req, res) => {
  const cats = db.prepare('SELECT * FROM categories ORDER BY sort_order, id').all();
  const items = db.prepare('SELECT * FROM menu_items ORDER BY sort_order, id').all();
  res.json({
    categories: cats.map((c) => ({ id: c.id, name: c.name, sortOrder: c.sort_order, active: !!c.active })),
    items: items.map(itemRow),
  });
});

router.post('/categories', requireStaff('menu.manage'), (req, res) => {
  const { name } = parse(z.object({ name: z.string().trim().min(1).max(40) }), req.body);
  const next = db.prepare('SELECT COALESCE(MAX(sort_order),0)+1 n FROM categories').get().n;
  const info = db.prepare('INSERT INTO categories (name, sort_order) VALUES (?, ?)').run(name, next);
  audit(req.user, 'category.create', 'category', info.lastInsertRowid, { name });
  hub.emitStaff('menu');
  res.status(201).json({ id: Number(info.lastInsertRowid) });
});

router.put('/categories/:id', requireStaff('menu.manage'), (req, res) => {
  const id = idOf(req);
  const body = parse(
    z.object({
      name: z.string().trim().min(1).max(40).optional(),
      active: z.boolean().optional(),
      sortOrder: z.number().int().min(0).optional(),
    }),
    req.body
  );
  const cur = db.prepare('SELECT * FROM categories WHERE id = ?').get(id);
  if (!cur) throw new HttpError(404, 'Category not found');
  db.prepare('UPDATE categories SET name = ?, active = ?, sort_order = ? WHERE id = ?').run(
    body.name ?? cur.name,
    body.active === undefined ? cur.active : body.active ? 1 : 0,
    body.sortOrder ?? cur.sort_order,
    id
  );
  audit(req.user, 'category.update', 'category', id);
  hub.emitStaff('menu');
  res.json({ ok: true });
});

router.delete('/categories/:id', requireStaff('menu.manage'), (req, res) => {
  const id = idOf(req);
  const used = db.prepare('SELECT COUNT(*) c FROM order_items oi JOIN menu_items m ON m.id = oi.item_id WHERE m.category_id = ?').get(id).c;
  if (used > 0) {
    db.prepare('UPDATE categories SET active = 0 WHERE id = ?').run(id);
    audit(req.user, 'category.hide', 'category', id);
    hub.emitStaff('menu');
    return res.json({ ok: true, hidden: true, message: 'This category has past orders, so it was hidden instead of deleted.' });
  }
  db.prepare('DELETE FROM categories WHERE id = ?').run(id);
  audit(req.user, 'category.delete', 'category', id);
  hub.emitStaff('menu');
  res.json({ ok: true, deleted: true });
});

router.post('/items', requireStaff('menu.manage'), (req, res) => {
  const i = parse(itemSchema, req.body);
  if (!db.prepare('SELECT id FROM categories WHERE id = ?').get(i.categoryId)) throw new HttpError(400, 'Choose a valid category');
  const next = db.prepare('SELECT COALESCE(MAX(sort_order),0)+1 n FROM menu_items WHERE category_id = ?').get(i.categoryId).n;
  const info = db
    .prepare(
      `INSERT INTO menu_items (category_id, name, description, price, image_url, is_veg, tags, options, prep_minutes, available, active, sort_order)
       VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
    )
    .run(
      i.categoryId,
      i.name,
      i.description,
      i.price,
      i.imageUrl || null,
      i.isVeg ? 1 : 0,
      i.tags,
      JSON.stringify(i.options),
      i.prepMinutes ?? null,
      i.available ? 1 : 0,
      i.active ? 1 : 0,
      i.sortOrder ?? next
    );
  audit(req.user, 'item.create', 'item', info.lastInsertRowid, { name: i.name, price: i.price });
  hub.emitStaff('menu');
  res.status(201).json({ id: Number(info.lastInsertRowid) });
});

router.put('/items/:id', requireStaff('menu.manage'), (req, res) => {
  const id = idOf(req);
  const cur = db.prepare('SELECT * FROM menu_items WHERE id = ?').get(id);
  if (!cur) throw new HttpError(404, 'Item not found');
  const i = parse(itemSchema, req.body);
  if (!db.prepare('SELECT id FROM categories WHERE id = ?').get(i.categoryId)) throw new HttpError(400, 'Choose a valid category');
  db.prepare(
    `UPDATE menu_items SET category_id=?, name=?, description=?, price=?, image_url=?, is_veg=?, tags=?, options=?, prep_minutes=?, available=?, active=?, sort_order=? WHERE id=?`
  ).run(
    i.categoryId,
    i.name,
    i.description,
    i.price,
    i.imageUrl || null,
    i.isVeg ? 1 : 0,
    i.tags,
    JSON.stringify(i.options),
    i.prepMinutes ?? null,
    i.available ? 1 : 0,
    i.active ? 1 : 0,
    i.sortOrder ?? cur.sort_order,
    id
  );
  if (cur.price !== i.price) audit(req.user, 'item.price', 'item', id, { from: cur.price, to: i.price });
  else audit(req.user, 'item.update', 'item', id);
  hub.emitStaff('menu');
  res.json({ ok: true });
});

// Quick availability switch, allowed for floor staff and kitchen too.
router.patch('/items/:id/availability', requireStaff('menu.availability'), (req, res) => {
  const id = idOf(req);
  const { available } = parse(z.object({ available: z.boolean() }), req.body);
  const info = db.prepare('UPDATE menu_items SET available = ? WHERE id = ?').run(available ? 1 : 0, id);
  if (info.changes === 0) throw new HttpError(404, 'Item not found');
  audit(req.user, 'item.availability', 'item', id, { available });
  hub.emitStaff('menu');
  res.json({ ok: true });
});

router.delete('/items/:id', requireStaff('menu.manage'), (req, res) => {
  const id = idOf(req);
  const cur = db.prepare('SELECT * FROM menu_items WHERE id = ?').get(id);
  if (!cur) throw new HttpError(404, 'Item not found');
  const used = db.prepare('SELECT COUNT(*) c FROM order_items WHERE item_id = ?').get(id).c;
  if (used > 0) {
    db.prepare('UPDATE menu_items SET active = 0 WHERE id = ?').run(id);
    audit(req.user, 'item.hide', 'item', id);
    hub.emitStaff('menu');
    return res.json({ ok: true, hidden: true, message: 'This item has past orders, so it was hidden instead of deleted.' });
  }
  db.prepare('DELETE FROM menu_items WHERE id = ?').run(id);
  audit(req.user, 'item.delete', 'item', id, { name: cur.name });
  hub.emitStaff('menu');
  res.json({ ok: true, deleted: true });
});

// ------------------------------------------------------------ image upload (raw body, no extra dependency)
const IMAGE_TYPES = {
  'image/jpeg': { ext: 'jpg', test: (b) => b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
  'image/png': { ext: 'png', test: (b) => b.slice(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) },
  'image/webp': { ext: 'webp', test: (b) => b.slice(0, 4).toString() === 'RIFF' && b.slice(8, 12).toString() === 'WEBP' },
};

router.post('/upload', requireStaff('menu.manage'), express.raw({ type: Object.keys(IMAGE_TYPES), limit: '3mb' }), (req, res) => {
  const type = String(req.headers['content-type'] || '')
    .split(';')[0]
    .trim()
    .toLowerCase();
  const spec = IMAGE_TYPES[type];
  if (!spec) throw new HttpError(415, 'Please upload a JPG, PNG or WebP image');
  const buf = req.body;
  if (!Buffer.isBuffer(buf) || buf.length < 100) throw new HttpError(400, 'No image received');
  if (!spec.test(buf)) throw new HttpError(400, 'That file does not look like a valid image');
  const name = `${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}.${spec.ext}`;
  fs.writeFileSync(path.join(config.UPLOAD_DIR, name), buf);
  audit(req.user, 'upload', 'image', name);
  res.status(201).json({ url: `/uploads/${name}` });
});

// ============================================================ reservations
router.get('/reservations', requireStaff('reservations.manage'), (req, res) => {
  const S = settings.get();
  const { date, status } = parse(
    z.object({
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional(),
      status: z.string().max(20).optional(),
    }),
    req.query
  );
  const today = localDateKey(Date.now(), S.timezone);
  const params = [];
  let where = '1=1';
  if (date) {
    where += ' AND r.date = ?';
    params.push(date);
  } else {
    where += ' AND r.date >= ?';
    params.push(addDays(today, -1));
  }
  if (status) {
    where += ' AND r.status = ?';
    params.push(status);
  }
  const rows = db
    .prepare(
      `SELECT r.*, t.number AS table_number FROM reservations r LEFT JOIN tables t ON t.id = r.table_id WHERE ${where} ORDER BY r.date, r.time, r.id LIMIT 300`
    )
    .all(...params);
  res.json({
    reservations: rows.map((r) => ({
      id: r.id,
      name: r.name,
      phone: r.phone,
      partySize: r.party_size,
      date: r.date,
      time: r.time,
      notes: r.notes,
      status: r.status,
      tableId: r.table_id,
      tableNumber: r.table_number,
      source: r.source,
      createdAt: r.created_at,
    })),
  });
});

const staffReservationSchema = z.object({
  name: z.string().trim().min(2).max(60),
  phone: z.string().trim().min(7).max(20),
  partySize: z.number().int().min(1).max(100),
  date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
  time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
  notes: z.string().trim().max(200).optional(),
  tableId: z.number().int().positive().nullable().optional(),
});

router.post('/reservations', requireStaff('reservations.manage'), (req, res) => {
  const r = parse(staffReservationSchema, req.body);
  const digits = String(r.phone).replace(/[\s()+-]/g, '');
  if (!/^\d{7,15}$/.test(digits)) throw new HttpError(400, 'Please enter a valid phone number');
  const info = db
    .prepare(
      'INSERT INTO reservations (name, phone, party_size, date, time, notes, status, table_id, source, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)'
    )
    .run(r.name, digits, r.partySize, r.date, r.time, r.notes || null, 'CONFIRMED', r.tableId || null, 'STAFF', nowIso());
  audit(req.user, 'reservation.create', 'reservation', info.lastInsertRowid);
  hub.emitStaff('reservations');
  res.status(201).json({ id: Number(info.lastInsertRowid) });
});

router.patch('/reservations/:id', requireStaff('reservations.manage'), (req, res) => {
  const id = idOf(req);
  const body = parse(
    z.object({
      status: z.enum(['PENDING', 'CONFIRMED', 'SEATED', 'CANCELLED', 'NO_SHOW']).optional(),
      tableId: z.number().int().positive().nullable().optional(),
    }),
    req.body
  );
  const cur = db.prepare('SELECT * FROM reservations WHERE id = ?').get(id);
  if (!cur) throw new HttpError(404, 'Booking not found');
  if (body.tableId && !db.prepare('SELECT id FROM tables WHERE id = ?').get(body.tableId)) throw new HttpError(400, 'Table not found');
  db.prepare('UPDATE reservations SET status = ?, table_id = ? WHERE id = ?').run(
    body.status ?? cur.status,
    body.tableId === undefined ? cur.table_id : body.tableId,
    id
  );
  audit(req.user, 'reservation.update', 'reservation', id, body);
  hub.emitStaff('reservations');
  res.json({ ok: true });
});

// ============================================================ coupons
const couponSchema = z.object({
  code: z
    .string()
    .trim()
    .toUpperCase()
    .regex(/^[A-Z0-9_-]{3,20}$/, 'Code: 3-20 letters or digits'),
  type: z.enum(['PERCENT', 'FLAT']),
  value: z.number().int().positive(),
  minAmount: z.number().int().min(0).default(0),
  maxDiscount: z.number().int().positive().nullable().optional(),
  validUntil: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .nullable()
    .optional(),
  usageLimit: z.number().int().positive().nullable().optional(),
  active: z.boolean().default(true),
});

const couponRow = (c) => ({
  id: c.id,
  code: c.code,
  type: c.type,
  value: c.value,
  minAmount: c.min_amount,
  maxDiscount: c.max_discount,
  validUntil: c.valid_until,
  usageLimit: c.usage_limit,
  usedCount: c.used_count,
  active: !!c.active,
});

router.get('/coupons', requireStaff('bills.discount'), (req, res) => {
  res.json({ coupons: db.prepare('SELECT * FROM coupons ORDER BY id DESC').all().map(couponRow) });
});

router.post('/coupons', requireStaff('coupons.manage'), (req, res) => {
  const c = parse(couponSchema, req.body);
  if (c.type === 'PERCENT' && c.value > 100) throw new HttpError(400, 'Percent cannot exceed 100');
  if (db.prepare('SELECT id FROM coupons WHERE code = ?').get(c.code)) throw new HttpError(409, 'That coupon code already exists');
  const info = db
    .prepare('INSERT INTO coupons (code, type, value, min_amount, max_discount, valid_until, usage_limit, active) VALUES (?,?,?,?,?,?,?,?)')
    .run(c.code, c.type, c.value, c.minAmount, c.maxDiscount ?? null, c.validUntil ?? null, c.usageLimit ?? null, c.active ? 1 : 0);
  audit(req.user, 'coupon.create', 'coupon', info.lastInsertRowid, { code: c.code });
  res.status(201).json({ id: Number(info.lastInsertRowid) });
});

router.put('/coupons/:id', requireStaff('coupons.manage'), (req, res) => {
  const id = idOf(req);
  const c = parse(couponSchema, req.body);
  if (c.type === 'PERCENT' && c.value > 100) throw new HttpError(400, 'Percent cannot exceed 100');
  if (!db.prepare('SELECT id FROM coupons WHERE id = ?').get(id)) throw new HttpError(404, 'Coupon not found');
  if (db.prepare('SELECT id FROM coupons WHERE code = ? AND id != ?').get(c.code, id))
    throw new HttpError(409, 'That coupon code already exists');
  db.prepare(
    'UPDATE coupons SET code=?, type=?, value=?, min_amount=?, max_discount=?, valid_until=?, usage_limit=?, active=? WHERE id=?'
  ).run(c.code, c.type, c.value, c.minAmount, c.maxDiscount ?? null, c.validUntil ?? null, c.usageLimit ?? null, c.active ? 1 : 0, id);
  audit(req.user, 'coupon.update', 'coupon', id);
  res.json({ ok: true });
});

router.delete('/coupons/:id', requireStaff('coupons.manage'), (req, res) => {
  const id = idOf(req);
  const c = db.prepare('SELECT * FROM coupons WHERE id = ?').get(id);
  if (!c) throw new HttpError(404, 'Coupon not found');
  if (db.prepare('SELECT COUNT(*) n FROM bills WHERE coupon_code = ?').get(c.code).n > 0) {
    db.prepare('UPDATE coupons SET active = 0 WHERE id = ?').run(id);
    return res.json({ ok: true, disabled: true });
  }
  db.prepare('DELETE FROM coupons WHERE id = ?').run(id);
  audit(req.user, 'coupon.delete', 'coupon', id);
  res.json({ ok: true, deleted: true });
});

// ============================================================ reports
router.get('/reports', requireStaff('reports.view'), (req, res) => {
  const S = settings.get();
  const q = parse(
    z.object({
      from: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional(),
      to: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional(),
    }),
    req.query
  );
  const today = localDateKey(Date.now(), S.timezone);
  const from = q.from || addDays(today, -6);
  const to = q.to || today;
  if (from > to) throw new HttpError(400, 'The start date must be before the end date');
  if (Date.parse(to) - Date.parse(from) > 366 * 86400000) throw new HttpError(400, 'Please choose a range of one year or less');
  const startIso = new Date(localDateToUtcMs(from, S.timezone)).toISOString();
  const endIso = new Date(localDateToUtcMs(addDays(to, 1), S.timezone)).toISOString();

  const bills = db
    .prepare(
      "SELECT id, session_id, total, discount, taxable, cgst, sgst, service_charge, tip, paid_at FROM bills WHERE status = 'PAID' AND paid_at >= ? AND paid_at < ?"
    )
    .all(startIso, endIso);

  const byDay = new Map();
  for (let d = from; d <= to; d = addDays(d, 1)) byDay.set(d, { date: d, revenue: 0, bills: 0 });
  const byHour = Array.from({ length: 24 }, (_, h) => ({ hour: h, orders: 0, revenue: 0 }));
  const totals = { revenue: 0, bills: bills.length, discount: 0, gst: 0, serviceCharge: 0, tips: 0 };
  for (const b of bills) {
    const ms = Date.parse(b.paid_at);
    const day = byDay.get(localDateKey(ms, S.timezone));
    if (day) {
      day.revenue += b.total;
      day.bills += 1;
    }
    const h = byHour[localHour(ms, S.timezone)];
    h.orders += 1;
    h.revenue += b.total;
    totals.revenue += b.total;
    totals.discount += b.discount;
    totals.gst += b.cgst + b.sgst;
    totals.serviceCharge += b.service_charge;
    totals.tips += b.tip;
  }
  totals.avgBill = totals.bills ? Math.round(totals.revenue / totals.bills) : 0;

  const methods = db
    .prepare(
      `SELECT p.method, SUM(p.amount) AS amount, COUNT(*) AS n FROM payments p JOIN bills b ON b.id = p.bill_id
       WHERE p.status = 'SUCCESS' AND p.paid_at >= ? AND p.paid_at < ? GROUP BY p.method ORDER BY amount DESC`
    )
    .all(startIso, endIso)
    .map((m) => ({ method: m.method, amount: m.amount, count: m.n }));
  const refunded = db
    .prepare("SELECT COALESCE(SUM(amount),0) s FROM refunds WHERE status IN ('SUCCESS','PENDING') AND created_at >= ? AND created_at < ?")
    .get(startIso, endIso).s;

  const top = db
    .prepare(
      `SELECT oi.name, SUM(oi.qty) AS qty, SUM(oi.qty * oi.unit_price) AS revenue
       FROM order_items oi JOIN orders o ON o.id = oi.order_id JOIN bills b ON b.session_id = o.session_id
       WHERE b.status = 'PAID' AND b.paid_at >= ? AND b.paid_at < ? AND o.status != 'CANCELLED'
       GROUP BY oi.name ORDER BY qty DESC, revenue DESC LIMIT 10`
    )
    .all(startIso, endIso);

  const fb = db
    .prepare('SELECT COUNT(*) n, AVG(f.rating) a FROM feedback f WHERE f.created_at >= ? AND f.created_at < ?')
    .get(startIso, endIso);
  const lowRatings = db
    .prepare(
      `SELECT f.rating, f.comment, f.created_at, t.number AS table_number FROM feedback f
       JOIN bills b ON b.id = f.bill_id JOIN table_sessions s ON s.id = b.session_id JOIN tables t ON t.id = s.table_id
       WHERE f.created_at >= ? AND f.created_at < ? AND f.rating <= 3 ORDER BY f.id DESC LIMIT 10`
    )
    .all(startIso, endIso)
    .map((f) => ({ rating: f.rating, comment: f.comment, createdAt: f.created_at, tableNumber: f.table_number }));

  res.json({
    from,
    to,
    totals,
    refunded,
    byDay: [...byDay.values()],
    byHour,
    methods,
    topItems: top.map((t) => ({ name: t.name, qty: t.qty, revenue: t.revenue })),
    feedback: { count: fb.n, average: fb.a ? Math.round(fb.a * 10) / 10 : null, low: lowRatings },
  });
});

router.get('/reports/export.csv', requireStaff('reports.view'), (req, res) => {
  const S = settings.get();
  const q = parse(z.object({ from: z.string().regex(/^\d{4}-\d{2}-\d{2}$/), to: z.string().regex(/^\d{4}-\d{2}-\d{2}$/) }), req.query);
  const startIso = new Date(localDateToUtcMs(q.from, S.timezone)).toISOString();
  const endIso = new Date(localDateToUtcMs(addDays(q.to, 1), S.timezone)).toISOString();
  const rows = db
    .prepare(
      `SELECT b.invoice_no, b.paid_at, t.number AS tbl, b.subtotal, b.discount, b.service_charge, b.taxable, b.cgst, b.sgst, b.tip, b.round_off, b.total,
              (SELECT GROUP_CONCAT(DISTINCT p.method) FROM payments p WHERE p.bill_id = b.id AND p.status = 'SUCCESS') AS methods
       FROM bills b JOIN table_sessions s ON s.id = b.session_id JOIN tables t ON t.id = s.table_id
       WHERE b.status = 'PAID' AND b.paid_at >= ? AND b.paid_at < ? ORDER BY b.paid_at`
    )
    .all(startIso, endIso);
  const esc = (v) => {
    let s = v === null || v === undefined ? '' : String(v);
    if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // neutralise spreadsheet formulas
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const r2 = (p) => (p / 100).toFixed(2);
  const lines = ['Invoice,Paid at,Table,Subtotal,Discount,Service charge,Taxable,CGST,SGST,Tip,Round off,Total,Payment methods'];
  for (const r of rows) {
    lines.push(
      [
        r.invoice_no,
        r.paid_at,
        r.tbl,
        r2(r.subtotal),
        r2(r.discount),
        r2(r.service_charge),
        r2(r.taxable),
        r2(r.cgst),
        r2(r.sgst),
        r2(r.tip),
        r2(r.round_off),
        r2(r.total),
        r.methods,
      ]
        .map(esc)
        .join(',')
    );
  }
  res.set({ 'Content-Type': 'text/csv; charset=utf-8', 'Content-Disposition': `attachment; filename="sales_${q.from}_to_${q.to}.csv"` });
  res.send('﻿' + lines.join('\r\n'));
});

// ============================================================ settings
const settingsSchema = z.object({
  restaurant_name: z.string().trim().min(1).max(60),
  tagline: z.string().trim().max(100),
  address: z.string().trim().max(200),
  phone: z.string().trim().max(30),
  gstin: z
    .string()
    .trim()
    .toUpperCase()
    .max(15)
    .refine((v) => v === '' || /^[0-9]{2}[A-Z]{5}[0-9]{4}[A-Z][1-9A-Z]Z[0-9A-Z]$/.test(v), 'GSTIN format looks wrong'),
  fssai: z.string().trim().max(20),
  footer_note: z.string().trim().max(120),
  gst_rate: z.coerce.number().min(0).max(40),
  prices_include_tax: z.enum(['0', '1']),
  service_charge_pct: z.coerce.number().min(0).max(25),
  cashier_max_discount_pct: z.coerce.number().min(0).max(100),
  accept_orders: z.enum(['0', '1']),
  require_confirmation: z.enum(['0', '1']),
  require_pin: z.enum(['0', '1']),
  unconfirmed_expiry_minutes: z.coerce.number().int().min(1).max(120),
  geo_mode: z.enum(['off', 'trust', 'strict']),
  geo_lat: z
    .string()
    .trim()
    .refine((v) => v === '' || (Number.isFinite(Number(v)) && Math.abs(Number(v)) <= 90), 'Latitude must be between -90 and 90'),
  geo_lng: z
    .string()
    .trim()
    .refine((v) => v === '' || (Number.isFinite(Number(v)) && Math.abs(Number(v)) <= 180), 'Longitude must be between -180 and 180'),
  geo_radius_m: z.coerce.number().int().min(20).max(5000),
  upi_vpa: z
    .string()
    .trim()
    .max(60)
    .refine((v) => v === '' || /^[\w.-]{2,256}@[A-Za-z]{2,64}$/.test(v), 'UPI ID looks wrong (example: name@bank)'),
  upi_name: z.string().trim().max(60),
  tip_presets: z
    .string()
    .trim()
    .max(40)
    .refine((v) => v === '' || /^\d{1,2}(,\s*\d{1,2})*$/.test(v), 'Tips: comma separated percentages, e.g. 5,10,15'),
  reservation_enabled: z.enum(['0', '1']),
  reservation_max_party: z.coerce.number().int().min(1).max(200),
  timezone: z
    .string()
    .trim()
    .max(60)
    .refine((v) => {
      try {
        new Intl.DateTimeFormat('en-US', { timeZone: v });
        return true;
      } catch (_) {
        return false;
      }
    }, 'Unknown time zone'),
  abandon_minutes: z.coerce.number().int().min(5).max(1440),
});

router.get('/settings', requireStaff('orders.view'), (req, res) => {
  const can = auth.can(req.user.role, 'settings.manage');
  const raw = settings.raw();
  // Floor staff only need display data; hide business details they cannot edit.
  res.json({
    settings: can
      ? raw
      : {
          restaurant_name: raw.restaurant_name,
          gst_rate: raw.gst_rate,
          service_charge_pct: raw.service_charge_pct,
          tip_presets: raw.tip_presets,
        },
    editable: can,
  });
});

router.put('/settings', requireStaff('settings.manage'), (req, res) => {
  const patch = parse(settingsSchema.partial(), req.body);
  const before = settings.raw();
  const merged = { ...before, ...Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, String(v)])) };
  if (merged.geo_mode !== 'off' && (merged.geo_lat === '' || merged.geo_lng === '')) {
    throw new HttpError(400, 'Set the restaurant latitude and longitude before turning on the location check');
  }
  if (merged.prices_include_tax !== before.prices_include_tax || merged.gst_rate !== before.gst_rate) {
    // Allowed, but recorded; existing bills keep the rate they were issued with.
    audit(req.user, 'settings.tax_changed', 'settings', null, { gst_rate: merged.gst_rate, inclusive: merged.prices_include_tax });
  }
  settings.update(patch);
  audit(req.user, 'settings.update', 'settings', null, Object.keys(patch));
  hub.emitStaff('menu', 'tables');
  res.json({ ok: true });
});

// ============================================================ staff accounts
const userSchema = z.object({
  name: z.string().trim().min(2).max(60),
  email: z.string().trim().toLowerCase().email().max(120),
  role: z.enum(auth.ROLES),
  password: z.string().min(8).max(200).optional(),
  active: z.boolean().default(true),
});

const userRow = (u) => ({ id: u.id, name: u.name, email: u.email, role: u.role, active: !!u.active, lastLoginAt: u.last_login_at });

router.get('/users', requireStaff('users.manage'), (req, res) => {
  res.json({ users: db.prepare('SELECT * FROM users ORDER BY id').all().map(userRow) });
});

router.post('/users', requireStaff('users.manage'), (req, res) => {
  const u = parse(userSchema, req.body);
  if (!u.password) throw new HttpError(400, 'Set a password of at least 8 characters');
  if (db.prepare('SELECT id FROM users WHERE email = ?').get(u.email))
    throw new HttpError(409, 'A staff account with that email already exists');
  const info = db
    .prepare('INSERT INTO users (name, email, password_hash, role, active, created_at) VALUES (?,?,?,?,?,?)')
    .run(u.name, u.email, hashPassword(u.password), u.role, u.active ? 1 : 0, nowIso());
  audit(req.user, 'user.create', 'user', info.lastInsertRowid, { email: u.email, role: u.role });
  res.status(201).json({ id: Number(info.lastInsertRowid) });
});

router.put('/users/:id', requireStaff('users.manage'), (req, res) => {
  const id = idOf(req);
  const u = parse(userSchema, req.body);
  const cur = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!cur) throw new HttpError(404, 'Staff account not found');
  if (db.prepare('SELECT id FROM users WHERE email = ? AND id != ?').get(u.email, id))
    throw new HttpError(409, 'Another account already uses that email');
  const losesOwner = cur.role === 'OWNER' && (u.role !== 'OWNER' || !u.active);
  if (losesOwner && db.prepare("SELECT COUNT(*) n FROM users WHERE role = 'OWNER' AND active = 1 AND id != ?").get(id).n === 0) {
    throw new HttpError(409, 'There must be at least one active owner account');
  }
  if (id === req.user.id && !u.active) throw new HttpError(409, 'You cannot deactivate your own account');
  db.prepare('UPDATE users SET name = ?, email = ?, role = ?, active = ?, password_hash = ? WHERE id = ?').run(
    u.name,
    u.email,
    u.role,
    u.active ? 1 : 0,
    u.password ? hashPassword(u.password) : cur.password_hash,
    id
  );
  if (u.password || !u.active || u.role !== cur.role) auth.revokeUserSessions(id);
  audit(req.user, 'user.update', 'user', id, { role: u.role, active: u.active, passwordChanged: Boolean(u.password) });
  res.json({ ok: true });
});

router.delete('/users/:id', requireStaff('users.manage'), (req, res) => {
  const id = idOf(req);
  const cur = db.prepare('SELECT * FROM users WHERE id = ?').get(id);
  if (!cur) throw new HttpError(404, 'Staff account not found');
  if (id === req.user.id) throw new HttpError(409, 'You cannot delete your own account');
  if (cur.role === 'OWNER' && db.prepare("SELECT COUNT(*) n FROM users WHERE role = 'OWNER' AND active = 1 AND id != ?").get(id).n === 0) {
    throw new HttpError(409, 'There must be at least one active owner account');
  }
  // keep history readable: deactivate instead of delete (audit log and orders reference users)
  db.prepare('UPDATE users SET active = 0 WHERE id = ?').run(id);
  auth.revokeUserSessions(id);
  audit(req.user, 'user.deactivate', 'user', id);
  res.json({ ok: true, deactivated: true });
});

// ============================================================ audit log
router.get('/audit', requireStaff('audit.view'), (req, res) => {
  const rows = db.prepare('SELECT * FROM audit_log ORDER BY id DESC LIMIT 200').all();
  res.json({
    entries: rows.map((r) => ({
      id: r.id,
      user: r.user_name,
      action: r.action,
      entity: r.entity,
      entityId: r.entity_id,
      detail: r.detail,
      createdAt: r.created_at,
    })),
  });
});

// ============================================================ blocked devices
router.post('/sessions/:id/block-device', requireStaff('sessions.manage'), (req, res) => {
  const id = idOf(req);
  const n = db
    .prepare('UPDATE devices SET blocked = 1 WHERE id IN (SELECT device_id FROM session_devices WHERE session_id = ?)')
    .run(id).changes;
  audit(req.user, 'device.block', 'session', id, { devices: n });
  res.json({ ok: true, blocked: n });
});

module.exports = router;
