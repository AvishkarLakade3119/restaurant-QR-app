'use strict';

const { db } = require('./db');
const config = require('./config');
const { HttpError, nowIso, sha256, randomToken, verifyPassword } = require('./util');

const SESSION_HOURS = 12;
const COOKIE = 'sid';

const ALL_PERMS = [
  'orders.view',
  'orders.update',
  'orders.confirm',
  'orders.create',
  'orders.cancel',
  'orders.cancel_served',
  'tables.view',
  'tables.manage',
  'sessions.manage',
  'sessions.void',
  'bills.view',
  'bills.issue',
  'bills.discount',
  'bills.void',
  'payments.record',
  'payments.refund',
  'menu.manage',
  'menu.availability',
  'reservations.manage',
  'coupons.manage',
  'reports.view',
  'settings.manage',
  'audit.view',
  'users.manage',
  'requests.manage',
];

const ROLE_PERMS = {
  OWNER: ALL_PERMS,
  ADMIN: ALL_PERMS.filter((p) => p !== 'users.manage'),
  CASHIER: [
    'orders.view',
    'orders.update',
    'orders.confirm',
    'orders.create',
    'orders.cancel',
    'tables.view',
    'sessions.manage',
    'bills.view',
    'bills.issue',
    'bills.discount',
    'payments.record',
    'reservations.manage',
    'menu.availability',
    'requests.manage',
  ],
  WAITER: [
    'orders.view',
    'orders.update',
    'orders.confirm',
    'orders.create',
    'orders.cancel',
    'tables.view',
    'sessions.manage',
    'reservations.manage',
    'menu.availability',
    'requests.manage',
  ],
  KITCHEN: ['orders.view', 'orders.update', 'menu.availability'],
};

const ROLES = Object.keys(ROLE_PERMS);

const can = (role, perm) => Boolean(ROLE_PERMS[role] && ROLE_PERMS[role].includes(perm));

function cookieOptions(maxAgeMs) {
  return { httpOnly: true, sameSite: 'lax', secure: config.COOKIE_SECURE, path: '/', maxAge: maxAgeMs };
}

function login(email, password, res) {
  const user = db.prepare('SELECT * FROM users WHERE email = ?').get(String(email || '').trim());
  // Always run a password check so timing does not reveal whether the email exists.
  const ok = verifyPassword(String(password || ''), user ? user.password_hash : 'scrypt$00$00');
  if (!user || !ok || !user.active) throw new HttpError(401, 'Incorrect email or password', 'BAD_LOGIN');

  const token = randomToken(32);
  const expires = new Date(Date.now() + SESSION_HOURS * 3600 * 1000).toISOString();
  db.prepare('INSERT INTO staff_sessions (token_hash, user_id, created_at, expires_at) VALUES (?,?,?,?)').run(
    sha256(token),
    user.id,
    nowIso(),
    expires
  );
  db.prepare('UPDATE users SET last_login_at = ? WHERE id = ?').run(nowIso(), user.id);
  res.cookie(COOKIE, token, cookieOptions(SESSION_HOURS * 3600 * 1000));
  return publicUser(user);
}

function logout(req, res) {
  const token = req.cookies && req.cookies[COOKIE];
  if (token) db.prepare('DELETE FROM staff_sessions WHERE token_hash = ?').run(sha256(token));
  res.clearCookie(COOKIE, { path: '/' });
}

function publicUser(u) {
  return { id: u.id, name: u.name, email: u.email, role: u.role, permissions: ROLE_PERMS[u.role] || [] };
}

function loadUser(req) {
  const token = req.cookies && req.cookies[COOKIE];
  if (!token) return null;
  const hash = sha256(token);
  const row = db
    .prepare(
      `SELECT u.*, s.expires_at AS session_expires FROM staff_sessions s
       JOIN users u ON u.id = s.user_id WHERE s.token_hash = ?`
    )
    .get(hash);
  if (!row || !row.active) return null;
  const expiresMs = Date.parse(row.session_expires);
  if (!(expiresMs > Date.now())) {
    db.prepare('DELETE FROM staff_sessions WHERE token_hash = ?').run(hash);
    return null;
  }
  // slide the expiry once less than half of the lifetime is left
  if (expiresMs - Date.now() < (SESSION_HOURS * 3600 * 1000) / 2) {
    const next = new Date(Date.now() + SESSION_HOURS * 3600 * 1000).toISOString();
    db.prepare('UPDATE staff_sessions SET expires_at = ? WHERE token_hash = ?').run(next, hash);
  }
  return row;
}

/** Express middleware: require a logged-in staff user (and optionally a permission). */
function requireStaff(perm) {
  return (req, res, next) => {
    const user = loadUser(req);
    if (!user) return next(new HttpError(401, 'Please sign in', 'UNAUTHENTICATED'));
    if (perm && !can(user.role, perm)) return next(new HttpError(403, 'You do not have permission to do that', 'FORBIDDEN'));
    req.user = user;
    next();
  };
}

function purgeExpiredSessions() {
  db.prepare('DELETE FROM staff_sessions WHERE expires_at < ?').run(nowIso());
}

function revokeUserSessions(userId) {
  db.prepare('DELETE FROM staff_sessions WHERE user_id = ?').run(userId);
}

module.exports = { ROLES, ROLE_PERMS, can, login, logout, publicUser, loadUser, requireStaff, purgeExpiredSessions, revokeUserSessions };
