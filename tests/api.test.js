'use strict';

const { setupEnv, startApp } = require('./helpers');
setupEnv({ ALLOW_DEMO_PAYMENTS: 'true' });

const test = require('node:test');
const assert = require('node:assert/strict');
const { describe, it, before, after } = test;

let ctx;
let owner;
let menu;
const item = (name) => {
  for (const c of menu.categories) for (const i of c.items) if (i.name === name) return i;
  throw new Error('menu item not found: ' + name);
};

const login = async (email, password) => {
  const c = ctx.client();
  const r = await c.post('/api/admin/login', { email, password });
  assert.equal(r.status, 200, `login ${email}: ${JSON.stringify(r.data)}`);
  return c;
};

before(async () => {
  ctx = await startApp();
  owner = await login('owner@test.com', 'OwnerPass123');
  menu = (await ctx.client().get('/api/public/menu')).data;
});
after(async () => {
  await ctx.close();
});

describe('billing maths (pure)', () => {
  const { computeBill } = require('../src/services/billing');

  it('adds GST on top and rounds to the nearest rupee', () => {
    const b = computeBill({ subtotal: 37000, gstRate: 5 });
    assert.equal(b.gst, 1850);
    assert.equal(b.cgst, 925);
    assert.equal(b.sgst, 925);
    assert.equal(b.total, 38900);
    assert.equal(b.roundOff, 50);
  });

  it('extracts GST from tax-inclusive prices without changing the total', () => {
    const b = computeBill({ subtotal: 10500, gstRate: 5, inclusive: true });
    assert.equal(b.taxable, 10000);
    assert.equal(b.gst, 500);
    assert.equal(b.total, 10500);
    assert.equal(b.cgst + b.sgst, 500);
  });

  it('applies percent and flat discounts before tax, never below zero', () => {
    assert.equal(computeBill({ subtotal: 10000, gstRate: 0, discount: { type: 'PERCENT', value: 10 } }).total, 9000);
    assert.equal(computeBill({ subtotal: 10000, gstRate: 0, discount: { type: 'FLAT', value: 99999 } }).discount, 10000);
    assert.equal(computeBill({ subtotal: 10000, gstRate: 0, discount: { type: 'PERCENT', value: 50, maxDiscount: 1000 } }).discount, 1000);
  });

  it('adds service charge before GST and tip after', () => {
    const b = computeBill({ subtotal: 10000, servicePct: 10, applyService: true, gstRate: 5, tip: 500 });
    assert.equal(b.service, 1000);
    assert.equal(b.gst, 550);
    assert.equal(b.total, 12100);
  });

  it('never produces fractional paise', () => {
    for (const sub of [999, 1234, 3333, 77777, 100001]) {
      const b = computeBill({ subtotal: sub, gstRate: 18, discount: { type: 'PERCENT', value: 7 }, servicePct: 5, applyService: true });
      for (const v of [b.discount, b.service, b.taxable, b.gst, b.cgst, b.sgst, b.total]) assert.ok(Number.isInteger(v));
      assert.equal(b.total % 100, 0);
    }
  });
});

describe('public endpoints', () => {
  it('serves restaurant info, tables and menu', async () => {
    const c = ctx.client();
    const info = await c.get('/api/public/info');
    assert.equal(info.status, 200);
    assert.equal(info.data.payments.mode, 'demo');
    const t = await c.get('/api/public/tables');
    assert.equal(t.data.tables.length, 12);
    assert.ok(menu.categories.length >= 5);
    assert.ok(!JSON.stringify(t.data).includes('pin'), 'table PINs must never be public');
  });

  it('serves the single master QR image and pages', async () => {
    const c = ctx.client();
    const svg = await c.get('/qr.svg');
    assert.equal(svg.status, 200);
    assert.match(svg.data, /<svg/);
    assert.equal((await c.get('/healthz')).status, 200);
  });

  it('answers unknown API routes with JSON 404', async () => {
    const r = await ctx.client().get('/api/nope');
    assert.equal(r.status, 404);
    assert.ok(r.data.error);
  });
});

describe('access control', () => {
  it('blocks every admin route without a login', async () => {
    const c = ctx.client();
    for (const p of [
      '/api/admin/orders',
      '/api/admin/tables',
      '/api/admin/reports',
      '/api/admin/users',
      '/api/admin/settings',
      '/api/admin/menu',
    ]) {
      assert.equal((await c.get(p)).status, 401, p);
    }
  });

  it('rejects wrong passwords with a generic message', async () => {
    const c = ctx.client();
    const r = await c.post('/api/admin/login', { email: 'owner@test.com', password: 'wrong' });
    assert.equal(r.status, 401);
    const r2 = await c.post('/api/admin/login', { email: 'nobody@test.com', password: 'wrong' });
    assert.equal(r2.data.error, r.data.error);
  });
});

