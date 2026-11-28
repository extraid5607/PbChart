// Real-browser security + correctness test of the indicator script sandbox (headless Chrome).
// Usage: node scripts/test-sandbox.mjs        (no build needed; bundles the sandbox with esbuild)
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';
import puppeteer from 'puppeteer-core';

const ROOT = path.resolve('.');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zt-sandbox-'));

// ---- bundles
const stub = { name: 'stub-virtual', setup(b) { b.onResolve({ filter: /^virtual:sandbox-worker-source$/ }, () => ({ path: 'virtual', namespace: 'stub' })); b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({ contents: "export default '';", loader: 'js' })); } };
const pageJs = (await build({ entryPoints: [path.join(ROOT, 'scripts/sandbox-test-page.ts')], bundle: true, format: 'iife', platform: 'browser', target: 'es2022', write: false, plugins: [stub], logLevel: 'silent' })).outputFiles[0].text;
const workerJs = (await build({ entryPoints: [path.join(ROOT, 'src/ai/sandbox/workerEntry.ts')], bundle: true, format: 'iife', platform: 'browser', target: 'es2022', minify: true, write: false, logLevel: 'silent' })).outputFiles[0].text;
const rawPlugin = { name: 'no-shadow', setup(b) { b.onLoad({ filter: /workerEntry\.ts$/ }, (a) => ({ contents: fs.readFileSync(a.path, 'utf8').replace('const BLOCKED = [', 'const BLOCKED: readonly string[] = [] as const;\nconst _UNUSED = ['), loader: 'ts', resolveDir: path.dirname(a.path) })); } };
const workerRawJs = (await build({ entryPoints: [path.join(ROOT, 'src/ai/sandbox/workerEntry.ts')], bundle: true, format: 'iife', platform: 'browser', target: 'es2022', minify: true, write: false, logLevel: 'silent', plugins: [rawPlugin] })).outputFiles[0].text;
const taFile = path.join(tmp, 'ta.mjs');
await build({ entryPoints: [path.join(ROOT, 'src/indicators/ta.ts')], bundle: true, format: 'esm', platform: 'node', outfile: taFile, logLevel: 'silent' });
const { ta } = await import(taFile);
const SANDBOX_CSP = "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; worker-src blob:; connect-src 'none'; img-src 'none'; style-src 'none'; font-src 'none'; media-src 'none'; object-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors 'self'";
const sandboxHtml = fs.readFileSync(path.join(ROOT, 'public/sandbox.html'), 'utf8');

