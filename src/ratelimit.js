'use strict';

const rateLimit = require('express-rate-limit');
const config = require('./config');

const DEVICE_COOKIE = 'gd';

/**
 * Build a limiter; a no-op when RATE_LIMIT=false (used by automated tests).
 *
 * Every guest in a restaurant shares one public Wi-Fi IP address, so a plain per-IP
 * limit would block real diners at a busy hour. Guest routes therefore use TWO limiters:
 *   - by: 'device' : counted per guest phone (cookie); skipped until the phone has a cookie
 *   - by: 'ip'     : a much higher per-network backstop against floods
 */
function limiter({ windowMs, limit, message, by = 'ip' }) {
  if (!config.RATE_LIMIT) return (req, res, next) => next();
  const opts = {
    windowMs,
    limit,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: message || 'Too many requests. Please slow down and try again shortly.', code: 'RATE_LIMITED' },
    validate: false,
  };
  if (by === 'device') {
    opts.skip = (req) => !(req.cookies && req.cookies[DEVICE_COOKIE]);
    opts.keyGenerator = (req) => 'd:' + req.cookies[DEVICE_COOKIE];
  } else {
    opts.keyGenerator = (req) => 'ip:' + (req.ip || 'unknown');
  }
  return rateLimit(opts);
}

/** Both limiters in one middleware array: per device (strict) and per IP (10x more generous). */
function guestLimit({ windowMs, limit, message }) {
  return [limiter({ windowMs, limit, message, by: 'device' }), limiter({ windowMs, limit: limit * 10, message, by: 'ip' })];
}

module.exports = { limiter, guestLimit };