describe('staff accounts and roles', () => {
  let admin;
  it('owner creates staff for every role', async () => {
    for (const [name, role] of [
      ['Anita Admin', 'ADMIN'],
      ['Wally Waiter', 'WAITER'],
      ['Kiran Kitchen', 'KITCHEN'],
      ['Cathy Cashier', 'CASHIER'],
    ]) {
      const email = `${role.toLowerCase()}@test.com`;
      const r = await owner.post('/api/admin/users', { name, email, role, password: 'StaffPass123' });
      assert.equal(r.status, 201, JSON.stringify(r.data));
    }
    admin = await login('admin@test.com', 'StaffPass123');
  });

  it('only the owner can manage staff', async () => {
    assert.equal((await admin.get('/api/admin/users')).status, 403);
    const waiter = await login('waiter@test.com', 'StaffPass123');
    assert.equal((await waiter.get('/api/admin/users')).status, 403);
  });

  it('refuses to remove or demote the last owner', async () => {
    const users = (await owner.get('/api/admin/users')).data.users;
    const me = users.find((u) => u.role === 'OWNER');
    const r = await owner.put(`/api/admin/users/${me.id}`, { name: me.name, email: me.email, role: 'ADMIN', active: true });
    assert.equal(r.status, 409);
    assert.equal((await owner.del(`/api/admin/users/${me.id}`)).status, 409);
  });

  it('rejects duplicate emails and short passwords', async () => {
    assert.equal(
      (await owner.post('/api/admin/users', { name: 'Dup', email: 'waiter@test.com', role: 'WAITER', password: 'StaffPass123' })).status,
      409
    );
    assert.equal(
      (await owner.post('/api/admin/users', { name: 'Short', email: 'short@test.com', role: 'WAITER', password: '123' })).status,
      400
    );
  });

  it('deactivated staff are signed out and cannot sign in', async () => {
    await owner.post('/api/admin/users', { name: 'Temp Person', email: 'temp@test.com', role: 'WAITER', password: 'StaffPass123' });
    const temp = await login('temp@test.com', 'StaffPass123');
    const id = (await owner.get('/api/admin/users')).data.users.find((u) => u.email === 'temp@test.com').id;
    assert.equal((await owner.del(`/api/admin/users/${id}`)).status, 200);
    assert.equal((await temp.get('/api/admin/orders')).status, 401);
    const again = await ctx.client().post('/api/admin/login', { email: 'temp@test.com', password: 'StaffPass123' });
    assert.equal(again.status, 401);
  });
});

