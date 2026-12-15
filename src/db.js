'use strict';

const Database = require('better-sqlite3');
const crypto = require('crypto');
const config = require('./config');
const { nowIso, hashPassword } = require('./util');

const db = new Database(config.DB_PATH);
db.pragma('journal_mode = WAL');
db.pragma('foreign_keys = ON');
db.pragma('busy_timeout = 5000');
db.pragma('synchronous = NORMAL');

const SCHEMA_VERSION = 2;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  email TEXT NOT NULL UNIQUE COLLATE NOCASE,
  password_hash TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('OWNER','ADMIN','CASHIER','WAITER','KITCHEN')),
  active INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL,
  last_login_at TEXT
);

CREATE TABLE IF NOT EXISTS staff_sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  created_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS tables (
  id INTEGER PRIMARY KEY,
  number TEXT NOT NULL UNIQUE COLLATE NOCASE,
  seats INTEGER NOT NULL DEFAULT 4,
  section TEXT NOT NULL DEFAULT '',
  pin TEXT,
  active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS menu_items (
  id INTEGER PRIMARY KEY,
  category_id INTEGER NOT NULL REFERENCES categories(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  price INTEGER NOT NULL CHECK (price >= 0),
  image_url TEXT,
  is_veg INTEGER NOT NULL DEFAULT 1,
  tags TEXT NOT NULL DEFAULT '',
  options TEXT NOT NULL DEFAULT '[]',
  prep_minutes INTEGER,
  available INTEGER NOT NULL DEFAULT 1,
  active INTEGER NOT NULL DEFAULT 1,
  sort_order INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS devices (
  id INTEGER PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  blocked INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS table_sessions (
  id INTEGER PRIMARY KEY,
  table_id INTEGER NOT NULL REFERENCES tables(id),
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','BILLED','CLOSED')),
  verified INTEGER NOT NULL DEFAULT 0,
  verified_via TEXT,
  verified_by INTEGER REFERENCES users(id),
  guest_name TEXT,
  guest_phone TEXT,
  bill_requested_at TEXT,
  opened_at TEXT NOT NULL,
  last_activity_at TEXT NOT NULL,
  closed_at TEXT,
  close_reason TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS one_open_session_per_table
  ON table_sessions(table_id) WHERE status IN ('OPEN','BILLED');
CREATE INDEX IF NOT EXISTS idx_sessions_status ON table_sessions(status);

CREATE TABLE IF NOT EXISTS session_devices (
  session_id INTEGER NOT NULL REFERENCES table_sessions(id) ON DELETE CASCADE,
  device_id INTEGER NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
  trusted INTEGER NOT NULL DEFAULT 0,
  joined_at TEXT NOT NULL,
  PRIMARY KEY (session_id, device_id)
);
CREATE INDEX IF NOT EXISTS idx_session_devices_device ON session_devices(device_id);

CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES table_sessions(id),
  device_id INTEGER REFERENCES devices(id),
  source TEXT NOT NULL DEFAULT 'GUEST' CHECK (source IN ('GUEST','STAFF')),
  status TEXT NOT NULL CHECK (status IN ('NEEDS_CONFIRMATION','PLACED','PREPARING','READY','SERVED','CANCELLED')),
  note TEXT,
  idempotency_key TEXT,
  cancel_reason TEXT,
  confirmed_by INTEGER REFERENCES users(id),
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (device_id, idempotency_key)
);
CREATE INDEX IF NOT EXISTS idx_orders_session ON orders(session_id);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status);

CREATE TABLE IF NOT EXISTS order_items (
  id INTEGER PRIMARY KEY,
  order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
  item_id INTEGER REFERENCES menu_items(id) ON DELETE SET NULL,
  name TEXT NOT NULL,
  unit_price INTEGER NOT NULL,
  qty INTEGER NOT NULL CHECK (qty > 0),
  notes TEXT,
  options TEXT NOT NULL DEFAULT '[]',
  is_veg INTEGER NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS idx_order_items_order ON order_items(order_id);

CREATE TABLE IF NOT EXISTS bills (
  id INTEGER PRIMARY KEY,
  session_id INTEGER NOT NULL REFERENCES table_sessions(id),
  status TEXT NOT NULL CHECK (status IN ('ISSUED','PAID','VOID')),
  subtotal INTEGER NOT NULL,
  discount INTEGER NOT NULL DEFAULT 0,
  discount_label TEXT,
  coupon_code TEXT,
  service_charge INTEGER NOT NULL DEFAULT 0,
  taxable INTEGER NOT NULL,
  cgst INTEGER NOT NULL DEFAULT 0,
  sgst INTEGER NOT NULL DEFAULT 0,
  gst_rate REAL NOT NULL DEFAULT 0,
  prices_include_tax INTEGER NOT NULL DEFAULT 0,
  tip INTEGER NOT NULL DEFAULT 0,
  round_off INTEGER NOT NULL DEFAULT 0,
  total INTEGER NOT NULL,
  invoice_no TEXT,
  issued_by INTEGER REFERENCES users(id),
  issued_at TEXT NOT NULL,
  paid_at TEXT,
  void_reason TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS one_active_bill_per_session
  ON bills(session_id) WHERE status IN ('ISSUED','PAID');
CREATE INDEX IF NOT EXISTS idx_bills_paid_at ON bills(paid_at);

CREATE TABLE IF NOT EXISTS payments (
  id INTEGER PRIMARY KEY,
  bill_id INTEGER NOT NULL REFERENCES bills(id),
  method TEXT NOT NULL CHECK (method IN ('UPI','CARD','CASH','NETBANKING','WALLET','ONLINE','OTHER')),
  amount INTEGER NOT NULL CHECK (amount > 0),
  status TEXT NOT NULL CHECK (status IN ('PENDING','SUCCESS','FAILED')),
  gateway TEXT NOT NULL CHECK (gateway IN ('RAZORPAY','DEMO','MANUAL')),
  gateway_order_id TEXT,
  gateway_payment_id TEXT,
  reference TEXT,
  received_by INTEGER REFERENCES users(id),
  device_id INTEGER REFERENCES devices(id),
  created_at TEXT NOT NULL,
  paid_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS uniq_gateway_payment ON payments(gateway_payment_id) WHERE gateway_payment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_payments_bill ON payments(bill_id);
CREATE INDEX IF NOT EXISTS idx_payments_gw_order ON payments(gateway_order_id);

CREATE TABLE IF NOT EXISTS refunds (
  id INTEGER PRIMARY KEY,
  payment_id INTEGER NOT NULL REFERENCES payments(id),
  amount INTEGER NOT NULL CHECK (amount > 0),
  reason TEXT,
  status TEXT NOT NULL CHECK (status IN ('PENDING','SUCCESS','FAILED')),
  gateway_refund_id TEXT,
  created_by INTEGER REFERENCES users(id),
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_refunds_payment ON refunds(payment_id);

CREATE TABLE IF NOT EXISTS service_requests (
  id INTEGER PRIMARY KEY,
  table_id INTEGER NOT NULL REFERENCES tables(id),
  session_id INTEGER REFERENCES table_sessions(id),
  type TEXT NOT NULL CHECK (type IN ('WAITER','WATER','BILL')),
  status TEXT NOT NULL DEFAULT 'OPEN' CHECK (status IN ('OPEN','DONE')),
  created_at TEXT NOT NULL,
  resolved_at TEXT,
  resolved_by INTEGER REFERENCES users(id)
);
CREATE INDEX IF NOT EXISTS idx_requests_status ON service_requests(status);

CREATE TABLE IF NOT EXISTS reservations (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  phone TEXT NOT NULL,
  party_size INTEGER NOT NULL,
  date TEXT NOT NULL,
  time TEXT NOT NULL,
  notes TEXT,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','CONFIRMED','SEATED','CANCELLED','NO_SHOW')),
  table_id INTEGER REFERENCES tables(id) ON DELETE SET NULL,
  source TEXT NOT NULL DEFAULT 'WEB',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_reservations_date ON reservations(date);

CREATE TABLE IF NOT EXISTS coupons (
  id INTEGER PRIMARY KEY,
  code TEXT NOT NULL UNIQUE COLLATE NOCASE,
  type TEXT NOT NULL CHECK (type IN ('PERCENT','FLAT')),
  value INTEGER NOT NULL CHECK (value > 0),
  min_amount INTEGER NOT NULL DEFAULT 0,
  max_discount INTEGER,
  valid_until TEXT,
  usage_limit INTEGER,
  used_count INTEGER NOT NULL DEFAULT 0,
  active INTEGER NOT NULL DEFAULT 1
);

CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY,
  bill_id INTEGER NOT NULL UNIQUE REFERENCES bills(id),
  rating INTEGER NOT NULL CHECK (rating BETWEEN 1 AND 5),
  comment TEXT,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  user_name TEXT,
  action TEXT NOT NULL,
  entity TEXT,
  entity_id TEXT,
  detail TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_log(created_at);

CREATE TABLE IF NOT EXISTS counters (name TEXT PRIMARY KEY, value INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS chat_state (
  device_id INTEGER PRIMARY KEY REFERENCES devices(id) ON DELETE CASCADE,
  session_id INTEGER NOT NULL,
  cart TEXT NOT NULL DEFAULT '[]',
  ctx TEXT NOT NULL DEFAULT '{}',
  order_key TEXT,
  updated_at TEXT NOT NULL
);
`;

function migrate() {
  const current = db.pragma('user_version', { simple: true });
  if (current < SCHEMA_VERSION) {
    db.exec(SCHEMA);
    db.pragma(`user_version = ${SCHEMA_VERSION}`);
  }
}
migrate();

// ------------------------------------------------------------------ settings
const SETTING_DEFAULTS = {
  restaurant_name: 'My Restaurant',
  tagline: 'Scan, order and pay from your table',
  address: '',
  phone: '',
  gstin: '',
  fssai: '',
  footer_note: 'Thank you for dining with us!',
  gst_rate: '5',
  prices_include_tax: '0',
  service_charge_pct: '0',
  cashier_max_discount_pct: '10',
  accept_orders: '1',
  require_confirmation: '1',
  require_pin: '0',
  unconfirmed_expiry_minutes: '10',
  geo_mode: 'off',
  geo_lat: '',
  geo_lng: '',
  geo_radius_m: '150',
  upi_vpa: '',
  upi_name: '',
  tip_presets: '5,10,15',
  reservation_enabled: '1',
  reservation_max_party: '20',
  timezone: config.TIMEZONE,
  abandon_minutes: '60',
};

let settingsCache = null;

function rawSettings() {
  const out = { ...SETTING_DEFAULTS };
  for (const r of db.prepare('SELECT key, value FROM settings').all()) {
    if (r.key in SETTING_DEFAULTS) out[r.key] = r.value;
  }
  return out;
}

function typed(raw) {
  const num = (v, d) => {
    const n = Number(v);
    return Number.isFinite(n) ? n : d;
  };
  const flag = (v) => v === '1' || v === 'true';
  return {
    restaurantName: raw.restaurant_name,
    tagline: raw.tagline,
    address: raw.address,
    phone: raw.phone,
    gstin: raw.gstin,
    fssai: raw.fssai,
    footerNote: raw.footer_note,
    gstRate: num(raw.gst_rate, 5),
    pricesIncludeTax: flag(raw.prices_include_tax),
    serviceChargePct: num(raw.service_charge_pct, 0),
    cashierMaxDiscountPct: num(raw.cashier_max_discount_pct, 10),
    acceptOrders: flag(raw.accept_orders),
    requireConfirmation: flag(raw.require_confirmation),
    requirePin: flag(raw.require_pin),
    unconfirmedExpiryMinutes: Math.max(1, num(raw.unconfirmed_expiry_minutes, 10)),
    geoMode: ['off', 'trust', 'strict'].includes(raw.geo_mode) ? raw.geo_mode : 'off',
    geoLat: raw.geo_lat === '' ? null : num(raw.geo_lat, null),
    geoLng: raw.geo_lng === '' ? null : num(raw.geo_lng, null),
    geoRadiusM: Math.max(20, num(raw.geo_radius_m, 150)),
    upiVpa: raw.upi_vpa,
    upiName: raw.upi_name,
    tipPresets: String(raw.tip_presets || '')
      .split(',')
      .map((x) => Number(x.trim()))
      .filter((x) => Number.isFinite(x) && x > 0 && x <= 100),
    reservationEnabled: flag(raw.reservation_enabled),
    reservationMaxParty: Math.max(1, num(raw.reservation_max_party, 20)),
    timezone: raw.timezone || config.TIMEZONE,
    abandonMinutes: Math.max(5, num(raw.abandon_minutes, 60)),
  };
}

const settings = {
  get() {
    if (!settingsCache) settingsCache = typed(rawSettings());
    return settingsCache;
  },
  raw() {
    return rawSettings();
  },
  update(patch) {
    const up = db.prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
    db.transaction(() => {
      for (const [k, v] of Object.entries(patch)) {
        if (k in SETTING_DEFAULTS) up.run(k, String(v ?? ''));
      }
    })();
    settingsCache = null;
  },
  keys: Object.keys(SETTING_DEFAULTS),
};

// -------------------------------------------------------------------- audit
function audit(user, action, entity, entityId, detail) {
  db.prepare('INSERT INTO audit_log (user_id, user_name, action, entity, entity_id, detail, created_at) VALUES (?,?,?,?,?,?,?)').run(
    user ? user.id : null,
    user ? user.name : 'system',
    action,
    entity || null,
    entityId === undefined || entityId === null ? null : String(entityId),
    detail === undefined || detail === null ? null : typeof detail === 'string' ? detail : JSON.stringify(detail),
    nowIso()
  );
}

function nextCounter(name) {
  db.prepare('INSERT INTO counters (name, value) VALUES (?, 1) ON CONFLICT(name) DO UPDATE SET value = value + 1').run(name);
  return db.prepare('SELECT value FROM counters WHERE name = ?').get(name).value;
}

const randomPin = () => String(crypto.randomInt(0, 10000)).padStart(4, '0');

// --------------------------------------------------------------------- seed
function seedOwner() {
  const count = db.prepare('SELECT COUNT(*) c FROM users').get().c;
  if (count > 0) return null;

  let email = config.ADMIN_EMAIL;
  let password = config.ADMIN_PASSWORD;
  let generated = false;

  if (config.isProd && (!email || !password)) {
    throw new Error('First start in production: set ADMIN_EMAIL and ADMIN_PASSWORD (min 8 characters) in your environment.');
  }
  if (!email) email = 'owner@example.com';
  if (!password) {
    password = crypto.randomBytes(9).toString('base64url');
    generated = true;
  }
  if (password.length < 8) throw new Error('ADMIN_PASSWORD must be at least 8 characters.');

  db.prepare('INSERT INTO users (name, email, password_hash, role, active, created_at) VALUES (?,?,?,?,1,?)').run(
    config.ADMIN_NAME,
    email,
    hashPassword(password),
    'OWNER',
    nowIso()
  );
  return { email, password: generated ? password : null };
}

function seedDemo() {
  if (db.prepare('SELECT COUNT(*) c FROM categories').get().c > 0) return false;
  if (db.prepare('SELECT COUNT(*) c FROM tables').get().c > 0) return false;

  const addCat = db.prepare('INSERT INTO categories (name, sort_order) VALUES (?, ?)');
  const addItem = db.prepare(
    'INSERT INTO menu_items (category_id, name, description, price, is_veg, tags, options, prep_minutes, sort_order) VALUES (?,?,?,?,?,?,?,?,?)'
  );
  const grp = (name, required, max, choices) => ({
    name,
    required,
    max,
    choices: choices.map(([n, p]) => ({ name: n, price: Math.round(p * 100) })),
  });

  const menu = [
    [
      'Starters',
      [
        [
          'Paneer Tikka',
          'Char-grilled cottage cheese marinated in spiced yogurt',
          260,
          1,
          'Bestseller',
          [
            grp('Portion', true, 1, [
              ['Half (4 pcs)', 0],
              ['Full (8 pcs)', 200],
            ]),
          ],
          15,
        ],
        ['Veg Spring Rolls', 'Crisp rolls stuffed with seasoned vegetables', 180, 1, '', [], 12],
        ['Chicken 65', 'Spicy fried chicken tossed with curry leaves', 290, 0, 'Spicy', [], 15],
        ['Hara Bhara Kebab', 'Spinach and green pea patties', 220, 1, '', [], 12],
        ['Fish Amritsari', 'Gram-flour battered fish, ajwain and lemon', 340, 0, '', [], 18],
      ],
    ],
    [
      'Main Course',
      [
        [
          'Paneer Butter Masala',
          'Cottage cheese in a creamy tomato gravy',
          290,
          1,
          'Bestseller',
          [
            grp('Spice level', false, 1, [
              ['Mild', 0],
              ['Medium', 0],
              ['Spicy', 0],
            ]),
          ],
          18,
        ],
        ['Dal Makhani', 'Slow-cooked black lentils with butter and cream', 240, 1, '', [], 15],
        ['Kadai Vegetable', 'Seasonal vegetables in a spicy kadai masala', 250, 1, '', [], 15],
        [
          'Butter Chicken',
          'Tandoori chicken in a rich buttery tomato sauce',
          360,
          0,
          'Bestseller',
          [
            grp('Portion', true, 1, [
              ['Regular', 0],
              ['Large', 120],
            ]),
          ],
          20,
        ],
        ['Mutton Rogan Josh', 'Kashmiri-style slow-cooked mutton curry', 450, 0, '', [], 25],
        ['Palak Paneer', 'Cottage cheese in a smooth spinach gravy', 270, 1, '', [], 15],
      ],
    ],
    [
      'Breads',
      [
        ['Butter Naan', 'Soft leavened bread from the tandoor', 55, 1, '', [], 8],
        ['Garlic Naan', 'Naan topped with garlic and coriander', 70, 1, '', [], 8],
        ['Tandoori Roti', 'Whole-wheat flatbread', 35, 1, '', [], 8],
        ['Laccha Paratha', 'Layered flaky whole-wheat paratha', 60, 1, '', [], 8],
      ],
    ],
    [
      'Rice & Biryani',
      [
        ['Veg Biryani', 'Aromatic basmati rice with vegetables, served with raita', 260, 1, '', [], 20],
        ['Chicken Biryani', 'Dum-cooked basmati rice with chicken, served with raita', 320, 0, 'Bestseller', [], 22],
        ['Jeera Rice', 'Basmati rice tempered with cumin', 150, 1, '', [], 10],
        ['Steamed Rice', 'Plain basmati rice', 120, 1, '', [], 8],
      ],
    ],
    [
      'Desserts',
      [
        ['Gulab Jamun', 'Two warm milk dumplings in sugar syrup', 110, 1, '', [], 5],
        ['Rasmalai', 'Soft paneer discs in saffron milk', 140, 1, '', [], 5],
        ['Brownie with Ice Cream', 'Warm chocolate brownie with vanilla ice cream', 190, 1, '', [], 8],
      ],
    ],
    [
      'Beverages',
      [
        ['Masala Chai', 'Indian spiced tea', 50, 1, '', [], 5],
        [
          'Fresh Lime Soda',
          'Sweet, salted or mixed',
          90,
          1,
          '',
          [
            grp('Style', true, 1, [
              ['Sweet', 0],
              ['Salted', 0],
              ['Sweet & Salted', 0],
            ]),
          ],
          4,
        ],
        ['Mango Lassi', 'Thick yogurt shake with mango', 130, 1, '', [], 4],
        [
          'Cold Coffee',
          'Chilled coffee blended with ice cream',
          150,
          1,
          '',
          [
            grp('Size', true, 1, [
              ['Regular', 0],
              ['Large', 40],
            ]),
          ],
          6,
        ],
        ['Packaged Water 1L', 'Sealed bottle', 30, 1, '', [], 1],
      ],
    ],
  ];

  db.transaction(() => {
    menu.forEach(([catName, items], ci) => {
      const catId = addCat.run(catName, ci).lastInsertRowid;
      items.forEach(([name, desc, price, veg, tags, options, prep], ii) => {
        addItem.run(catId, name, desc, Math.round(price * 100), veg, tags, JSON.stringify(options), prep, ii);
      });
    });
    const addTable = db.prepare('INSERT INTO tables (number, seats, section, pin, sort_order) VALUES (?,?,?,?,?)');
    for (let i = 1; i <= 12; i++) {
      addTable.run(String(i), i % 3 === 0 ? 6 : i % 2 === 0 ? 4 : 2, i <= 8 ? 'Indoor' : 'Patio', randomPin(), i);
    }
  })();
  return true;
}

module.exports = { db, settings, audit, nextCounter, randomPin, seedOwner, seedDemo, SETTING_DEFAULTS };
