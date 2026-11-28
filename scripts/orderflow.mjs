// Browser test of the order-flow layers on the SIMULATED feed: footprint, volume profile, depth heatmap and SMC shapes.
// Usage: npm run build && node scripts/orderflow.mjs [outDir]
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
  if (!f.startsWith(root) || !fs.existsSync(f) || fs.statSync(f).isDirectory()) { res.writeHead(404); return res.end('nf'); }
  res.writeHead(200, { 'content-type': MIME[path.extname(f)] ?? 'application/octet-stream' });
  fs.createReadStream(f).pipe(res);
});
await new Promise((r) => server.listen(4175, r));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`); };
const ws = (panels) => ({ v: 1, layout: '1', panels, active: panels[0].id, sync: { crosshair: true, time: false, symbol: false, interval: false }, theme: 'dark', tz: 'UTC', watchlist: ['SIM:DEMO'], magnet: 'off' });
const panel = (extra) => ({ id: 'a', symbolId: 'SIM:DEMO', interval: '1m', chartType: 'candles', scale: 'normal', showVolume: true, indicators: [], volumeProfile: false, heatmap: false, fpMult: 1, ...extra });

const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: 'new', args: ['--no-sandbox', '--disable-gpu'] });
const errors = [];
async function open(name, workspace) {
  const page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 900 });
  page.on('pageerror', (e) => errors.push(`[${name}] pageerror: ${e.message}`));
  page.on('console', (m) => { if (m.type() === 'error' && !/ERR_TUNNEL|Failed to load resource/.test(m.text())) errors.push(`[${name}] console: ${m.text()}`); });
  await page.evaluateOnNewDocument((w) => { localStorage.setItem('zt.workspace.v1', JSON.stringify(w)); }, workspace);
  await page.goto('http://localhost:4175/', { waitUntil: 'load' });
  await page.waitForSelector('.panel canvas', { timeout: 15000 });
  await sleep(1500);
  return page;
}
/** fraction of non-background pixels inside the chart pane, plus how many distinct colours: a cheap "something was drawn" probe */
async function paneStats(page) {
  return page.evaluate(() => {
    const cvs = [...document.querySelectorAll('.chart-host canvas')];
    let best = null;
    for (const c of cvs) if (!best || c.width * c.height > best.width * best.height) best = c;
    const tmp = document.createElement('canvas');
    tmp.width = best.width; tmp.height = best.height;
    const cx = tmp.getContext('2d');
    // composite every chart canvas (LWC uses stacked canvases for the pane and the price scale)
    for (const c of cvs) if (c.width === best.width && c.height === best.height) cx.drawImage(c, 0, 0);
    const d = cx.getImageData(0, 0, tmp.width, tmp.height).data;
    const seen = new Set();
    for (let i = 0; i < d.length; i += 4 * 37) seen.add((d[i] >> 4) << 8 | (d[i + 1] >> 4) << 4 | (d[i + 2] >> 4));
    let heat = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i + 2] > d[i + 1] && d[i + 2] > 90 && d[i + 2] > d[i] + 40) heat++;
    return { w: tmp.width, h: tmp.height, colours: seen.size, heat };
  });
}

try {
  // ---- 1. footprint on the simulated feed
  const a = await open('footprint', ws([panel({ chartType: 'footprint', volumeProfile: false })]));
  await sleep(12000); // trades accumulate while the chart is open
  const tag = await a.$eval('.flow-tag', (el) => el.textContent).catch(() => '');
  check('footprint shows its honest status line', /FOOTPRINT/.test(tag), tag);
  check('footprint received live trades', /live trades/.test(tag) && /\d+ trades/.test(tag), tag);
  await a.screenshot({ path: path.join(out, 'of-footprint-default.png') });

  // zoom in hard so cells get wide enough for numbers
  await a.evaluate(() => window.__zt.showLastBars(9));
  await sleep(1200);
  await a.screenshot({ path: path.join(out, 'of-footprint-zoomed.png') });
  const st = await paneStats(a);
  check('footprint pane painted many colours when zoomed', st.colours > 12, JSON.stringify(st));

  // menu offers finer/coarser rows only for footprint
  await a.click('.panel-head .ibtn[aria-label="Chart settings"]');
  await sleep(300);
  const menu = await a.evaluate(() => document.body.innerText);
  check('settings menu has footprint row sizes', /footprint rows/i.test(menu) && /Coarser/.test(menu));
  check('settings menu has volume profile + heatmap toggles', /Volume profile/.test(menu) && /Depth heatmap/.test(menu));
  await a.keyboard.press('Escape');
  await a.close();

  // ---- 2. heatmap + volume profile on a candle chart
  const b = await open('heatmap', ws([panel({ heatmap: true, volumeProfile: true })]));
  await sleep(45000);
  await b.evaluate(() => window.__zt.showLastBars(14));
  await sleep(800);
  const tagB = await b.$eval('.flow-tag', (el) => el.textContent).catch(() => '');
  check('heatmap status line appears', /HEATMAP/.test(tagB), tagB);
  await b.screenshot({ path: path.join(out, 'of-heatmap-vp.png') });
  console.log('heat debug:', JSON.stringify(await b.evaluate(() => window.__zt.flow())));
  const stB = await paneStats(b);
  check('heatmap + profile painted the pane', stB.colours > 12, JSON.stringify(stB));
  check('heatmap pixels are on screen (blue/cyan cells)', stB.heat > 100, `heat pixels=${stB.heat}`);
  await b.close();

  // ---- 3. SMC indicators draw shapes
  const c = await open('smc', ws([panel({ interval: '5m', indicators: [
    { uid: 's1', defId: 'smc_structure', inputs: {}, visible: true },
    { uid: 's2', defId: 'smc_fvg', inputs: {}, visible: true },
    { uid: 's3', defId: 'smc_ob', inputs: {}, visible: true },
  ] })]));
  await sleep(2500);
  await c.screenshot({ path: path.join(out, 'of-smc.png') });
  const legend = await c.evaluate(() => document.querySelector('.legend')?.innerText ?? '');
  check('SMC indicators are listed in the legend', /Smart|SMC|Structure|FVG|Order/i.test(legend), legend.replace(/\n/g, ' | ').slice(0, 140));
  const stC = await paneStats(c);
  check('SMC pane painted', stC.colours > 8, JSON.stringify(stC));
  await c.close();
} catch (e) {
  check('script ran to the end', false, String(e));
}

console.log('\nbrowser errors:', errors.length ? '\n  ' + errors.join('\n  ') : 'none');
check('no page errors', errors.length === 0);
await browser.close();
server.close();
process.exit(results.every(Boolean) ? 0 : 1);