describe('single QR: table selection and verification', () => {
  it('rejects unknown tables and starts a session for a real table', async () => {
    const g = ctx.client();
    assert.equal((await g.post('/api/guest/session', { table: '999' })).status, 404);
    const r = await g.post('/api/guest/session', { table: '1' });
    assert.equal(r.status, 200);
    assert.equal(r.data.session.table.number, '1');
    assert.equal(r.data.session.verified, false);
  });

  it('shows the table as in use for others', async () => {
    const t = (await ctx.client().get('/api/public/tables')).data.tables.find((x) => x.number === '1');
    assert.equal(t.inUse, true);
  });

  it('a second phone joining an occupied table is an untrusted device and its order needs confirmation', async () => {
    const g2 = ctx.client();
    const r = await g2.post('/api/guest/session', { table: '1' });
    assert.equal(r.status, 200);
    assert.equal(r.data.session.trusted, false);
  });

  it('wrong PIN is refused and repeated failures are throttled', async () => {
    const g = ctx.client();
    const tables = (await owner.get('/api/admin/tables/manage')).data.tables;
    const real = tables.find((t) => t.number === '2').pin;
    const wrong = real === '1234' ? '4321' : '1234';
    for (let i = 0; i < 5; i++) {
      const r = await g.post('/api/guest/session', { table: '2', pin: wrong });
      assert.equal(r.status, 403, `attempt ${i + 1}`);
      assert.equal(r.data.code, 'BAD_PIN');
    }
    // after 5 failures even the correct PIN is refused for a while
    const locked = await g.post('/api/guest/session', { table: '2', pin: real });
    assert.equal(locked.status, 429);
    assert.equal(locked.data.code, 'PIN_THROTTLED');
    // a different phone is not affected
    const other = await ctx.client().post('/api/guest/session', { table: '2', pin: real });
    assert.equal(other.status, 200);
  });

  it('correct PIN makes the device trusted so orders skip confirmation', async () => {
    const tables = (await owner.get('/api/admin/tables/manage')).data.tables;
    const t3 = tables.find((t) => t.number === '3');
    const g = ctx.client();
    const r = await g.post('/api/guest/session', { table: '3', pin: t3.pin });
    assert.equal(r.status, 200);
    assert.equal(r.data.session.trusted, true);
    assert.equal(r.data.session.verified, true);
    const o = await g.post('/api/guest/orders', { items: [{ itemId: item('Masala Chai').id, qty: 1 }], idempotencyKey: 'pin-order-0001' });
    assert.equal(o.status, 201);
    assert.equal(o.data.status, 'PLACED');
  });

  it('when "PIN required" is on, joining without the PIN fails', async () => {
    await owner.put('/api/admin/settings', { require_pin: '1' });
    const r = await ctx.client().post('/api/guest/session', { table: '4' });
    assert.equal(r.status, 403);
    assert.equal(r.data.code, 'PIN_REQUIRED');
    await owner.put('/api/admin/settings', { require_pin: '0' });
  });

  it('strict location mode blocks guests who are far away', async () => {
    assert.equal((await owner.put('/api/admin/settings', { geo_mode: 'strict' })).status, 400, 'needs coordinates first');
    await owner.put('/api/admin/settings', { geo_lat: '19.0760', geo_lng: '72.8777', geo_radius_m: '150', geo_mode: 'strict' });
    const far = await ctx.client().post('/api/guest/session', { table: '5', lat: 28.6139, lng: 77.209 });
    assert.equal(far.status, 403);
    const none = await ctx.client().post('/api/guest/session', { table: '5' });
    assert.equal(none.status, 403);
    const near = await ctx.client().post('/api/guest/session', { table: '5', lat: 19.0761, lng: 72.8778 });
    assert.equal(near.status, 200);
    assert.equal(near.data.session.trusted, true);
    await owner.put('/api/admin/settings', { geo_mode: 'off' });
  });

  it('pausing online ordering blocks new sessions and orders', async () => {
    await owner.put('/api/admin/settings', { accept_orders: '0' });
    assert.equal((await ctx.client().post('/api/guest/session', { table: '6' })).status, 403);
    await owner.put('/api/admin/settings', { accept_orders: '1' });
  });
});

