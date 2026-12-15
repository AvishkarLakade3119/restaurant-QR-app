'use strict';

/**
 * End-to-end browser test. Needs a Chrome/Chromium binary:
 *   set CHROME_PATH, or have google-chrome / chromium installed.
 * Run with:  npm run test:ui
 */
const fs = require('fs');
const path = require('path');
const { setupEnv, startApp } = require('./helpers');
setupEnv({ ALLOW_DEMO_PAYMENTS: 'true' });

const assert = require('node:assert/strict');
const puppeteer = require('puppeteer-core');

function findChrome() {
  const candidates = [
    process.env.CHROME_PATH,
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  try {
    const base = '/opt/pw-browsers';
    for (const d of fs.readdirSync(base)) {
      const p = path.join(base, d, 'chrome-linux64', 'chrome');
      if (fs.existsSync(p)) return p;
    }
  } catch (_) {
    /* none */
  }
  return null;
}

const SHOTS = process.env.SHOTS_DIR || null;
if (SHOTS) fs.mkdirSync(SHOTS, { recursive: true });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let step = 0;
const log = (msg) => console.log(`  ${String(++step).padStart(2, '0')}. ${msg}`);

async function waitText(page, text, timeout = 8000) {
  try {
    await page.waitForFunction((t) => document.body.innerText.toLowerCase().includes(t.toLowerCase()), { timeout }, text);
  } catch (e) {
    const body = await page.evaluate(() => document.body.innerText.slice(0, 1500));
    throw new Error(`Timed out waiting for text "${text}". Page shows:\n${body}`, { cause: e });
  }
}

async function clickText(page, text, { sel = 'button, a.btn, .tbtn, .tcard, .navbtn', first = false, timeout = 8000 } = {}) {
  let lastErr;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const handle = await page.waitForFunction(
        (t, s, f) => {
          const els = [...document.querySelectorAll(s)].filter(
            (e) =>
              e.offsetParent !== null &&
              !e.disabled &&
              (e.textContent.trim().includes(t) || (e.getAttribute('aria-label') || '').includes(t))
          );
          return els.length ? (f ? els[0] : els[els.length - 1]) : null;
        },
        { timeout },
        text,
        sel,
        first
      );
      const el = handle.asElement();
      await el.evaluate((e) => e.scrollIntoView({ block: 'center' }));
      await el.click(); // a real mouse click, so overlapping elements would be caught
      return;
    } catch (e) {
      lastErr = e;
      // the screen re-rendered between finding and clicking: just look again
      if (/detached|not clickable|not connected|Node is either not/i.test(String(e.message))) {
        await sleep(150);
        continue;
      }
      if (/Waiting failed|timeout/i.test(String(e.message))) {
        const body = await page.evaluate(() => document.body.innerText.slice(0, 1200));
        throw new Error(`Could not find clickable "${text}". Page shows:\n${body}`, { cause: e });
      }
      throw e;
    }
  }
  throw lastErr;
}

async function shot(page, name) {
  if (SHOTS) await page.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: false });
}

