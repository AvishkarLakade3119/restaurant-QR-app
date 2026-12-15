'use strict';

/**
 * Tiny structured logger (no dependencies).
 *  - production (or LOG_FORMAT=json): one JSON object per line on stdout, ready for Loki / CloudWatch / ELK
 *  - development: readable single-line text
 *  - LOG_LEVEL: debug | info | warn | error | silent   (default: info; "warn" under NODE_ENV=test)
 * Values under keys that look secret (password, token, cookie, signature ...) are replaced by "[redacted]".
 * Independent of ./config on purpose, so config.js can use it too.
 */
const LEVELS = { debug: 10, info: 20, warn: 30, error: 40, silent: 100 };
const SECRET_KEY = /pass(word)?|secret|token|authorization|cookie|signature|api[-_]?key|^key$/i;

function threshold() {
  const env = process.env;
  const wanted = String(env.LOG_LEVEL || '').toLowerCase();
  if (LEVELS[wanted] !== undefined) return LEVELS[wanted];
  return env.NODE_ENV === 'test' ? LEVELS.warn : LEVELS.info;
}

function useJson() {
  const f = String(process.env.LOG_FORMAT || '').toLowerCase();
  if (f === 'json') return true;
  if (f === 'text') return false;
  return process.env.NODE_ENV === 'production';
}

function clean(value, depth = 0) {
  if (value instanceof Error) {
    return { name: value.name, message: value.message, stack: value.stack, ...(value.code ? { code: value.code } : {}) };
  }
  if (value === null || typeof value !== 'object') return typeof value === 'bigint' ? String(value) : value;
  if (depth >= 4) return '[truncated]';
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => clean(v, depth + 1));
  const out = {};
  for (const [k, v] of Object.entries(value)) out[k] = SECRET_KEY.test(k) ? '[redacted]' : clean(v, depth + 1);
  return out;
}

function write(level, bindings, msg, fields) {
  if (LEVELS[level] < threshold()) return;
  const extra = fields === undefined ? {} : fields instanceof Error ? { err: fields } : fields;
  const data = clean({ ...bindings, ...extra });
  if (useJson()) {
    process.stdout.write(JSON.stringify({ level, time: new Date().toISOString(), msg, ...data }) + '\n');
    return;
  }
  const rest = Object.keys(data).length ? ' ' + JSON.stringify(data) : '';
  process.stdout.write(`${new Date().toISOString()} ${level.toUpperCase().padEnd(5)} ${msg}${rest}\n`);
}

function make(bindings) {
  return {
    debug: (msg, fields) => write('debug', bindings, msg, fields),
    info: (msg, fields) => write('info', bindings, msg, fields),
    warn: (msg, fields) => write('warn', bindings, msg, fields),
    error: (msg, fields) => write('error', bindings, msg, fields),
    child: (more) => make({ ...bindings, ...more }),
  };
}

module.exports = make({});
module.exports.clean = clean;