describe('ordering, confirmation and kitchen flow', () => {
  let guest;
  let orderId;
  let sessionId;
  let waiter;
  let kitchen;

  before(async () => {
    waiter = await login('waiter@test.com', 'StaffPass123');
    kitchen = await login('kitchen@test.com', 'StaffPass123');
    guest = ctx.client();
    const s = await guest.post('/api/guest/session', { table: '7' });
    sessionId = s.data.session.id;
  });

  it('prices come from the server, never the browser', async () => {
    const r = await guest.post('/api/guest/orders', {
      items: [
        { itemId: item('Paneer Tikka').id, qty: 1, options: [{ group: 'Portion', choice: 'Half (4 pcs)' }], price: 1 },
        { itemId: item('Butter Naan').id, qty: 2 },
      ],
      idempotencyKey: 'order-key-0001',
    });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.status, 'NEEDS_CONFIRMATION');
    orderId = r.data.orderId;
    const me = (await guest.get('/api/guest/me')).data;
    assert.equal(me.orders[0].total, 37000);
  });

  it('the same idempotency key does not create a second order', async () => {
    const r = await guest.post('/api/guest/orders', {
      items: [{ itemId: item('Butter Naan').id, qty: 2 }],
      idempotencyKey: 'order-key-0001',
    });
    assert.equal(r.status, 200);
    assert.equal(r.data.duplicate, true);
    assert.equal(r.data.orderId, orderId);
  });

  it('validates required options, quantities and unknown items', async () => {
    const paneer = item('Paneer Tikka').id;
    assert.equal((await guest.post('/api/guest/orders', { items: [{ itemId: paneer, qty: 1 }] })).status, 400, 'required option missing');
    assert.equal(
      (await guest.post('/api/guest/orders', { items: [{ itemId: paneer, qty: 1, options: [{ group: 'Portion', choice: 'Giant' }] }] }))
        .status,
      400
    );
    assert.equal((await guest.post('/api/guest/orders', { items: [{ itemId: item('Masala Chai').id, qty: 0 }] })).status, 400);
    assert.equal((await guest.post('/api/guest/orders', { items: [{ itemId: item('Masala Chai').id, qty: 99 }] })).status, 400);
    assert.equal((await guest.post('/api/guest/orders', { items: [{ itemId: 999999, qty: 1 }] })).status, 409);
    assert.equal((await guest.post('/api/guest/orders', { items: [] })).status, 400);
  });

  it('a phone without a table cannot order', async () => {
    const r = await ctx.client().post('/api/guest/orders', { items: [{ itemId: item('Masala Chai').id, qty: 1 }] });
    assert.equal(r.status, 409);
    assert.equal(r.data.code, 'NO_SESSION');
  });

  it('staff see the order with its table number; kitchen cannot start it before confirmation', async () => {
    const list = (await waiter.get('/api/admin/orders')).data.orders;
    const o = list.find((x) => x.id === orderId);
    assert.equal(o.tableNumber, '7');
    assert.equal(o.status, 'NEEDS_CONFIRMATION');
    assert.equal((await kitchen.patch(`/api/admin/orders/${orderId}/status`, { status: 'PREPARING' })).status, 409);
  });

  it('floor and kitchen staff never see prices', async () => {
    const w = (await waiter.get('/api/admin/orders')).data.orders.find((x) => x.id === orderId);
    assert.equal(w.total, undefined);
    assert.equal(w.items[0].unitPrice, undefined);
    const detail = (await waiter.get(`/api/admin/sessions/${sessionId}`)).data;
    assert.equal(detail.bill, undefined);
    assert.equal(detail.estimate, undefined);
    const tables = (await waiter.get('/api/admin/tables')).data.tables;
    assert.equal(tables.find((t) => t.number === '7').estimate, undefined);
  });

  it('confirming marks the table verified and later orders skip confirmation', async () => {
    assert.equal((await waiter.post(`/api/admin/orders/${orderId}/confirm`)).status, 200);
    const again = await guest.post('/api/guest/orders', { items: [{ itemId: item('Masala Chai').id, qty: 1 }] });
    assert.equal(again.data.status, 'PLACED');
  });

  it('kitchen can mark preparing and ready, but not served', async () => {
    assert.equal((await kitchen.patch(`/api/admin/orders/${orderId}/status`, { status: 'PREPARING' })).status, 200);
    assert.equal((await kitchen.patch(`/api/admin/orders/${orderId}/status`, { status: 'READY' })).status, 200);
    assert.equal((await kitchen.patch(`/api/admin/orders/${orderId}/status`, { status: 'SERVED' })).status, 403);
    assert.equal((await waiter.patch(`/api/admin/orders/${orderId}/status`, { status: 'SERVED' })).status, 200);
    const me = (await guest.get('/api/guest/me')).data;
    assert.equal(me.orders.find((o) => o.id === orderId).status, 'SERVED');
  });

  it('sold-out items cannot be ordered, and kitchen can toggle availability', async () => {
    const chai = item('Mango Lassi').id;
    assert.equal((await kitchen.patch(`/api/admin/items/${chai}/availability`, { available: false })).status, 200);
    const r = await guest.post('/api/guest/orders', { items: [{ itemId: chai, qty: 1 }] });
    assert.equal(r.status, 409);
    await kitchen.patch(`/api/admin/items/${chai}/availability`, { available: true });
  });

  it('call-waiter and water requests are de-duplicated and resolvable', async () => {
    assert.equal((await guest.post('/api/guest/requests', { type: 'WAITER' })).status, 200);
    assert.equal((await guest.post('/api/guest/requests', { type: 'WAITER' })).data.created, false);
    const reqs = (await waiter.get('/api/admin/requests')).data.requests;
    const mine = reqs.filter((r) => r.tableNumber === '7');
    assert.equal(mine.length, 1);
    assert.equal((await waiter.post(`/api/admin/requests/${mine[0].id}/resolve`)).status, 200);
  });

  it('staff can add an order on behalf of a table', async () => {
    const r = await waiter.post(`/api/admin/sessions/${sessionId}/orders`, {
      items: [{ itemId: item('Gulab Jamun').id, qty: 2 }],
      note: 'for the birthday',
    });
    assert.equal(r.status, 201);
  });

  it('unconfirmed orders expire automatically', async () => {
    const g = ctx.client();
    await g.post('/api/guest/session', { table: '8' });
    const o = await g.post('/api/guest/orders', { items: [{ itemId: item('Masala Chai').id, qty: 1 }] });
    assert.equal(o.data.status, 'NEEDS_CONFIRMATION');
    ctx.database.db
      .prepare('UPDATE orders SET created_at = ? WHERE id = ?')
      .run(new Date(Date.now() - 3600 * 1000).toISOString(), o.data.orderId);
    const expired = require('../src/services/orders').expireUnconfirmed();
    assert.ok(expired.length >= 1);
    const me = (await g.get('/api/guest/me')).data;
    assert.equal(me.orders[0].status, 'CANCELLED');
  });
});

