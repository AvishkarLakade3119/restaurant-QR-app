'use strict';

const { setupEnv, startApp } = require('./helpers');
setupEnv({ RATE_LIMIT: 'true', ALLOW_DEMO_PAYMENTS: 'true' });

const test = require('node:test');
const assert = require('node:assert/strict');
const { describe, it, before, after } = test;

let ctx;
before(async () => {
  ctx = await startApp();
});
after(async () => {
  await ctx.close();
});

describe('rate limiting', () => {
  it('limits one phone that hammers the API, but not other phones on the same Wi-Fi', async () => {
    const noisy = ctx.client();
    assert.equal((await noisy.post('/api/guest/session', { table: '1' })).status, 200); // gets its device cookie
    let blocked = 0;
    for (let i = 0; i < 30; i++) {
      const r = await noisy.post('/api/guest/session', { table: '1' });
      if (r.status === 429) blocked++;
    }
    assert.ok(blocked >= 5, 'the noisy phone is eventually told to slow down (got ' + blocked + ')');

    // 40 different phones joining from the same IP (a busy restaurant) are all fine
    for (let i = 0; i < 40; i++) {
      const phone = ctx.client();
      const r = await phone.post('/api/guest/session', { table: String((i % 12) + 1) });
      assert.notEqual(r.status, 429, `phone ${i} must not be rate limited`);
    }
  });

  it('rate-limited responses are friendly JSON', async () => {
    const c = ctx.client();
    await c.post('/api/guest/session', { table: '2' });
    let last;
    for (let i = 0; i < 30; i++) last = await c.post('/api/guest/session', { table: '2' });
    assert.equal(last.status, 429);
    assert.equal(last.data.code, 'RATE_LIMITED');
    assert.ok(last.data.error.length > 10);
  });

  it('staff can still sign in after guests were limited', async () => {
    const s = ctx.client();
    const r = await s.post('/api/admin/login', { email: 'owner@test.com', password: 'OwnerPass123' });
    assert.equal(r.status, 200);
  });

  it('locks an account after repeated wrong passwords', async () => {
    const s = ctx.client();
    let last;
    for (let i = 0; i < 7; i++) last = await s.post('/api/admin/login', { email: 'owner@test.com', password: 'nope-' + i });
    assert.equal(last.status, 429);
    assert.equal(last.data.code, 'LOCKED');
    // even the right password is refused while locked
    assert.equal((await s.post('/api/admin/login', { email: 'owner@test.com', password: 'OwnerPass123' })).status, 429);
  });
});