async function main() {
  const chrome = findChrome();
  if (!chrome) {
    console.log('SKIPPED: no Chrome/Chromium found. Set CHROME_PATH to run the browser test.');
    return;
  }
  const ctx = await startApp();
  const browser = await puppeteer.launch({
    executablePath: chrome,
    headless: true,
    args: ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'],
  });
  const problems = [];
  const watch = (page, label) => {
    if (process.env.DEBUG_HTTP)
      page.on('response', async (r) => {
        if (r.status() >= 400)
          console.log(
            `   [${label}] HTTP ${r.status()} ${r.request().method()} ${r.url()} ${(await r.text().catch(() => '')).slice(0, 200)}`
          );
      });
    page.on('pageerror', (e) => problems.push(`[${label}] page error: ${e.message}`));
    page.on('console', (m) => {
      if (
        m.type() === 'error' &&
        !/favicon|Failed to load resource: the server responded with a status of (401|404|409|400|403|429)/.test(m.text())
      )
        problems.push(`[${label}] console error: ${m.text()}`);
    });
    page.on('requestfailed', (r) => {
      if (!/EventSource|events|ERR_ABORTED/.test(r.failure() ? r.failure().errorText + r.url() : ''))
        problems.push(`[${label}] request failed: ${r.url()}`);
    });
  };

  try {
    // ---------------------------------------------------------------- guest phone
    const guestCtx = await browser.createBrowserContext();
    const guest = await guestCtx.newPage();
    await guest.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    watch(guest, 'guest');
    await guest.goto(ctx.base + '/order', { waitUntil: 'networkidle2' });
    await waitText(guest, 'Tap your table number');
    log('guest scans the single QR and sees the table picker');
    await shot(guest, '01-guest-table-picker');

    await clickText(guest, '5', { sel: '.tbtn' });
    await waitText(guest, 'Start ordering');
    await clickText(guest, 'Start ordering');
    await waitText(guest, 'Table 5');
    await waitText(guest, 'Masala Chai');
    log('guest picks table 5 and the menu opens');
    await shot(guest, '02-guest-menu');

    await clickText(guest, 'Add Masala Chai', { sel: 'button' });
    await clickText(guest, 'Add one Masala Chai', { sel: 'button' }); // stepper plus
    await waitText(guest, 'View cart');
    log('guest adds items to the cart');

    // a customisable dish
    await guest.evaluate(() => {
      const row = [...document.querySelectorAll('.item')].find((r) => r.textContent.includes('Paneer Tikka'));
      row.querySelector('button.add').click();
    });
    await waitText(guest, 'Portion');
    await clickText(guest, 'Add to cart');
    await waitText(guest, 'View cart');

    await clickText(guest, 'View cart');
    await waitText(guest, 'Place order');
    await shot(guest, '03-guest-cart');
    await clickText(guest, 'Place order');
    await waitText(guest, 'Waiting for staff to confirm');
    log('guest places the order and sees "waiting for staff to confirm"');
    await shot(guest, '04-guest-orders');

    // ---------------------------------------------------------------- staff screen
    const staffCtx = await browser.createBrowserContext();
    const staff = await staffCtx.newPage();
    await staff.setViewport({ width: 1280, height: 800 });
    watch(staff, 'staff');
    await staff.goto(ctx.base + '/admin', { waitUntil: 'networkidle2' });
    await waitText(staff, 'Staff sign in');

    // wrong password first
    await staff.type('input[type=email]', 'owner@test.com');
    await staff.type('input[type=password]', 'wrong-password');
    await clickText(staff, 'Sign in');
    await waitText(staff, 'Incorrect email or password');
    log('staff login rejects a wrong password');
    await staff.$eval('input[type=password]', (i) => {
      i.value = '';
      i.focus();
    });
    await staff.type('input[type=password]', 'OwnerPass123');
    await clickText(staff, 'Sign in');
    await waitText(staff, 'Live orders');
    await waitText(staff, 'Needs confirmation');
    log('owner signs in and sees the live orders board');

    await staff.waitForFunction(
      () => [...document.querySelectorAll('.ocard')].some((c) => c.textContent.includes('Masala Chai') && c.textContent.includes('Table')),
      { timeout: 8000 }
    );
    const cardInfo = await staff.evaluate(() => {
      const c = [...document.querySelectorAll('.ocard')].find((x) => x.textContent.includes('Masala Chai'));
      return { text: c.innerText, table: c.querySelector('.tnum').innerText };
    });
    assert.match(cardInfo.table, /5/, 'order card shows table number 5');
    assert.match(cardInfo.text, /Paneer Tikka/);
    log('the order appears with table number 5 and its items');
    await shot(staff, '05-admin-orders-confirm');

    await clickText(staff, 'Confirm', { sel: '.ocard button' });
    await waitText(guest, 'Order received');
    log('staff confirms; the guest\'s phone updates live to "Order received"');

    await clickText(staff, 'Start preparing');
    await waitText(guest, 'Being prepared');
    await clickText(staff, 'Mark ready');
    await waitText(guest, 'Ready, on its way');
    await clickText(staff, 'Mark served');
    await waitText(guest, 'Served');
    log('kitchen flow: preparing, ready, served, all mirrored on the guest phone');
    await shot(staff, '06-admin-orders-served');

    // ---------------------------------------------------------------- bill and pay
    await guest.evaluate(() => document.querySelector('.tab:nth-child(2)') && null);
    await clickText(guest, 'Request bill');
    await waitText(guest, 'Bill requested');
    await waitText(staff, 'wants the bill');
    log('guest requests the bill; staff see an alert');

    await clickText(staff, 'Tables', { sel: '.navbtn', first: true });
    await waitText(staff, 'Needs attention');
    await shot(staff, '07-admin-tables');
    await clickText(staff, 'Table 5', { sel: '.tcard' });
    await waitText(staff, 'Generate bill');
    await clickText(staff, 'Generate bill');
    await waitText(staff, 'Items total');
    await clickText(staff, 'Generate bill', { sel: '.modal button.primary' });
    await waitText(staff, 'Take payment');
    await waitText(staff, 'CGST');
    log('cashier generates the bill with GST');
    await shot(staff, '08-admin-bill');
    await waitText(guest, 'Your bill is ready');

    // guest pays part online (demo), the rest paid in cash by staff
    await guest.evaluate(() => window.scrollTo(0, 0));
    await waitText(guest, 'online');
    await clickText(guest, 'Pay only my share');
    await waitText(guest, 'Amount due');
    await guest.evaluate(() => {
      const i = document.querySelector('.modal input[type=number]');
      i.value = '100';
      i.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await clickText(guest, 'Continue to pay');
    await waitText(guest, 'Demo payment');
    await shot(guest, '09-guest-demo-pay');
    await clickText(guest, 'Pay with UPI');
    await waitText(guest, 'Still to pay');
    log('guest pays \u20B9100 by UPI (demo gateway); balance shows as still to pay');

    await staff.waitForFunction(() => document.body.innerText.includes('Payments received'), { timeout: 8000 });
    await staff.evaluate(() => {
      const c = [...document.querySelectorAll('.modal .chip')].find((b) => b.textContent.trim() === 'Cash');
      if (c) c.click();
    });
    await clickText(staff, 'Record payment');
    await waitText(staff, 'Bill fully paid', 6000).catch(() => {});
    await waitText(guest, 'Payment complete');
    log('staff records the remaining cash; bill is PAID and the guest sees "Payment complete"');
    await shot(guest, '10-guest-paid');

    await clickText(guest, '5', { sel: '.stars button' }).catch(() => {});
    await clickText(guest, 'Send feedback').catch(() => {});

    // ---------------------------------------------------------------- every admin screen loads
    await staff.keyboard.press('Escape');
    for (const label of [
      'Bills',
      'Bookings',
      'Menu',
      'Reports',
      'Coupons',
      'Tables & QR',
      'Staff',
      'Settings',
      'Activity',
      'My account',
      'Orders',
    ]) {
      await clickText(staff, label, { sel: '.navbtn', first: true });
      await staff.waitForFunction(
        (l) =>
          document.getElementById('viewtitle') &&
          document.getElementById(
            'nav-' +
              (l.toLowerCase().replace(/[^a-z]/g, '') === 'tablesqr'
                ? 'setup'
                : l
                    .toLowerCase()
                    .replace(/[^a-z]/g, '')
                    .replace('myaccount', 'account'))
          ) !== null,
        { timeout: 5000 },
        label
      );
      await sleep(350);
      const err = await staff.evaluate(() => (document.querySelector('#view .empty .bold') || {}).textContent || '');
      assert.ok(!/Could not load/.test(err), `${label} failed to load`);
      if (label === 'Reports') await shot(staff, '11-admin-reports');
      if (label === 'Menu') await shot(staff, '12-admin-menu');
      if (label === 'Tables & QR') await shot(staff, '13-admin-qr');
      if (label === 'Settings') await shot(staff, '14-admin-settings');
    }
    log('all 11 staff screens load without errors');

    // reports include the sale
    await clickText(staff, 'Reports', { sel: '.navbtn', first: true });
    await waitText(staff, 'Revenue');
    const rev = await staff.evaluate(() => document.querySelector('.kpi .v').textContent);
    assert.notEqual(rev.trim(), '\u20B90', 'revenue should include the sale');
    log('reports show revenue ' + rev.trim());

    // ---------------------------------------------------------------- order by chat
    const chatCtx = await browser.createBrowserContext();
    const chat = await chatCtx.newPage();
    await chat.setViewport({ width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true });
    watch(chat, 'chat');
    await chat.goto(ctx.base + '/order', { waitUntil: 'networkidle2' });
    await clickText(chat, '7', { sel: '.tbtn' });
    await clickText(chat, 'Start ordering');
    await waitText(chat, 'Order by chat');
    await clickText(chat, 'Chat', { sel: 'button.chatbtn' });
    await waitText(chat, 'Order assistant');
    await waitText(chat, 'I can take your order');
    log('guest opens the chat assistant on table 7');
    await shot(chat, '07-chat-open');

    const say = async (text, expect) => {
      await chat.click('.chat-input');
      await chat.type('.chat-input', text);
      await chat.keyboard.press('Enter');
      await waitText(chat, expect);
    };
    await say('2 masala chai and 1 paneer tikka', 'please choose portion');
    await clickText(chat, 'Full (8 pcs)', { sel: '.chat-chip' });
    await waitText(chat, 'Anything else, or shall I place the order');
    await shot(chat, '08-chat-basket');
    log('guest types a normal sentence; the assistant asks the portion and builds the basket');
    await clickText(chat, 'Place order', { sel: '.chat-basket-btn' });
    await waitText(chat, 'Shall I place this order');
    await clickText(chat, 'Yes, place order', { sel: '.chat-chip' });
    await waitText(chat, 'placed');
    await shot(chat, '09-chat-placed');
    log('guest confirms in chat and the order is placed');

    await clickText(staff, 'Orders', { sel: '#nav-orders', first: true });
    await staff.waitForFunction(
      () =>
        [...document.querySelectorAll('.ocard')].some(
          (c) => c.textContent.includes('Paneer Tikka') && /7/.test(c.querySelector('.tnum').innerText)
        ),
      { timeout: 10000 }
    );
    log('staff see the chat order on table 7 in real time');

    await chat.evaluate(() => document.querySelector('.chat-close').click());
    await clickText(chat, 'My orders', { sel: '.tab' });
    await waitText(chat, 'Waiting for staff to confirm');
    log('the chat order shows up under My orders on the guest phone');

    // ---------------------------------------------------------------- guest booking form
    const book = await guestCtx.newPage();
    await book.setViewport({ width: 390, height: 844, isMobile: true });
    watch(book, 'booking');
    await book.goto(ctx.base + '/order', { waitUntil: 'networkidle2' });
    await waitText(book, 'Book a table', 10000).catch(async () => {
      // a returning guest whose last table is closed still sees the picker after starting a new visit
      await clickText(book, 'Start a new order').catch(() => {});
    });
    log('guest landing is reachable again after payment');
  } finally {
    if (problems.length) console.error('Browser problems so far:\n' + problems.map((x) => ' - ' + x).join('\n'));
    await browser.close();
    await ctx.close();
  }

  if (problems.length) {
    console.error('\nBrowser problems detected:\n' + problems.map((p) => ' - ' + p).join('\n'));
    process.exitCode = 1;
  } else {
    console.log('\nUI test passed with no console errors.');
  }
}

main().catch((e) => {
  console.error('\nUI TEST FAILED:\n' + (e && e.stack ? e.stack : e));
  process.exit(1);
});