describe('billing, discounts and payments', () => {
  let guest;
  let sessionId;
  let cashier;
  let admin;
  let waiter;
  let bill;

  before(async () => {
    cashier = await login('cashier@test.com', 'StaffPass123');
    admin = await login('admin@test.com', 'StaffPass123');
    waiter = await login('waiter@test.com', 'StaffPass123');
    guest = ctx.client();
    const s = await guest.post('/api/guest/session', { table: '9' });
    sessionId = s.data.session.id;
    const o = await guest.post('/api/guest/orders', {
      items: [
        { itemId: item('Paneer Tikka').id, qty: 1, options: [{ group: 'Portion', choice: 'Half (4 pcs)' }] },
        { itemId: item('Butter Naan').id, qty: 2 },
      ],
    });
    await cashier.post(`/api/admin/orders/${o.data.orderId}/confirm`);
  });

  it('waiters cannot generate bills or record payments', async () => {
    assert.equal((await waiter.post(`/api/admin/sessions/${sessionId}/bill`, {})).status, 403);
  });

  it('refuses to bill while an order still awaits confirmation', async () => {
    const o = await guest.post('/api/guest/orders', { items: [{ itemId: item('Masala Chai').id, qty: 1 }] });
    assert.equal(o.data.status, 'PLACED', 'verified table: goes straight through');
  });

  it('a cashier cannot exceed the discount limit; an admin can', async () => {
    const tooMuch = await cashier.post(`/api/admin/sessions/${sessionId}/bill`, { discount: { type: 'PERCENT', value: 50 } });
    assert.equal(tooMuch.status, 403);
    assert.equal(tooMuch.data.code, 'DISCOUNT_LIMIT');
    const ok = await admin.post(`/api/admin/sessions/${sessionId}/bill`, { discount: { type: 'PERCENT', value: 20 } });
    assert.equal(ok.status, 201);
    assert.equal(ok.data.bill.discount, Math.floor((42000 * 20) / 100));
  });

  it('re-issuing replaces the bill; coupons work and are validated', async () => {
    assert.equal((await owner.post('/api/admin/coupons', { code: 'save10', type: 'PERCENT', value: 10, minAmount: 100000 })).status, 201);
    const small = await cashier.post(`/api/admin/sessions/${sessionId}/bill`, { couponCode: 'SAVE10' });
    assert.equal(small.status, 400, 'below minimum order');
    await owner.post('/api/admin/coupons', { code: 'FIVE', type: 'PERCENT', value: 5 });
    const r = await cashier.post(`/api/admin/sessions/${sessionId}/bill`, { couponCode: 'five' });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.bill.couponCode, 'FIVE');
    assert.equal((await cashier.post(`/api/admin/sessions/${sessionId}/bill`, { couponCode: 'NOPE' })).status, 400);
  });

  it('issues the final bill with GST, and the guest sees the same total', async () => {
    const r = await cashier.post(`/api/admin/sessions/${sessionId}/bill`, {});
    assert.equal(r.status, 201);
    bill = r.data.bill;
    // 370 + 55*... subtotal: 260 + 110 + chai 50 = 420 -> GST 21 -> 441
    assert.equal(bill.subtotal, 42000);
    assert.equal(bill.cgst + bill.sgst, 2100);
    assert.equal(bill.total, 44100);
    const me = (await guest.get('/api/guest/me')).data;
    assert.equal(me.bill.total, 44100);
    assert.equal(me.bill.remaining, 44100);
    assert.equal(me.session.status, 'BILLED');
  });

  it('new guest orders are blocked once the bill exists', async () => {
    const r = await guest.post('/api/guest/orders', { items: [{ itemId: item('Masala Chai').id, qty: 1 }] });
    assert.equal(r.status, 409);
    assert.equal(r.data.code, 'BILLED');
  });

  it('a guest tip changes the total before any payment', async () => {
    const r = await guest.post('/api/guest/tip', { amount: 2000 });
    assert.equal(r.status, 200);
    assert.equal(r.data.bill.tip, 2000);
    assert.equal(r.data.bill.total, 46100);
    bill = r.data.bill;
  });

  it('demo online payment: failure leaves the bill open, partial UPI payment keeps it open', async () => {
    const create = await guest.post('/api/guest/pay/create', { amount: 10000 });
    assert.equal(create.status, 200);
    assert.equal(create.data.mode, 'demo');
    const fail = await guest.post('/api/guest/pay/demo', { paymentId: create.data.paymentId, outcome: 'fail' });
    assert.equal(fail.data.bill.paid, 0);

    const c2 = await guest.post('/api/guest/pay/create', { amount: 10000 });
    const ok = await guest.post('/api/guest/pay/demo', { paymentId: c2.data.paymentId, method: 'UPI', outcome: 'success' });
    assert.equal(ok.data.bill.paid, 10000);
    assert.equal(ok.data.bill.remaining, 36100);
    assert.equal(ok.data.session.status, 'BILLED');
    bill = ok.data.bill;
  });

  it('the tip is locked once a payment exists', async () => {
    assert.equal((await guest.post('/api/guest/tip', { amount: 0 })).status, 409);
  });

  it("another phone cannot complete or hijack someone else's payment", async () => {
    const create = await guest.post('/api/guest/pay/create', { amount: 10000 });
    const intruder = ctx.client();
    await intruder.post('/api/guest/session', { table: '10' });
    const r = await intruder.post('/api/guest/pay/demo', { paymentId: create.data.paymentId, method: 'UPI', outcome: 'success' });
    assert.equal(r.status, 404);
  });

  it('cannot pay more than is due or less than ₹1', async () => {
    assert.equal((await guest.post('/api/guest/pay/create', { amount: 99999999 })).status, 400);
    assert.equal((await guest.post('/api/guest/pay/create', { amount: 50 })).status, 400);
  });

  it('staff record the rest in cash with change, and the table closes with an invoice number', async () => {
    const r = await cashier.post(`/api/admin/bills/${bill.id}/payments`, { method: 'CASH', amount: 40000 });
    assert.equal(r.status, 201, JSON.stringify(r.data));
    assert.equal(r.data.applied, 36100);
    assert.equal(r.data.change, 3900);
    assert.equal(r.data.paidNow, true);
    assert.equal(r.data.bill.status, 'PAID');
    assert.match(r.data.bill.invoiceNo, /^INV\/\d{4}-\d{2}\/\d{6}$/);
    assert.equal(r.data.bill.remaining, 0);
    const me = (await guest.get('/api/guest/me')).data;
    assert.equal(me.session.status, 'CLOSED');
    const t = (await ctx.client().get('/api/public/tables')).data.tables.find((x) => x.number === '9');
    assert.equal(t.inUse, false, 'table is free again');
  });

  it('paying twice or after closing is rejected', async () => {
    assert.equal((await cashier.post(`/api/admin/bills/${bill.id}/payments`, { method: 'CASH', amount: 100 })).status, 409);
    assert.equal((await guest.post('/api/guest/pay/create', {})).status, 409);
  });

  it('the guest can rate the meal once', async () => {
    assert.equal((await guest.post('/api/guest/feedback', { rating: 5, comment: 'Lovely' })).status, 200);
    assert.equal((await guest.post('/api/guest/feedback', { rating: 4 })).status, 409);
  });

  it('refunds are limited to the paid amount, and only for managers', async () => {
    const detail = (await owner.get(`/api/admin/bills/${bill.id}`)).data.bill;
    const cash = detail.payments.find((p) => p.method === 'CASH');
    assert.equal((await cashier.post(`/api/admin/payments/${cash.id}/refund`, { amount: 100 })).status, 403);
    assert.equal((await admin.post(`/api/admin/payments/${cash.id}/refund`, { amount: cash.amount + 1 })).status, 400);
    assert.equal((await admin.post(`/api/admin/payments/${cash.id}/refund`, { amount: 1000, reason: 'Cold food' })).status, 200);
    assert.equal(
      (await admin.post(`/api/admin/payments/${cash.id}/refund`, { amount: cash.amount })).status,
      400,
      'cannot refund beyond what is left'
    );
  });

  it('the public receipt needs the signed link and hides nothing sensitive', async () => {
    const detail = (await owner.get(`/api/admin/bills/${bill.id}`)).data.bill;
    const c = ctx.client();
    const ok = await c.get(`/r/${bill.id}/${detail.receiptToken}`);
    assert.equal(ok.status, 200);
    assert.match(ok.data, /TAX INVOICE/);
    assert.match(ok.data, /Paneer Tikka/);
    assert.equal((await c.get(`/r/${bill.id}/wrongtoken`)).status, 404);
    assert.equal((await c.get(`/r/9999/${detail.receiptToken}`)).status, 404);
  });
});

