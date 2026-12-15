'use strict';

const { setupEnv, startApp } = require('./helpers');
setupEnv({ ALLOW_DEMO_PAYMENTS: 'true' });

const test = require('node:test');
const assert = require('node:assert/strict');
const { describe, it, before, after } = test;

let ctx;
let owner;
const say = async (c, message) => {
  const r = await c.post('/api/guest/chat', { message });
  assert.equal(r.status, 200, `"${message}" -> ${JSON.stringify(r.data)}`);
  return r.data;
};
const text = (r) => r.texts.join('\n');
async function seat(table) {
  const c = ctx.client();
  assert.equal((await c.post('/api/guest/session', { table: String(table) })).status, 200);
  return c;
}

before(async () => {
  ctx = await startApp();
  owner = ctx.client();
  assert.equal((await owner.post('/api/admin/login', { email: 'owner@test.com', password: 'OwnerPass123' })).status, 200);
});
after(async () => {
  await ctx.close();
});

describe('chat assistant', () => {
  it('needs a table first, and greets once seated', async () => {
    const c = ctx.client();
    assert.equal((await c.post('/api/guest/chat', { message: 'hi' })).status, 409);
    await c.post('/api/guest/session', { table: '1' });
    const g = await c.get('/api/guest/chat');
    assert.equal(g.status, 200);
    assert.match(g.data.texts[0], /Table 1/);
    assert.ok(g.data.chips.length >= 3);
  });

  it('rejects empty and oversized messages', async () => {
    const c = await seat(2);
    assert.equal((await c.post('/api/guest/chat', { message: '   ' })).status, 400);
    assert.equal((await c.post('/api/guest/chat', { message: 'x'.repeat(400) })).status, 400);
    assert.equal((await c.post('/api/guest/chat', {})).status, 400);
  });

  it('browses the menu, categories, veg filter, budget and recommendations', async () => {
    const c = await seat(3);
    assert.match(text(await say(c, 'show menu')), /Starters/);
    assert.match(text(await say(c, 'starters')), /Paneer Tikka — ₹260/);
    assert.match(text(await say(c, 'veg starters')), /Paneer Tikka/);
    assert.doesNotMatch(text(await say(c, 'veg starters')), /Chicken 65/);
    const nonveg = text(await say(c, 'non veg starters'));
    assert.match(nonveg, /Chicken 65/);
    assert.doesNotMatch(nonveg, /Paneer Tikka/);
    const cheap = text(await say(c, 'anything under 200'));
    assert.match(cheap, /Options under ₹200/);
    assert.doesNotMatch(cheap, /Butter Chicken/);
    assert.match(text(await say(c, 'what do you recommend')), /Guests love these/);
    assert.match(text(await say(c, 'is paneer tikka veg?')), /Veg · ₹260/);
  });

  it('builds a basket from natural sentences, with quantities, typos and options', async () => {
    const c = await seat(4);
    let r = await say(c, 'hello, can I get 2 masala chai and 1 paneer tikka');
    assert.match(text(r), /2 × Masala Chai/);
    assert.match(text(r), /choose portion/i, 'asks the required option');
    assert.ok(r.chips.some((x) => /Full/.test(x.label)));
    r = await say(c, 'full');
    assert.equal(r.cart.count, 3);
    assert.equal(r.cart.total, 2 * 5000 + 26000 + 20000);
    r = await say(c, 'three butter nan');
    assert.match(text(r), /3 × Butter Naan/);
    r = await say(c, 'paneer btter masla');
    assert.match(text(r), /Paneer Butter Masala/);
    r = await say(c, 'my basket');
    assert.match(text(r), /Masala Chai/);
    assert.equal(r.cart.lines.length, 4);
  });

  it('reads the option from the sentence ("half paneer tikka") and keeps dish names with numbers ("chicken 65")', async () => {
    const c = await seat(5);
    let r = await say(c, 'half paneer tikka please');
    assert.match(text(r), /Paneer Tikka \(Half/);
    assert.equal(r.cart.total, 26000);
    r = await say(c, '2 chicken 65');
    assert.match(text(r), /2 × Chicken 65/);
    r = await say(c, 'chicken 65');
    assert.equal(r.cart.lines.find((l) => l.name === 'Chicken 65').qty, 3);
  });

  it('asks which dish when the name is ambiguous', async () => {
    const c = await seat(6);
    let r = await say(c, '2 biryani');
    assert.match(text(r), /Which one/);
    assert.ok(r.chips.length >= 2);
    assert.equal(r.cart.count, 0);
    r = await say(c, '2');
    assert.match(text(r), /2 × Chicken Biryani/);
    r = await say(c, 'paneer');
    assert.match(text(r), /Which one/);
    r = await say(c, 'palak');
    assert.match(text(r), /Palak Paneer/);
    assert.equal(r.cart.count, 3);
  });

  it('changes and removes lines without touching other dishes', async () => {
    const c = await seat(7);
    await say(c, '2 masala chai and 2 butter naan');
    let r = await say(c, 'make it 5 masala chai');
    assert.equal(r.cart.lines.find((l) => l.name === 'Masala Chai').qty, 5);
    r = await say(c, 'remove 1 butter naan');
    assert.equal(r.cart.lines.find((l) => l.name === 'Butter Naan').qty, 1);
    r = await say(c, 'cancel the garlic naan');
    assert.match(text(r), /could not find/i);
    assert.equal(r.cart.lines.length, 2, 'nothing else removed');
    r = await say(c, 'remove butter naan');
    assert.equal(r.cart.lines.length, 1);
    r = await say(c, 'clear basket');
    assert.equal(r.cart.count, 0);
  });

  it('caps quantity and explains unknown dishes', async () => {
    const c = await seat(8);
    let r = await say(c, 'i want 99 masala chai');
    assert.equal(r.cart.count, 20);
    assert.match(text(r), /up to 20/);
    r = await say(c, 'add 1 xyzzy burger');
    assert.match(text(r), /couldn't find/);
    assert.equal(r.cart.count, 20);
  });

  it('never places an order until the guest confirms, then sends it to staff with the table number', async () => {
    const c = await seat(9);
    await say(c, '2 gulab jamun');
    let r = await say(c, 'note: less sugar please');
    assert.match(text(r), /less sugar/);
    r = await say(c, 'place order');
    assert.match(text(r), /Shall I place this order/);
    assert.equal(r.placed, null);
    assert.equal((await c.get('/api/guest/me')).data.orders.length, 0, 'nothing placed yet');
    r = await say(c, 'no');
    assert.equal(r.cart.count, 2);
    assert.equal((await c.get('/api/guest/me')).data.orders.length, 0);
    await say(c, 'place order');
    r = await say(c, 'yes');
    assert.ok(r.placed && r.placed.orderId);
    assert.equal(r.cart.count, 0, 'basket emptied');
    const me = (await c.get('/api/guest/me')).data;
    assert.equal(me.orders.length, 1);
    assert.equal(me.orders[0].note, 'less sugar please');
    assert.equal(me.orders[0].items[0].qty, 2);
    const staff = (await owner.get('/api/admin/orders')).data.orders.find((o) => o.id === r.placed.orderId);
    assert.ok(staff, 'staff can see the chat order');
    assert.equal(String(staff.tableNumber), '9');
    // a stray "yes" afterwards does not place anything
    r = await say(c, 'yes');
    assert.equal(r.placed, null);
    assert.equal((await c.get('/api/guest/me')).data.orders.length, 1);
  });

  it('a double-tapped confirmation cannot create two orders', async () => {
    const c = await seat(10);
    await say(c, '1 rasmalai');
    await say(c, 'place order');
    const [a, b] = await Promise.all([say(c, 'yes'), say(c, 'yes')]);
    const placed = [a, b].filter((x) => x.placed);
    assert.ok(placed.length >= 1);
    assert.equal((await c.get('/api/guest/me')).data.orders.length, 1);
  });

  it('reports order status, calls the waiter, asks for water (not a bottle), and handles the bill', async () => {
    const c = await seat(11);
    assert.match(text(await say(c, 'where is my order')), /not placed any order/);
    assert.match(text(await say(c, 'get bill')), /no bill|not placed/i);
    await say(c, '1 masala chai');
    await say(c, 'place order');
    await say(c, 'yes');
    assert.match(text(await say(c, 'order status')), /Order #\d+/);
    assert.match(text(await say(c, 'call waiter')), /called a team member/);
    assert.match(text(await say(c, 'call waiter')), /already/);
    const w = await say(c, 'water please');
    assert.match(text(w), /water is on its way/);
    assert.equal(w.cart.count, 0, 'free table water is a service request, not a charged item');
    const bill = await say(c, 'bring the bill');
    assert.match(text(bill), /asked the team to prepare your bill/);
    assert.equal(bill.ui.tab, 'bill');
    const reqs = (await owner.get('/api/admin/requests')).data.requests;
    const types = reqs
      .filter((x) => String(x.tableNumber) === '11')
      .map((x) => x.type)
      .sort();
    assert.deepEqual(types, ['BILL', 'WATER', 'WAITER'].sort());
  });

  it('shows the bill and opens the bill tab once staff have issued it', async () => {
    const c = await seat(12);
    await say(c, '2 masala chai');
    await say(c, 'place order');
    const placed = await say(c, 'yes');
    await owner.post(`/api/admin/orders/${placed.placed.orderId}/confirm`);
    const me = (await c.get('/api/guest/me')).data;
    const issue = await owner.post(`/api/admin/sessions/${me.session.id}/bill`, {});
    assert.ok(issue.status === 200 || issue.status === 201, JSON.stringify(issue.data));
    const r = await say(c, 'i want to pay');
    assert.match(text(r), /Your bill is ready/);
    assert.equal(r.ui.tab, 'bill');
  });

  it('removes dishes that sell out and refuses to order them', async () => {
    const c = await seat(1);
    const menu = (await c.get('/api/public/menu')).data;
    const lassi = menu.categories.flatMap((x) => x.items).find((i) => i.name === 'Mango Lassi');
    await say(c, '1 mango lassi');
    assert.equal((await owner.patch(`/api/admin/items/${lassi.id}/availability`, { available: false })).status, 200);
    let r = await say(c, 'my basket');
    assert.match(text(r), /no longer available/);
    assert.equal(r.cart.count, 0);
    r = await say(c, '1 mango lassi');
    assert.match(text(r), /sold out/i);
    await owner.patch(`/api/admin/items/${lassi.id}/availability`, { available: true });
  });

  it('respects the "ordering paused" setting', async () => {
    const c = await seat(2);
    await say(c, '1 masala chai');
    await owner.put('/api/admin/settings', { accept_orders: '0' });
    await say(c, 'place order');
    const r = await say(c, 'yes');
    assert.equal(r.placed, null);
    assert.match(text(r), /paused/i);
    assert.equal(r.cart.count, 1, 'basket kept');
    await owner.put('/api/admin/settings', { accept_orders: '1' });
    await say(c, 'place order');
    assert.ok((await say(c, 'yes')).placed);
  });

  it('keeps each guest basket private and resets it for a new table session', async () => {
    const a = await seat(3);
    const b = await seat(4);
    await say(a, '2 butter naan');
    assert.equal((await say(b, 'my basket')).cart.count, 0);
    assert.equal((await say(a, 'my basket')).cart.count, 2);
  });

  it('survives gibberish, odd input and attempts to inject markup', async () => {
    const c = await seat(5);
    for (const m of ['asdf qwer', '???', '<script>alert(1)</script>', "'; DROP TABLE orders;--", '0', '-5 chai', '🙂', 'yes', 'no', '1']) {
      const r = await say(c, m);
      assert.ok(Array.isArray(r.texts) && r.texts.length >= 1, m);
      assert.ok(Array.isArray(r.chips) && r.chips.length >= 1, m);
    }
    assert.equal((await c.get('/api/guest/me')).data.orders.length, 0, 'nothing was ordered by accident');
  });
});
