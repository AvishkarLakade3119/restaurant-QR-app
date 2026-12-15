#!/usr/bin/env node
'use strict';

/**
 * Production configuration gate.
 *   node scripts/check-prod-env.js                 checks the current environment
 *   node scripts/check-prod-env.js --env-file .env checks a .env file (CI / deploy pipeline)
 *   node scripts/check-prod-env.js --strict        warnings also fail the run
 * Exit code 1 when a blocking problem is found. The server runs the same check at start-up in
 * production and logs the findings; set STRICT_PROD_CHECK=true to make it refuse to start instead.
 */
const fs = require('fs');

const truthy = (v, dflt) => (v === undefined || v === '' ? dflt : ['1', 'true', 'yes', 'on'].includes(String(v).toLowerCase()));

function parseEnvFile(text) {
  const out = {};
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const i = line.indexOf('=');
    if (i < 1) continue;
    let val = line.slice(i + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) val = val.slice(1, -1);
    out[line.slice(0, i).trim()] = val;
  }
  return out;
}

function check(env) {
  const errors = [];
  const warnings = [];
  const e = (m) => errors.push(m);
  const w = (m) => warnings.push(m);

  if (env.NODE_ENV !== 'production') e('NODE_ENV must be "production".');

  const url = String(env.APP_URL || '');
  if (!url.startsWith('https://')) e('APP_URL must be the public https:// address (the table QR code points to it).');
  else if (/localhost|127\.0\.0\.1|yourrestaurant\.com|example\.(com|org)/i.test(url))
    e('APP_URL still contains a placeholder or localhost value.');

  if (truthy(env.SEED_DEMO_DATA, true)) e('SEED_DEMO_DATA must be false in production (it defaults to true when unset).');
  if (truthy(env.ALLOW_DEMO_PAYMENTS, false)) e('ALLOW_DEMO_PAYMENTS must not be true in production.');
  if (!truthy(env.RATE_LIMIT, true)) e('RATE_LIMIT must not be disabled in production.');
  if (!truthy(env.COOKIE_SECURE, true)) e('COOKIE_SECURE must not be false in production.');

  const tp = String(env.TRUST_PROXY || '');
  if (!tp || tp === '0' || tp.toLowerCase() === 'false')
    e('TRUST_PROXY must be set (usually 1) behind Caddy / a load balancer, or all guests share one IP.');

  if (!env.APP_SECRET || String(env.APP_SECRET).length < 32)
    e('APP_SECRET must be set to a random string of at least 32 characters (keeps receipt links valid if the data volume is lost).');

  if (env.ADMIN_PASSWORD) {
    if (String(env.ADMIN_PASSWORD).length < 12) e('ADMIN_PASSWORD must be at least 12 characters.');
    if (/ChangeThisToALongPassword/i.test(env.ADMIN_PASSWORD)) e('ADMIN_PASSWORD is still the example value.');
  } else {
    w('ADMIN_PASSWORD is not set. That is fine after the first start, but the very first start needs it.');
  }

  const id = String(env.RAZORPAY_KEY_ID || '').trim();
  if (id) {
    if (!String(env.RAZORPAY_KEY_SECRET || '').trim()) e('RAZORPAY_KEY_ID is set but RAZORPAY_KEY_SECRET is missing.');
    if (!String(env.RAZORPAY_WEBHOOK_SECRET || '').trim())
      e('RAZORPAY_WEBHOOK_SECRET is required when Razorpay is enabled (payments confirm through the webhook).');
    if (id.startsWith('rzp_test_')) w('Razorpay TEST keys are configured. Real money is not collected.');
  } else {
    w('Razorpay is not configured: online payments are off (staff can still record cash/UPI/card).');
  }

  if (!env.METRICS_TOKEN) w('METRICS_TOKEN is not set: /metrics is disabled in production, so Prometheus cannot scrape it.');
  else if (String(env.METRICS_TOKEN).length < 24) e('METRICS_TOKEN must be at least 24 characters.');

  return { errors, warnings };
}

function main() {
  const args = process.argv.slice(2);
  const fi = args.indexOf('--env-file');
  let env = process.env;
  if (fi !== -1) {
    const file = args[fi + 1];
    if (!file || !fs.existsSync(file)) {
      console.error('Env file not found: ' + file);
      process.exit(2);
    }
    env = parseEnvFile(fs.readFileSync(file, 'utf8'));
  }
  const { errors, warnings } = check(env);
  errors.forEach((m) => console.error('ERROR  ' + m));
  warnings.forEach((m) => console.warn('WARN   ' + m));
  if (!errors.length && !warnings.length) console.log('Production configuration looks good.');
  if (errors.length) console.error(`\n${errors.length} blocking problem(s).`);
  process.exit(errors.length || (args.includes('--strict') && warnings.length) ? 1 : 0);
}

if (require.main === module) main();

module.exports = { check, parseEnvFile };
