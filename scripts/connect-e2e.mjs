// Browser end-to-end test of "bring your own broker": the real UI in headless Chrome <-> the real hub <-> a FAKE Groww.
// Covers the Connect screen, what is (and is not) sent, saving on the device, automatic re-login, passphrase lock, Disconnect, Forget.
// Usage: npm run build && node scripts/connect-e2e.mjs [outDir]
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const out = path.resolve(process.argv[2] ?? 'scripts/out');
fs.mkdirSync(out, { recursive: true });
const PORT = 8798;
const KEY = 'GROWWAPIKEY-0123456789ABCDEF';
const SECRET = 'JBSWY3DPEHPK3PXP';
const SECRET_SPACED = 'jbsw y3dp ehpk 3pxp';
const PASS = 'correct horse battery';

const hub = spawn('npx', ['tsx', 'server/mock/runPersonal.ts'], { env: { ...process.env, PORT: String(PORT), DIST_DIR: 'dist', MOCK_POLL_MS: '300', MOCK_RELAXED: '1' }, stdio: ['ignore', 'pipe', 'pipe'], detached: true }); // own process group, so the whole tree (npx → tsx → node) can be stopped
let hubLog = '';
hub.stdout.on('data', (d) => (hubLog += d));
hub.stderr.on('data', (d) => (hubLog += d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`); };

function b32(s) { const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = 0, acc = 0; const o = []; for (const ch of s.toUpperCase()) { acc = (acc << 5) | A.indexOf(ch); bits += 5; if (bits >= 8) { bits -= 8; o.push((acc >> bits) & 255); acc &= (1 << bits) - 1; } } return Buffer.from(o); }
function totp(secret, ms = Date.now()) { const c = Math.floor(ms / 1000 / 30); const m = Buffer.alloc(8); m.writeUInt32BE(Math.floor(c / 2 ** 32), 0); m.writeUInt32BE(c >>> 0, 4); const h = crypto.createHmac('sha1', b32(secret)).update(m).digest(); const o = h[h.length - 1] & 15; return String(((h.readUInt32BE(o) & 0x7fffffff) % 1e6)).padStart(6, '0'); }

let browser;
try {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/api/in/session`); if ((await r.json()).personalLogin) break; } catch {}
    await sleep(250);
    if (i === 79) throw new Error('hub did not become ready\n' + hubLog);
  }
  const workspace = { v: 1, layout: '1', panels: [{ id: 'a', symbolId: 'NSE:RELIANCE', interval: '5m', chartType: 'candles', scale: 'normal', showVolume: true, indicators: [], volumeProfile: false, heatmap: false, fpMult: 1 }], active: 'a', sync: { crosshair: true, time: false, symbol: false, interval: false }, theme: 'dark', tz: 'Asia/Kolkata', watchlist: ['NSE:RELIANCE', 'NSE:NIFTY'], magnet: 'off' };
  browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: 'new', args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  const errors = [];
  const connects = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  page.on('request', (r) => { if (r.url().endsWith('/api/in/connect')) connects.push(r.postData() ?? ''); });
  await page.evaluateOnNewDocument((w) => { if (!sessionStorage.getItem('seeded')) { localStorage.clear(); localStorage.setItem('zt.workspace.v1', JSON.stringify(w)); sessionStorage.setItem('seeded', '1'); } }, workspace);
  const cdp = await page.createCDPSession();
  const clearCookies = () => cdp.send('Network.clearBrowserCookies'); // = the server forgot us (restart / expiry)

  const open = async () => { await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'load' }); await page.waitForSelector('.panel canvas', { timeout: 15000 }); };
  const dialogOpen = () => page.$('.dialog');
  // the locked overlay's button when signed out, otherwise the feed badge
  const openConnect = async () => { await page.evaluate(() => { const ov = [...document.querySelectorAll('.overlay-msg button')].find((x) => /Connect a broker/.test(x.textContent)); (ov ?? document.querySelector('.panel .badge')?.closest('button'))?.click(); }); await page.waitForSelector('.dialog .seg button', { timeout: 6000 }); };
  const clickText = (sel, text) => page.evaluate((s, t) => { const el = [...document.querySelectorAll(s)].find((e) => e.textContent.trim().includes(t)); if (!el) return false; el.click(); return true; }, sel, text);
  const fieldInput = async (label) => (await page.evaluateHandle((l) => { const f = [...document.querySelectorAll('.dialog .field')].find((e) => e.querySelector('label')?.textContent.trim().startsWith(l) && e.querySelector('input')); return f?.querySelector('input') ?? null; }, label)).asElement();
  const selectAllClear = async (el) => { await el.focus(); await page.keyboard.down('Control'); await page.keyboard.press('a'); await page.keyboard.up('Control'); await page.keyboard.press('Backspace'); };
  const fill = async (label, value) => { const el = await fieldInput(label); if (!el) throw new Error('no field ' + label); await selectAllClear(el); await el.type(value); };
  const dialogText = () => page.$eval('.dialog', (e) => e.innerText).catch(() => '');
  const store = () => page.evaluate(() => localStorage.getItem('zt.brokers.v1'));
  const session = async () => { for (let i = 0; ; i++) { try { return await page.evaluate(async () => (await fetch('/api/in/session', { credentials: 'same-origin' })).json()); } catch (e) { if (i >= 8) throw e; await sleep(300); } } }; // retries: the page may be mid-navigation
  // (the page's CSP forbids eval, so the predicate runs here in Node, not in the page)
  const waitSession = async (fn, ms = 8000) => { const t0 = Date.now(); for (;;) { const s = await session(); if (fn(s)) return s; if (Date.now() - t0 > ms) throw new Error('timed out waiting for session: ' + JSON.stringify(s)); await sleep(250); } };

  // ---- 1. first visit: locked overlay, Connect screen lists every broker with its own fields
  await open();
  const overlay = await page.$eval('.overlay-msg', (e) => e.innerText).catch(() => '');
  check('locked chart offers "Connect a broker"', /Connect a broker/.test(overlay), overlay.replace(/\n+/g, ' / ').slice(0, 90));
  await clickText('.overlay-msg button', 'Connect a broker');
  await page.waitForSelector('.dialog .seg button', { timeout: 5000 });
  const tabs = await page.$$eval('.dialog .seg button', (b) => b.map((x) => x.textContent.trim()));
  check('Connect screen lists Upstox, Kotak Neo, Groww and Angel One', ['Upstox', 'Kotak Neo', 'Groww', 'Angel One'].every((n) => tabs.includes(n)), tabs.join(', '));

  await clickText('.dialog .seg button', 'Kotak Neo');
  await sleep(300);
  const kLabels = await page.$$eval('.dialog .field label', (l) => l.map((x) => x.textContent.trim()));
  const need = ['mobile', 'ucc', 'mpin', 'consumer'];
  check('Kotak Neo asks for consumer key, mobile, UCC, authenticator code and MPIN', need.every((n) => kLabels.some((l) => l.toLowerCase().includes(n))) && kLabels.some((l) => /TOTP|code|authenticator/i.test(l)), kLabels.map((l) => l.slice(0, 28)).join(' | '));
  const tagsK = await page.$$eval('.dialog .ftag', (t) => t.map((x) => x.textContent.trim()));
  check('each field says whether it stays on the device or is sent to the server', tagsK.includes('sent to the server') && tagsK.length >= 4, [...new Set(tagsK)].join(' / '));
  await page.screenshot({ path: path.join(out, 'connect-kotak.png') });
  await clickText('.dialog .btn.primary', 'Connect Kotak');
  await sleep(300);
  const kErr = await dialogText();
  check('submitting an empty Kotak form shows what is missing and sends nothing', /MPIN is needed/.test(kErr) && /UCC \(client code\) is needed|UCC is needed/.test(kErr) && connects.length === 0);

  // ---- 2. Groww: paste the authenticator SECRET; the browser must send only a code
  await clickText('.dialog .seg button', 'Groww');
  await sleep(300);
  await fill('API key', KEY);
  await fill('Authenticator code', SECRET_SPACED);
  await sleep(600);
  const prev = await dialogText();
  const m = prev.match(/Code right now:\s*(\d{3}) (\d{3})/);
  check('shows today\'s authenticator code computed in the browser (matches an independent calculation)', !!m && m[1] + m[2] === totp(SECRET) || (!!m && [-30000, 30000].some((d) => m[1] + m[2] === totp(SECRET, Date.now() + d))), m ? m[1] + m[2] : 'no preview');
  await page.screenshot({ path: path.join(out, 'connect-groww-filled.png') });

  // wrong details first: a bad code is refused with the server's words and nothing is saved
  const secEl = await fieldInput('Authenticator code');
  await selectAllClear(secEl); await secEl.type('000000');
  const clicked = await clickText('.dialog .btn.primary', 'Connect Groww');
  if (process.env.DEBUG_E2E) { await sleep(1500); console.log('DEBUG clicked=%s connects=%d', clicked, connects.length, (await dialogText()).replace(/\n+/g, ' / ').match(/[^/]*(needed|look right|too long|at least)[^/]*/g)?.join(' | ')); const fv = await page.$$eval('.dialog input', (els) => els.map((e) => e.value.slice(0, 12))); console.log('DEBUG values', fv); await page.screenshot({ path: path.join(out, 'debug-wrong.png') }); }
  await page.waitForFunction(() => /Invalid TOTP|did not accept|refused|rejected/i.test(document.querySelector('.dialog')?.innerText ?? ''), { timeout: 8000 }).then(() => check('a wrong code is refused with a readable message', true)).catch(async () => check('a wrong code is refused with a readable message', false, (await dialogText()).slice(-300)));
  check('a refused login saves nothing on the device', (await store()) === null);

  // now the real secret
  await selectAllClear(secEl); await secEl.type(SECRET_SPACED);
  const before = connects.length;
  await clickText('.dialog .btn.primary', 'Connect Groww');
  await page.waitForFunction(() => !document.querySelector('.dialog'), { timeout: 10000 }).then(() => check('connecting with the secret signs in and closes the screen', true)).catch(async () => check('connecting with the secret signs in and closes the screen', false, (await dialogText()).slice(-300)));
  const body = JSON.parse(connects[connects.length - 1] ?? '{}');
  check('only a 6-digit code was sent — the authenticator secret never left the browser', connects.length === before + 1 && /^\d{6}$/.test(body.fields?.totp ?? '') && !JSON.stringify(connects).toUpperCase().includes(SECRET));
  const s1 = await session();
  check('the hub now reports a Groww session (near-live, polled)', s1.connected?.broker === 'groww' && s1.connected?.feed === 'polled', JSON.stringify(s1.connected));
  let bars = 0;
  for (let i = 0; i < 40 && bars < 5; i++) { await sleep(500); bars = await page.evaluate(() => window.__zt.bars()); } // history arrives in paced chunks
  check('the Indian chart loads through the signed-in broker', bars >= 5, `bars=${bars}`);
  const badge = await page.$eval('.panel .badge', (e) => e.textContent.trim()).catch(() => '');
  check('feed badge is no longer "login"', badge !== '' && !/login|offline/i.test(badge), badge);
  await page.screenshot({ path: path.join(out, 'connect-connected.png') });

  // ---- 3. saved on the device
  const raw1 = await store();
  const saved1 = raw1 ? JSON.parse(raw1) : null;
  const plain = saved1?.items?.groww?.plain;
  check('details were remembered on this device (API key + authenticator secret, not the one-time code)', plain?.apiKey === KEY && plain?.totp?.toUpperCase() === SECRET, plain ? Object.keys(plain).join(',') : 'nothing saved');

  // ---- 4. the server forgets the session (restart): the next visit signs in by itself
  await clearCookies();
  const c0 = connects.length;
  await open();
  await waitSession((s) => s.connected?.broker === 'groww').then(() => check('next visit signs in automatically from the saved details — no typing', true)).catch(async () => check('next visit signs in automatically from the saved details — no typing', false, JSON.stringify(await session())));
  check('exactly one automatic sign-in request was made', connects.length === c0 + 1, `requests=${connects.length - c0}`);
  const auto = JSON.parse(connects[connects.length - 1] ?? '{}');
  check('the automatic request also sends only a code, never the secret', /^\d{6}$/.test(auto.fields?.totp ?? '') && !JSON.stringify(auto).toUpperCase().includes(SECRET));

  // ---- 5. Disconnect stops automatic sign-in for this visit; saved details remain
  await page.evaluate(() => document.querySelector('.panel .badge')?.closest('button')?.click());
  await sleep(400);
  const dtext = await dialogText();
  check('Connect screen shows who is connected', /Connected: Groww/.test(dtext), dtext.slice(0, 80).replace(/\n/g, ' / '));
  await page.screenshot({ path: path.join(out, 'connect-status.png') });
  await clickText('.dialog .btn', 'Disconnect');
  await waitSession((s) => !s.connected).then(() => check('Disconnect ends the broker session', true)).catch(() => check('Disconnect ends the broker session', false));
  const c1 = connects.length;
  await sleep(3000);
  check('no automatic sign-in again after Disconnect (this visit)', connects.length === c1);
  check('saved details are still on this device after Disconnect', (await store()) !== null);

  // ---- 6. passphrase lock
  await page.keyboard.press('Escape');
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('.panel canvas');
  await sleep(1500);
  await openConnect();
  await clickText('.dialog .seg button', 'Groww');
  await sleep(400);
  const ftext = await fieldInput('API key');
  check('saved details prefill the form next time', !!ftext && (await ftext.evaluate((e) => e.value)) === KEY);
  // enable passphrase
  await clickText('.dialog .check', 'Lock saved details');
  await sleep(150);
  const pEl = await page.$('.dialog input[autocomplete="new-password"]');
  await pEl.type(PASS);
  await clickText('.dialog .btn.primary', 'with Groww'); // "Reconnect with Groww" (already signed in by itself)
  await page.waitForFunction(() => !document.querySelector('.dialog'), { timeout: 10000 }).then(() => check('connect with a passphrase lock works', true)).catch(async () => check('connect with a passphrase lock works', false, (await dialogText()).slice(-300)));
  const raw2 = await store();
  check('locked details are stored scrambled: neither the API key nor the secret appear in storage', !!raw2 && !raw2.includes(KEY) && !raw2.toUpperCase().includes(SECRET) && /"enc"/.test(raw2) && !raw2.includes(PASS));
  await clearCookies();
  const c2 = connects.length;
  await open();
  await sleep(3500);
  check('with locked details nothing signs in by itself (it needs the passphrase)', connects.length === c2);
  await openConnect();
  await page.waitForSelector('.dialog .unlock-box', { timeout: 5000 }).then(() => check('the Connect screen asks for the passphrase', true)).catch(() => check('the Connect screen asks for the passphrase', false));
  await page.screenshot({ path: path.join(out, 'connect-locked.png') });
  await page.type('.dialog .unlock-box input', 'definitely wrong pass');
  await clickText('.dialog .unlock-box .btn', 'Unlock');
  await page.waitForFunction(() => /did not open/i.test(document.querySelector('.dialog')?.innerText ?? ''), { timeout: 8000 }).then(() => check('a wrong passphrase is refused and nothing is sent', connects.length === c2)).catch(() => check('a wrong passphrase is refused and nothing is sent', false));
  await page.$eval('.dialog .unlock-box input', (e) => { e.value = ''; });
  const ub = await page.$('.dialog .unlock-box input');
  await selectAllClear(ub); await ub.type(PASS);
  await clickText('.dialog .unlock-box .btn', 'Unlock');
  await waitSession((s) => s.connected?.broker === 'groww').then(() => check('the right passphrase unlocks the details and signs in', true)).catch(async () => { check('the right passphrase unlocks the details and signs in', false, (await dialogText()).replace(/\n+/g, ' / ').slice(0, 700) + ' || connects=' + connects.length); await page.screenshot({ path: path.join(out, 'debug-unlock.png') }); });
  await sleep(500);

  // ---- 7. Forget
  if (!(await dialogOpen())) { await page.evaluate(() => document.querySelector('.panel .badge')?.closest('button')?.click()); await sleep(300); }
  await clickText('.dialog .btn', 'Forget saved details');
  await sleep(300);
  check('Forget removes the saved details from this device', (await store()) === null);

  // ---- 8. phone-sized screen
  await page.keyboard.press('Escape');
  await clearCookies();
  await page.setViewport({ width: 390, height: 780, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
  await page.reload({ waitUntil: 'load' });
  await sleep(1500);
  await openConnect();
  await clickText('.dialog .seg button', 'Kotak Neo');
  await sleep(300);
  const overflow = await page.evaluate(() => { const d = document.querySelector('.dialog'); const r = d.getBoundingClientRect(); return { w: r.width, vw: window.innerWidth, sw: document.documentElement.scrollWidth }; });
  check('on a phone the Connect screen fits the width (no sideways scrolling)', overflow.w <= overflow.vw && overflow.sw <= overflow.vw + 1, JSON.stringify(overflow));
  await page.screenshot({ path: path.join(out, 'connect-phone.png') });

  const bad = errors.filter((e) => !/ERR_TUNNEL_CONNECTION_FAILED|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|Failed to load resource|\b40[01]\b|\b429\b/.test(e));
  check('no unexpected console errors', bad.length === 0, bad.slice(0, 3).join(' | '));
} catch (e) {
  console.log('FAIL  harness error: ' + (e && e.stack ? e.stack : e));
  results.push(false);
} finally {
  await browser?.close().catch(() => {});
  try { process.kill(-hub.pid, 'SIGTERM'); } catch { hub.kill('SIGTERM'); }
}
const failed = results.filter((x) => !x).length;
console.log(failed ? `\n${failed} check(s) failed` : `\nall ${results.length} checks passed`);
if (failed) console.log('--- hub log ---\n' + hubLog.slice(-1500));
process.exit(failed ? 1 : 0);