// ---- server: strict parent CSP like the hub's, the sandbox page with its own CSP header, and a /secret endpoint that counts hits
let secretHits = 0;
const server = http.createServer((req, res) => {
  const p = new URL(req.url, 'http://x').pathname;
  if (p === '/secret') { secretHits++; res.writeHead(200, { 'content-type': 'text/plain', 'access-control-allow-origin': '*' }); return res.end('top secret'); }
  if (p === '/sandbox.html') { res.writeHead(200, { 'content-type': 'text/html', 'content-security-policy': SANDBOX_CSP }); return res.end(sandboxHtml); }
  if (p === '/page.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(pageJs); }
  if (p === '/sandbox-meta-only.html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(sandboxHtml); } // no CSP header: only the page's own <meta>
  if (p === '/sandbox-nocsp.html') { res.writeHead(200, { 'content-type': 'text/html' }); return res.end(sandboxHtml.replace(/<meta http-equiv="Content-Security-Policy"[^>]*>/, '')); }
  if (p === '/worker-raw.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(workerRawJs); }
  if (p === '/worker.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(workerJs); }
  if (p === '/') {
    res.writeHead(200, {
      'content-type': 'text/html',
      'set-cookie': 'session=SUPER_SECRET_COOKIE; Path=/',
      // same shape as the hub's app-wide policy: this is what a srcdoc iframe would have inherited
      'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; worker-src 'self' blob:; frame-src 'self' blob:; object-src 'none'",
    });
    return res.end('<!doctype html><title>t</title><script src="/page.js"></script>');
  }
  res.writeHead(404); res.end();
});
await new Promise((r) => server.listen(4180, r));

// ---- helpers
const results = [];
const check = (name, ok, extra = '') => { results.push(ok); console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${extra ? '  — ' + extra : ''}`); };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function candles(n, seed = 7) {
  let x = seed, price = 100;
  const rnd = () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 4294967296);
  const o = { t: [], o: [], h: [], l: [], c: [], v: [] };
  for (let i = 0; i < n; i++) {
    const open = price, close = open + (rnd() - 0.5) * 2, hi = Math.max(open, close) + rnd(), lo = Math.min(open, close) - rnd();
    o.t.push(1700000000 + i * 300); o.o.push(open); o.h.push(hi); o.l.push(lo); o.c.push(close); o.v.push(100 + Math.floor(rnd() * 900));
    price = close;
  }
  return o;
}

const browser = await puppeteer.launch({ executablePath: '/usr/bin/google-chrome', headless: 'new', args: ['--no-sandbox'] });
const page = await browser.newPage();
const consoleErrors = [];
page.on('console', (m) => { if (m.type() === 'error') consoleErrors.push(m.text()); });
page.on('pageerror', (e) => consoleErrors.push('pageerror: ' + e.message));
await page.goto('http://localhost:4180/', { waitUntil: 'load' });
await page.evaluate(() => { localStorage.setItem('app-secret', 'LOCALSTORAGE_SECRET'); });
await page.waitForFunction('window.ready === true', { timeout: 10000 });

const run = (src, c, inputs = {}, timeout, which = 'full') => page.evaluate((s, cc, inp, to, w) => window.runPlain(s, cc, inp, to, w), src, c, inputs, timeout, which);
const describe = (src, timeout) => page.evaluate((s, to) => window.describePlain(s, to), src, timeout);
const same = (a, b) => (a === null || Number.isNaN(a) ? (b === null || Number.isNaN(b)) : Math.abs(a - b) < 1e-9);

try {
  // 1. a normal script returns the same numbers as ta.rsi in Node
  const c500 = candles(500);
  const rsiSrc = `indicator({ name: 'My RSI', overlay: false,
    inputs: [{ key: 'len', label: 'Length', type: 'int', default: 14, min: 2, max: 200 }],
    compute({ candles, inputs, ta }) {
      const r = ta.rsi(candles.c, inputs.len);
      return { plots: [{ id: 'rsi', title: 'RSI', data: r, color: '#a855f7', style: 'line', width: 2 }], hlines: [{ value: 70, color: '#888', style: 'dashed' }] };
    } });`;
  const d = await describe(rsiSrc);
  check('describe returns name/overlay/inputs', d.ok && d.name === 'My RSI' && d.overlay === false && d.inputs.length === 1 && d.inputs[0].key === 'len', JSON.stringify(d).slice(0, 120));
  const r1 = await run(rsiSrc, c500, { len: 14 });
  const expect14 = ta.rsi(Float64Array.from(c500.c), 14);
  let equal = r1.ok && r1.result.plots.length === 1 && r1.result.plots[0].data.length === 500;
  if (equal) for (let i = 0; i < 500; i++) if (!same(r1.result.plots[0].data[i], expect14[i])) { equal = false; break; }
  check('RSI plot has 500 values equal to ta.rsi computed in Node', equal, r1.ok ? '' : r1.error);
  const r2 = await run(rsiSrc, c500, { len: 5 });
  const expect5 = ta.rsi(Float64Array.from(c500.c), 5);
  check('inputs reach the script (len=5 differs from len=14 and matches Node)', r2.ok && same(r2.result.plots[0].data[300], expect5[300]) && Math.abs(r2.result.plots[0].data[300] - expect14[300]) > 1e-6);

  // 2. network is blocked. The server-side hit counter is the ground truth. The same attack runs against four sandboxes, so we learn
  //    WHICH wall stops it: CSP + shadowed globals (ships), CSP only, shadowed globals only, and neither (positive control).
  const U = 'http://localhost:4180/secret';
  const attack = `indicator({ name: 'attack', overlay: true, compute({ candles }) {
    const U = ${JSON.stringify(U)};
    const out = [];
    const g = (function () {}).constructor('return this')();             // the classic escape to the global object
    const tries = {
      fetch: () => fetch(U), 'g.fetch': () => g.fetch(U), xhr: () => { const x = new XMLHttpRequest(); x.open('GET', U); x.send(); },
      'g.xhr': () => { const x = new g.XMLHttpRequest(); x.open('GET', U); x.send(); }, ws: () => new WebSocket('ws://localhost:4180/secret'),
      es: () => new EventSource(U), beacon: () => navigator.sendBeacon(U, 'x'), 'g.beacon': () => g.navigator.sendBeacon(U, 'x'),
      importScripts: () => importScripts(U), 'g.imp': () => g.importScripts(U), worker: () => new Worker(U),
      dynImport: () => import(U), fnImport: () => new Function('u', 'return import(u)')(U),
      ext: () => fetch('https://example.com/'),
    };
    for (const k of Object.keys(tries)) { try { const r = tries[k](); if (r && r.catch) r.catch(() => {}); out.push(k + '=RAN'); } catch (e) { out.push(k + '=no'); } }
    const reach = 'reachable=' + ['document', 'localStorage', 'sessionStorage', 'window', 'parent', 'top', 'opener', 'frames', 'chrome'].filter((k) => typeof g[k] !== 'undefined').join(',');
    const shapes = [{ kind: 'label', t: candles.t[0], p: candles.c[0], text: reach }];
    for (let i = 0; i < out.length; i += 4) shapes.push({ kind: 'label', t: candles.t[0], p: candles.c[0], text: out.slice(i, i + 4).join(' ') });
    return { plots: [], shapes };
  } });`;
  const attackWith = async (which) => {
    secretHits = 0;
    const r = await run(attack, candles(50), {}, 4000, which);
    await sleep(1200); // let any request that slipped through reach the server
    return { r, hits: secretHits, labels: r.ok ? r.result.shapes.map((x) => x.text) : [] };
  };
  const full = await attackWith('full');
  check('attack script ran in the shipped sandbox', full.r.ok, full.r.ok ? '' : full.r.error);
  check('SHIPPED (CSP + shadowed globals): NO request reached the server', full.hits === 0, `hits=${full.hits}`);
  console.log('        per-API (shipped): ' + full.labels.slice(1).join(' | '));
  check('no document / localStorage / sessionStorage / window / parent / top reachable', full.labels[0] === 'reachable=', full.labels[0]);
  const cspOnly = await attackWith('cspOnly');
  check('CSP ALONE (nothing removed from the worker) also stops every request', cspOnly.r.ok && cspOnly.hits === 0, `hits=${cspOnly.hits}`);
  console.log('        per-API (CSP only): ' + cspOnly.labels.slice(1).join(' | '));
  const metaOnly = await attackWith('metaOnly');
  check('STATIC HOSTING (the page\'s <meta> CSP only, no header, nothing shadowed) also stops every request', metaOnly.r.ok && metaOnly.hits === 0, `hits=${metaOnly.hits}`);
  const noWalls = await attackWith('none');
  check('CONTROL: with neither wall the same attack DOES reach the server (so the test can detect a leak)', noWalls.r.ok && noWalls.hits > 0, `hits=${noWalls.hits}`);
  const shadowOnly = await attackWith('shadowOnly');
  console.log(`        shadowed globals WITHOUT the CSP: ${shadowOnly.hits} request(s) reached the server (${shadowOnly.hits === 0 ? 'globals alone were enough here' : 'so the CSP is the load-bearing wall, the shadowing is only defence in depth'})`);
  const cookieProbe = await run(`indicator({ name: 'c', overlay: true, compute({ candles }) { const g = (function () {}).constructor('return this')(); const hit = JSON.stringify(Object.keys(g)).includes('SUPER_SECRET') || String(g.document && g.document.cookie).includes('SUPER'); return { plots: [{ id: 'x', title: 'x', data: Array.from(candles.c, () => hit ? 1 : 0), color: '#fff' }] }; } });`, candles(10));
  check('cookies (document.cookie) are unreachable', cookieProbe.ok && cookieProbe.result.plots[0].data.every((v) => v === 0));

  // 3. infinite loop is killed, and the next call works
  const t0 = Date.now();
  const loop = await run(`indicator({ name: 'loop', overlay: false, compute() { while (true) {} } });`, candles(20), {}, 700);
  const dt = Date.now() - t0;
  check('while(true){} is stopped at the timeout', !loop.ok && /exceeded|stopped/i.test(loop.error) && dt < 2500, `${dt} ms: ${loop.error}`);
  const after = await run(rsiSrc, c500, { len: 14 });
  check('the NEXT call on the same host works (fresh sandbox)', after.ok && after.result.plots[0].data.length === 500);
  const restarts = await page.evaluate(() => window.sandbox.restarts);
  check('the stuck sandbox was replaced exactly once', restarts === 1, `restarts=${restarts}`);

  // 4. clear errors
  const mism = await run(`indicator({ name: 'm', overlay: false, compute({ candles }) { return { plots: [{ id: 'a', title: 'a', data: new Float64Array(candles.length - 1), color: '#fff', style: 'line' }] }; } });`, c500);
  check('mismatched plot length gives a clear error', !mism.ok && /plots\[0\]\.data must have 500 values.*got 499/.test(mism.error), mism.error);
  const typo = await run(`// line 1
indicator({
  name: 'typo', overlay: false,
  compute({ candles, ta }) { const r = ta.rsii(candles.c, 14); return { plots: [] }; }
});`, candles(30));
  check('runtime error names the problem and the line', !typo.ok && /rsii is not a function/.test(typo.error) && typo.line === 4, `line=${typo.line} ${typo.error}`);
  const syn = await describe(`indicator({ name: 'x', compute( { } );`);
  check('syntax error is reported', !syn.ok && /Syntax error/.test(syn.error), syn.error);
  const none = await describe(`const x = 1;`);
  check('script that never calls indicator() is rejected', !none.ok && /never called|exactly once/.test(none.error), none.error);
  const twice = await describe(`indicator({name:'a',compute(){return {plots:[]}}}); indicator({name:'b',compute(){return {plots:[]}}});`);
  check('indicator() called twice is rejected', !twice.ok && /exactly once/.test(twice.error), twice.error);
  const badColor = await run(`indicator({ name: 'bc', overlay: false, compute({ candles }) { return { plots: [{ id: 'a', title: 'a', data: candles.c, color: 'javascript:alert(1)', style: 'line' }] }; } });`, candles(20));
  check('invalid colour is rejected', !badColor.ok && /colour/.test(badColor.error), badColor.error);
  const inf = await run(`indicator({ name: 'inf', overlay: false, compute({ candles }) { return { plots: [{ id: 'a', title: 'a', data: Array.from(candles.c, (v, i) => i % 2 ? Infinity : v), color: '#fff' }] }; } });`, candles(10));
  check('Infinity becomes NaN, plain arrays are accepted', inf.ok && inf.result.plots[0].data[1] === null /* NaN, shown as null by the harness */ && inf.result.plots[0].data[0] > 0);
  const big = await run('indicator({});' + ' '.repeat(41 * 1024), candles(5));
  check('source over 40 KB is refused', !big.ok && /too long/.test(big.error), big.error);
  const asyncc = await run(`indicator({ name: 'as', compute: async () => ({ plots: [] }) });`, candles(5));
  check('async compute is refused with an explanation', !asyncc.ok && /Promise|async/.test(asyncc.error), asyncc.error);

  // 5. speed: 10 sequential EMA runs on 5000 bars
  const c5000 = candles(5000);
  const emaSrc = `indicator({ name: 'EMA', overlay: true, inputs: [{ key: 'len', label: 'Length', type: 'int', default: 20 }], compute({ candles, inputs, ta }) { return { plots: [{ id: 'e', title: 'EMA', data: ta.ema(candles.c, inputs.len), color: '#22c55e', style: 'line' }] }; } });`;
  await run(emaSrc, c5000); // warm-up (creates nothing new: the frame is already alive)
  const times = [];
  for (let i = 0; i < 10; i++) { const s = Date.now(); const r = await run(emaSrc, c5000, { len: 20 + i }); times.push(Date.now() - s); if (!r.ok) throw new Error(r.error); }
  const avg = times.reduce((p, q) => p + q, 0) / times.length;
  check('10 sequential EMA runs on 5000 bars average < 150 ms', avg < 150, `avg ${avg.toFixed(1)} ms (${times.join(', ')})`);

  check('no unexpected console errors (CSP violations of the blocked calls are expected)', consoleErrors.filter((e) => !/Content Security Policy|CSP|Refused to|blocked|Failed to (load|fetch)|WebSocket|importScripts|Worker/i.test(e)).length === 0, consoleErrors.filter((e) => !/Content Security Policy|CSP|Refused to|blocked|Failed to (load|fetch)|WebSocket|importScripts|Worker/i.test(e)).join(' | ').slice(0, 300));
} catch (e) {
  check('test script ran to the end', false, String(e && e.stack ? e.stack : e));
}

await browser.close();
server.close();
fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${results.filter(Boolean).length}/${results.length} checks passed`);
process.exit(results.every(Boolean) ? 0 : 1);
