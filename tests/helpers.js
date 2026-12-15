'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');

/** Must be called before anything from ../src is required. */
function setupEnv(extra = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rqa-test-'));
  Object.assign(process.env, {
    NODE_ENV: 'test',
    DATA_DIR: dir,
    DB_PATH: path.join(dir, 'test.db'),
    RATE_LIMIT: 'false',
    SEED_DEMO_DATA: 'true',
    ADMIN_EMAIL: 'owner@test.com',
    ADMIN_PASSWORD: 'OwnerPass123',
    ADMIN_NAME: 'Test Owner',
    APP_URL: 'http://localhost:3999',
    APP_SECRET: 'test-secret-test-secret-test-secret',
    // Integrations are OFF unless a test turns them on, even if the shell or a .env defines real values.
    RAZORPAY_KEY_ID: '',
    RAZORPAY_KEY_SECRET: '',
    RAZORPAY_WEBHOOK_SECRET: '',
    RAZORPAY_API_BASE: '',
    METRICS_TOKEN: '',
    STRICT_PROD_CHECK: 'false',
    ...extra,
  });
  return dir;
}

class Client {
  constructor(base) {
    this.base = base;
    this.jar = new Map();
  }

  async req(method, url, body, headers = {}) {
    const h = { ...headers };
    if (this.jar.size) h.cookie = [...this.jar].map(([k, v]) => `${k}=${v}`).join('; ');
    let payload;
    if (body !== undefined && !Buffer.isBuffer(body)) {
      h['content-type'] = h['content-type'] || 'application/json';
      payload = JSON.stringify(body);
    } else payload = body;
    const res = await fetch(this.base + url, { method, headers: h, body: payload, redirect: 'manual' });
    for (const sc of res.headers.getSetCookie()) {
      const [pair] = sc.split(';');
      const i = pair.indexOf('=');
      const name = pair.slice(0, i);
      const val = pair.slice(i + 1);
      if (/max-age=0/i.test(sc) || val === '') this.jar.delete(name);
      else this.jar.set(name, val);
    }
    const ct = res.headers.get('content-type') || '';
    const data = ct.includes('json') ? await res.json() : await res.text();
    return { status: res.status, data, headers: res.headers };
  }

  get(url) {
    return this.req('GET', url);
  }
  post(url, body) {
    return this.req('POST', url, body === undefined ? {} : body);
  }
  put(url, body) {
    return this.req('PUT', url, body);
  }
  patch(url, body) {
    return this.req('PATCH', url, body);
  }
  del(url) {
    return this.req('DELETE', url);
  }
}

async function startApp() {
  const { createApp } = require('../src/app');
  const database = require('../src/db');
  database.seedOwner();
  if (process.env.SEED_DEMO_DATA === 'true') database.seedDemo();
  const app = createApp();
  const server = await new Promise((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  return {
    base,
    server,
    database,
    client: () => new Client(base),
    async close() {
      require('../src/hub').closeAll();
      await new Promise((r) => server.close(r));
      try {
        database.db.close();
      } catch (_) {
        /* ignore */
      }
    },
  };
}

/** A tiny fake Razorpay API so payment code can be tested without network or real keys. */
function startMockRazorpay() {
  const state = { orders: new Map(), payments: new Map(), refunds: [], seq: 0 };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      const send = (code, obj) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(obj));
      };
      if (!req.headers.authorization || !req.headers.authorization.startsWith('Basic '))
        return send(401, { error: { description: 'no auth' } });
      if (req.method === 'POST' && req.url === '/v1/orders') {
        const id = `order_mock${++state.seq}`;
        state.orders.set(id, { id, amount: body.amount, notes: body.notes });
        return send(200, { id, amount: body.amount, currency: body.currency, status: 'created' });
      }
      let m;
      if (req.method === 'GET' && (m = req.url.match(/^\/v1\/payments\/([^/]+)$/))) {
        const p = state.payments.get(decodeURIComponent(m[1]));
        return p ? send(200, p) : send(404, { error: { description: 'not found' } });
      }
      if (req.method === 'POST' && (m = req.url.match(/^\/v1\/payments\/([^/]+)\/refund$/))) {
        const id = `rfnd_mock${++state.seq}`;
        state.refunds.push({ id, payment: decodeURIComponent(m[1]), amount: body.amount });
        return send(200, { id, status: 'processed', amount: body.amount });
      }
      send(404, { error: { description: 'unknown route' } });
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () =>
      resolve({
        state,
        url: `http://127.0.0.1:${server.address().port}/v1`,
        close: () => new Promise((r) => server.close(r)),
      })
    );
  });
}

module.exports = { setupEnv, startApp, startMockRazorpay, Client };
