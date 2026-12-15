'use strict';

const crypto = require('crypto');
const logger = require('./logger');
const { httpRequests, httpDuration, httpInFlight } = require('./metrics');

// Probe and scrape endpoints are called every few seconds: keep them out of logs and SLI metrics.
const QUIET = new Set(['/livez', '/readyz', '/healthz', '/metrics']);
const ID_OK = /^[A-Za-z0-9._-]{8,64}$/;

function routeLabel(req) {
  // Route PATTERN (e.g. /api/admin/orders/:id), never the raw URL: bounded metric cardinality,
  // and no signed receipt tokens or ids end up in logs.
  if (req.route && req.route.path !== undefined) return (req.baseUrl || '') + String(req.route.path);
  return 'unmatched';
}

/** Adds req.id / req.log, an X-Request-Id header, HTTP metrics and one access-log line per request. */
function observability(req, res, next) {
  const incoming = req.get('x-request-id');
  req.id = incoming && ID_OK.test(incoming) ? incoming : crypto.randomUUID();
  req.log = logger.child({ reqId: req.id });
  res.set('X-Request-Id', req.id);

  const path = (req.originalUrl || req.url || '').split('?')[0];
  const quiet = QUIET.has(path);
  const start = process.hrtime.bigint();
  httpInFlight.inc();

  // Capture the route pattern when headers go out (req.baseUrl is still accurate at that moment).
  const writeHead = res.writeHead;
  res.writeHead = function patchedWriteHead(...args) {
    if (res.locals && res.locals._route === undefined) res.locals._route = routeLabel(req);
    return writeHead.apply(this, args);
  };

  res.on('close', () => {
    httpInFlight.dec();
    if (quiet) return;
    const seconds = Number(process.hrtime.bigint() - start) / 1e9;
    const route = (res.locals && res.locals._route) || routeLabel(req);
    const status = res.writableFinished || res.headersSent ? res.statusCode : 499; // 499 = client left before any reply
    const isStream = String(res.getHeader('content-type') || '').startsWith('text/event-stream');

    httpRequests.inc({ method: req.method, route, status: String(status) });
    if (!isStream) httpDuration.observe({ method: req.method, route }, seconds);

    const level = status >= 500 ? 'error' : route === 'unmatched' ? 'debug' : 'info';
    req.log[level]('request', { method: req.method, route, status, ms: Math.round(seconds * 1000), stream: isStream || undefined });
  });
  next();
}

module.exports = observability;
