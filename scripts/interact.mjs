// Browser interaction test: drawing tools, undo/redo, panning, dialogs, replay. Usage: node scripts/interact.mjs [outDir]
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import puppeteer from 'puppeteer-core';

const root = path.resolve('dist');
const out = path.resolve(process.argv[2] ?? 'scripts/out');
fs.mkdirSync(out, { recursive: true });
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.woff2': 'font/woff2' };
const server = http.createServer((req, res) => {
  let p = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  if (p === '/') p = '/index.html';
  const f = path.join(root, p);
  if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('nf'); }
  res.writeHead(200, { 'content-type': MIME[path.extname(f)] ?? 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(4174, r));

const workspace = { v: 1, layout: '1', panels: [{ id: 'a', symbolId: 'SIM:DEMO', interval: '5m', chartType: 'candles', scale: 'normal', showVolume: true, indicators: [], volumeProfile: false, heatmap: false }], active: 'a', sync: { crosshair: true, time: false, symbol: false, interval: false }, theme: 'dark', tz: 'Asia/Kolkata', watchlist: ['SIM:DEMO'], magnet: 'off' };
const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: 'new', args: ['--no-sandbox', '--disable-gpu'] });
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 900 });
const errors = [];
page.on('pageerror', (e) => errors.push('pageerror: ' + e.message));
// expected on this plain static server: no hub (/api/in/* → 404) and Binance blocked by the sandbox network (ERR_TUNNEL)
page.on('console', (m) => { if (m.type() === 'error' && !/ERR_TUNNEL|Failed to load resource/.test(m.text())) errors.push('console: ' + m.text()); });
page.on('dialog', (d) => d.accept());
await page.evaluateOnNewDocument((w) => { if (!sessionStorage.getItem('seeded')) { localStorage.clear(); localStorage.setItem('zt.workspace.v1', JSON.stringify(w)); sessionStorage.setItem('seeded', '1'); } }, workspace);
await page.goto('http://localhost:4174/', { waitUntil: 'load' });
await page.waitForSelector('.panel canvas');
await new Promise((r) => setTimeout(r, 2000));

const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const host = await (await page.$('.panel-body .chart-host')).boundingBox();
const at = (x, y) => ({ x: host.x + x, y: host.y + y });
const drawings = () => page.evaluate(() => JSON.parse(localStorage.getItem('zt.draw.v1.SIM:DEMO') || '[]'));
const tool = async (label) => { await page.click(`button[aria-label="${label}"]`); await sleep(80); };

// ---- trendline by click-drag
await tool('Trend line');
let a = at(250, 300), b = at(520, 200);
await page.mouse.move(a.x, a.y); await page.mouse.down(); await page.mouse.move((a.x + b.x) / 2, (a.y + b.y) / 2, { steps: 5 }); await page.mouse.move(b.x, b.y, { steps: 5 }); await page.mouse.up();
await sleep(300);
let d = await drawings();
check('trendline created by drag', d.length === 1 && d[0].tool === 'trendline' && d[0].points.length === 2, JSON.stringify(d[0]?.points));
check('tool returns to cursor after drawing', await page.$eval('button[aria-label="Cursor"]', (el) => el.getAttribute('aria-pressed') === 'true'));
check('style bar appears for the selection', !!(await page.$('.draw-bar')));

// ---- horizontal line by click
await tool('Horizontal line');
a = at(400, 350); await page.mouse.click(a.x, a.y); await sleep(300);
d = await drawings();
check('hline created by click', d.length === 2 && d[1].tool === 'hline');

// ---- fib by click-click
await tool('Fib retracement');
a = at(180, 420); b = at(380, 250);
await page.mouse.click(a.x, a.y); await sleep(100); await page.mouse.move(b.x - 40, b.y - 10, { steps: 4 }); await page.mouse.click(b.x, b.y); await sleep(300);
d = await drawings();
check('fib created by click-click', d.length === 3 && d[2].tool === 'fib');

// ---- long position (single click) and rectangle
await tool('Long position');
a = at(650, 330); await page.mouse.click(a.x, a.y); await sleep(300);
d = await drawings();
check('long position has entry/stop/target', d.length === 4 && d[3].tool === 'long' && d[3].points.length === 3 && d[3].points[1].p < d[3].points[0].p && d[3].points[2].p > d[3].points[0].p);
await tool('Measure');
a = at(300, 150); b = at(450, 120);
await page.mouse.move(a.x, a.y); await page.mouse.down(); await page.mouse.move(b.x, b.y, { steps: 8 }); await page.mouse.up(); await sleep(300);
d = await drawings();
check('measure created', d.length === 5);
await page.keyboard.press('Escape'); await sleep(100);
await page.screenshot({ path: path.join(out, 'drawings.png') });

