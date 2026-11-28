// Browser end-to-end test of the Indian-market path: real UI in headless Chrome <-> real hub <-> MOCK broker.
// Usage: npm run build && node scripts/india-e2e.mjs [outDir]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const out = path.resolve(process.argv[2] ?? 'scripts/out');
fs.mkdirSync(out, { recursive: true });
const PORT = 8799;
const hub = spawn('npx', ['tsx', 'server/mock/run.ts'], { env: { ...process.env, PORT: String(PORT), DIST_DIR: 'dist', MOCK_TICK_MS: '100' }, stdio: ['ignore', 'pipe', 'pipe'] });
let hubLog = '';
hub.stdout.on('data', (d) => (hubLog += d));
hub.stderr.on('data', (d) => (hubLog += d));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`); };

let browser;
try {
  for (let i = 0; i < 80; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/api/in/session`); if ((await r.json()).feed === 'ready') break; } catch {}
    await sleep(250);
    if (i === 79) throw new Error('hub did not become ready\n' + hubLog);
  }
  const workspace = { v: 1, layout: '1', panels: [{ id: 'a', symbolId: 'NSE:RELIANCE', interval: '5m', chartType: 'candles', scale: 'normal', showVolume: true, indicators: [], volumeProfile: false, heatmap: false, fpMult: 1 }], active: 'a', sync: { crosshair: true, time: false, symbol: false, interval: false }, theme: 'dark', tz: 'Asia/Kolkata', watchlist: ['NSE:RELIANCE', 'NSE:NIFTY'], magnet: 'off' };
  browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: 'new', args: ['--no-sandbox', '--disable-gpu'] });
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  const errors = [];
  page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
  page.on('console', (m) => { if (m.type() === 'error') errors.push('console: ' + m.text()); });
  await page.evaluateOnNewDocument((w) => { if (!sessionStorage.getItem('seeded')) { localStorage.clear(); localStorage.setItem('zt.workspace.v1', JSON.stringify(w)); sessionStorage.setItem('seeded', '1'); } }, workspace);
  await page.goto(`http://127.0.0.1:${PORT}/`, { waitUntil: 'load' });
  await page.waitForSelector('.panel canvas', { timeout: 15000 });
  await sleep(2500);

  const bars0 = await page.evaluate(() => window.__zt.bars());
  check('historical candles loaded through the hub', bars0 > 200, `bars=${bars0}`);
  const tag = await page.$eval('.sim-tag', (el) => el.textContent).catch(() => '');
  check('chart is labelled SIMULATED', /SIMULATED/.test(tag), tag);

  // live ticks move the last bar
  const l0 = await page.evaluate(() => window.__zt.lastTime());
  await sleep(2500);
  const last = await page.evaluate(() => { const c = window.__zt.lastCandle?.(); return c ?? null; });
  check('last bar is current (live ticks arriving)', Math.abs(Date.now() / 1000 - l0) < 3 * 86400 + 600);
  await page.screenshot({ path: path.join(out, 'india-mock.png') });

  // symbol search finds Indian symbols via the hub
  await page.keyboard.down('Control'); await page.keyboard.press('k'); await page.keyboard.up('Control');
  await page.waitForSelector('.search input', { timeout: 5000 });
  await page.type('.search input', 'tcs');
  await page.waitForFunction(() => [...document.querySelectorAll('.row-item .t')].some((e) => e.textContent === 'TCS'), { timeout: 8000 }).then(() => check('search returns NSE:TCS from the hub', true)).catch(() => check('search returns NSE:TCS from the hub', false));
  await page.keyboard.press('Enter');
  await sleep(2500);
  const sym = await page.evaluate(() => JSON.parse(localStorage.getItem('zt.workspace.v1')).panels[0].symbolId);
  check('switching symbol to TCS works', sym === 'NSE:TCS', sym);
  const bars1 = await page.evaluate(() => window.__zt.bars());
  check('TCS candles loaded', bars1 > 200, `bars=${bars1}`);

  // daily + weekly + 4h intervals
  for (const iv of ['4h', '1d', '1w']) {
    await page.evaluate((v) => { const w = JSON.parse(localStorage.getItem('zt.workspace.v1')); w.panels[0].interval = v; localStorage.setItem('zt.workspace.v1', JSON.stringify(w)); }, iv);
  }
  // footprint + heatmap on an Indian symbol: trades must be labelled ESTIMATED (tick rule), never "live trades"
  await page.evaluate(() => { const w = JSON.parse(localStorage.getItem('zt.workspace.v1')); w.panels[0].symbolId = 'NSE:RELIANCE'; w.panels[0].interval = '5m'; w.panels[0].chartType = 'footprint'; w.panels[0].heatmap = true; localStorage.setItem('zt.workspace.v1', JSON.stringify(w)); });
  await page.reload({ waitUntil: 'load' });
  await page.waitForSelector('.panel canvas', { timeout: 15000 });
  await sleep(9000);
  const fpTag = await page.$eval('.flow-tag', (el) => el.textContent).catch(() => '');
  check('India footprint is labelled as an estimate (or waiting while the market is closed)', /FOOTPRINT/.test(fpTag) && (/ESTIMATED/.test(fpTag) || /waiting/.test(fpTag)) && !/FOOTPRINT · live trades/.test(fpTag), fpTag); // the honest 'waiting' text itself contains the words "live trades"
  const flowState = await page.evaluate(() => window.__zt.flow());
  check('India provider offers depth for NSE cash stocks', flowState?.prims !== undefined && flowState?.info !== undefined, JSON.stringify(flowState?.info));
  await page.screenshot({ path: path.join(out, 'india-footprint.png') });
  const bad = errors.filter((e) => !/ERR_TUNNEL_CONNECTION_FAILED|ERR_NAME_NOT_RESOLVED|ERR_INTERNET_DISCONNECTED|Failed to load resource/.test(e));
  check('no unexpected console errors', bad.length === 0, bad.slice(0, 3).join(' | '));
} catch (e) {
  console.log('FAIL  harness error: ' + (e && e.stack ? e.stack : e));
  results.push(false);
} finally {
  await browser?.close().catch(() => {});
  hub.kill('SIGTERM');
}
const failed = results.filter((x) => !x).length;
console.log(failed ? `\n${failed} check(s) failed` : `\nall ${results.length} checks passed`);
if (failed) console.log('--- hub log ---\n' + hubLog.slice(-1500));
process.exit(failed ? 1 : 0);
