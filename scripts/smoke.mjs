// Browser smoke test: serves ./dist, opens the app on the SIMULATED feed in headless Chrome, takes screenshots.
// Usage: node scripts/smoke.mjs [outDir]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const root = path.resolve('dist');
const out = path.resolve(process.argv[2] ?? 'scripts/out');
fs.mkdirSync(out, { recursive: true });
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2', '.svg': 'image/svg+xml' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p === '/') p = '/index.html';
  const f = path.join(root, p);
  if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) {
    if (p.startsWith('/api') || p === '/ws') { res.writeHead(404); return res.end('no hub'); }
    res.writeHead(404); return res.end('nf');
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(f)] ?? 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(4173, r));

const ws = (layout, panels, extra = {}) => ({
  v: 1, layout, panels, active: panels[0].id,
  sync: { crosshair: true, time: false, symbol: false, interval: false }, theme: 'dark', tz: 'Asia/Kolkata',
  watchlist: ['SIM:DEMO', 'SIM:VOLATILE', 'SIM:INDEX'], magnet: 'weak', ...extra,
});
const panel = (id, sym, iv = '5m', extra = {}) => ({ id, symbolId: sym, interval: iv, chartType: 'candles', scale: 'normal', showVolume: true, indicators: [], volumeProfile: false, heatmap: false, ...extra });

const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: 'new', args: ['--no-sandbox', '--disable-gpu'] });
const errors = [];
async function open(name, viewport, workspace) {
  const page = await browser.newPage();
  await page.setViewport(viewport);
  page.on('pageerror', (e) => errors.push(`[${name}] pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error') errors.push(`[${name}] console: ${m.text()}`); });
  await page.evaluateOnNewDocument((w) => { localStorage.setItem('zt.workspace.v1', JSON.stringify(w)); }, workspace);
  await page.goto('http://localhost:4173/', { waitUntil: 'load' });
  await page.waitForSelector('.panel canvas', { timeout: 15000 });
  await new Promise((r) => setTimeout(r, 2500));
  return page;
}

const inds = [
  { uid: 'i1', defId: 'ema', inputs: { length: 21 }, visible: true },
  { uid: 'i2', defId: 'bbands', inputs: {}, visible: true },
  { uid: 'i3', defId: 'rsi', inputs: {}, visible: true },
];
const p1 = await open('desktop', { width: 1440, height: 900, deviceScaleFactor: 1 }, ws('1', [panel('a', 'SIM:DEMO', '5m', { indicators: inds })]));
await p1.screenshot({ path: path.join(out, 'desktop.png') });
const info = await p1.evaluate(() => ({
  panels: document.querySelectorAll('.panel').length,
  canvases: document.querySelectorAll('.panel canvas').length,
  legend: document.querySelector('.legend')?.textContent?.slice(0, 160),
  badge: document.querySelector('.badge')?.textContent,
  simTag: !!document.querySelector('.sim-tag'),
  logo: !!document.querySelector('a[href*="tradingview"]'),
}));
console.log('desktop', JSON.stringify(info));

const p2 = await open('multi', { width: 1440, height: 900, deviceScaleFactor: 1 }, ws('4', [panel('a', 'SIM:DEMO', '5m'), panel('b', 'SIM:VOLATILE', '15m', { chartType: 'heikin' }), panel('c', 'SIM:INDEX', '1h', { chartType: 'area' }), panel('d', 'SIM:DEMO', '1d', { chartType: 'hollow' })]));
await p2.screenshot({ path: path.join(out, 'multi.png') });

const p3 = await open('mobile', { width: 390, height: 844, deviceScaleFactor: 2, isMobile: true, hasTouch: true }, ws('1', [panel('a', 'SIM:DEMO', '15m', { indicators: inds.slice(0, 1) })]));
await p3.screenshot({ path: path.join(out, 'mobile.png') });

console.log(errors.length ? 'ERRORS:\n' + [...new Set(errors)].join('\n') : 'no console/page errors');
await browser.close();
server.close();
process.exit(errors.length ? 1 : 0);
