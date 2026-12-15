#!/usr/bin/env node
'use strict';

/**
 * Makes a safe, consistent copy of the database while the app is running.
 *   node scripts/backup.js                 -> data/backups/restaurant-YYYY-MM-DD-HHMM.db
 *   node scripts/backup.js /path/to/dir    -> into that folder
 * Keeps the newest 30 backups in the folder. Run it daily from cron or your host's scheduler.
 */
const fs = require('fs');
const path = require('path');
const config = require('../src/config');
const Database = require('better-sqlite3');

async function main() {
  if (!fs.existsSync(config.DB_PATH)) {
    console.error('No database found at ' + config.DB_PATH);
    process.exit(1);
  }
  const dir = path.resolve(process.argv[2] || path.join(config.DATA_DIR, 'backups'));
  fs.mkdirSync(dir, { recursive: true });
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  const name = `restaurant-${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}.db`;
  const target = path.join(dir, name);

  const db = new Database(config.DB_PATH, { readonly: true, fileMustExist: true });
  try {
    await db.backup(target);
  } finally {
    db.close();
  }
  const check = new Database(target, { readonly: true });
  const ok = check.pragma('integrity_check', { simple: true });
  check.close();
  if (ok !== 'ok') {
    fs.rmSync(target, { force: true });
    console.error('Backup failed its integrity check: ' + ok);
    process.exit(1);
  }
  console.log('Backup saved: ' + target + ' (' + Math.round(fs.statSync(target).size / 1024) + ' KB)');

  const old = fs
    .readdirSync(dir)
    .filter((f) => /^restaurant-.*\.db$/.test(f))
    .sort()
    .reverse()
    .slice(30);
  for (const f of old) fs.rmSync(path.join(dir, f), { force: true });
  if (old.length) console.log('Removed ' + old.length + ' old backup(s).');
}

main().catch((e) => {
  console.error('Backup failed:', e.message);
  process.exit(1);
});
