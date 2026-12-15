# Restaurant QR Ordering System

One QR code on every table. Guests scan it, pick their table number, order from their own phone, and pay (UPI / card via Razorpay, or at the counter). Staff see live orders by table, kitchen gets a ticket board, cashiers generate GST bills and take payments. Includes table booking, coupons, reports, and printable QR stands.

No build step. Node.js + SQLite + plain JavaScript frontend.

**New in 1.1: an ordering chatbot.** Guests can simply type (or speak) their order, for example _"2 masala chai and 1 paneer tikka"_, and the assistant builds the basket, asks for sizes or spice level, places the order after the guest confirms, shows order status, calls a waiter, brings water, and sends the guest to the bill. See section 4b.

## 1. Run it on your computer (2 minutes)

Requires Node.js 20.12 or newer.

```bash
npm install
npm start
```

The first start prints the owner login in the terminal (email and a generated password; save it).
Open:

- Guests: http://localhost:3000/order
- Staff: http://localhost:3000/admin

Demo data (12 tables, sample Indian menu) is created automatically so you can try everything.
Without Razorpay keys, the pay button works in **demo mode** (no real money) on a development machine.

Run the tests: `npm test` (API) and `npm run test:ui` (browser test, needs Chrome; set `CHROME_PATH` if not auto-found).

## 2. Deploy for real (Docker + free HTTPS)

You need a small server (1 GB RAM is enough, e.g. a ₹400–600/month VPS) and a domain such as `order.yourrestaurant.com`.

1. Point the domain's DNS **A record** to the server's IP.
2. Install Docker on the server, upload this folder.
3. `cp .env.example .env` and edit it:
   - `APP_URL=https://order.yourrestaurant.com` (**must be the real address**, the QR code uses it)
   - `DOMAIN=order.yourrestaurant.com`
   - `ADMIN_EMAIL` and `ADMIN_PASSWORD` (a long one)
4. `docker compose up -d --build`
5. Open `https://order.yourrestaurant.com/admin`, sign in, and change the password under **Account**.

Caddy fetches and renews the HTTPS certificate automatically. Data lives in the `app-data` Docker volume.

### Other ways to host

- **Render / Railway / Fly.io**: deploy the Dockerfile, attach a **persistent disk** mounted at `/data`, set the env vars above plus `TRUST_PROXY=1`. Use a single instance only (SQLite).
- **Plain Node on a VPS**: `npm ci --omit=dev`, run `NODE_ENV=production node src/server.js` under systemd or PM2, put nginx in front with `proxy_buffering off;` for `/api/` (needed for live updates) and `TRUST_PROXY=1`.

## 3. Set up your restaurant (first day)

1. **Menu**: Admin → Menu. Edit or delete sample items, add categories, items, photos, options (size, spice), GST rate per item.
2. **Settings**: restaurant name, address, GSTIN, prices inclusive/exclusive of GST, service charge, UPI ID, table PIN and location options.
3. **Tables & QR**: add your real tables. Print the **one universal QR** (it points to `/order`) and, optionally, table-number stands. Stick the QR on every table.
4. Set `SEED_DEMO_DATA=false` in `.env` after replacing the sample data (so a reset never re-adds it).
5. **Staff**: Admin → Staff. Create accounts with roles:

| Role          | Can do                                                            |
| ------------- | ----------------------------------------------------------------- |
| Owner / Admin | Everything, reports, settings, staff                              |
| Cashier       | Bills, payments, refunds, discounts up to the allowed %, bookings |
| Waiter        | Confirm orders, move tables, service requests (no prices shown)   |
| Kitchen       | Kitchen board only (no prices shown)                              |

## 4. How a guest order works

1. Guest scans the QR → taps their table number (optional 4-digit PIN if you enable it).
2. Adds dishes, places the order. It appears on staff screens marked **needs confirmation**.
3. A waiter confirms it (this stops someone ordering for a table they are not at). The kitchen starts cooking and the guest's phone updates live.
4. Guest taps **Request bill**. A cashier generates the GST bill, and the guest pays online or at the counter. Split payments (part online, part cash) are supported.
5. When fully paid, the table is released automatically and a receipt link is available.

## 4b. The ordering chatbot

A **💬 Chat** button (and an "Order by chat" card) appears on the guest menu screen. It works on the same table session as the normal menu, so staff see chat orders exactly like any other order, with the table number.

What guests can say:

| They say                                                                      | The assistant does                                                                  |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| "2 masala chai and 1 paneer tikka"                                            | Adds both to the basket; asks for required choices (portion, size) with tap buttons |
| "half paneer tikka", "paneer btter masla"                                     | Understands choices written in the sentence and small spelling mistakes             |
| "2 biryani"                                                                   | Asks which one (Veg / Chicken) when a name is ambiguous                             |
| "show menu", "starters", "veg starters", "under 200", "what do you recommend" | Browses the menu with prices and one-tap Add buttons                                |
| "is paneer tikka veg?", "do you have gulab jamun"                             | Answers about a dish                                                                |
| "make it 3 chai", "remove naan", "clear basket", "note: no peanuts"           | Edits the basket and adds a kitchen note                                            |
| "place order" then "yes"                                                      | Shows the basket and **only places the order after the guest confirms**             |
| "order status", "where is my food"                                            | Shows each order's status and an estimate                                           |
| "call waiter", "water please"                                                 | Creates a service request that staff see on their screen                            |
| "bill", "I want to pay"                                                       | Requests the bill, or opens the bill page for UPI/card payment once it is ready     |

Notes for the owner:

