#!/usr/bin/env node
'use strict';

/**
 * Sets a new password for a staff account (for example if the owner forgot theirs).
 *   node scripts/reset-password.js owner@yourrestaurant.com "NewStrongPassword"
 * Docker:  docker compose exec app node scripts/reset-password.js owner@yourrestaurant.com "NewStrongPassword"
 */
const { db } = require('../src/db');
const { hashPassword } = require('../src/util');

const [email, password] = process.argv.slice(2);
if (!email || !password) {
  console.error('Usage: node scripts/reset-password.js <email> "<new password>"');
  process.exit(1);
}
if (password.length < 8) {
  console.error('The password must be at least 8 characters.');
  process.exit(1);
}
const user = db.prepare('SELECT id, name FROM users WHERE email = ?').get(email.trim());
if (!user) {
  console.error('No staff account with that email. Existing accounts:');
  for (const u of db.prepare('SELECT email, role FROM users ORDER BY id').all()) console.error('  ' + u.email + ' (' + u.role + ')');
  process.exit(1);
}
db.prepare('UPDATE users SET password_hash = ?, active = 1 WHERE id = ?').run(hashPassword(password), user.id);
db.prepare('DELETE FROM staff_sessions WHERE user_id = ?').run(user.id);
console.log('Password updated for ' + user.name + ' (' + email + '). They have been signed out everywhere.');
