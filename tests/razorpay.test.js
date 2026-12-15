'use strict';

const { setupEnv, startApp, startMockRazorpay } = require('./helpers');
const crypto = require('crypto');
const test = require('node:test');
const assert = require('node:assert/strict');
const { describe, it, before, after } = test;

const KEY_ID = 'rzp_test_mockkey';
const KEY_SECRET = 'mock_key_secret_123';
const WEBHOOK_SECRET = 'mock_webhook_secret_456';

let ctx;
let mock;
let owner;
let guest;
let sessionId;
let bill;

const sign = (secret, data) => crypto.createHmac('sha256', secret).update(data).digest('hex');

before(async () => {
  mock = await startMockRazorpay();
  setupEnv({
    RAZORPAY_KEY_ID: KEY_ID,
    RAZORPAY_KEY_SECRET: KEY_SECRET,
    RAZORPAY_WEBHOOK_SECRET: WEBHOOK_SECRET,
    RAZORPAY_API_BASE: mock.url,
    ALLOW_DEMO_PAYMENTS: 'true', // must still be ignored when real keys exist
  });
  ctx = await startApp();
  owner = ctx.client();
  assert.equal((await owner.post('/api/admin/login', { email: 'owner@test.com', password: 'OwnerPass123' })).status, 200);
  guest = ctx.client();
  sessionId = (await guest.post('/api/guest/session', { table: '1' })).data.session.id;
  const menu = (await ctx.client().get('/api/public/menu')).data;
  const tikka = menu.categories[0].items.find((i) => i.name === 'Veg Spring Rolls');
  const o = await guest.post('/api/guest/orders', { items: [{ itemId: tikka.id, qty: 2 }] });
  await owner.post(`/api/admin/orders/${o.data.orderId}/confirm`);
  bill = (await owner.post(`/api/admin/sessions/${sessionId}/bill`, {})).data.bill; // 360 + 5% = 378
});

after(async () => {
  await ctx.close();
  await mock.close();
});

