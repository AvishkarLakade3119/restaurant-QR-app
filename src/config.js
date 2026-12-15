'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const logger = require('./logger');

const ROOT = path.join(__dirname, '..');

// Load .env if present (Node >= 20.12). Real environment variables win.
// Never under NODE_ENV=test: tests must be hermetic (a developer's .env holding real Razorpay keys
// would otherwise switch every test into live-gateway mode and call the real Razorpay API).
const envFile = path.join(ROOT, '.env');
if (process.env.NODE_ENV !== 'test' && fs.existsSync(envFile) && typeof process.loadEnvFile === 'function') {
  try {
    const before = { ...process.env };
    process.loadEnvFile(envFile);
    for (const k of Object.keys(before)) process.env[k] = before[k];
  } catch (e) {
    logger.warn('Could not read .env file', { reason: e.message });
  }
}

const env = process.env;
const bool = (v, d) => (v === undefined || v === '' ? d : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));
const int = (v, d) => {
  const n = parseInt(v, 10);
  return Number.isFinite(n) ? n : d;
};

const NODE_ENV = env.NODE_ENV || 'development';
const isProd = NODE_ENV === 'production';
const PORT = int(env.PORT, 3000);
const DATA_DIR = path.resolve(env.DATA_DIR || path.join(ROOT, 'data'));
fs.mkdirSync(DATA_DIR, { recursive: true });
const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

// Secret used to sign receipt links. Persisted so links survive restarts.
function loadSecret() {
  if (env.APP_SECRET && env.APP_SECRET.length >= 16) return env.APP_SECRET;
  const f = path.join(DATA_DIR, 'secret.key');
  try {
    const s = fs.readFileSync(f, 'utf8').trim();
    if (s.length >= 32) return s;
  } catch (_) {
    /* create below */
  }
  const s = crypto.randomBytes(32).toString('hex');
  fs.writeFileSync(f, s, { mode: 0o600 });
  return s;
}

const APP_URL = (env.APP_URL || `http://localhost:${PORT}`).replace(/\/+$/, '');

const razorpayKeyId = (env.RAZORPAY_KEY_ID || '').trim();
const razorpayKeySecret = (env.RAZORPAY_KEY_SECRET || '').trim();
const razorpayEnabled = Boolean(razorpayKeyId && razorpayKeySecret);

const config = {
  ROOT,
  NODE_ENV,
  isProd,
  isTest: NODE_ENV === 'test',
  PORT,
  HOST: env.HOST || '0.0.0.0',
  DATA_DIR,
  UPLOAD_DIR,
  DB_PATH: path.resolve(env.DB_PATH || path.join(DATA_DIR, 'restaurant.db')),
  APP_URL,
  APP_SECRET: loadSecret(),
  TRUST_PROXY:
    env.TRUST_PROXY === undefined || env.TRUST_PROXY === ''
      ? false
      : /^\d+$/.test(env.TRUST_PROXY)
        ? int(env.TRUST_PROXY, 1)
        : bool(env.TRUST_PROXY, false),
  COOKIE_SECURE: bool(env.COOKIE_SECURE, APP_URL.startsWith('https://')),
  ADMIN_NAME: env.ADMIN_NAME || 'Owner',
  ADMIN_EMAIL: (env.ADMIN_EMAIL || '').trim().toLowerCase(),
  ADMIN_PASSWORD: env.ADMIN_PASSWORD || '',
  SEED_DEMO_DATA: bool(env.SEED_DEMO_DATA, true),
  TIMEZONE: env.TIMEZONE || 'Asia/Kolkata',
  RATE_LIMIT: bool(env.RATE_LIMIT, true),
  // Prometheus scrape token. Unset in production = /metrics switched off.
  METRICS_TOKEN: (env.METRICS_TOKEN || '').trim(),
  // Time to keep serving while /readyz already says 503, so load balancers can drain this instance first.
  SHUTDOWN_DRAIN_MS: int(env.SHUTDOWN_DRAIN_MS, isProd ? 5000 : 0),
  // true = refuse to start when scripts/check-prod-env.js finds blocking problems.
  STRICT_PROD_CHECK: bool(env.STRICT_PROD_CHECK, false),
  razorpay: {
    enabled: razorpayEnabled,
    keyId: razorpayKeyId,
    keySecret: razorpayKeySecret,
    webhookSecret: (env.RAZORPAY_WEBHOOK_SECRET || '').trim(),
    apiBase: (env.RAZORPAY_API_BASE || 'https://api.razorpay.com/v1').replace(/\/+$/, ''),
  },
  // Demo payments simulate a gateway so the full flow can be tried without keys.
  // They are OFF in production unless explicitly enabled.
  ALLOW_DEMO_PAYMENTS: bool(env.ALLOW_DEMO_PAYMENTS, !isProd),
};

module.exports = config;
