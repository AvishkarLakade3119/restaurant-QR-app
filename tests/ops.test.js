'use strict';

const { setupEnv, startApp } = require('./helpers');
const TOKEN = 'metrics-token-metrics-token-1234';
setupEnv({ METRICS_TOKEN: TOKEN });

const test = require('node:test');
const assert = require('node:assert/strict');
const { describe, it, before, after } = test;
const lifecycle = require('../src/lifecycle');

let ctx;
let c;
before(async () => {
  ctx = await startApp();
  c = ctx.client();
});
after(async () => {
  lifecycle._reset();
  await ctx.close();
});

const settle = () => new Promise((r) => setTimeout(r, 60)); // metrics are recorded when the response closes
const scrape = () => c.req('GET', '/metrics', undefined, { authorization: 'Bearer ' + TOKEN });

describe('health endpoints', () => {
  it('/livez is always ok', async () => {
    const r = await c.get('/livez');
    assert.equal(r.status, 200);
    assert.deepEqual(r.data, { ok: true });
  });

  it('/readyz is ok, then 503 while draining', async () => {
    assert.equal((await c.get('/readyz')).status, 200);
    lifecycle.startDraining();
    const r = await c.get('/readyz');
    assert.equal(r.status, 503);
    assert.equal(r.data.reason, 'draining');
    lifecycle._reset();
    assert.equal((await c.get('/readyz')).status, 200);
  });

  it('/healthz keeps working', async () => {
    assert.equal((await c.get('/healthz')).status, 200);
  });

  it('/version reports build info', async () => {
    const r = await c.get('/version');
    assert.equal(r.status, 200);
    assert.equal(r.data.name, 'restaurant-qr-app');
  });
});

describe('request ids', () => {
  it('generates an id and echoes a valid incoming one', async () => {
    const a = await c.get('/livez');
    assert.match(a.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
    const b = await c.req('GET', '/livez', undefined, { 'x-request-id': 'trace-abc-12345' });
    assert.equal(b.headers.get('x-request-id'), 'trace-abc-12345');
  });

  it('replaces an unsafe incoming id', async () => {
    const r = await c.req('GET', '/livez', undefined, { 'x-request-id': 'bad id with spaces' });
    assert.match(r.headers.get('x-request-id'), /^[0-9a-f-]{36}$/);
  });
});

describe('/metrics', () => {
  it('requires the bearer token', async () => {
    assert.equal((await c.get('/metrics')).status, 401);
    assert.equal((await c.req('GET', '/metrics', undefined, { authorization: 'Bearer wrong-token' })).status, 401);
  });

  it('serves Prometheus text with HTTP, business and process metrics', async () => {
    await c.get('/qr.svg');
    await c.get('/no-such-page-xyz');
    await settle();
    const r = await scrape();
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-type'), /text\/plain/);
    assert.match(r.data, /http_requests_total\{method="GET",route="\/qr\.svg",status="200"\} \d+/);
    assert.match(r.data, /route="unmatched",status="404"/);
    assert.match(r.data, /http_request_duration_seconds_bucket\{method="GET",route="\/qr\.svg",le="\+Inf"\}/);
    assert.match(r.data, /rqa_orders_open\{status="NEEDS_CONFIRMATION"\} \d+/);
    assert.match(r.data, /rqa_sse_connections\{kind="staff"\} \d+/);
    assert.match(r.data, /process_resident_memory_bytes \d+/);
  });

  it('does not count probe or scrape traffic as user traffic', async () => {
    const r = await scrape();
    assert.doesNotMatch(r.data, /route="\/livez"/);
    assert.doesNotMatch(r.data, /route="\/metrics"/);
  });
});