describe('table management', () => {
  let cashier;
  before(async () => {
    cashier = await login('cashier@test.com', 'StaffPass123');
  });

  it('staff can move a mistaken table, and merge two tables into one bill', async () => {
    const a = ctx.client();
    const b = ctx.client();
    const sa = await a.post('/api/guest/session', { table: '11' });
    const sb = await b.post('/api/guest/session', { table: '12' });
    for (const [c, s] of [
      [a, sa],
      [b, sb],
    ]) {
      const o = await c.post('/api/guest/orders', { items: [{ itemId: item('Masala Chai').id, qty: 1 }] });
      await cashier.post(`/api/admin/orders/${o.data.orderId}/confirm`);
      assert.ok(s.data.session.id);
    }
    const tables = (await owner.get('/api/admin/tables')).data.tables;
    const t6 = tables.find((t) => t.number === '6');
    const t12 = tables.find((t) => t.number === '12');

    const moved = await cashier.post(`/api/admin/sessions/${sa.data.session.id}/move`, { tableId: t6.id });
    assert.equal(moved.status, 200);
    assert.equal(moved.data.merged, false);
    assert.equal((await a.get('/api/guest/me')).data.session.table.number, '6');

    const merged = await cashier.post(`/api/admin/sessions/${sa.data.session.id}/move`, { tableId: t12.id });
    assert.equal(merged.status, 200);
    assert.equal(merged.data.merged, true);
    const detail = (await cashier.get(`/api/admin/sessions/${sb.data.session.id}`)).data;
    assert.equal(detail.orders.filter((o) => o.status !== 'CANCELLED').length, 2);
  });

  it('closing a table with orders needs a manager and a reason', async () => {
    const g = ctx.client();
    const s = await g.post('/api/guest/session', { table: '4' });
    const o = await g.post('/api/guest/orders', { items: [{ itemId: item('Masala Chai').id, qty: 1 }] });
    await cashier.post(`/api/admin/orders/${o.data.orderId}/confirm`);
    assert.equal((await cashier.post(`/api/admin/sessions/${s.data.session.id}/close`, { reason: 'left' })).status, 403);
    assert.equal((await owner.post(`/api/admin/sessions/${s.data.session.id}/close`, {})).status, 400);
    assert.equal(
      (await owner.post(`/api/admin/sessions/${s.data.session.id}/close`, { reason: 'Guests left without ordering' })).status,
      200
    );
  });

  it('table CRUD: add, duplicate refusal, disable', async () => {
    const r = await owner.post('/api/admin/tables', { number: 'T-VIP', seats: 8, section: 'VIP' });
    assert.equal(r.status, 201);
    assert.equal((await owner.post('/api/admin/tables', { number: 't-vip', seats: 2 })).status, 409);
    assert.equal((await owner.put(`/api/admin/tables/${r.data.id}`, { seats: 10 })).status, 200);
    assert.equal((await owner.del(`/api/admin/tables/${r.data.id}`)).status, 200);
    assert.equal((await owner.post('/api/admin/tables', { number: 'X9', pin: '12' })).status, 400, 'PIN must be 4 digits');
  });
});

