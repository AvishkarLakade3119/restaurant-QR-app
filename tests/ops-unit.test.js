'use strict';

// Dependency-free unit tests for the operations modules (logger, metrics, production config check).
process.env.NODE_ENV = 'test';

const test = require('node:test');
const assert = require('node:assert/strict');
const { describe, it, afterEach } = test;

function capture(fn) {
  const lines = [];
  const orig = process.stdout.write;
  process.stdout.write = (chunk) => {
    lines.push(String(chunk));
    return true;
  };
  try {
    fn();
  } finally {
    process.stdout.write = orig;
  }
  return lines;
}

describe('logger', () => {
  afterEach(() => {
    delete process.env.LOG_FORMAT;
    delete process.env.LOG_LEVEL;
  });

  it('writes one JSON object per line with level, time, message and fields', () => {
    process.env.LOG_FORMAT = 'json';
    process.env.LOG_LEVEL = 'info';
    const logger = require('../src/logger');
    const [out] = capture(() => logger.info('hello', { a: 1 }));
    const o = JSON.parse(out);
    assert.equal(o.level, 'info');
    assert.equal(o.msg, 'hello');
    assert.equal(o.a, 1);
    assert.ok(!Number.isNaN(Date.parse(o.time)));
  });

  it('redacts secret-looking keys, also when nested', () => {
    process.env.LOG_FORMAT = 'json';
    const logger = require('../src/logger');
    const [out] = capture(() => logger.warn('x', { password: 'p', nested: { apiKey: 'k', Authorization: 'a', ok: 'fine' }, cookie: 'c' }));
    const o = JSON.parse(out);
    assert.equal(o.password, '[redacted]');
    assert.equal(o.nested.apiKey, '[redacted]');
    assert.equal(o.nested.Authorization, '[redacted]');
    assert.equal(o.nested.ok, 'fine');
    assert.equal(o.cookie, '[redacted]');
  });

  it('serialises errors and keeps child bindings', () => {
    process.env.LOG_FORMAT = 'json';
    const logger = require('../src/logger');
    const [out] = capture(() => logger.child({ reqId: 'r1' }).error('boom', { err: new Error('bad') }));
    const o = JSON.parse(out);
    assert.equal(o.reqId, 'r1');
    assert.equal(o.err.message, 'bad');
    assert.match(o.err.stack, /Error: bad/);
  });

  it('respects LOG_LEVEL', () => {
    process.env.LOG_FORMAT = 'json';
    process.env.LOG_LEVEL = 'error';
    const logger = require('../src/logger');
    assert.equal(capture(() => logger.info('quiet')).length, 0);
    assert.equal(capture(() => logger.error('loud')).length, 1);
  });
});

describe('metrics registry', () => {
  const { Registry } = require('../src/metrics');

  it('renders counters and gauges in Prometheus text format', () => {
    const r = new Registry();
    const c = r.counter('jobs_total', 'Jobs', ['kind']);
    c.inc({ kind: 'a' });
    c.inc({ kind: 'a' }, 2);
    const g = r.gauge('queue_depth', 'Depth');
    g.set({}, 7);
    const text = r.render();
    assert.match(text, /# TYPE jobs_total counter/);
    assert.match(text, /jobs_total\{kind="a"\} 3/);
    assert.match(text, /# TYPE queue_depth gauge/);
    assert.match(text, /^queue_depth 7$/m);
  });

  it('renders cumulative histogram buckets with +Inf, sum and count', () => {
    const r = new Registry();
    const h = r.histogram('lat_seconds', 'Latency', ['route'], [0.1, 1]);
    h.observe({ route: '/x' }, 0.05);
    h.observe({ route: '/x' }, 0.5);
    h.observe({ route: '/x' }, 5);
    const text = r.render();
    assert.match(text, /lat_seconds_bucket\{route="\/x",le="0.1"\} 1/);
    assert.match(text, /lat_seconds_bucket\{route="\/x",le="1"\} 2/);
    assert.match(text, /lat_seconds_bucket\{route="\/x",le="\+Inf"\} 3/);
    assert.match(text, /lat_seconds_count\{route="\/x"\} 3/);
    assert.match(text, /lat_seconds_sum\{route="\/x"\} 5\.55/);
  });

  it('escapes label values and survives a failing collector', () => {
    const r = new Registry();
    r.counter('e_total', 'E', ['v']).inc({ v: 'a"b\\c\nd' });
    r.onCollect(() => {
      throw new Error('collector broke');
    });
    assert.match(r.render(), /e_total\{v="a\\"b\\\\c\\nd"\} 1/);
  });

  it('default registry exposes process metrics', () => {
    const { registry } = require('../src/metrics');
    const text = registry.render();
    assert.match(text, /process_resident_memory_bytes \d+/);
    assert.match(text, /nodejs_eventloop_delay_p99_seconds/);
  });
});

describe('production config check', () => {
  const { check, parseEnvFile } = require('../scripts/check-prod-env');
  const good = {
    NODE_ENV: 'production',
    APP_URL: 'https://order.mycafe.in',
    SEED_DEMO_DATA: 'false',
    ALLOW_DEMO_PAYMENTS: 'false',
    TRUST_PROXY: '1',
    APP_SECRET: 'a'.repeat(40),
    ADMIN_PASSWORD: 'A-really-long-password-123',
    RAZORPAY_KEY_ID: 'rzp_live_abc',
    RAZORPAY_KEY_SECRET: 's',
    RAZORPAY_WEBHOOK_SECRET: 'w',
    METRICS_TOKEN: 'm'.repeat(32),
  };

  it('accepts a correct production configuration', () => {
    const r = check(good);
    assert.deepEqual(r.errors, []);
    assert.deepEqual(r.warnings, []);
  });

  it('blocks the dangerous defaults', () => {
    const r = check({ NODE_ENV: 'production' });
    const all = r.errors.join('\n');
    assert.match(all, /APP_URL/);
    assert.match(all, /SEED_DEMO_DATA/);
    assert.match(all, /TRUST_PROXY/);
    assert.match(all, /APP_SECRET/);
  });

  it('flags demo payments, placeholders, short secrets and half-configured Razorpay', () => {
    const r = check({
      ...good,
      APP_URL: 'https://order.yourrestaurant.com',
      ALLOW_DEMO_PAYMENTS: 'true',
      ADMIN_PASSWORD: 'ChangeThisToALongPassword',
      RAZORPAY_WEBHOOK_SECRET: '',
      METRICS_TOKEN: 'short',
    });
    const all = r.errors.join('\n');
    assert.match(all, /placeholder/);
    assert.match(all, /ALLOW_DEMO_PAYMENTS/);
    assert.match(all, /example value/);
    assert.match(all, /WEBHOOK_SECRET/);
    assert.match(all, /METRICS_TOKEN/);
  });

  it('warns (does not fail) on Razorpay test keys', () => {
    const r = check({ ...good, RAZORPAY_KEY_ID: 'rzp_test_abc' });
    assert.deepEqual(r.errors, []);
    assert.equal(r.warnings.length, 1);
  });

  it('parses .env files', () => {
    const env = parseEnvFile('# c\nA=1\nB="two words"\n\nC=\'x\'\nBAD\n');
    assert.deepEqual(env, { A: '1', B: 'two words', C: 'x' });
  });
});
