'use strict';

const express = require('express');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const path = require('path');
const config = require('./config');
const { HttpError } = require('./util');
const logger = require('./logger');
const observability = require('./observability');
const db = require('./db');
const auth = require('./auth');
const hub = require('./hub');
const sessions = require('./services/sessions');
const orders = require('./services/orders');
const payments = require('./services/payments');

function createApp() {
  const app = express();
  app.disable('x-powered-by');
  if (config.TRUST_PROXY) app.set('trust proxy', config.TRUST_PROXY);

  // request id, access log and HTTP metrics for everything below
  app.use(observability);

  app.use(
    helmet({
      contentSecurityPolicy: {
        useDefaults: false,
        directives: {
          defaultSrc: ["'self'"],
          scriptSrc: ["'self'", 'https://checkout.razorpay.com'],
          styleSrc: ["'self'", "'unsafe-inline'"],
          imgSrc: ["'self'", 'data:', 'blob:', 'https:'],
          connectSrc: ["'self'", 'https://api.razorpay.com', 'https://lumberjack.razorpay.com', 'https://checkout.razorpay.com'],
          frameSrc: ["'self'", 'https://api.razorpay.com', 'https://checkout.razorpay.com'],
          objectSrc: ["'none'"],
          baseUri: ["'self'"],
          formAction: ["'self'"],
          frameAncestors: ["'self'"],
        },
      },
      crossOriginEmbedderPolicy: false,
      hsts: config.COOKIE_SECURE ? { maxAge: 15552000 } : false,
    })
  );

  app.use(cookieParser());

  // /livez /readyz /version /metrics
  app.use(require('./routes/ops'));

  // Public routes first: they carry their own body parsers (the webhook needs the raw body).
  app.use(require('./routes/public'));

  app.use('/api', (req, res, next) => {
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use('/api', express.json({ limit: '200kb' }));

  // Admin upload route needs its own raw parser, so mount manage before nothing else touches the body.
  app.use('/api/admin', require('./routes/admin'));
  app.use('/api/admin', require('./routes/manage'));
  app.use('/api', require('./routes/guest'));

  app.use('/api', (req, res) => res.status(404).json({ error: 'Not found' }));

  // Static files
  const pub = path.join(config.ROOT, 'public');
  app.use('/uploads', express.static(config.UPLOAD_DIR, { maxAge: '7d', index: false, fallthrough: false, dotfiles: 'deny' }));
  app.use(express.static(pub, { maxAge: 0, index: false, extensions: false }));

  const sendPage = (file) => (req, res) => res.set('Cache-Control', 'no-cache').sendFile(path.join(pub, file));
  app.get('/', sendPage('guest/index.html'));
  app.get('/order', sendPage('guest/index.html'));
  app.get(['/admin', '/admin/'], sendPage('admin/index.html'));

  app.use((req, res) => {
    if (req.accepts(['html', 'json']) === 'json') return res.status(404).json({ error: 'Not found' });
    res
      .status(404)
      .type('html')
      .send(
        '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Not found</title><body style="font-family:system-ui;text-align:center;padding:48px"><h1>Page not found</h1><p><a href="/order">Go to the ordering page</a></p>'
      );
  });

  // eslint-disable-next-line no-unused-vars
  app.use((err, req, res, next) => {
    if (err instanceof HttpError) {
      return res.status(err.status).json({ error: err.message, code: err.code || undefined, ...(err.extra ? { extra: err.extra } : {}) });
    }
    if (err && err.type === 'entity.too.large') return res.status(413).json({ error: 'That request is too large' });
    if (err && (err.type === 'entity.parse.failed' || err instanceof SyntaxError))
      return res.status(400).json({ error: 'Invalid request body' });
    if (err && err.type === 'encoding.unsupported') return res.status(415).json({ error: 'Unsupported content type' });
    if (err && /UNIQUE constraint failed/.test(String(err.message))) {
      return res
        .status(409)
        .json({ error: 'That conflicts with something that already exists. Please refresh and try again.', code: 'CONFLICT' });
    }
    (req.log || logger).error('unhandled error', {
      method: req.method,
      route: (req.baseUrl || '') + (req.route ? req.route.path : ''),
      err,
    });
    if (res.headersSent) return;
    res.status(500).json({ error: 'Something went wrong on our side. Please try again.' });
  });

  return app;
}

// ------------------------------------------------------------ background jobs
function startJobs() {
  const timers = [];
  const every = (ms, fn) => {
    const t = setInterval(() => {
      try {
        fn();
      } catch (e) {
        logger.error('background job failed', { err: e });
      }
    }, ms);
    t.unref();
    timers.push(t);
  };
  every(30 * 1000, () => {
    const expired = orders.expireUnconfirmed();
    if (expired.length) {
      hub.emitStaff('orders', 'tables');
      expired.forEach((id) => hub.emitSession(id));
    }
  });
  every(5 * 60 * 1000, () => {
    const gone = sessions.abandonStale();
    if (gone.length) hub.emitStaff('tables');
  });
  every(60 * 60 * 1000, () => {
    auth.purgeExpiredSessions();
    payments.expirePending();
    // forget guest devices that have not been seen for a year
    db.db
      .prepare('DELETE FROM devices WHERE last_seen_at < ? AND id NOT IN (SELECT device_id FROM orders WHERE device_id IS NOT NULL)')
      .run(new Date(Date.now() - 365 * 86400000).toISOString());
  });
  return () => timers.forEach(clearInterval);
}

module.exports = { createApp, startJobs };