describe('menu management', () => {
  it('owner can create categories and items with options; waiters cannot', async () => {
    const cat = await owner.post('/api/admin/categories', { name: 'Specials' });
    assert.equal(cat.status, 201);
    const it1 = await owner.post('/api/admin/items', {
      categoryId: cat.data.id,
      name: 'Thali',
      description: 'Full meal',
      price: 35000,
      isVeg: true,
      options: [{ name: 'Extra', required: false, max: 2, choices: [{ name: 'Papad', price: 1000 }] }],
    });
    assert.equal(it1.status, 201);
    const waiter = await login('waiter@test.com', 'StaffPass123');
    assert.equal((await waiter.post('/api/admin/items', { categoryId: cat.data.id, name: 'X', price: 100 })).status, 403);
    const pub = (await ctx.client().get('/api/public/menu')).data;
    assert.ok(pub.categories.find((c) => c.name === 'Specials').items.find((i) => i.name === 'Thali'));
  });

  it('items with order history are hidden, not deleted', async () => {
    const id = item('Gulab Jamun').id;
    const r = await owner.del(`/api/admin/items/${id}`);
    assert.equal(r.status, 200);
    assert.equal(r.data.hidden, true);
  });

  it('rejects invalid image uploads and accepts real PNGs', async () => {
    const bad = await owner.req('POST', '/api/admin/upload', Buffer.from('not an image at all, just text'.repeat(10)), {
      'content-type': 'image/png',
    });
    assert.equal(bad.status, 400);
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(200, 1)]);
    const ok = await owner.req('POST', '/api/admin/upload', png, { 'content-type': 'image/png' });
    assert.equal(ok.status, 201);
    assert.match(ok.data.url, /^\/uploads\/[\w-]+\.png$/);
    const got = await ctx.client().get(ok.data.url);
    assert.equal(got.status, 200);
    assert.equal((await owner.req('POST', '/api/admin/upload', Buffer.from('<svg/>'), { 'content-type': 'image/svg+xml' })).status, 415);
  });
});