// ---- panning on empty space still works with the cursor tool
const r0 = await page.evaluate(() => window.__zt.range());
a = at(850, 60); b = at(650, 60);
await page.mouse.move(a.x, a.y); await page.mouse.down(); await page.mouse.move(b.x, b.y, { steps: 10 }); await page.mouse.up(); await sleep(300);
const r1 = await page.evaluate(() => window.__zt.range());
check('dragging empty space pans the chart', r0 && r1 && r1.from > r0.from, `${r0?.from} → ${r1?.from}`);
check('panning did not create/move drawings', (await drawings()).length === 5);

// ---- select + move a drawing (hline: drag changes only price)
const before = (await drawings()).find((x) => x.tool === 'hline').points[0].p;
// hline y: derive from its price by screenshot-free approach: click where we created it (price axis unchanged by horizontal pan)
// aim at the line's CURRENT y: the autoscaled price axis moves when the visible bars change, so a fixed pixel is unreliable
const hy = await page.evaluate((p) => window.__zt.priceY(p), before);
a = at(400, hy);
await page.mouse.move(a.x, a.y); await page.mouse.down(); await page.mouse.move(a.x, a.y - 60, { steps: 6 }); await page.mouse.up(); await sleep(300);
const after = (await drawings()).find((x) => x.tool === 'hline').points[0].p;
check('dragging the hline changes its price', after > before, `${before} → ${after}`);

// ---- undo / redo
const n0 = (await drawings()).length;
await page.keyboard.down('Control'); await page.keyboard.press('z'); await page.keyboard.up('Control'); await sleep(250);
const afterUndo = (await drawings()).find((x) => x.tool === 'hline').points[0].p;
check('Ctrl+Z undoes the move', Math.abs(afterUndo - before) < 1e-6, `${afterUndo}`);
await page.keyboard.down('Control'); await page.keyboard.down('Shift'); await page.keyboard.press('z'); await page.keyboard.up('Shift'); await page.keyboard.up('Control'); await sleep(250);
check('Ctrl+Shift+Z redoes it', Math.abs((await drawings()).find((x) => x.tool === 'hline').points[0].p - after) < 1e-6);

// ---- delete selected via keyboard (hline is selected after the drag)
await page.keyboard.press('Delete'); await sleep(250);
check('Delete removes the selected drawing', (await drawings()).length === n0 - 1);

// ---- survives reload
await page.reload({ waitUntil: 'load' }); await page.waitForSelector('.panel canvas'); await sleep(1500);
check('drawings persist across reload', (await drawings()).length === n0 - 1);
await page.screenshot({ path: path.join(out, 'after-reload.png') });

// ---- dialogs
await page.keyboard.down('Control'); await page.keyboard.press('k'); await page.keyboard.up('Control'); await sleep(400);
check('Ctrl+K opens search', !!(await page.$('.dialog .search input')));
await page.keyboard.type('vol'); await sleep(900);
const rows = await page.$$eval('.dialog .row-item', (els) => els.length);
check('search finds demo symbols', rows >= 1, `${rows} rows`);
await page.screenshot({ path: path.join(out, 'search.png') });
await page.keyboard.press('Enter'); await sleep(900);
check('picking a symbol switches the chart', (await page.$eval('.symbtn span', (e) => e.textContent)) === 'VOLATILE');

await page.click('button[title="Indicators"]'); await sleep(400);
await page.type('.dialog .search input', 'macd'); await sleep(200);
await page.click('.dialog .row-item'); await sleep(900);
check('adding an indicator creates a pane', (await page.$$eval('.panel canvas', (c) => c.length)) > 11 || (await page.$eval('.legend', (e) => e.textContent.includes('MACD'))));
await page.screenshot({ path: path.join(out, 'indicators.png') });
await page.keyboard.press('Escape'); await sleep(300);

await page.click('button[aria-label="Create alert"], .panel-head button[title="Create alert"]'); await sleep(400);
check('alert dialog opens with price prefilled', Number(await page.$eval('.dialog input[type=number]', (e) => e.value)) > 0);
await page.screenshot({ path: path.join(out, 'alert.png') });
await page.click('.dialog .btn.primary'); await sleep(500);
check('alert created and listed', (await page.evaluate(() => JSON.parse(localStorage.getItem('zt.alerts.v1') || '[]').length)) === 1);

// ---- replay
await page.click('button[title="Bar replay"]'); await sleep(300);
a = at(500, 300); await page.mouse.move(a.x, a.y); await sleep(100); await page.mouse.down(); await sleep(60); await page.mouse.up(); await sleep(600);
const rp = await page.evaluate(() => window.__zt.replay());
check('replay starts from the clicked bar', rp && rp.active, JSON.stringify(rp));
await page.screenshot({ path: path.join(out, 'replay.png') });

console.log(errors.length ? 'ERRORS:\n' + [...new Set(errors)].join('\n') : 'no console/page errors');
await browser.close(); server.close();
process.exit(results.every(Boolean) && errors.length === 0 ? 0 : 1);