describe('Razorpay mode', () => {
  it('uses the real gateway and disables demo payments', async () => {
    const info = (await ctx.client().get('/api/public/info')).data;
    assert.equal(info.payments.mode, 'razorpay');
    const create = await guest.post('/api/guest/pay/create', { amount: 10000 });
    assert.equal(create.status, 200);
    const demo = await guest.post('/api/guest/pay/demo', { paymentId: create.data.paymentId, outcome: 'success' });
    assert.equal(demo.status, 403);
  });

  it('creates a gateway order for exactly the amount requested and never exposes the secret', async () => {
    const r = await guest.post('/api/guest/pay/create', { amount: 10000 });
    assert.equal(r.data.keyId, KEY_ID);
    assert.equal(r.data.amount, 10000);
    assert.match(r.data.orderId, /^order_mock/);
    assert.equal(mock.state.orders.get(r.data.orderId).amount, 10000);
    assert.ok(!JSON.stringify(r.data).includes(KEY_SECRET));
  });

  it('rejects a forged checkout signature', async () => {
    const c = await guest.post('/api/guest/pay/create', { amount: 10000 });
    const r = await guest.post('/api/guest/pay/verify', {
      paymentId: c.data.paymentId,
      razorpay_order_id: c.data.orderId,
      razorpay_payment_id: 'pay_fake1',
      razorpay_signature: 'f'.repeat(64),
    });
    assert.equal(r.status, 400);
    const me = (await guest.get('/api/guest/me')).data;
    assert.equal(me.bill.paid, 0);
  });

  it('rejects a valid signature that belongs to a different order', async () => {
    const a = await guest.post('/api/guest/pay/create', { amount: 10000 });
    const b = await guest.post('/api/guest/pay/create', { amount: 10000 });
    const payId = 'pay_cross1';
    const sig = sign(KEY_SECRET, `${b.data.orderId}|${payId}`);
    const r = await guest.post('/api/guest/pay/verify', {
      paymentId: a.data.paymentId,
      razorpay_order_id: b.data.orderId,
      razorpay_payment_id: payId,
      razorpay_signature: sig,
    });
    assert.equal(r.status, 400);
  });

  it('accepts a correctly signed payment, records the method, and a retry does not double-count', async () => {
    const c = await guest.post('/api/guest/pay/create', { amount: 20000 });
    const payId = 'pay_good1';
    mock.state.payments.set(payId, { id: payId, method: 'upi', amount: 20000, status: 'captured', order_id: c.data.orderId });
    const body = {
      paymentId: c.data.paymentId,
      razorpay_order_id: c.data.orderId,
      razorpay_payment_id: payId,
      razorpay_signature: sign(KEY_SECRET, `${c.data.orderId}|${payId}`),
    };
    const r = await guest.post('/api/guest/pay/verify', body);
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.bill.paid, 20000);
    assert.equal(r.data.bill.payments[0].method, 'UPI');
    const again = await guest.post('/api/guest/pay/verify', body);
    assert.equal(again.status, 200);
    assert.equal(again.data.bill.paid, 20000, 'no double counting');
  });

  it("another phone cannot verify somebody else's payment", async () => {
    const c = await guest.post('/api/guest/pay/create', { amount: 10000 });
    const intruder = ctx.client();
    await intruder.post('/api/guest/session', { table: '2' });
    const payId = 'pay_steal1';
    const r = await intruder.post('/api/guest/pay/verify', {
      paymentId: c.data.paymentId,
      razorpay_order_id: c.data.orderId,
      razorpay_payment_id: payId,
      razorpay_signature: sign(KEY_SECRET, `${c.data.orderId}|${payId}`),
    });
    assert.equal(r.status, 404);
  });

  it('webhooks need a valid signature', async () => {
    const raw = JSON.stringify({
      event: 'payment.captured',
      payload: { payment: { entity: { id: 'pay_x', order_id: 'order_none', amount: 100, method: 'card' } } },
    });
    const bad = await ctx
      .client()
      .req('POST', '/api/webhooks/razorpay', Buffer.from(raw), { 'content-type': 'application/json', 'x-razorpay-signature': 'bad' });
    assert.equal(bad.status, 400);
    const missing = await ctx.client().req('POST', '/api/webhooks/razorpay', Buffer.from(raw), { 'content-type': 'application/json' });
    assert.equal(missing.status, 400);
  });

  it('a signed webhook completes a payment even if the guest closed the browser, and finishes the bill', async () => {
    const remaining = (await guest.get('/api/guest/me')).data.bill.remaining;
    const c = await guest.post('/api/guest/pay/create', { amount: remaining });
    const raw = JSON.stringify({
      event: 'payment.captured',
      payload: { payment: { entity: { id: 'pay_hook1', order_id: c.data.orderId, amount: remaining, method: 'card' } } },
    });
    const ok = await ctx.client().req('POST', '/api/webhooks/razorpay', Buffer.from(raw), {
      'content-type': 'application/json',
      'x-razorpay-signature': sign(WEBHOOK_SECRET, raw),
    });
    assert.equal(ok.status, 200);
    const me = (await guest.get('/api/guest/me')).data;
    assert.equal(me.bill.status, 'PAID');
    assert.equal(me.session.status, 'CLOSED');
    assert.ok(me.bill.payments.some((p) => p.method === 'CARD'));
    // replay of the same webhook is harmless
    const replay = await ctx.client().req('POST', '/api/webhooks/razorpay', Buffer.from(raw), {
      'content-type': 'application/json',
      'x-razorpay-signature': sign(WEBHOOK_SECRET, raw),
    });
    assert.equal(replay.status, 200);
    assert.equal((await guest.get('/api/guest/me')).data.bill.paid, me.bill.paid);
    bill = me.bill;
  });

  it('ignores webhooks whose amount does not match the order', async () => {
    // new table so there is something to pay
    const g2 = ctx.client();
    await g2.post('/api/guest/session', { table: '3' });
    const menu = (await ctx.client().get('/api/public/menu')).data;
    const chai = menu.categories.flatMap((c) => c.items).find((i) => i.name === 'Masala Chai');
    const o = await g2.post('/api/guest/orders', { items: [{ itemId: chai.id, qty: 1 }] });
    await owner.post(`/api/admin/orders/${o.data.orderId}/confirm`);
    const sid = (await g2.get('/api/guest/me')).data.session.id;
    await owner.post(`/api/admin/sessions/${sid}/bill`, {});
    const c = await g2.post('/api/guest/pay/create', {});
    const raw = JSON.stringify({
      event: 'payment.captured',
      payload: { payment: { entity: { id: 'pay_cheat', order_id: c.data.orderId, amount: 100, method: 'upi' } } },
    });
    await ctx.client().req('POST', '/api/webhooks/razorpay', Buffer.from(raw), {
      'content-type': 'application/json',
      'x-razorpay-signature': sign(WEBHOOK_SECRET, raw),
    });
    assert.equal((await g2.get('/api/guest/me')).data.bill.paid, 0);
  });

  it('refunds an online payment through the gateway', async () => {
    const detail = (await owner.get(`/api/admin/bills/${bill.id}`)).data.bill;
    const online = detail.payments.find((p) => p.gateway === 'RAZORPAY');
    const r = await owner.post(`/api/admin/payments/${online.id}/refund`, { amount: 5000, reason: 'Wrong item' });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    assert.equal(r.data.status, 'SUCCESS');
    assert.equal(mock.state.refunds.length, 1);
    assert.equal(mock.state.refunds[0].amount, 5000);
  });

  it('shows a friendly error when the gateway is unreachable', async () => {
    const g3 = ctx.client();
    await g3.post('/api/guest/session', { table: '4' });
    const menu = (await ctx.client().get('/api/public/menu')).data;
    const chai = menu.categories.flatMap((c) => c.items).find((i) => i.name === 'Masala Chai');
    const o = await g3.post('/api/guest/orders', { items: [{ itemId: chai.id, qty: 1 }] });
    await owner.post(`/api/admin/orders/${o.data.orderId}/confirm`);
    const sid = (await g3.get('/api/guest/me')).data.session.id;
    await owner.post(`/api/admin/sessions/${sid}/bill`, {});
    await mock.close();
    const r = await g3.post('/api/guest/pay/create', {});
    assert.equal(r.status, 502);
    assert.match(r.data.error, /payment gateway/i);
    assert.equal((await g3.get('/api/guest/me')).data.bill.paid, 0);
    // restart so the after() hook can close cleanly
    mock.close = async () => {};
  });
});