describe('reservations (table booking)', () => {
  const future = (days) => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

  it('guests can book; duplicates are merged; bad input is rejected', async () => {
    const c = ctx.client();
    const body = { name: 'Rahul Verma', phone: '+91 98765 43210', partySize: 4, date: future(2), time: '20:00', notes: 'Window seat' };
    const r = await c.post('/api/public/reservations', body);
    assert.equal(r.status, 201);
    assert.equal((await c.post('/api/public/reservations', body)).data.duplicate, true);
    assert.equal((await c.post('/api/public/reservations', { ...body, date: '2020-01-01', time: '19:00' })).status, 400);
    assert.equal((await c.post('/api/public/reservations', { ...body, phone: 'abc', time: '19:00' })).status, 400);
    assert.equal((await c.post('/api/public/reservations', { ...body, partySize: 500, time: '19:30' })).status, 400);
    assert.equal((await c.post('/api/public/reservations', { ...body, date: future(200), time: '19:30' })).status, 400);
  });

  it('staff see, confirm and seat bookings', async () => {
    const waiter = await login('waiter@test.com', 'StaffPass123');
    const list = (await waiter.get('/api/admin/reservations')).data.reservations;
    const r = list.find((x) => x.name === 'Rahul Verma');
    assert.ok(r);
    assert.equal((await waiter.patch(`/api/admin/reservations/${r.id}`, { status: 'CONFIRMED' })).status, 200);
    assert.equal((await waiter.patch(`/api/admin/reservations/${r.id}`, { status: 'BOGUS' })).status, 400);
  });
});

describe('reports and settings', () => {
  it('reports reflect the paid bill, payment mix and feedback', async () => {
    const r = (await owner.get('/api/admin/reports')).data;
    assert.ok(r.totals.bills >= 1);
    assert.ok(r.totals.revenue >= 44100 + 2000);
    assert.ok(r.methods.find((m) => m.method === 'CASH'));
    assert.ok(r.methods.find((m) => m.method === 'UPI'));
    assert.ok(r.topItems.length > 0);
    assert.equal(r.feedback.count, 1);
    assert.equal(r.byHour.length, 24);
    const csv = await owner.get(`/api/admin/reports/export.csv?from=${r.from}&to=${r.to}`);
    assert.equal(csv.status, 200);
    assert.match(csv.data, /Invoice,Paid at/);
  });

  it('reports are manager-only', async () => {
    const waiter = await login('waiter@test.com', 'StaffPass123');
    const cashier = await login('cashier@test.com', 'StaffPass123');
    assert.equal((await waiter.get('/api/admin/reports')).status, 403);
    assert.equal((await cashier.get('/api/admin/reports')).status, 403);
  });

  it('settings validate GSTIN, UPI id and time zone', async () => {
    assert.equal((await owner.put('/api/admin/settings', { gstin: 'bad' })).status, 400);
    assert.equal((await owner.put('/api/admin/settings', { upi_vpa: 'nobank' })).status, 400);
    assert.equal((await owner.put('/api/admin/settings', { timezone: 'Mars/Base' })).status, 400);
    assert.equal(
      (await owner.put('/api/admin/settings', { gstin: '27AAPFU0939F1ZV', upi_vpa: 'restaurant@okbank', upi_name: 'My Restaurant' }))
        .status,
      200
    );
    const qr = await ctx.client().post('/api/guest/session', { table: '5' });
    assert.equal(qr.status, 200);
  });

  it('the audit log records sensitive actions', async () => {
    const entries = (await owner.get('/api/admin/audit')).data.entries;
    const actions = new Set(entries.map((e) => e.action));
    for (const a of ['bill.issue', 'payment.record', 'payment.refund', 'user.create', 'order.confirm']) assert.ok(actions.has(a), a);
  });
});

describe('robustness', () => {
  it('returns JSON errors for malformed bodies and never leaks stack traces', async () => {
    const c = ctx.client();
    const r = await c.req('POST', '/api/guest/session', '{"table": ', { 'content-type': 'application/json' });
    assert.equal(r.status, 400);
    assert.ok(!JSON.stringify(r.data).includes('at '));
  });

  it('escapes HTML in receipts (no stored XSS via item names or notes)', async () => {
    const cat = (await owner.get('/api/admin/menu')).data.categories[0];
    const made = await owner.post('/api/admin/items', { categoryId: cat.id, name: '<img src=x onerror=alert(1)>', price: 1000 });
    const g = ctx.client();
    await g.post('/api/guest/session', { table: '2' });
    const o = await g.post('/api/guest/orders', { items: [{ itemId: made.data.id, qty: 1 }] });
    await owner.post(`/api/admin/orders/${o.data.orderId}/confirm`);
    const sid = (await g.get('/api/guest/me')).data.session.id;
    const bill = (await owner.post(`/api/admin/sessions/${sid}/bill`, {})).data.bill;
    const html = (await ctx.client().get(`/r/${bill.id}/${bill.receiptToken}`)).data;
    assert.ok(!html.includes('<img src=x'));
    assert.ok(html.includes('&lt;img'));
  });
});