- It is a **built-in, rule-based assistant**: it needs no AI account, no API key and no extra cost, and it never invents prices because every price comes from your menu in the database.
- It understands English with a few common Hindi words. Dish names come from your menu, so use clear names and add `Bestseller` as a tag on the dishes you want it to recommend.
- Orders from chat go through the same checks as the normal screen (ordering paused, sold-out items, bill already issued, staff confirmation, anti-spam limits).
- The chat basket is separate from the menu-screen cart; placing from chat clears only the chat basket.
- Conversation history is kept in the guest's own phone for that table session; the basket is kept on the server.

## 5. Online payments (Razorpay)

1. Create a Razorpay account and complete KYC.
2. Dashboard → API Keys: put `RAZORPAY_KEY_ID` and `RAZORPAY_KEY_SECRET` in `.env`. Start with **test** keys.
3. Dashboard → Webhooks: add `https://order.yourrestaurant.com/api/webhooks/razorpay`, choose a secret, put it in `RAZORPAY_WEBHOOK_SECRET`, and enable events `payment.captured`, `payment.failed`, `refund.processed`.
4. Restart (`docker compose up -d`), pay a small test bill, then switch to **live** keys.

Payment amounts are always computed on the server and verified by signature; demo payments are automatically disabled when real keys are present or in production.

## 6. Backups and maintenance

- Backup: `docker compose exec app node scripts/backup.js` (or `npm run backup`). Files go to `data/backups` (last 30 kept). Schedule it daily with cron and copy them off the server.
- Restore: stop the app, replace `restaurant.db` in the data folder with a backup file, start again.
- Forgot the owner password: `docker compose exec app node scripts/reset-password.js owner@yourrestaurant.com "NewPassword123"`
- Update: upload the new version, `docker compose up -d --build`. Your data volume is kept.

## 7. Configuration reference

| Variable                                                            | Meaning                                                     | Default                          |
| ------------------------------------------------------------------- | ----------------------------------------------------------- | -------------------------------- |
| `APP_URL`                                                           | Public https address (used in QR codes, receipts)           | `http://localhost:PORT`          |
| `PORT`                                                              | Port the app listens on                                     | 3000                             |
| `DATA_DIR`                                                          | Where the database, uploads, secret key live                | `./data`                         |
| `ADMIN_EMAIL` / `ADMIN_PASSWORD` / `ADMIN_NAME`                     | First owner account (required in production on first start) | generated in dev                 |
| `SEED_DEMO_DATA`                                                    | Create sample menu and tables on first start                | true                             |
| `TIMEZONE`                                                          | Used for reports and invoice dates                          | Asia/Kolkata                     |
| `TRUST_PROXY`                                                       | Set to `1` behind Caddy/nginx/a host's proxy                | off                              |
| `RAZORPAY_KEY_ID`, `RAZORPAY_KEY_SECRET`, `RAZORPAY_WEBHOOK_SECRET` | Online payments                                             | empty                            |
| `ALLOW_DEMO_PAYMENTS`                                               | Fake payments for testing                                   | true in dev, false in production |
| `RATE_LIMIT`                                                        | Abuse protection                                            | true                             |

## 8. Troubleshooting

- **QR opens a wrong or localhost address**: `APP_URL` is not your real domain. Fix it and reprint from Tables & QR.
- **Staff screens do not update live behind nginx**: turn off proxy buffering for `/api/`.
- **Everyone is rate limited / sign-in loops behind a proxy**: set `TRUST_PROXY=1`.
- **Payment button says online payments are off**: Razorpay keys are missing.
- **Can't sign in**: after 6 wrong passwords an account is locked for a while; or reset the password with the script above.
- Health check: `/healthz`.

## 9. Limits and what is not included

- One server instance (SQLite). It comfortably handles a busy single restaurant; multi-branch is not included.
- The chatbot is rule-based, not a general AI: it handles ordering, menu questions, status, service requests and the bill, and politely says when it did not understand. Free-form questions (for example about ingredients that are not in your dish descriptions) are not answered; it offers to call a waiter instead.
- Not included: WhatsApp/SMS notifications, thermal-printer integration (use the browser print of the bill/receipt), inventory, online delivery.
- Docker files are provided but were not executed in the build environment; the app itself was tested with Node directly (96 automated API tests and an end-to-end browser test).
- GST settings are configurable, but have your accountant confirm rates and invoice format for your business.

## 10. Operations (monitoring, logs, health checks)

| Endpoint   | Purpose                                                                                                                                                                                                                           |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/livez`   | Process is alive (restart if it fails)                                                                                                                                                                                            |
| `/readyz`  | Ready for traffic; answers 503 while shutting down or if the database is unreachable                                                                                                                                              |
| `/version` | Version and git commit of the running build                                                                                                                                                                                       |
| `/metrics` | Prometheus metrics (HTTP rate/errors/latency, open orders, oldest unconfirmed order, live connections, DB and disk size). Needs `Authorization: Bearer <METRICS_TOKEN>`; switched off in production if `METRICS_TOKEN` is not set |

These four are blocked by the bundled Caddyfile and must stay off the public internet.

- **Logs** are JSON, one object per line, in production (`LOG_LEVEL` = debug/info/warn/error). Every request has an `X-Request-Id` that also appears in the log line. Passwords, tokens and cookies are redacted.
- **Production config check:** `node scripts/check-prod-env.js --env-file .env` lists dangerous settings (demo data on, demo payments on, missing `APP_SECRET`, http URL, ...). The server runs the same check at start-up; set `STRICT_PROD_CHECK=true` to refuse to start on blocking problems.
- **Graceful shutdown:** on SIGTERM the server first reports "not ready", waits `SHUTDOWN_DRAIN_MS` (5 s in production), then closes.
- **CI/CD and AWS setup:** see `docs/PHASE1-SETUP.md`.
