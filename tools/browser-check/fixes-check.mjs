// Targeted browser checks for the 1.3.2 bug-fix batch (XSS via CSV, truncated
// rows, duplicate tab vs reload, frozen-clock Display window, discover rows,
// theme recolour). Complements check.mjs. Run: node fixes-check.mjs
import { chromium } from 'playwright-core';
import http from 'node:http'; import fs from 'node:fs'; import path from 'node:path';
import os from 'node:os'; import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.mjs': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' };
function serve(dir) { return new Promise(res => { const s = http.createServer((rq, rs) => { const rel = decodeURIComponent(rq.url.split('?')[0]); const f = path.join(dir, rel === '/' ? '/index.html' : rel); if (!f.startsWith(dir)) { rs.writeHead(403).end(); return; } fs.readFile(f, (e, b) => { if (e) { rs.writeHead(404).end(); return; } rs.writeHead(200, { 'content-type': MIME[path.extname(f)] || 'application/octet-stream' }); rs.end(b); }); }); s.listen(0, '127.0.0.1', () => res(s)); }); }
function findChromium() { for (const r of [process.env.PLAYWRIGHT_BROWSERS_PATH, '/opt/pw-browsers'].filter(Boolean)) { let d = []; try { d = fs.readdirSync(r).filter(x => x.startsWith('chromium-') && !x.includes('headless')); } catch { continue; } for (const x of d.sort().reverse()) { for (const e of [`${r}/${x}/chrome-linux/chrome`, `${r}/${x}/chrome-linux64/chrome`]) if (fs.existsSync(e)) return e; } } return null; }

let failures = 0;
const check = (name, ok, detail = '') => { console.log(`  ${ok ? '✓' : '✗'} ${name}${!ok && detail ? '  — ' + detail : ''}`); if (!ok) failures++; };
const HDR = 'time,type,hash,repeater,snr,uplink_snr,rssi,raw_hex,lat,lon,text,sender';
const iso = t => new Date(t).toISOString();
const sleep = ms => new Promise(r => setTimeout(r, ms));
const tmp = (name, text) => { const p = path.join(os.tmpdir(), `mc-fix-${process.pid}-${name}.csv`); fs.writeFileSync(p, text); return p; };

async function openPage(ctx, url) {
    const page = await ctx.newPage();
    const errors = [], dialogs = [];
    page.on('pageerror', e => errors.push(e.message));
    page.on('dialog', d => { dialogs.push(d.message()); d.accept(); });
    await page.goto(url, { waitUntil: 'networkidle', timeout: 30000 });
    await page.waitForFunction(() => window.__mcApp?.model?.ready, null, { timeout: 15000 });
    return { page, errors, dialogs };
}
// For pages whose clock we move (ctx.clock): 60 pictures for every second of it would take long.
const drawLess = page => page.evaluate(() => { window.requestAnimationFrame = draw => setTimeout(() => draw(performance.now()), 250); });
async function importCsv(page, file) {
    await (await page.$('input[type=file]')).setInputFiles(file);
    await page.waitForFunction(() => document.getElementById('importCsvBtn')?.textContent.trim() === 'Import CSV'
        && !document.getElementById('importCsvBtn').disabled, null, { timeout: 20000 });
    await page.waitForTimeout(800);
}

const exe = findChromium();
const srv = await serve(ROOT);
const base = `http://127.0.0.1:${srv.address().port}/index.html`;
const browser = await chromium.launch({ executablePath: exe, args: ['--no-sandbox', '--use-gl=swiftshader'] });
// A page that records packets, with a clock of its own (ctx.clock), and what it shows.
async function openCapture(settings, route) {
    const ctx = await browser.newContext({ viewport: { width: 900, height: 1200 } });
    await ctx.clock.install();
    await ctx.addInitScript(s => { for (const k in s) localStorage.setItem(k, s[k]); }, { mapSource: 'none', ...settings });
    if (route) await ctx.route(url => url.hostname !== '127.0.0.1', route);
    const { page, errors } = await openPage(ctx, base);
    await page.evaluate(() => {                                // (as while connected)
        const a = window.__mcApp;
        a.device = { name: 'x' }; a._collecting = true; a._updatePauseBtn(); a.windows.frozenAt = null;
        a._myLocation = () => ({ lat: 50.08, lon: 14.42 });
        document.getElementById('mapWrap').scrollIntoView({ block: 'center' });
    });
    await drawLess(page);
    let n = 0;
    // Packets that `id` has passed on; an answer of `id` to Discover nodes.
    const hears = (id, count = 1) => page.evaluate(([id, count, n]) => {
        const a = window.__mcApp;
        for (let i = 0; i < count; i++) a._ingestPacket(`w${n}-${i}`, id, 'Flood Advert', '00', 5, -90, {}, null, a._myLocation());
    }, [id, count, ++n]);
    const answers = id => page.evaluate(([id, n]) => window.__mcApp.handlePayload(Uint8Array.from([0x8e, 20, 170, 0, 0x92, 16, 1, 2, 3, n, id, 0x22, 0x33, ...Array(29).fill(id)])), [id, ++n]);
    const pass = async min => { await page.waitForTimeout(300); await ctx.clock.fastForward(min * 60e3); await ctx.clock.runFor(11000); await page.waitForTimeout(700); await ctx.clock.runFor(3000); };
    // What is on the map, in the charts, in Seen Repeaters and in the packet table; and the numbers.
    const shown = () => page.evaluate(() => {
        const a = window.__mcApp, m = a.signalMap, ids = l => [...new Set(l)].map(id => id.includes('/') ? id : id.slice(0, 2)).sort().join('+') || '-', text = id => document.getElementById(id)?.textContent ?? '-';
        const col = tr => tr.innerText.trim().split(/\s+/)[0];
        return [ids((m._hitPoints ?? []).map(p => p.col)), ids(a._visibleChartPoints().map(p => p.col)), ids([...document.querySelectorAll('#repTableBody tr')].map(col)),
            document.querySelectorAll('#msgTableBody tr[id^="row-"]').length, text('totalRepeaters'), text('activeHashes'), text('msgPageInfo')].join(' ');
    });
    // Outgoing points on the map and in the chart
    const stars = () => page.evaluate(() => {
        const a = window.__mcApp, m = a.signalMap;
        return m._dotMeshes.filter(x => x.material.map === m._starTex).reduce((s, x) => s + x.geometry.attributes.position.count, 0) + '/' + a._visibleSentSnrPts().length;
    });
    return { ctx, page, errors, hears, answers, pass, shown, stars };
}
console.log('\nMeshCore Signal Tester — 1.3.2 fix checks\n');

// ---- 1+5: XSS via CSV and a truncated row -------------------------------------
{
    const ctx = await browser.newContext();
    const { page, errors, dialogs } = await openPage(ctx, base);
    const now = Date.now();
    const csv = [HDR,
        `${iso(now - 60000)},Flood Advert,abcd01,5E,3,,-90,,,,,`,
        `${iso(now - 50000)},Flood Advert,abcd02,<img src=x onerror="window.__xss=1">,3,,-90,,,,,`,
        `${iso(now - 40000)},"x"" onmouseover=""window.__xss=2",abcd03,5E,3,,-90,,,,,`,
        `${iso(now - 30000)},Flood Advert`,                       // truncated
    ].join('\n');
    await importCsv(page, tmp('xss', csv));
    await page.hover('#msgTableBody tr');                          // would fire an injected onmouseover
    await page.waitForTimeout(300);
    const xss = await page.evaluate(() => window.__xss);
    check('CSV with script in repeater / type does not execute', xss === undefined, `window.__xss=${xss}`);
    check('malformed rows reported to the user', dialogs.some(m => /malformed row/.test(m)), JSON.stringify(dialogs));
    const rows = await page.$$eval('#msgTableBody tr[id^="row-"]', t => t.length);
    check('valid rows still imported (2 of 4)', rows === 2, `rows=${rows}`);
    const btn = await page.$eval('#importCsvBtn', b => ({ t: b.textContent.trim(), d: b.disabled }));
    check('Import button restored after the import', btn.t === 'Import CSV' && !btn.d, JSON.stringify(btn));
    const typeTitle = await page.$eval('#msgTableBody .rx-type[title*="onmouseover"]', e => e.getAttribute('title')).catch(() => null);
    check('quote in type stays inside the title attribute', typeTitle == null || typeTitle.includes('onmouseover'));
    check('no page errors (XSS/truncated import)', errors.length === 0, errors.join(' | '));
    await ctx.close();
}

// ---- 7: duplicate tab starts fresh; a plain reload keeps its session ---------
{
    const ctx = await browser.newContext();
    const a = await openPage(ctx, base);
    const now = Date.now();
    await importCsv(a.page, tmp('dup', [HDR, `${iso(now - 60000)},Flood Advert,dd0001,5E,3,,-90,,,,,`].join('\n')));
    await a.page.waitForTimeout(5000);                             // registry heartbeat / flush
    const idA = await a.page.evaluate(() => window.__mcApp._tabId);
    // "Duplicate tab": a second page whose sessionStorage carries A's id.
    const bPage = await ctx.newPage();
    const bDialogs = [];
    bPage.on('dialog', d => { bDialogs.push(d.message()); d.dismiss(); });   // decline any resume prompt
    await bPage.addInitScript(id => { try { sessionStorage.setItem('mc_tab', id); } catch (_) {} }, idA);
    await bPage.goto(base, { waitUntil: 'networkidle' });
    await bPage.waitForFunction(() => window.__mcApp?.model?.ready, null, { timeout: 15000 });
    const idB = await bPage.evaluate(() => window.__mcApp._tabId);
    check('duplicated tab gets its own session', idB && idB !== idA, `A=${idA} B=${idB}`);
    check('duplicated tab was not offered the live tab\'s session', !bDialogs.some(m => /Load previously captured/.test(m)), JSON.stringify(bDialogs));
    const dbs = await a.page.evaluate(async () => (await indexedDB.databases()).map(d => d.name));
    check('original tab\'s database survives', dbs.includes('meshcore-capture-' + idA), JSON.stringify(dbs));
    await bPage.close();
    // Reload A: its previous document is gone → it must keep (be offered) its session.
    await a.page.reload({ waitUntil: 'networkidle' });
    await a.page.waitForFunction(() => window.__mcApp?.model?.ready, null, { timeout: 15000 });
    const idA2 = await a.page.evaluate(() => window.__mcApp._tabId);
    check('plain reload keeps the same session (no false duplicate)', idA2 === idA, `before=${idA} after=${idA2}`);
    await a.page.waitForTimeout(1500);
    const rx = (await a.page.textContent('#totalRx'))?.trim();
    check('reloaded tab still shows its data', rx === '1', `Total RX=${rx}`);
    await ctx.close();
}

// ---- 9: frozen-clock Display window (yesterday's data, Display = 1 h) ----------
{
    const ctx = await browser.newContext();
    const { page, errors } = await openPage(ctx, base);
    const y = Date.now() - 26 * 3600 * 1000;
    const rows = []; for (let i = 0; i < 20; i++) rows.push(`${iso(y + i * 60000)},Flood Advert,ee${String(i).padStart(4, '0')},5E,3,,-90,,,,,`);
    await importCsv(page, tmp('old', [HDR, ...rows].join('\n')));
    await page.selectOption('#hideSelect', '3600');
    await page.waitForTimeout(2500);
    const n = await page.$$eval('#msgTableBody tr[id^="row-"]', t => t.length);
    check('yesterday\'s data with Display = 1 h is shown (not purged by the wall clock)', n === 20, `rows=${n}`);
    const pts = await page.evaluate(() => window.__mcApp.charts.renderPoints().length);
    check('…and the chart has points', pts > 0, `points=${pts}`);
    // The periodic cleanup must measure the RAM window from the frozen chart
    // clock too, or it expires yesterday's packets and the stats go empty.
    await page.evaluate(() => window.__mcApp.cleanup());
    await page.waitForTimeout(800);
    const st = await page.evaluate(() => ({ ram: window.__mcApp.model.recentSize,
        active: document.getElementById('activeHashes').textContent,
        reps: document.getElementById('totalRepeaters').textContent }));
    check('cleanup() keeps the frozen session\'s RAM set and stats', st.ram === 20 && st.active === '20' && st.reps === '1', JSON.stringify(st));
    check('no page errors (frozen window)', errors.length === 0, errors.join(' | '));
    await ctx.close();
}

// ---- 9b: the same through a RESUMED session (reload → accept the prompt) -------
{
    const ctx = await browser.newContext();
    const { page } = await openPage(ctx, base);
    const y = Date.now() - 26 * 3600 * 1000;
    const rows = []; for (let i = 0; i < 20; i++) rows.push(`${iso(y + i * 60000)},Flood Advert,ef${String(i).padStart(4, '0')},5E,3,,-90,,,,,`);
    await importCsv(page, tmp('resume', [HDR, ...rows].join('\n')));
    await page.selectOption('#hideSelect', '3600');
    await page.waitForTimeout(5000);                                // persist + registry heartbeat
    await page.reload({ waitUntil: 'networkidle' });                // dialog handler accepts "Load previously captured data?"
    await page.waitForFunction(() => window.__mcApp?.model?.ready, null, { timeout: 15000 });
    await page.waitForTimeout(3000);
    const n = await page.$$eval('#msgTableBody tr[id^="row-"]', t => t.length);
    const disp = await page.$eval('#hideSelect', e => e.value);
    check('resumed yesterday\'s session with Display = 1 h shows its data', n === 20, `rows=${n}, display=${disp}`);
    const st = await page.evaluate(() => ({ ram: window.__mcApp.model.recentSize,
        active: document.getElementById('activeHashes').textContent,
        reps: document.getElementById('totalRepeaters').textContent }));
    check('…with its RAM window replayed (stats not empty)', st.ram === 20 && st.active === '20' && st.reps === '1', JSON.stringify(st));
    await ctx.close();
}

// ---- "Active" when Display reaches back further than memory does --------------
{
    const ctx = await browser.newContext();
    await ctx.clock.install();
    const { page, errors } = await openPage(ctx, base);
    await page.evaluate(async () => {
        const a = window.__mcApp;
        a.windows.frozenAt = null;                                 // (as while connected)
        for (const min of [170, 130, 100, 30, 1]) a._ingestPacket('w' + min, '5E', 'Flood Advert', '00', 5, -90, {}, null, { source: 'debug', timestamp: Date.now() - min * 60e3 });
        await a.model.flush(); a.cleanup();
    });
    const active = async () => { await ctx.clock.runFor(11000); return page.textContent('#activeHashes'); };
    const seen = [await active()];
    await page.selectOption('#hideSelect', '10800'); await ctx.clock.runFor(500); await page.waitForTimeout(500);
    seen.push(await page.textContent('#activeHashes'), await active());
    await ctx.clock.fastForward(3600000); seen.push(await active());
    await page.selectOption('#hideSelect', '900'); await ctx.clock.fastForward(4200000); seen.push(await active());
    await page.selectOption('#hideSelect', '10800'); seen.push(await active());
    check('Active counts the packets of a longer Display window from disk, also as time goes on', seen.join() === '1,5,5,3,0,2', seen.join());
    check('no page errors (Active)', errors.length === 0, errors.join(' | '));
    await ctx.close();
}

// ---- 15: discover rows keep their type across import; detail doesn't decode ----
{
    const ctx = await browser.newContext();
    const { page, errors } = await openPage(ctx, base);
    const now = Date.now();
    const frame = '8e' + '00'.repeat(3) + 'aa'.repeat(32) + '11'.repeat(8);   // companion 0x8E frame
    await importCsv(page, tmp('dsc', [HDR, `${iso(now - 30000)},Repeater DSC,DSC:1,${'ab'.repeat(32)},4,6,-88,${frame},,,,`].join('\n')));
    const title = await page.$eval('#msgTableBody .rx-type', e => e.getAttribute('title')).catch(() => null);
    check('imported discover row keeps type "Repeater DSC"', title === 'Repeater DSC', `type=${title}`);
    await page.click('#msgTableBody td.sig-snr');
    await page.waitForTimeout(400);
    const detail = await page.$eval('#msgTableBody tr.detail-row', e => e.textContent).catch(() => '');
    check('discover detail is not decoded as a bogus Ack', !/Ack/i.test(detail), detail.slice(0, 120));
    check('no page errors (discover rows)', errors.length === 0, errors.join(' | '));
    await ctx.close();
}

// ---- theme toggle recolours the SNR/RSSI cells --------------------------------
{
    const ctx = await browser.newContext();
    const { page } = await openPage(ctx, base);
    const now = Date.now();
    await importCsv(page, tmp('theme', [HDR, `${iso(now - 30000)},Flood Advert,ff0001,5E,3,,-110,,,,,`].join('\n')));
    const before = await page.$eval('#msgTableBody td.sig-rssi', e => e.style.color);
    await page.click('#themeToggleBtn');
    await page.waitForTimeout(300);
    const after = await page.$eval('#msgTableBody td.sig-rssi', e => e.style.color);
    check('SNR/RSSI cell colour changes with the theme', before && after && before !== after, `${before} → ${after}`);
    await ctx.close();
}

// ---- RX sound recovers from a stuck AudioContext -----------------------------
// Android can leave the context 'running' with a frozen clock for good; the
// beeps (and the disconnect alarm) used to stay silent until an app restart.
{
    const ctx = await browser.newContext();
    await ctx.addInitScript(() => {
        window.__audio = { made: [], freeze: false, startSuspended: false };
        class FakeParam { setValueAtTime() {} exponentialRampToValueAtTime() {} cancelScheduledValues() {} set value(v) {} }
        class FakeNode { constructor() { this.gain = new FakeParam(); this.frequency = new FakeParam(); this.Q = new FakeParam(); } connect() {} }
        class FakeCtx {
            constructor() {
                this.id = window.__audio.made.length; this.started = 0; this.frozenAt = null;
                this.state = window.__audio.startSuspended ? 'suspended' : 'running';
                this.destination = new FakeNode(); window.__audio.made.push(this);
            }
            get currentTime() {
                const t = performance.now() / 1000;
                if (window.__audio.freeze) { this.frozenAt ??= t; return this.frozenAt; }
                return t;
            }
            resume() { return Promise.resolve(); }   // no-op, like a stuck context
            close() { this.state = 'closed'; return Promise.resolve(); }
            createGain() { return new FakeNode(); }
            createBiquadFilter() { return new FakeNode(); }
            createOscillator() { const n = new FakeNode(); n.start = () => { this.started++; }; n.stop = () => {}; return n; }
        }
        window.AudioContext = FakeCtx;
    });
    const { page, errors } = await openPage(ctx, base);
    const beep = () => page.evaluate(() => window.__mcApp._playRxSound(3, true));
    const st = () => page.evaluate(() => window.__audio.made.map(c => ({ id: c.id, state: c.state, started: c.started })));
    await page.evaluate(() => { const s = document.getElementById('soundSelect'); s.value = 'short'; });
    await beep(); await page.waitForTimeout(300); await beep();
    let a = await st();
    check('beeps play on a healthy context', a.length === 1 && a[0].started > 0, JSON.stringify(a));
    await page.evaluate(() => { window.__audio.freeze = true; });
    await beep();                                   // clock sampled (frozen from here on)
    await page.waitForTimeout(2300);
    await beep();                                   // >2 s frozen → stall
    await page.evaluate(() => { window.__audio.freeze = false; });
    a = await st();
    check('a frozen context is replaced and the beep plays on a fresh one',
        a.length === 2 && a[0].state === 'closed' && a[1].started > 0, JSON.stringify(a));
    await page.waitForTimeout(300); await beep();
    a = await st();
    check('…and later beeps keep playing on it', a.length === 2 && a[1].started >= 12, JSON.stringify(a));
    // A context that never ran (autoplay-blocked / still starting) is not churned.
    await page.evaluate(() => { window.__mcApp._dropAudioContext(); window.__audio.startSuspended = true; });
    await beep(); await beep(); await beep();
    a = await st();
    check('a never-started context is not replaced over and over', a.length === 3 && a[2].state === 'suspended', JSON.stringify(a));
    check('no page errors (sound)', errors.length === 0, errors.join(' | '));
    await ctx.close();
}

// ---- #21: a packet filter that matches nothing keeps its input ----------------
{
    const ctx = await browser.newContext();
    const { page, errors } = await openPage(ctx, base);
    const now = Date.now();
    const rows = []; for (let i = 0; i < 10; i++) rows.push(`${iso(now - 60000 + i * 1000)},Flood Advert,ab${String(i).padStart(4, '0')},5E,3,,-90,,,,,`);
    await importCsv(page, tmp('flt', [HDR, ...rows].join('\n')));
    const st = () => page.evaluate(() => ({
        bar: !document.getElementById('msgFilterBar').classList.contains('hidden'),
        rows: document.querySelectorAll('#msgTableBody tr[id^="row-"]').length,
        empty: document.getElementById('msgTableEmpty').textContent,
        count: document.getElementById('msgFilterCount').textContent }));
    await page.fill('#msgFilter', 'zzzzqq'); await page.waitForTimeout(1200);
    let a = await st();
    check('#21 filter bar stays visible when the filter matches nothing', a.bar && a.rows === 0, JSON.stringify(a));
    check('#21 …and says the filter matched nothing (not "Waiting for data")', /packet filter/.test(a.empty) && a.count.startsWith('0 /'), JSON.stringify(a));
    await page.fill('#msgFilter', ''); await page.waitForTimeout(1200);
    a = await st();
    check('#21 clearing the filter brings the rows back', a.bar && a.rows === 10, JSON.stringify(a));
    check('no page errors (#21)', errors.length === 0, errors.join(' | '));
    await ctx.close();
}

// ---- #20: repeater console (fake USB repeater) ---------------------------------
{
    const ctx = await browser.newContext();
    const { page, errors, dialogs } = await openPage(ctx, base);
    // A fake serial port that behaves like the repeater CLI: echoes each line,
    // then answers "  -> <reply>". Lines are fed back through _onSerialBytes.
    await page.evaluate(() => {
        const app = window.__mcApp, enc = new TextEncoder(), dec = new TextDecoder();
        window.__sent = [];
        const replies = { 'ver': '  -> v1.10.0-abc (Build: 1 Nov 2026)', 'get tx': '  -> > 22',
                          'neighbors': '  -> 5E9F1234:12:40\n1A2B3C4D:300:-12' };
        const port = { writable: { getWriter: () => ({ write: async b => {
            const txt = dec.decode(b); window.__sent.push(txt);
            for (const l of txt.split('\r\n').filter(Boolean)) {
                setTimeout(() => {
                    const out = l + '\r\n' + (replies[l] ? replies[l] + '\r\n' : (l === 'log' ? 'EOF\r\n' : ''));
                    app._onSerialBytes(enc.encode(out));
                }, 30);
            }
        }, releaseLock() {} }) } };
        app.serialPort = port;
        app.conn.setMode('repeater');
        app._showRepeaterConsole(true);
        app._startRepeaterPolling();
    });
    const wrapVisible = await page.$eval('#cliWrap', e => !e.classList.contains('hidden'));
    check('#20 console appears for a repeater', wrapVisible);
    const send = async c => { await page.fill('#cliInput', c); await page.press('#cliInput', 'Enter'); await page.waitForTimeout(1500); };
    await send('ver');
    await send('neighbors');
    const log = await page.$eval('#cliLog', e => e.innerText);
    check('#20 reply shown without the echo and "->" prefix', /> ver\n.*v1\.10\.0-abc/.test(log) && !/\nver\n/.test(log), JSON.stringify(log));
    check('#20 multi-line reply shown in full', /5E9F1234:12:40\n1A2B3C4D:300:-12/.test(log), JSON.stringify(log));
    check('#20 background poll output is not mirrored', !/EOF/.test(log), JSON.stringify(log));
    // History
    await page.focus('#cliInput'); await page.press('#cliInput', 'ArrowUp');
    check('#20 ↑ recalls the last command', await page.inputValue('#cliInput') === 'neighbors');
    // Risky command needs confirmation (the harness accepts dialogs) — and the
    // page must never render device text as HTML.
    await page.fill('#cliInput', 'log stop'); await page.press('#cliInput', 'Enter'); await page.waitForTimeout(300);
    check('#20 "log stop" asks for confirmation', dialogs.some(d => /log stop/.test(d)), JSON.stringify(dialogs));
    await page.evaluate(() => { const a = window.__mcApp; a._cliPending = { cmd: 'x', sentAt: 0, until: performance.now() + 2000, hardStop: performance.now() + 2000, echoed: true, got: 0 };
        a._onSerialBytes(new TextEncoder().encode('  -> <img src=x onerror="window.__cliXss=1">\r\n')); });
    await page.waitForTimeout(300);
    check('#20 replies are shown as text, never HTML', await page.evaluate(() => !window.__cliXss && !document.querySelector('#cliLog img')));
    check('#20 repeater console shows a Restart repeater button', await page.$eval('#cliRestartRow', e => !e.classList.contains('hidden')));
    await page.evaluate(() => { const a = window.__mcApp; a.conn.finalise(); a._lastConnectedId = 'usb1'; window.__rr = { disc: 0, rc: 0 };
        a.disconnect = async () => { window.__rr.disc++; a.conn.intendDisconnect(); a.conn.drop(); a.serialPort = null; };
        a.reconnect.start = () => { window.__rr.rc++; }; window.__sent.length = 0; });
    await page.fill('#cliInput', 'reboot'); await page.press('#cliInput', 'Enter');
    await page.waitForTimeout(5200);
    const rr = await page.evaluate(() => ({ ...window.__rr, sent: window.__sent.join('|') }));
    check('#20 "reboot" in the repeater console restarts and reconnects', rr.sent.includes('reboot\r\n') && rr.disc === 1 && rr.rc === 1, JSON.stringify(rr));
    // Its neighbor table after a reconnect: by itself, and by the user.
    const heard = Date.now() - 40000;
    const neighbors = (...reconnects) => page.evaluate(async ([reconnects, heard]) => {
        const ago = () => Math.floor((Date.now() - heard) / 1000);
        const a = window.__mcApp, port = { writable: { getWriter: () => ({ write: async () => {}, releaseLock() {} }) } }, out = [];
        const was = a._ingestPacket; let n = 0; a._ingestPacket = function (...x) { n++; return was.apply(this, x); };
        for (const auto of reconnects) {
            Object.defineProperty(a.reconnect, 'active', { configurable: true, value: auto });
            a.serialPort = port; a.device = { kind: 'serial' }; a.conn.beginAttempt('serial');
            await a._finishRepeaterConnect(port); a._stopRepeaterPolling();
            n = 0; a._onSerialBytes(new TextEncoder().encode(`  -> 5E9F1234:${ago()}:40\r\n1A2B3C4D:${ago() + 260}:-12\r\n`)); out.push(n);
            a.serialPort = null; a.device = null; a.conn.intendDisconnect(); a.conn.drop();
        }
        delete a.reconnect.active; a._ingestPacket = was;
        return out.join();
    }, [reconnects, heard]);
    const seen = await neighbors(false, true, false);
    check('after an automatic reconnect, a repeater\'s known neighbors don\'t count again', seen === '2,0,2', seen);
    await page.evaluate(() => { const a = window.__mcApp; a._stopRepeaterPolling(); a._showRepeaterConsole(false); });
    check('#20 console hides when the repeater disconnects', await page.$eval('#cliWrap', e => e.classList.contains('hidden')));
    // The page dies in the Android app, and the new one reconnects.
    await page.evaluate(() => { window.__MESHCORE_NATIVE__ = true; });
    await neighbors(false);
    await page.goto(base + '?recover=1');
    await page.waitForFunction(() => window.__mcApp?._startupDone, null, { timeout: 15000 });
    await page.waitForTimeout(200);
    const again = await neighbors(true, false);
    check('…nor in a page that replaces a dead one', again === '0,2', again);
    check('no page errors (#20)', errors.length === 0, errors.join(' | '));
    await ctx.close();
}

// ---- #20: companion Radio tools + console (fake companion) ---------------------
{
    const ctx = await browser.newContext();
    const { page, errors, dialogs } = await openPage(ctx, base);
    // A fake companion behind _sendFrame: answers like the firmware does.
    await page.evaluate(() => {
        const app = window.__mcApp;
        window.__frames = [];
        window.__fw = { ver: 14, tx: 20, max: 22, traceOk: true, hashBytes: 1 };
        const reply = b => setTimeout(() => app.handlePayload(Uint8Array.from(b)), 20);
        app._sendFrame = async bytes => {
            const f = Array.from(bytes); window.__frames.push(f);
            const fw = window.__fw;
            switch (f[0]) {
                case 22: reply([0x0d, fw.ver]); break;
                case 12: { const v = f[1] > 127 ? f[1] - 256 : f[1];
                           if (v >= -9 && v <= fw.max) { fw.tx = v; reply([0]); } else reply([1, 6]); break; }
                case 66: { const cmd = new TextDecoder().decode(Uint8Array.from(f.slice(1)));
                           fw.gain ??= { boost: true, fem: null };
                           let txt = 'Unknown command';
                           if (cmd === 'get radio.rxgain') txt = '> ' + (fw.gain.boost ? 'on' : 'off');
                           else if (/^set radio\.rxgain (on|off)$/.test(cmd)) { fw.gain.boost = cmd.endsWith('on'); txt = 'OK'; }
                           else if (cmd === 'get radio.fem.rxgain') txt = fw.gain.fem == null ? 'Unknown command' : '> ' + (fw.gain.fem ? 'on' : 'off');
                           else if (/^set radio\.fem\.rxgain (on|off)$/.test(cmd)) txt = fw.gain.fem == null ? 'Unknown command' : 'Error: failed to apply LoRa FEM RX gain';
                           reply([29, ...new TextEncoder().encode(txt)]); break; }
                case 36: { const tag = f.slice(1, 5), flags = f[9], path = f.slice(10);
                           reply([6, 0, ...tag, 0xe8, 0x03, 0, 0]);            // est 1000 ms
                           if (!fw.traceOk) break;
                           const hs = 1 << (flags & 3), hops = path.length / hs;
                           const snrs = Array.from({ length: hops }, (_, i) => (7 - i) * 4);   // 7, 6, … dB
                           setTimeout(() => app.handlePayload(Uint8Array.from(
                               [0x89, 0, path.length, flags, ...tag, 0, 0, 0, 0, ...path, ...snrs, 0xf6 /* -2.5 dB */])), 200);
                           break; }
                case 56: reply([1, 1]); break;          // old-firmware ERR to the stats poll
            }
        };
        app.conn.setMode('companion');
        app._canSend = () => true;
        app._collecting = true;            // a real connect starts collecting
        app._contactsSynced = true;        // as after the contact dump
        // SELF_INFO: tx power 20, max 22
        const si = new Uint8Array(58); si[0] = 5; si[2] = 20; si[3] = 22;
        app.handlePayload(si);
    });
    await page.waitForTimeout(800);
    let st = await page.evaluate(() => ({
        tools: !document.getElementById('toolsWrap').classList.contains('hidden'),
        cli: !document.getElementById('cliWrap').classList.contains('hidden'),
        title: document.getElementById('cliTitle').textContent,
        tx: document.getElementById('txPowerInput').value, max: document.getElementById('txPowerInput').max }));
    check('#20 Radio tools appear for a companion, TX power read from SELF_INFO', st.tools && st.tx === '20' && st.max === '22', JSON.stringify(st));
    check('#20 companion console appears on firmware v14+', st.cli && st.title === 'Companion console', JSON.stringify(st));
    check('#20 no firmware warning on v14+', await page.$eval('#fwNote', e => e.classList.contains('hidden')));
    const hdrFw = await page.$eval('#deviceFw', e => e.classList.contains('hidden') ? '' : e.textContent + (e.classList.contains('device-fw-old') ? ' OLD' : ''));
    check('#20 protocol version shown next to the device info', hdrFw === 'fw protocol v14', hdrFw);

    await page.fill('#txPowerInput', '17'); await page.click('#txPowerSet'); await page.waitForTimeout(800);
    let note = await page.textContent('#txPowerNote');
    check('#20 TX power set', note.includes('17 dBm') && await page.evaluate(() => window.__fw.tx === 17), note);
    await page.fill('#txPowerInput', '30'); await page.click('#txPowerSet'); await page.waitForTimeout(500);
    note = await page.textContent('#txPowerNote');
    check('#20 TX power above the radio max is refused locally', /from -9 to 22/.test(note) && await page.evaluate(() => window.__fw.tx === 17), note);

    // Console over the companion protocol, while the (old-fw ERR) stats poll also runs.
    await page.evaluate(() => window.__mcApp._sendFrame(new Uint8Array([56, 1])));
    await page.fill('#cliInput', 'get radio.rxgain'); await page.press('#cliInput', 'Enter'); await page.waitForTimeout(900);
    const log = await page.$eval('#cliLog', e => e.innerText);
    check('#20 companion console sends CMD_RUN_CLI_COMMAND and shows the reply', /> get radio\.rxgain\n> on/.test(log), JSON.stringify(log));

    // RX gain switches (v14): chip boost shown, no FEM on this board
    let g = await page.evaluate(() => ({ row: !document.getElementById('rxGainRow').classList.contains('hidden'),
        boost: !document.getElementById('rxBoostWrap').classList.contains('hidden') && document.getElementById('rxBoostChk').checked,
        fem: !document.getElementById('femLnaWrap').classList.contains('hidden') }));
    check('#20 RX gain: boosted switch shown and on; no LNA switch on a board without one', g.row && g.boost && !g.fem, JSON.stringify(g));
    await page.click('#rxBoostChk'); await page.waitForTimeout(1500);
    g = await page.evaluate(() => ({ fw: window.__fw.gain.boost, chk: document.getElementById('rxBoostChk').checked, note: document.getElementById('rxGainNote').textContent }));
    check('#20 RX gain: switching boost off reaches the radio and warns', g.fw === false && !g.chk && /lower sensitivity/.test(g.note), JSON.stringify(g));
    await page.evaluate(() => { window.__fw.gain.fem = true; return window.__mcApp._readRxGain(); });
    await page.waitForTimeout(800);
    await page.click('#femLnaChk'); await page.waitForTimeout(1500);
    g = await page.evaluate(() => ({ chk: document.getElementById('femLnaChk').checked, note: document.getElementById('rxGainNote').textContent }));
    check('#20 RX gain: a refused LNA change reverts the switch and shows the error', g.chk === true && /failed to apply/.test(g.note), JSON.stringify(g));

    // Trace: single ID = round trip
    await page.fill('#traceInput', '5e'); await page.click('#traceBtn');
    await page.waitForFunction(() => document.getElementById('traceBtn').textContent === 'Trace', null, { timeout: 10000 });
    let tr = await page.textContent('#traceResult');
    check('#20 trace to one repeater shows ↑ and ↓ SNR', /5E heard you: \+7\.00 dB/.test(tr) && /you heard 5E: -2\.50 dB/.test(tr), tr);
    const row = await page.evaluate(() => [...window.__mcApp.model.recentEntries()].some(([h, d]) => h.startsWith('TR:') && d.repeaters.has('5E')));
    check('#20 trace also lands as a Trace row under 5E', row);
    // Multi-hop with 2-byte IDs
    await page.fill('#traceInput', '5E9F,8A01,5E9F'); await page.click('#traceBtn');
    await page.waitForFunction(() => document.getElementById('traceBtn').textContent === 'Trace', null, { timeout: 10000 });
    tr = await page.textContent('#traceResult');
    const flags = await page.evaluate(() => window.__frames.filter(f => f[0] === 36).pop()[9]);
    check('#20 2-byte multi-hop trace: flags=1 and per-hop lines', flags === 1
        && /you → 5E9F\s+\+7\.00 dB/.test(tr) && /5E9F → 8A01\s+\+6\.00 dB/.test(tr) && /5E9F → you\s+-2\.50 dB/.test(tr), `flags=${flags} ${tr}`);
    // Bad input / no answer
    await page.fill('#traceInput', '5E,8A01'); await page.click('#traceBtn'); await page.waitForTimeout(200);
    check('#20 mixed ID lengths are rejected', /same length/.test(await page.textContent('#traceResult')));
    await page.evaluate(() => { window.__fw.traceOk = false; });
    await page.fill('#traceInput', '5E'); await page.click('#traceBtn');
    await page.waitForFunction(() => document.getElementById('traceBtn').textContent === 'Trace', null, { timeout: 20000 });
    check('#20 a trace with no answer times out with a message', /No answer within 10 s/.test(await page.textContent('#traceResult')));

    // Restart: CMD_REBOOT, close our side, reconnect after ~4 s. The device
    // drops the link the moment it resets (native USB) — before our own close.
    await page.evaluate(() => { const a = window.__mcApp; a.conn.finalise(); a._lastConnectedId = 'dev1';
        window.__rs = { disc: 0, rc: 0, alarm: 0 };
        a._playDisconnectAlarm = () => { window.__rs.alarm++; }; a._showDisconnectAlarm = () => { window.__rs.alarm++; };
        a._canAutoReconnect = () => true;
        const send = a._sendFrame;
        a._sendFrame = async b => { const r = await send(b); if (b[0] === 19 || (b[0] === 66 && new TextDecoder().decode(b.subarray(1)) === 'reboot')) setTimeout(() => a.onDisconnected(), 50); return r; };
        a.disconnect = async () => { window.__rs.disc++; a.conn.intendDisconnect(); a.conn.drop(); };
        a.reconnect.start = () => { window.__rs.rc++; }; });
    await page.click('#restartCompanionBtn');
    await page.waitForTimeout(1200);
    let rs = await page.evaluate(() => ({ ...window.__rs, frame: window.__frames.filter(f => f[0] === 66 || f[0] === 19).pop(), status: document.getElementById('statusText').textContent }));
    check('#20 Restart: a link drop right after the reboot raises no alarm', rs.alarm === 0, JSON.stringify(rs));
    check('#20 Restart (firmware v14) uses the CLI "reboot", not CMD_REBOOT, and closes the link', (rs.disc === 1 || rs.disc === 0) && rs.frame?.[0] === 66 && new TextDecoder().decode(Uint8Array.from(rs.frame.slice(1))) === 'reboot' && /Restarting/.test(rs.status), JSON.stringify(rs));
    await page.waitForTimeout(4000);
    rs = await page.evaluate(() => window.__rs);
    check('#20 …and starts reconnecting a few seconds later', rs.rc === 1, JSON.stringify(rs));
    // Older firmware (no CLI): CMD_REBOOT, and the confirmation warns about backups
    await page.evaluate(() => { const a = window.__mcApp; a.conn.beginAttempt('ble'); a.conn.setMode('companion'); a.conn.finalise(); a._fwVer = 9; });
    const nDlg = dialogs.length;
    await page.evaluate(() => { window.__mcApp._restartDevice(); }); await page.waitForTimeout(1200);
    const old = await page.evaluate(() => window.__frames.filter(f => f[0] === 66 || f[0] === 19).pop());
    check('#20 Restart on older firmware uses CMD_REBOOT and warns about a backup',
        old?.[0] === 19 && dialogs.slice(nDlg).some(d => /backup/i.test(d)), JSON.stringify({ old, d: dialogs.slice(nDlg) }));
    await page.waitForTimeout(4200);

    // Old firmware: no console
    await page.evaluate(() => { const a = window.__mcApp; a.conn.setMode('companion'); a._hideCompanionTools(); a._contactsSynced = true; a._showRepeaterConsole(false); window.__fw.ver = 9;
        const si = new Uint8Array(58); si[0] = 5; si[2] = 20; si[3] = 22; a.handlePayload(si); });
    await page.waitForTimeout(800);
    st = await page.evaluate(() => ({ tools: !document.getElementById('toolsWrap').classList.contains('hidden'),
        cli: !document.getElementById('cliWrap').classList.contains('hidden') }));
    check('#20 older companion firmware: tools yes, console no', st.tools && !st.cli, JSON.stringify(st));
    const fwNote = await page.$eval('#fwNote', e => e.classList.contains('hidden') ? '' : e.textContent);
    const hdrOld = await page.$eval('#deviceFw', e => e.textContent + (e.classList.contains('device-fw-old') ? ' OLD' : ''));
    check('#20 older firmware is marked in the device info', hdrOld === 'fw protocol v9 OLD', hdrOld);
    check('#20 older firmware is named, with what is unavailable', /Older companion firmware \(protocol v9\)/.test(fwNote) && /RX gain/.test(fwNote) && /v1\.18\.0/.test(fwNote), fwNote);
    check('#20 older firmware: no RX gain switches', await page.$eval('#rxGainRow', e => e.classList.contains('hidden')));
    check('no page errors (#20 companion)', errors.length === 0, errors.join(' | '));
    await ctx.close();
}

// ---- Android: an import picked while the activity was recreated ---------------
{
    const ctx = await browser.newContext();
    const now = Date.now();
    const rows = []; for (let i = 0; i < 5; i++) rows.push(`${iso(now - 60000 + i * 1000)},Flood Advert,cd${String(i).padStart(4, '0')},5E,3,,-90,,,,,`);
    const csv = [HDR, ...rows].join('\n');
    // The native side has staged one file before the page starts.
    await ctx.addInitScript(text => {
        let pending = [{ name: 'capture.csv', text }];
        window.AndroidFiles = { takePendingImport: () => { const f = pending.shift(); return f ? JSON.stringify(f) : ''; } };
    }, csv);
    const { page, errors, dialogs } = await openPage(ctx, base);
    await page.waitForTimeout(2500);
    let n = await page.$$eval('#msgTableBody tr[id^="row-"]', t => t.length);
    check('Android: a staged import is taken at startup', n === 5, `rows=${n}`);
    // …and one staged after startup, announced by the native side.
    await page.evaluate(text => { let q = [{ name: 'b.csv', text }]; window.AndroidFiles.takePendingImport = () => { const f = q.shift(); return f ? JSON.stringify(f) : ''; }; window.__mcApp._takeNativeImports(); },
        [HDR, `${iso(now - 1000)},Flood Advert,cdff00,5E,3,,-90,,,,,`].join('\n'));
    await page.waitForTimeout(2500);
    n = await page.$$eval('#msgTableBody tr[id^="row-"]', t => t.length);
    check('Android: a staged import announced later is imported too', n === 6, `rows=${n}`);
    // An empty file is reported, not silently ignored
    const dlgBefore = dialogs.length;
    await page.evaluate(() => { let q = [{ name: 'empty.csv', text: '' }]; window.AndroidFiles.takePendingImport = () => { const f = q.shift(); return f ? JSON.stringify(f) : ''; }; window.__mcApp._takeNativeImports(); });
    await page.waitForTimeout(800);
    check('an empty CSV is reported (0 bytes), not silently ignored', dialogs.slice(dlgBefore).some(d => /empty \(0 bytes\): empty\.csv/.test(d)), JSON.stringify(dialogs.slice(dlgBefore)));
    check('no page errors (staged import)', errors.length === 0, errors.join(' | '));
    await ctx.close();
}

// ---- Export is disabled while an import runs -----------------------------------
{
    const ctx = await browser.newContext();
    const { page, errors, dialogs } = await openPage(ctx, base);
    const now = Date.now();
    const rows = []; for (let i = 0; i < 3000; i++) rows.push(`${iso(now - 3600000 + i * 1000)},Flood Advert,ef${String(i).padStart(5, '0')},5E,3,,-90,,,,,`);
    await page.evaluate(() => window.__mcApp.updateStatus('Reconnecting…', 'connecting'));
    await (await page.$('input[type=file]')).setInputFiles(tmp('big', [HDR, ...rows].join('\n')));
    const during = await page.evaluate(() => new Promise(res => {
        const t0 = performance.now();
        (function poll() {
            if (document.getElementById('importCsvBtn').disabled) return res(document.getElementById('exportCsvBtn').disabled);
            if (performance.now() - t0 > 5000) return res('import never started');
            setTimeout(poll, 5);
        })();
    }));
    check('Export is disabled while the import runs', during === true, String(during));
    await page.evaluate(() => window.__mcApp.updateStatus('Connected (companion)', 'connected'));
    await page.waitForFunction(() => !document.getElementById('importCsvBtn').disabled, null, { timeout: 30000 });
    await page.waitForTimeout(300);
    const after = await page.$eval('#exportCsvBtn', b => ({ d: b.disabled, t: b.title }));
    check('…and enabled again afterwards, with its tooltip', !after.d && after.t === 'Export visible packets as CSV', JSON.stringify(after));
    const status = await page.textContent('#statusText');
    check('a radio that connects during the import is shown as connected afterwards', status === 'Connected (companion)', status);
    // Export → Import disabled until the save dialog is reached (here the
    // download fallback / save picker stub), then back.
    await page.evaluate(() => {
        window.__imp = [];
        window.showSaveFilePicker = async () => { window.__imp.push(document.getElementById('importCsvBtn').disabled); throw Object.assign(new Error('x'), { name: 'AbortError' }); };
    });
    await page.click('#exportCsvBtn');
    const whileBuilding = await page.evaluate(() => new Promise(res => {
        const t0 = performance.now();
        (function poll() {
            if (document.getElementById('exportCsvBtn').textContent === 'Exporting…') return res(document.getElementById('importCsvBtn').disabled);
            if (performance.now() - t0 > 3000) return res('export never started');
            setTimeout(poll, 2);
        })();
    }));
    await page.waitForFunction(() => document.getElementById('exportCsvBtn').textContent === 'Export CSV', null, { timeout: 30000 });
    const st = await page.evaluate(() => ({ atDialog: window.__imp[0], after: document.getElementById('importCsvBtn').disabled }));
    // While it is being built the radio goes on, and somebody taps the button again.
    await page.evaluate(() => {
        const a = window.__mcApp, read = a.model.eachObs;
        window.__imp = [];
        a.model.eachObs = async (...x) => { await new Promise(r => setTimeout(r, 600)); return read.apply(a.model, x); };
    });
    await page.click('#exportCsvBtn'); await page.waitForTimeout(200);
    const again = await page.evaluate(() => {
        const btn = document.getElementById('exportCsvBtn'), out = [btn.textContent, btn.disabled];
        window.__mcApp._updateStats(); btn.click(); out.push(btn.disabled);
        window.__mcApp._exportCsv();
        return out;
    });
    await page.waitForTimeout(2500);
    again.push(...await page.evaluate(() => { delete window.__mcApp.model.eachObs; const btn = document.getElementById('exportCsvBtn'); return [btn.textContent, btn.disabled, window.__imp.length]; }));
    check('Export can\'t be started twice, also while packets come in', again.join() === 'Exporting…,true,true,Export CSV,false,1', again.join());
    // The browser may close the database in the middle of it.
    const asked = dialogs.length;
    await page.evaluate(() => {
        const open = IDBDatabase.prototype.transaction;
        IDBDatabase.prototype.transaction = function (stores, mode) {
            const tx = open.apply(this, arguments);
            if (stores === 'hashes' && mode === 'readonly') queueMicrotask(() => tx.abort());
            return tx;
        };
    });
    await page.click('#exportCsvBtn'); await page.waitForTimeout(1500);
    check('…nor does an incomplete one pass for complete', /can't be read/.test(dialogs[asked] ?? ''), JSON.stringify(dialogs.slice(asked)));
    check('Import is disabled while the export is being built', whileBuilding === true, String(whileBuilding));
    check('…re-enabled when the save dialog opens, and after a cancel', st.atDialog === false && st.after === false, JSON.stringify(st));
    check('no page errors (export during import)', errors.length === 0, errors.join(' | '));
    await ctx.close();
}

// ---- Companion command ordering: device query after contacts; late replies ----
{
    const ctx = await browser.newContext();
    const { page, errors } = await openPage(ctx, base);
    const r = await page.evaluate(async () => {
        const a = window.__mcApp, out = {};
        const frames = []; let lateReply = null;
        a._sendFrame = async b => {
            frames.push(Array.from(b));
            if (b[0] === 12) {                                   // TX power: answer only after 6 s
                setTimeout(() => a.handlePayload(Uint8Array.from([0])), lateReply);
            }
        };
        a.conn.setMode('companion'); a._canSend = () => true;
        // SELF_INFO before the contact dump (BLE order): no device query yet
        a._contactsSynced = false; a._contactsFetchActive = false;
        const si = new Uint8Array(58); si[0] = 5; si[2] = 20; si[3] = 22; a.handlePayload(si);
        await new Promise(r => setTimeout(r, 300));
        out.queryBeforeContacts = frames.some(f => f[0] === 22);
        // contact dump ends → query
        a._contactsReceiving = true; a.handlePayload(Uint8Array.from([4, 0, 0, 0, 0]));
        await new Promise(r => setTimeout(r, 300));
        out.queryAfterContacts = frames.some(f => f[0] === 22);
        // A call whose reply comes late must not hand that reply to the next call
        lateReply = 5600;
        const first = await a._companionCall(new Uint8Array([12, 5]), [0, 1], 5000);
        out.firstTimedOut = first === null;
        const t0 = performance.now();
        const second = a._companionCall(new Uint8Array([66, 0x76, 0x65, 0x72]), [29, 1], 5000);
        setTimeout(() => a.handlePayload(Uint8Array.from([29, 0x6f, 0x6b])), 1500);   // the real reply to "ver"
        const res = await second;
        out.secondGotItsOwn = !!res && res[0] === 29;
        out.waitedForLate = performance.now() - t0 > 500;
        return out;
    });
    check('Companion: no device query before the contact dump', r.queryBeforeContacts === false, JSON.stringify(r));
    check('Companion: device query once the contact dump ended', r.queryAfterContacts === true, JSON.stringify(r));
    check('Companion: a late reply is not taken by the next command', r.firstTimedOut && r.secondGotItsOwn, JSON.stringify(r));
    check('no page errors (command ordering)', errors.length === 0, errors.join(' | '));
    await ctx.close();
}

// ---- Resume with a finite Auto-remove keeps the resumed data -------------------
{
    const ctx = await browser.newContext();
    const { page, errors } = await openPage(ctx, base);
    const y = Date.now() - 26 * 3600 * 1000;
    const rows = []; for (let i = 0; i < 10; i++) rows.push(`${iso(y + i * 60000)},Flood Advert,fa${String(i).padStart(4, '0')},5E,3,,-90,,,,,`);
    await importCsv(page, tmp('ttl', [HDR, ...rows].join('\n')));
    await page.selectOption('#ttlSelect', '3600');                 // Auto-remove 1 h (persisted)
    await page.waitForTimeout(5000);
    await page.reload({ waitUntil: 'networkidle' });                // accept "Load previously captured data?"
    await page.waitForFunction(() => window.__mcApp?.model?.ready, null, { timeout: 15000 });
    await page.waitForTimeout(12000);                               // past the first 10 s cleanup tick
    const st = await page.evaluate(async () => ({
        ttl: document.getElementById('ttlSelect').value,
        disk: await window.__mcApp.model.obsSpan(-Infinity, Infinity).then(s => !!s) }));
    check('resumed old session with Auto-remove 1 h is not deleted', st.disk && st.ttl === 'Infinity', JSON.stringify(st));
    await page.addInitScript(() => {                                // now with that tick just after the database has been opened
        const wait = setInterval(() => {
            const a = window.__mcApp, read = a?.model.getKV;
            if (!read) return;
            clearInterval(wait);
            a.model.getKV = async function (k) {
                if (k === 'contacts') { a.cleanup(); await new Promise(r => setTimeout(r, 1000)); }
                return read.call(this, k);
            };
        }, 1);
    });
    const again = async () => {
        await page.selectOption('#ttlSelect', '3600');
        await page.reload({ waitUntil: 'load' });
        await page.waitForFunction(() => window.__mcApp?._startupDone, null, { timeout: 15000 });
        return page.evaluate(async () => { const a = window.__mcApp; a.cleanup(); await new Promise(r => setTimeout(r, 500)); return a.model.countHashes(); });
    };
    let saved = await again();
    check('…nor if the cleanup runs while it is being loaded', saved === 10, `${saved} of 10`);
    await page.selectOption('#hideSelect', 'all');                  // (Auto-remove is off by now)
    await page.reload({ waitUntil: 'load' });
    await page.waitForFunction(() => window.__mcApp?._startupDone, null, { timeout: 15000 });
    const counted = await page.evaluate(() => document.querySelector('#repTableBody tr[data-col="5E"] .rl-num')?.textContent);
    check('…and Seen Repeaters counts its packets once then', counted === '10', counted);
    await page.evaluate(() => {
        const a = window.__mcApp;
        a._ingestPacket('tomorrow', '5E', 'Flood Advert', '00', 5, -90, {}, null, { source: 'debug', timestamp: Date.now() + 24 * 3600e3 });
        return a.model.flush();
    });
    saved = await again();
    check('…nor if one of its packets is from the future (the clock was wrong)', saved === 11, `${saved} of 11`);
    check('no page errors (resume + Auto-remove)', errors.length === 0, errors.join(' | '));
    await ctx.close();
}

// ---- What the views show as time goes on: Auto-remove --------------------------
{
    let v; const got = [];
    for (const hours of [3, 1]) {                                  // (longer and no longer than what is kept in memory)
        await v?.ctx.close();
        v = await openCapture({ ttl: String(hours * 3600), hide: 'all' });
        await v.hears('A1', 3); await v.answers(0xc3); await v.pass(1); got.splice(0, 9, await v.shown(), await v.stars());
        await v.pass(20 * hours); await v.hears('B2', 2); await v.pass(1); got.push(await v.shown(), await v.stars());
        await v.pass(25 * hours); await v.pass(18 * hours); got.push(await v.shown(), await v.stars());   // nothing more is heard
        check(`Auto-remove ${hours} h: what is old leaves all the views, also with Display = All and no new packets`,
            got.join(' | ') === 'A1+C3 A1+C3 A1+C3 4 2 4 - | 1/1 | A1+B2+C3 A1+B2+C3 A1+B2+C3 6 3 6 - | 1/1 | B2 B2 B2 2 1 2 - | 0/0', got.join(' | '));
    }
    const y = Date.now() - 26 * 3600e3;
    const imports = async id => {
        await importCsv(v.page, tmp('views' + id, [HDR, ...[0, 1, 2].map(i => `${iso(y + i * 60000)},Flood Advert,${id}000${i},${id},3,,-90,,50.0${i},14.4,,`)].join('\n')));
        await v.ctx.clock.runFor(1000);
        return [await v.page.$eval('#ttlSelect', e => e.value), (await v.shown()).split(' ')[0]].join();
    };
    const old = await imports('5E');
    check('…an import turns it off, and the old packets are on the map at once', old === 'Infinity,5E+B2', old);
    await v.page.selectOption('#ttlSelect', '3600'); await v.pass(0); await v.page.selectOption('#ttlSelect', 'Infinity');
    const older = await imports('6F');
    check('…also after somebody has turned it off', /^Infinity,.*6F/.test(older), older);
    check('no page errors (Auto-remove)', v.errors.length === 0, v.errors.join(' | '));
    await v.ctx.close();
}

// ---- What the views show as time goes on: Stop, map tiles ----------------------
{
    let v; const got = [];
    for (const [hide, before] of [['3600', 130], ['all', 160]]) {
        v = await openCapture({ ttl: '10800', hide });
        await v.hears('A1', 30); await v.pass(150); await v.hears('A1', 130); await v.pass(0.3);
        await v.page.click('#pauseBtn'); await v.pass(0);
        got.splice(0, 9, await v.shown());
        for (const min of [40, 200]) { await v.pass(min); got.push(await v.shown()); }         // the first 30 have been deleted; all have
        check(`Stop (Display ${hide}): what is shown stays, though Auto-remove goes on`, got.join(' | ') === `A1 A1 A1 100 1 ${before} Page 1 / 2 | A1 A1 A1 100 1 130 Page 1 / 2 | A1 A1 A1 100 1 130 -`, got.join(' | '));
        check('no page errors (Stop)', v.errors.length === 0, v.errors.join(' | '));
        await v.ctx.close();
    }

    let online = false, tiles = 0;
    const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
    v = await openCapture({ mapSource: 'osm' }, r => {
        if (r.request().resourceType() !== 'image') return r.abort();
        tiles++;
        return online ? r.fulfill({ contentType: 'image/png', headers: { 'access-control-allow-origin': '*' }, body: PNG }) : r.abort('internetdisconnected');
    });
    await v.hears('A1'); await v.pass(0);
    const lost = tiles; tiles = 0; online = true;
    await v.pass(1); const now = tiles; tiles = 0; await v.pass(5);
    check('map tiles that couldn\'t be loaded are asked for again, until they are there', lost > 0 && now > 0 && now <= lost && tiles === 0, `${lost} failed, then ${now}, then ${tiles}`);
    check('no page errors (map tiles)', v.errors.length === 0, v.errors.join(' | '));
    await v.ctx.close();
}

// ---- What the views show as time goes on: a window that reaches further back ----
{
    const pick = (v, id, value) => v.page.selectOption(id, value).then(() => v.pass(0)), none = '- - - 0 0 0 -';
    let v = await openCapture({ ttl: '43200', hide: 'all' });
    await v.page.evaluate(async () => {
        const a = window.__mcApp, now = Date.now(), hear = (i, time) => a._ingestPacket('p' + i, 'A1', 'Flood Advert', '00', 5, -90, {}, null,
            { timestamp: time, lat: 50 + (i % 20) * 1e-4, lon: 14.4 + Math.floor(i / 20) * 1e-4 });
        for (let i = 0; i < 300; i++) hear(i, now - 11 * 3600e3 + i * 120e3);
        for (let i = 300; i < 400; i++) hear(i, now - 600e3 + (i - 300) * 5e3);
        a._ingestPacket('far', 'A1', 'Flood Advert', '00', 5, -90, {}, null, { timestamp: now - 11 * 3600e3, lat: 51, lon: 15 });
        await a._refreshWideView();
    });
    await v.pass(0);
    await v.page.evaluate(() => {
        const a = window.__mcApp, now = Date.now();
        a.signalMap.onViewChange({ minLat: 50, maxLat: 50.002, minLon: 14.4, maxLon: 14.402 }, 0.1);
        a._setChartZoom(now - 900e3, now);
        return a._loadTablePage(2);
    });
    await v.pass(0);
    const view = () => v.page.evaluate(() => [window.__mcApp._visibleChartPoints().length, window.__mcApp.signalMap._histPoints.length, document.getElementById('msgPageInfo').textContent].join());
    const was = await view(); await pick(v, '#ttlSelect', 'Infinity');
    const is = await view();
    check('a longer Auto-remove: map and charts stay zoomed, the table on its page', was === is && /^1\d\d,4\d\d,Page 3 /.test(is), `${was} → ${is}`);
    await v.page.evaluate(() => { const now = Date.now(); window.__mcApp._setChartZoom(now - 900e3, now - 60e3); });
    await v.pass(0);
    await v.page.evaluate(() => window.__mcApp._onStorageBack(false));
    await v.pass(0);
    const then = await view();
    check('…and the charts still show every packet there after a closed storage has been opened again', /^1\d\d,/.test(then), then);
    await v.ctx.close();

    for (const hide of ['all', '3600']) {
        v = await openCapture({ ttl: '10800', hide });
        await v.hears('A1', 3); await v.pass(150); await v.pass(150);
        const gone = await v.shown();
        await pick(v, '#ttlSelect', '43200'); if (hide !== 'all') await pick(v, '#hideSelect', 'all');
        const after = await v.shown();
        check(`…and a repeater whose packets have been deleted doesn't come back (Display ${hide})`, gone === none && after === none, `${gone} → ${after}`);
        await v.ctx.close();
    }
    v = await openCapture({ ttl: '10800', hide: 'all' });
    await v.hears('5E34'); await v.pass(150); await v.hears('5E12'); await v.hears('5E'); await v.pass(50);   // 5E34 is deleted
    await pick(v, '#ttlSelect', '43200');
    const either = (await v.shown()).split(' ').slice(0, 2).join(' ');
    check('…nor does what was 5E12 or 5E34 turn into 5E12 then', either === '5E+5E12/5E34 5E+5E12/5E34', either);
    await v.ctx.close();

    v = await openCapture({ ttl: 'Infinity', hide: '3600' });
    await v.hears('A1', 3); await v.pass(0);
    await v.pass(20);
    const zoom = (from, to) => v.page.evaluate(([from, to]) => {
        const a = window.__mcApp, now = Date.now();
        if (from) a._setChartZoom(now - from, now - to);
        return JSON.stringify(a._chartZoom);
    }, [from, to]);
    const set = await zoom(1500e3, 600e3); await v.page.click('#pauseBtn'); await v.pass(0);     // (its second half is empty)
    const kept = await zoom(); await v.page.click('#pauseBtn');
    check('Stop doesn\'t move a zoom that shows the last packets anyway', set === kept, `${set} → ${kept}`);
    const drawn = () => v.page.evaluate(() => {
        const a = window.__mcApp, w = a._lastChartWindow;
        return a._visibleChartPoints().filter(p => p.time >= w.tMin && p.time <= w.tMax).length + (a._chartZoom ? ' in the zoomed charts' : '');
    });
    await zoom(600e3, 300e3); await v.page.click('#pauseBtn'); await v.pass(0);
    const empty = await drawn(); await v.page.click('#pauseBtn');
    check('…but one that shows none at all', empty === '3 in the zoomed charts', empty);
    await zoom(600e3, 0);
    await v.pass(90);
    const silent = await v.shown();
    await v.page.click('#pauseBtn'); await v.pass(0);
    const stopped = [await v.shown(), await drawn()].join();
    check('Stop after a long silence: all the views show the hour before it', silent === none && stopped === 'A1 A1 A1 3 1 3 -,3 in the zoomed charts', `${silent} → ${stopped}`);
    await v.ctx.close();

    // The clock of the device was a day ahead for a while.
    const ahead = async settings => {
        v = await openCapture(settings);
        const now = await v.page.evaluate(() => Date.now());
        await v.ctx.clock.setSystemTime(now + 24 * 3600e3); await v.hears('F0'); await v.pass(0);
        await v.page.evaluate(() => window.__mcApp._loadTablePage(0));
        await v.ctx.clock.setSystemTime(now + 60e3); await v.hears('A1', 4); await v.pass(1);
    };
    await ahead({ ttl: 'Infinity', hide: '3600' });
    const running = [await v.shown()];
    await v.page.click('#pauseBtn'); await v.pass(1); await v.page.click('#pauseBtn'); await v.pass(0); running.push(await v.shown());
    check('a packet from the future: the others are in all the views, also after Stop and Resume', running.every(x => x === 'A1+F0 A1+F0 A1+F0 5 2 5 -'), running.join(' | '));
    await v.ctx.close();
    await ahead({ ttl: '10800', hide: 'all' });
    const got = [];
    const look = async () => got.push(await v.shown(), await v.page.evaluate(() => { const a = window.__mcApp; return a._visibleChartPoints().every(p => p.time >= a._lastChartWindow.tMin); }));
    const reload = async () => {
        await v.page.reload({ waitUntil: 'load' });
        await v.page.waitForFunction(() => window.__mcApp?._startupDone, null, { polling: 50, timeout: 15000 });
        await drawLess(v.page); await v.pass(0);
    };
    await look();
    await v.page.click('#pauseBtn'); await v.pass(0); await look();
    await reload(); await look();
    check('…and after Stop or a reload, if Display is All,', got.join(' | ') === Array(3).fill('A1+F0 A1+F0 A1+F0 5 2 5 - | true').join(' | '), got.join(' | '));
    check('no page errors (window that reaches further back)', v.errors.length === 0, v.errors.join(' | '));
    await v.ctx.close();

    // "5E" is either 5E12 or 5E34, and that one was heard only at the beginning.
    v = await openCapture({ ttl: 'Infinity', hide: 'all' });
    const y = Date.now() - 26 * 3600e3, same = [];
    await importCsv(v.page, tmp('ambiguous', [HDR, ...[[0, '5E34'], [1, '5E12'], [150, '5E12'], [160, '5E'], [170, '5E'], [240, 'A1']].map(([min, id]) =>
        `${iso(y + min * 60000)},Flood Advert,e${min},${id},3,,-90,,50.0${min},14.4,,`)].join('\n')));
    await v.page.addInitScript(() => {                                                          // (the map takes its labels first)
        const wait = setInterval(() => {
            const m = window.__mcApp?.model, read = m?.bucketObs;
            if (!read) return;
            clearInterval(wait);
            m.bucketObs = async function (...a) { await new Promise(r => setTimeout(r, 1000)); return read.apply(this, a); };
        }, 1);
    });
    const look3 = async () => same.push((await v.shown()).split(' ').slice(0, 3).join(' '));
    await reload(); await look3();
    for (const hide of ['10800', '900', 'all']) { await pick(v, '#hideSelect', hide); await look3(); }
    const labels = ['5E+5E+5E12/5E34+A1', '5E+5E12/5E34+A1', 'A1', '5E+5E+5E12/5E34+A1'].map(x => `${x} ${x} ${x}`);
    check('an ambiguous repeater has the same label in all the views, whatever Display window is chosen', same.join(' | ') === labels.join(' | '), same.join(' | '));
    await v.ctx.close();
    v = await openCapture({ ttl: 'Infinity', hide: 'all' });
    await importCsv(v.page, tmp('counts', [HDR, ...[[0, '5E34'], [1, '5E12'], [2, '5E12'], [200, '5E'], [210, '5E'], [240, 'A1']].map(([min, id]) =>
        `${iso(y + min * 60000)},Flood Advert,e${min},${id},3,,-90,,50.0${min},14.4,,`)].join('\n')));
    await reload();
    const counts = await v.page.evaluate(() => [...document.querySelectorAll('#repTableBody tr')].map(tr => `${tr.dataset.col}:${tr.querySelector('.rl-num').textContent}`).sort().join(' '));
    check('…and the right number of packets after a reload', counts === '5E12/5E34:2 5E12:2 5E34:1 A1:1', counts);
    await v.ctx.close();
    v = await openCapture({ ttl: 'Infinity', hide: 'all' });
    await v.hears('5E34'); await v.hears('5E12'); await v.pass(80);
    await pick(v, '#hideSelect', '900'); await v.hears('5E'); await v.pass(0);
    const late = [await v.shown()];
    await pick(v, '#hideSelect', 'all'); late.push(await v.shown());
    check('…also one that is heard while the two are older than the window', late.join(' | ') === '5E12/5E34 5E12/5E34 5E12/5E34 1 1 1 - | 5E+5E+5E12/5E34 5E+5E+5E12/5E34 5E+5E+5E12/5E34 3 3 3 -', late.join(' | '));
    await v.ctx.close();
}

// ---- What the views show as time goes on: outgoing signal ----------------------
{
    const v = await openCapture({ ttl: 'Infinity', hide: 'all' }), got = [];
    await v.hears('A1'); await v.pass(5); await v.answers(0xc3); await v.pass(70); await v.hears('A1'); await v.pass(1);
    got.splice(0, 9, await v.stars());
    check('outgoing points are shown as long as the Display window says, not for an hour', got[0] === '1/1', got[0]);
    await v.answers(0xd4);
    await v.page.evaluate(() => window.__mcApp.mapCache.refresh());                             // (zoomed before the answer is saved)
    await v.pass(0); got.splice(0, 9, await v.stars());
    check('…also one that comes just before the map is read again', got[0] === '2/2', got[0]);
    await v.page.selectOption('#hideSelect', '3600'); await v.pass(0); await v.hears('A1'); await v.pass(0);
    await v.page.evaluate(() => window.__mcApp.mapCache.refresh()); await v.pass(0); got.splice(0, 9, await v.stars());
    await v.page.selectOption('#hideSelect', 'all'); await v.pass(0); got.push(await v.stars());
    check('…and the older ones are back with a longer window', got.join(' | ') === '1/1 | 2/2', got.join(' | '));
    got.splice(0, 9, await v.shown());
    await v.page.evaluate(async () => {
        const a = window.__mcApp, ttl = document.getElementById('ttlSelect'), pick = x => { ttl.value = x; ttl.dispatchEvent(new Event('change')); };
        a.cleanup = () => {};                                      // (it would really delete them, every 10 s)
        pick('3600'); await a._refreshWideView(); pick('Infinity');
        delete a.cleanup;
    });
    await v.pass(0); got.push(await v.shown());
    check('Auto-remove picked by mistake: what hasn\'t been deleted yet is there again', got[0] === got[1] && /C3/.test(got[0]), got.join(' | '));
    check('no page errors (outgoing points)', v.errors.length === 0, v.errors.join(' | '));
    await v.ctx.close();
}

// ---- Saved captures: the question at the start, and a database that goes away ---
{
    const ctx = await browser.newContext();
    // Opens the app and answers its questions; leaves it right after run().
    const start = async (answers = [], run = () => {}) => {
        const page = await ctx.newPage(), asked = [];
        page.on('dialog', d => {
            if (d.type() === 'beforeunload') return d.accept();
            asked.push(d.message());
            return answers.shift() ? d.accept() : d.dismiss();
        });
        await page.goto(base, { waitUntil: 'load' });
        await page.waitForFunction(() => window.__mcApp?._startupDone, null, { timeout: 15000 });
        await page.waitForTimeout(300);
        const found = await page.evaluate(async () => ({ id: window.__mcApp._tabId, rx: window.__mcApp.totalRxCount,
            saved: await window.__mcApp.model.countHashes(), dbs: (await indexedDB.databases()).map(d => d.name).join() }));
        const result = { asked, ...found, ...await run(page) };
        await page.goto('about:blank'); await page.close();
        return result;
    };
    const live = n => { for (let i = 0; i < n; i++) window.__mcApp._ingestPacket('h' + performance.now() + i, '5E', 'Flood Advert', '00', 5, -90, {}, null, { source: 'debug' }); };
    const first = await start([], page => page.evaluate(live, 3));
    let r = await start([true], page => page.evaluate(async live => {
        eval(`(${live})`)(2);
        window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
        await new Promise(r => setTimeout(r, 300));
        return { early: await window.__mcApp.model.countHashes() };
    }, live.toString()));
    check('packets that came in right before the page was left are saved', r.asked.length === 1 && r.rx === 3 && r.saved === 3, JSON.stringify(r));
    check('…as that begins before the page goes away', r.early === 5, JSON.stringify(r));
    r = await start([false, false]);
    check('saved data declined, but not to be deleted: a second question, and it stays', r.asked.length === 2 && /for good/.test(r.asked[1]) && r.dbs.includes(first.id) && r.rx === 0, JSON.stringify(r));
    r = await start([false, true]);
    check('…offered again; deleted once that is confirmed', r.asked.length === 2 && /^Load previously captured data/.test(r.asked[0]) && !r.dbs.includes(first.id), JSON.stringify(r));
    r = await start();
    check('…and then no more questions', r.asked.length === 0, JSON.stringify(r));

    // The browser deletes the database during a capture (as when it needs the space).
    r = await start([], async page => {
        await page.evaluate(live, 4); await page.waitForTimeout(4600);
        await (await ctx.newCDPSession(page)).send('Storage.clearDataForOrigin', { origin: new URL(base).origin, storageTypes: 'indexeddb' });
        await page.evaluate(live, 2);
        const alarm = await page.waitForSelector('#saveAlarm:not(.hidden)', { timeout: 10000 }).then(e => e.innerText(), () => '');
        await page.click('#saveAlarmClose'); await page.evaluate(live, 1); await page.waitForTimeout(4600);
        return { alarm: alarm.replace(/\s+/g, ' '), saved: await page.evaluate(() => window.__mcApp.model.countHashes()) };
    });
    check('database deleted during a capture: an alarm, and what is in memory is saved again', /deleted/.test(r.alarm) && r.saved === 7, JSON.stringify(r));
    r = await start([true]);
    check('…and is offered at the next start', r.asked.length === 1 && r.rx === 7, JSON.stringify(r));

    // The disk is full (for half a minute, then not any more).
    r = await start([true], page => page.evaluate(async live => {
        const a = window.__mcApp, { PacketStore } = await import(performance.getEntriesByType('resource').find(e => /packet-store\.js/.test(e.name)).name);
        const shown = id => !document.getElementById(id).classList.contains('hidden');
        const saved = a.model.countHashes.bind(a.model), was = PacketStore.prototype._write;
        PacketStore.prototype._write = async () => false;
        eval(`(${live})`)(2);
        const out = [];
        for (let i = 0; i < 4; i++) { await a.model.flush(); a._checkSaving(); out.push(+shown('saveAlarm')); }
        out.push(+shown('saveWarn'), await saved());
        PacketStore.prototype._write = was;
        await a.model.flush(); a._checkSaving();
        return { full: [...out, +shown('saveAlarm'), +shown('saveWarn'), await saved()].join() };
    }, live.toString()));
    check('disk full: an alarm after half a minute, and all is saved later', r.full === '0,0,1,1,1,7,0,0,9', JSON.stringify(r));

    // For the pages below: packets `ages` minutes old, an export, and the app's
    // PacketStore, to which the browser can refuse to write for lack of space
    // (the quota is used up) or whose database it can close.
    await ctx.addInitScript(() => { window.__tools = async () => {
        const a = window.__mcApp, { PacketStore } = await import(performance.getEntriesByType('resource').find(e => /packet-store\.js/.test(e.name)).name);
        const P = PacketStore.prototype, { _write, _txComplete, _connect } = P, { commit } = IDBTransaction.prototype;
        let store, csv = '', n = 0;
        P._write = function (...args) { store = this; return _write.apply(this, args); };
        await a.model.setKV('x', 1);
        window.showSaveFilePicker = async () => ({ createWritable: async () => ({ write: async t => { csv = t; }, close: async () => {} }) });
        return {
            packets(...ages) { for (const min of ages) a._ingestPacket('t' + ++n, '5E', 'Flood Advert', '00', 5, -90, {}, null, { source: 'debug', timestamp: Date.now() - min * 60e3 }); },
            async saved() { const all = []; await a.model.eachObs(-Infinity, Infinity, o => { all.push(o.hash); }); return all.length + (new Set(all).size < all.length ? ' with duplicates' : ''); },
            refuse(...stores) {
                IDBTransaction.prototype.commit = stores.length ? function () { this.abort(); } : commit;
                P._txComplete = tx => {
                    if (!stores.some(s => tx.objectStoreNames.contains(s))) return _txComplete(tx);
                    try { tx.abort(); } catch {}
                    throw new DOMException('full', 'QuotaExceededError');
                };
            },
            close() { P._connect = async () => false; store.db.close(); store.db.onclose(); },
            async reopen() { P._connect = _connect; while (!a.model.ready) await this.wait(100); await a.model.flush(); },
            async export() { csv = ''; await a._exportCsv(); return csv.split('\n').filter(l => l && !l.startsWith('#')).slice(1); },
            import: () => a._importCsvFiles([new File([csv], 'x.csv')]),
            alarm() { const el = document.getElementById('saveAlarm'); return el.classList.contains('hidden') ? '' : el.innerText.replace(/\s+/g, ' '); },
            wait: ms => new Promise(r => setTimeout(r, ms)),
        };
    }; });
    r = await start([false, true], page => page.evaluate(async () => {
        const a = window.__mcApp, t = await window.__tools(), left = [];
        t.packets(12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1); await a.model.flush();
        t.refuse('obs', 'hashes', 'sent', 'kv');
        for (let i = 0; i < 3; i++) { a._persistOnHide(); await a.model.setKV('contacts', []); await t.wait(200); left.push(await t.saved()); }
        const quiet = t.alarm();
        t.packets(0); await a.model.flush(); await t.wait(200);
        const first = t.alarm();
        for (let i = 0; i < 3; i++) { await a.model.flush(); a._checkSaving(); }
        await t.wait(200);
        const then = t.alarm(), exported = await t.export(), stuck = await t.saved();
        t.refuse(); await a.model.flush(); a._checkSaving();
        const last = t.alarm();
        document.getElementById('saveAlarmClose').click();
        a._showSaveAlarm(false);   // (as when saving gets stuck and works again)
        return { left: left.join(), quiet, first, then, last, closed: t.alarm(), numbers: [stuck, exported.length, await t.saved()].join() };
    }));
    check('storage full, but nothing to be saved: no packet is deleted', r.left === '12,12,12' && r.quiet === '', JSON.stringify(r));
    check('…with a packet to be saved, the oldest quarter is, once, and the user is told', /deleted.*the oldest 3 packets/.test(r.first) && r.numbers === '9,10,10', JSON.stringify(r));
    check('…also after another alarm has come and gone', /can't be saved.*the oldest 3 packets.*kept in memory/.test(r.then) && /deleted.*the oldest 3 packets/.test(r.last)
        && !/kept in memory/.test(r.last) && r.closed === '', JSON.stringify(r));

    r = await start([false, true], page => page.evaluate(async () => {
        const t = await window.__tools();
        t.refuse('obs'); t.packets(0); await window.__mcApp.model.flush();
        const rows = await t.export(), saved = await t.saved();
        t.refuse(); await window.__mcApp.model.flush();
        return { rows, saved };
    }));
    check('a packet that is only half saved is exported in full', r.saved === '0' && r.rows.length === 1 && r.rows[0].includes(',Flood Advert,t1,5E,'), JSON.stringify(r));

    r = await start([false, true, true], page => page.evaluate(async () => {
        const a = window.__mcApp, t = await window.__tools();
        t.packets(300, 50, 30, 1); await a.model.flush(); a.cleanup(); await t.wait(500);
        t.close();
        t.packets(0, 0); a.cleanup(); await t.wait(500);
        const kept = a.model.recentSize, exported = (await t.export()).length;
        await t.import();
        const rx = a.totalRxCount;
        await t.reopen();
        return { numbers: [kept, exported, rx, await t.saved()].join() };
    }));
    check('database closed: what is in memory stays there, can be exported, and is saved later', r.numbers === '5,5,6,6' && /still in memory/.test(r.asked[2]), JSON.stringify(r));
    check('…nothing can be imported meanwhile', /^Can't import now/.test(r.asked[3]) && r.asked.length === 4, JSON.stringify(r));

    r = await start([false, true, true], page => page.evaluate(async () => {
        const a = window.__mcApp, t = await window.__tools();
        t.packets(3, 2, 1); await a.model.flush(); await t.export();
        const was = a.model.obsForHash; let n = 0;
        a.model.obsForHash = function (h) { if (++n === 2) { t.close(); return []; } return was.call(this, h); };
        await t.import();
        a.model.obsForHash = was;
        await t.reopen();
        return { numbers: [a.totalRxCount, await t.saved()].join() };
    }));
    check('…also when it is closed in the middle of an import: no packet comes in twice', r.numbers === '3,3' && /^Can't import now/.test(r.asked.at(-1)), JSON.stringify(r));

    r = await start([false, true], page => page.evaluate(async () => {
        const a = window.__mcApp, t = await window.__tools();
        t.packets(12, 11, 10, 9, 8, 7, 6, 5, 4, 3, 2, 1); await a.model.flush();
        t.refuse('obs', 'hashes', 'sent', 'kv'); t.packets(0);
        const was = a.model.eachObs;                                // (a big capture takes its time)
        a.model.eachObs = async function (...args) { await t.wait(400); return was.apply(this, args); };
        const rows = await t.export();
        a.model.eachObs = was;
        await t.wait(400); t.refuse(); await a.model.flush();
        return { numbers: [rows.length, rows.filter(l => l.includes(',Flood Advert,')).length, await t.saved()].join() };
    }));
    check('storage full just as an export begins: the export has everything', r.numbers === '13,13,10', JSON.stringify(r));

    // The reply of a node that is known by a longer id than the reply has.
    r = await start([false, true, true], page => page.evaluate(async () => {
        const a = window.__mcApp, t = await window.__tools();
        a._ingestPacket('t0', '5E9F12AB', 'Flood Advert', '00', 5, -90, {}, null, { source: 'debug' }); await a.model.flush();
        t.close();
        const [col, label] = [a._resolveColReadonly('5E9F12'), '5E9F12'], sent = { time: Date.now(), snr: 6, label, lat: null, lon: null };
        a._sentSnrHistory.push({ ...sent, col }); a.model.bufferSent({ ...sent, rawId: label });
        const rows = (await t.export()).filter(l => l.includes(',SentSNR,')).length;
        await t.reopen();
        return { col, rows };
    }));
    check('database closed: an outgoing-SNR reading is exported once', r.col === '5E9F12AB' && r.rows === 1, JSON.stringify(r));

    r = await start([false, true], page => page.evaluate(async live => {
        eval(`(${live})`)(3); await window.__mcApp.model.flush();
        await window.__mcApp.model.pruneOlderThan(Date.now() + 1000);
    }, live.toString()));
    r = await start();
    check('no question about a capture whose packets have all been removed', r.asked.length === 0 && r.rx === 0, JSON.stringify(r));

    await ctx.close();

    // Two tabs are loaded again at the same time, as by a browser that restores
    // them, and ask about the same capture. Only one of them can have it.
    for (const wantsToDelete of [false, true]) {
        const ctx = await browser.newContext();
        const tab = async () => {
            const page = await ctx.newPage(), t = { page, questions: [] };
            page.on('dialog', d => { if (d.type() === 'beforeunload') d.accept(); else t.questions.push(d); });
            t.asked = async () => { for (let i = 0; i < 50 && !t.questions.length; i++) await sleep(100); return t.questions.shift(); };
            t.started = () => page.waitForFunction(() => window.__mcApp?._startupDone, null, { timeout: 10000, polling: 50 });
            t.state = () => page.evaluate(async () => ({ id: window.__mcApp._tabId, saved: await window.__mcApp.model.countHashes(), alarm: !document.getElementById('saveAlarm').classList.contains('hidden') }));
            await page.goto(base); await t.started();
            return t;
        };
        const other = await tab(), owner = await tab();
        await owner.page.evaluate(async live => { eval(`(${live})`)(3); await window.__mcApp.model.flush(); }, live.toString());
        await owner.page.reload({ waitUntil: 'commit' });
        let q = await owner.asked();
        await other.page.reload({ waitUntil: 'commit' });
        const same = await other.asked();
        if (wantsToDelete) { await q.dismiss(); q = await owner.asked(); }
        await same?.accept(); await other.started();
        await q.accept();
        const told = await owner.asked(); await told?.accept(); await owner.started(); await sleep(1500);
        const [x, y] = [await other.state(), await owner.state()];
        check(wantsToDelete ? '…nor delete it when the other one has it' : 'two tabs that ask about the same capture don\'t both get it',
            x.saved === 3 && !x.alarm && y.saved === 0 && x.id !== y.id && /open in another tab/.test(told?.message()), JSON.stringify({ x, y, told: told?.message() }));
        await ctx.close();
    }
}

// ---- The position of the phone / computer: outdated, too rough, back again -----
{
    const M = 1 / 111320;   // a meter in degrees of latitude
    // What a packet would get now, and what the note next to the setting says.
    const now = page => page.evaluate(() => {
        const a = window.__mcApp, warn = document.getElementById('locSourceWarn');
        a._collecting = true; a._updateLocSourceWarning();
        const { lat } = a._myLocation();
        return `${lat?.toFixed(4) ?? 'none'} ${warn.classList.contains('hidden') ? '' : warn.querySelector('.loc-source-text').textContent}`.trim();
    });
    const hide = (page, on) => page.evaluate(on => {
        Object.defineProperty(document, 'hidden', { configurable: true, get: () => on });
        document.dispatchEvent(new Event('visibilitychange'));
    }, on);
    const open = async (opts, init) => {
        const ctx = await browser.newContext(opts);
        await ctx.clock.install();
        if (init) await ctx.addInitScript(init);
        return { ctx, ...await openPage(ctx, base) };
    };

    // The Android app, with a stand-in for the native code behind its page
    let { ctx, page, errors } = await open({}, () => {
        window.AndroidBle = {};
        window.__calls = [];
        window.AndroidGeo = { hasPermission: () => true, hasPrecise: () => !!window.__precise, isResting: () => window.__resting };
        for (const f of ['startUpdates', 'stopUpdates', 'askPrecise']) window.AndroidGeo[f] = () => window.__calls.push(f);
    });
    const fix = (lat, accuracy = 6, ageS = 0) => page.evaluate(a => window.__mcGeoUpdate(a[0], 14.4, a[1], Date.now() - a[2] * 1000), [lat, accuracy, ageS]);
    const calls = () => page.evaluate(() => window.__calls.splice(0).join());
    await page.waitForFunction(() => window.__calls.includes('startUpdates'));                // it is allowed, so the app begins by itself
    await fix(50.1, 6, 3600);
    const got = [await now(page)];                                                            // the last known one
    for (let i = 40; i >= 0; i--) await fix(50.1 + (40 - i) * 1.5 * M, 6, i);                 // a walk
    got.push(await now(page)); await ctx.clock.fastForward(28000); got.push(await now(page));
    await ctx.clock.fastForward(5000); got.push(await now(page));
    check('app: a walker\'s position counts for 30 s after the last one', got.join(' | ') === 'none ⚠ position 1 h old | 50.1005 | 50.1005 | none ⚠ position 33 s old', got.join(' | '));
    got.length = 0;
    for (let i = 150; i >= 0; i--) await fix(50.1 + i % 3 * 3 * M, 12, i);                    // standing around
    for (const s of [115, 10]) { await ctx.clock.fastForward(s * 1000); got.push(await now(page)); }
    await page.evaluate(() => { window.__resting = true; }); got.push(await now(page));
    check('…for 2 minutes if they were standing, and as long as the phone lies still', got.join(' | ') === '50.1000 | none ⚠ position 2 min old | 50.1000', got.join(' | '));
    await page.evaluate(() => { window.__resting = false; });
    await fix(50.2, 2000); got.splice(0, 9, await now(page)); await calls();
    await page.click('#enableLocationBtn'); got.push(await calls());
    check('…an approximate one doesn\'t, and a button asks for the precise one', got.join(' | ') === 'none ⚠ position ±2 km | askPrecise', got.join(' | '));
    await page.evaluate(() => { window.__precise = true; });
    await hide(page, true); await hide(page, false); got.splice(0, 9, await calls());
    check('…which may also be allowed in Android\'s settings', got[0] === 'startUpdates', got[0]);
    await fix(50.2, 1600); got.splice(0, 9, await now(page), await page.isVisible('#enableLocationBtn'), await page.textContent('#locationStatus'), await calls());
    check('…without the button if that is allowed, but there is no GPS', /^none ⚠ position ±2 km \| false \| The position is known only to ±1\.6 km.* \| startUpdates$/.test(got.join(' | ')), got.join(' | '));
    await page.evaluate(() => window.__mcGeoError(2, 'Location is turned off on this phone')); await calls();
    await ctx.clock.fastForward(31000);
    check('…and after an error the app asks for the position again by itself', await calls() === 'startUpdates');
    await fix(50.3); await page.selectOption('#locSourceSelect', 'device'); await calls();
    await hide(page, true); got.splice(0, 9, await calls()); await hide(page, false); got.push(await calls());
    check('…the GPS rests while nobody needs it', got.join(' | ') === 'stopUpdates | startUpdates', got.join(' | '));
    check('no page errors (position, app)', errors.length === 0, errors.join(' | '));
    await ctx.close();

    // On a computer, a browser reports a position only when it changes, and none
    // to a hidden page (a stand-in, because the real one stamps its positions
    // with the real time).
    const inBrowser = async opts => {
        ({ ctx, page, errors } = await open({ permissions: ['geolocation'], ...opts }, () => {
            navigator.geolocation.watchPosition = (report, fail) => { window.__report = report; window.__fail = fail; return 1; };
        }));
        await page.waitForFunction(() => window.__report);
    };
    const move = (latitude, accuracy = 20) => page.evaluate(([latitude, accuracy]) => window.__report({ coords: { latitude, longitude: 14.4, accuracy }, timestamp: Date.now() }), [latitude, accuracy]);
    const drive = async () => { for (let i = 0; i <= 6; i++) { await ctx.clock.fastForward(5000); await move(50.1 + i * 60 * M); } };
    // What packets get now and `s` seconds later.
    const over = async (...s) => { const out = [await now(page)]; for (const x of s) { await ctx.clock.fastForward(x * 1000); out.push(await now(page)); } return out.join(' | '); };
    await inBrowser();
    await drive(); got.splice(0, 9, await over(600)); await hide(page, true); got.push(await over(600));
    check('browser: the position of a computer that isn\'t moved any more stays valid, also hidden', got.join(' | ') === Array(4).fill('50.1032').join(' | '), got.join(' | '));
    await hide(page, false); await drive(); await hide(page, true); got.splice(0, 9, await over(25, 10));
    check('…on the move, it doesn\'t once the page is hidden', /^50\.1032 \| 50\.1032 \| none ⚠ position 3\d s old$/.test(got[0]), got[0]);
    await hide(page, false); await move(50.1); await ctx.clock.fastForward(600000); await move(50.1);
    await page.evaluate(() => window.__fail({ code: 2, message: 'No response received.' })); got.splice(0, 9, await over(25, 100));
    check('…nor when the browser can\'t find it any more', got[0] === '50.1000 | 50.1000 | none ⚠ position 2 min old', got[0]);
    await move(50.1); await ctx.clock.fastForward(600000); await move(50.2, 20000); got.splice(0, 9, await over(100, 25));
    check('…or knows it only roughly all of a sudden', got[0] === '50.1000 | 50.1000 | none ⚠ position 12 min old', got[0]);
    check('no page errors (position, browser)', errors.length === 0, errors.join(' | '));
    await ctx.close();
    await inBrowser();
    await move(50.1, 5000); got.splice(0, 9, await over(600)); await hide(page, true); await ctx.clock.fastForward(60000);
    await hide(page, false); await move(50.1, 5000); got.push(await over(600));
    check('…but one that is never known any better keeps its position, also after a look at another tab', got.join(' | ') === Array(4).fill('50.1000').join(' | '), got.join(' | '));
    await ctx.close();

    await inBrowser({ userAgent: 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36' });
    await drive(); got.splice(0, 9, await over(25, 10));
    check('browser on a phone: no new positions means that there is no signal', /^50\.1032 \| 50\.1032 \| none ⚠ position 3\d s old$/.test(got[0]), got[0]);
    check('no page errors (position, browser on a phone)', errors.length === 0, errors.join(' | '));
    await ctx.close();
}

// ---- UI fixes from the second review round ------------------------------------
{
    const now = Date.now();
    // Header dots follow a theme switch
    {
        const ctx = await browser.newContext();
        const { page, errors } = await openPage(ctx, base);
        await importCsv(page, tmp('th', [HDR, `${iso(now - 30000)},Flood Advert,ff0001,5E,3,,-110,,,,,`].join('\n')));
        const get = () => page.evaluate(() => ({ head: document.querySelector('#msgTableHead .rl-dot')?.style.background, rep: document.querySelector('#repTableBody .rl-dot')?.style.background }));
        const a = await get();
        await page.click('#themeToggleBtn'); await page.waitForTimeout(300);
        const b = await get();
        check('packet-table header dots follow a theme switch', a.head !== b.head && b.head === b.rep, JSON.stringify({ a, b }));
        // Detail row reopened while the previous one is still closing stays open
        await importCsv(page, tmp('dt', [HDR, `${iso(now - 20000)},Flood Advert,ab0001,5E,3,,-110,,,,,`, `${iso(now - 19000)},Flood Advert,ab0001,8A,4,,-100,,,,,`].join('\n')));
        await page.click('#msgTableBody td.sig-snr[data-hash="ab0001"][data-col="5E"]'); await page.waitForTimeout(400);
        await page.click('tr.detail-row td'); await page.waitForTimeout(50);
        await page.click('#msgTableBody td.sig-snr[data-hash="ab0001"][data-col="8A"]'); await page.waitForTimeout(700);
        const det = await page.$$eval('tr.detail-row', t => t.map(x => x.dataset.col));
        check('a detail opened right after closing another stays open', det.length === 1 && det[0] === '8A', JSON.stringify(det));
        // Zoom is reset by Clear data
        await page.evaluate(() => { const a = window.__mcApp; const f = a._chartFullWindow; if (f) a._setChartZoom(f.tMin, f.tMin + (f.tMax - f.tMin) / 3); });
        await page.evaluate(() => window.__mcApp._clearAllData()); await page.waitForTimeout(300);
        check('Clear data resets the chart zoom', await page.evaluate(() => window.__mcApp._chartZoom === null && document.querySelector('.chart-zoom-reset').classList.contains('hidden')));
        // A new day: the times shown get their date
        const drawn = await page.evaluate(() => {
            const a = window.__mcApp, out = []; let n = 0;
            a._renderMsgTable = () => { n++; };
            a.windows.displayMs = Infinity;                          // (a finite window draws the table anyway)
            for (const day of [a._shownDay, 'yesterday', null]) { if (day) a._shownDay = day; n = 0; a._tick(); out.push(n); }
            return out.join();
        });
        check('the table is drawn again when the date changes, once', drawn === '0,1,0', drawn);
        check('no page errors (UI round 2)', errors.length === 0, errors.join(' | '));
        await ctx.close();
    }
    // Chart time labels follow local time (India: UTC+5:30)
    {
        const ctx = await browser.newContext({ timezoneId: 'Asia/Kolkata' });
        const { page } = await openPage(ctx, base);
        const rows = [HDR]; for (let i = 0; i < 60; i++) rows.push(`${iso(now - 20 * 3600000 + i * 20 * 60000)},Flood Advert,ee${String(i).padStart(4, '0')},5E,${i % 10},,-90,,,,,`);
        await importCsv(page, tmp('tz', rows.join('\n')));
        await page.waitForTimeout(500);
        const lbls = await page.$$eval('#snrChart text', t => t.map(x => x.textContent).filter(x => /\d\d:\d\d/.test(x)));
        check('chart time labels sit on whole local hours (Asia/Kolkata)', lbls.length > 0 && lbls.every(l => /:00$/.test(l)), lbls.join(' | '));
        await ctx.close();
    }
}

// ---- Connection fixes (fake serial / WiFi ports) --------------------------------
{
    const ctx = await browser.newContext();
    const { page, errors, dialogs } = await openPage(ctx, base);
    const r = await page.evaluate(async () => {
        const app = window.__mcApp, out = {};
        const mkPort = ({ wifi = false, openMs = 0 } = {}) => {
            const p = { closed: 0, opened: 0, listeners: {},
                getInfo: () => (wifi ? { wifi: true } : {}),
                open: () => new Promise(r => setTimeout(() => { p.opened++; r(); }, openMs)),
                close: async () => { p.closed++; },
                addEventListener() {}, removeEventListener() {},
                readable: { getReader: () => ({ read: () => new Promise(() => {}), releaseLock() {} }) },
                writable: { getWriter: () => ({ write: async () => {}, releaseLock() {} }) } };
            return p;
        };
        // 1) Auto-reconnect to a silent device: no blocking alert
        const before = window.__dialogCount = 0;
        await app.connectToSerialPort(mkPort(), { auto: true });
        out.autoStatus = document.getElementById('statusText').textContent;
        // 2) Cancel while the port is still opening
        const slow = mkPort({ openMs: 800 });
        const pr = app.connectToSerialPort(slow);
        await new Promise(r => setTimeout(r, 100));
        await app.disconnect();
        out.afterCancel = document.getElementById('statusText').textContent;
        await pr;
        out.slowClosed = slow.closed; out.serialAfter = !!app.serialPort;
        // 3) Position from the radio: the age of its GPS fix is known before the contact list comes in
        const send = app._sendFrame, order = [], u = mkPort();
        const reply = (...b) => setTimeout(() => app.handlePayload(Uint8Array.from(b)), 20);
        app._sendFrame = async b => {
            order.push(b[0]);
            if (b[0] === 22) reply(13, 14);
            if (b[0] === 66 && new TextDecoder().decode(b.subarray(1)) === 'st|gps') reply(29, ...new TextEncoder().encode('st|> on, active, no fix, continuous'));
        };
        app._locSource = 'device'; app._serialBtnKind = 'serial';
        app.serialPort = u; app.device = { kind: 'serial' }; app.conn.beginAttempt('serial');
        app._setDeviceLocation(50.1, 14.4);                      // as read while detecting the device
        await app._finishCompanionConnect(u);
        out.usbOrder = order.join(); out.usbCollecting = app._collecting; out.usbLat = app._myLocation().lat;
        app.onDisconnected(); app._sendFrame = send; app._locSource = 'phone';
        // 4) Android: a USB radio that was unplugged and is back waits for the user's permission
        const alarms = [], state = () => document.getElementById('statusText').textContent;
        app._playDisconnectAlarm = () => { alarms.push('sound'); }; app._showDisconnectAlarm = () => { alarms.push('disconnected'); };
        app.quickConnect = () => app.quickConnectSerial({ id: 'serial:239A:8029', usbVendorId: 0x239a, usbProductId: 0x8029 }, { auto: true });
        const reconnect = async answers => {
            Object.defineProperty(navigator, 'serial', { configurable: true, value: { getPorts: async () => [], askAgain: async () => answers.shift() } });
            app.conn.finalise(); app.conn.drop(); app.reconnect.start();
            await new Promise(r => setTimeout(r, 700));
        };
        await reconnect(['asked', 'denied']);
        out.usbAsked = [state(), document.querySelector('#disconnectAlarm:not(.hidden) .disconnect-alarm-title')?.textContent, alarms.join()].join(' | ');
        app.reconnect.kick(); await new Promise(r => setTimeout(r, 100));
        out.usbDenied = [state(), app.reconnect.active, alarms.join()].join(' | ');
        app._hideDisconnectAlarm(); alarms.length = 0;
        await reconnect(['absent']);
        out.usbAbsent = [state(), app.reconnect.active, alarms.join()].join(' | ');
        await app.disconnect();
        return out;
    });
    check('auto-reconnect to a device that does not answer shows no dialog', dialogs.length === 0, JSON.stringify({ r, dialogs }));
    check('Cancel while a port is opening: status Disconnected, port closed once open', /Disconnected/.test(r.afterCancel) && r.slowClosed === 1 && !r.serialAfter, JSON.stringify(r));
    check('USB/WiFi, position from the radio: its GPS is checked before the contact list', r.usbOrder === '20,22,66,4' && r.usbCollecting && r.usbLat === null, JSON.stringify(r));
    check('a USB radio plugged in again: the reconnect waits for the permission, with an alarm', r.usbAsked === 'Waiting for USB access… | USB access needed | sound', r.usbAsked);
    check('…and ends if it is refused', r.usbDenied === 'Disconnected | false | sound,disconnected', r.usbDenied);
    check('…but goes on quietly while the radio is unplugged', r.usbAbsent === 'Reconnecting… | true | ', r.usbAbsent);
    check('no page errors (connection fixes)', errors.length === 0, errors.join(' | '));
    await ctx.close();
}

// ---- USB and WiFi: a repeater's packet log; a device that falls silent ----------
{
    const ctx = await browser.newContext();
    await ctx.clock.install();
    const { page, errors, dialogs } = await openPage(ctx, base);
    await drawLess(page);
    // The device at the other end of the port: a repeater (after the firmware's
    // simple_repeater/main.cpp and CommonCLI.cpp; an old one: up to v1.9.1), or a
    // companion. `ms`: the time it needs to print a line of the log, `cut`: the
    // line at which that breaks off, `deaf`: a command that doesn't get through,
    // `stuck`: the port takes nothing any more, `slow`: it gets one character at
    // a time (STM32 boards), `ok`: firmware before v1.16, which doesn't say what
    // it has set, `dozes`: it falls asleep before it has answered that.
    await page.evaluate(() => {
        const enc = new TextEncoder(), dec = new TextDecoder();
        window.__plug = (kind, set) => {
            const d = window.__d = { up: true, logging: false, naps: false, log: [], ms: 0, got: [], together: 0, frames: 0, closed: 0, ...set }, queue = [];
            const old = kind === 'old repeater', repeater = /repeater/.test(kind);
            let read = null, line = '', input = '', busy = false;
            const send = value => { if (read) { read({ value, done: false }); read = null; } else queue.push(value); };
            d.say = text => send(enc.encode(text + '\r\n'));
            d.hears = n => { for (; n > 0 && d.logging; n--) d.log.push('12:34:56 - 1/6/2026 U: RX, len=22 (type=2, route=D, payload_len=20) SNR=13 RSSI=-5 score=1000 [C7 -> 43]'); };
            const reply = text => { busy = false; d.say('  -> ' + text); setTimeout(loop, 1); };
            const print = lines => {
                if (d.cut && !--d.cut) busy = false;
                else if (lines.length) { d.say(lines[0]); setTimeout(print, d.ms, lines.slice(1)); }
                else reply('   EOF');
            };
            const run = c => {                                    // (it compares only the beginning)
                d.got.push(c);
                if (c.startsWith('log start')) { d.logging = true; return '   logging on'; }
                if (c.startsWith('log stop')) { d.logging = false; return '   logging off'; }
                if (c.startsWith('log erase')) { d.log = []; return '   log erased'; }
                if (c.startsWith('ver')) { if (d.live) setTimeout(d.say, 100, '12:34:56 - 1/6/2026 U RAW: 1501AB112233445566778899'); return 'v1.19.0'; }
                if (c.startsWith('powersaving') && !old) {
                    if (c !== 'powersaving') { d.naps = c === 'powersaving on'; if (d.ok) return 'ok'; }
                    return d.naps ? 'on' : 'off';
                }
                return c.startsWith('neighbors') ? '-none-' : 'Unknown command';
            };
            // One pass of its loop: it takes the next command, an old one everything
            // that has arrived (also after the app has closed the port).
            const loop = () => {
                if (busy || !(d.up || d.closed) || !input) return;
                const end = old && !d.slow ? input.length : input.indexOf('\r') + 1 || input.length;
                line += input.slice(0, end).replaceAll('\n', ''); input = input.slice(end);
                if (!line.endsWith('\r')) return;
                if (/\r[^\r]/.test(line)) d.together++;
                const c = line.replace(/[^\x20-\x7e]/g, ''); line = '';
                if (c.startsWith(d.deaf)) { setTimeout(loop, 1); return; }
                busy = true;
                if (d.slow) { send(enc.encode(c + '\r')); setTimeout(() => send(enc.encode('\n')), 1); } else d.say(c);
                if (/^log(?! st| er)/.test(c)) { d.got.push(c); print(d.log); }
                else if (c === 'powersaving on' && d.dozes) { d.up = false; d.wakes = () => { d.up = true; reply(run(c)); }; }
                else reply(run(c));
            };
            const receive = bytes => {
                if (bytes[0] === 0x3c) d.frames++;
                if (!d.up) return;
                if (!repeater) {
                    const f = bytes[3] === 1 ? [5, 1, 22, 22, ...Array(32).fill(7), ...Array(20).fill(0), 8, 8, 0x41] : [1, 1];
                    return send(Uint8Array.from([0x3e, f.length, 0, ...f]));
                }
                input += dec.decode(bytes); setTimeout(loop, 5);
            };
            window.__mcApp.connectToSerialPort({
                getInfo: () => ({ wifi: kind === 'WiFi' }), open: async () => {}, close: async () => { d.closed++; d.up = false; }, addEventListener() {}, removeEventListener() {},
                readable: { getReader: () => ({ read: () => queue.length ? Promise.resolve({ value: queue.shift(), done: false }) : new Promise(r => { read = r; }), releaseLock() {} }) },
                writable: { getWriter: () => ({ write: async b => { if (d.stuck) await new Promise(() => {}); setTimeout(() => receive(b), 5); }, releaseLock() {} }) },
            });
        };
    });
    const pass = s => ctx.clock.runFor(s * 1000);
    const plug = async (kind, set) => { await page.evaluate(([k, set]) => window.__plug(k, set), [kind, set]); await pass(6); };
    const status = () => page.textContent('#statusText');
    const device = (fn, arg) => page.evaluate(`(${fn})(window.__d, ${JSON.stringify(arg)})`);
    const hears = async n => { const was = +await page.textContent('#totalRx'); await device((d, n) => d.hears(n), n); await pass(6); return +await page.textContent('#totalRx') - was; };
    const sent = (command, from = 0) => device((d, [c, from]) => d.got.slice(from).filter(x => x === c).length, [command, from]);
    const cli = async c => { await page.fill('#cliInput', c); await page.press('#cliInput', 'Enter'); await pass(6); };

    await plug('repeater');
    const before = [await status(), await hears(3)].join();
    await device(d => { d.logging = false; }); await pass(3);
    const after = await hears(2);
    check('a repeater that has restarted by itself has its packet log turned on again', before === 'Connected (repeater),3' && after === 2, `${before} | ${after}`);
    const from = await device(d => d.got.length); await pass(30);
    check('…an empty log isn\'t erased (a packet may come in just then)', await sent('log', from) >= 10 && await sent('log erase', from) === 0, `${await sent('log', from)} read, ${await sent('log erase', from)} erased`);
    await device(d => { d.log = ['something the app doesn\'t know']; }); await pass(65);
    check('…but one with nothing known in it is, after a while', await device(d => d.log.length) === 0);
    await cli('log stop');
    const off = [await hears(1), await device(d => d.logging)].join();
    await cli('log start'); await device(d => { d.logging = false; }); await pass(3);
    const on = await hears(1);
    check('…"log stop" in the console holds until "log start"', off === '0,false' && on === 1 && dialogs.length === 1, `${off} | ${on} | ${dialogs.length} questions`);
    await device(d => { d.hears(1); }); await page.click('#disconnectBtn'); await pass(2);
    const left = await device(d => [d.logging, d.log.length, d.closed].join());
    check('Disconnect turns the log off, or the repeater would fill its memory with it', left === 'false,0,1' && await status() === 'Disconnected', left);
    await plug('repeater');
    await device(d => { d.hears(1); d.say('12:34:56 - 1/6/2026 U RAW: 1501AB112233445566778899'); }); await pass(1);
    const build = await device(d => [d.logging, d.log.length].join()), rx = await page.textContent('#totalRx');
    await device(d => { d.say('12:34:56 - 1/6/2026 U RAW: 1501AB1122334455667788AA'); d.say('12:34:56 - 1/6/2026 U: RX, len=12 (type=5, route=F, payload_len=9) SNR=13 RSSI=-5 score=1000 time=100 hash=1122334455667788'); }); await pass(3);
    check('…so does a build that prints the packets at once, which are taken in', build === 'false,0' && +await page.textContent('#totalRx') === +rx + 1, `${build} | ${rx} → ${await page.textContent('#totalRx')}`);
    await page.click('#disconnectBtn'); await pass(2);
    await plug('repeater', { live: true });
    const early = await device(d => [d.logging, d.got.filter(c => c === 'log').length].join());
    check('…also if the first one comes while the app is connecting', early === 'false,0' && await status() === 'Connected (repeater)', early);
    await page.click('#disconnectBtn'); await pass(2);

    for (const slow of [false, true]) {
        await plug('old repeater', { slow });
        const oldOne = [await status(), await hears(3), await hears(1), await hears(1)];
        await page.click('#disconnectBtn'); await pass(2); oldOne.push(await device(d => [d.logging, d.log.length, d.together].join()));
        check(slow ? '…and if there is only a \\r between the echo of the command and the answer, no packet is lost'
            : 'a repeater with old firmware takes what has arrived for one command: it gets them one at a time',
            oldOne.join(' | ') === 'Connected (repeater) | 3 | 1 | 1 | false,0,0', oldOne.join(' | '));
    }

    await plug('repeater'); await device(d => { d.stuck = true; }); await pass(10);
    await page.click('#disconnectBtn'); await pass(2);
    const stuck = [await status()]; await plug('repeater'); stuck.push(await status(), await hears(2));
    check('a port that takes no command any more doesn\'t hold up the next connection', stuck.join() === 'Disconnected,Connected (repeater),2', stuck.join());
    await page.click('#disconnectBtn'); await pass(2);

    await plug('repeater', { ms: 100 });                          // 40 lines take longer than the time between two polls
    const once = [await hears(40)];
    await device(d => { d.ms = 0; d.deaf = 'log erase'; }); once.push(await hears(2), await hears(1));
    await device(d => { d.deaf = undefined; }); once.push(await hears(1), await device(d => d.log.length));
    await device(d => { d.cut = 4; }); once.push(await hears(5), await device(d => d.log.length));
    check('a line of the log counts once, however long it takes and if it breaks off or can\'t be erased', once.join() === '40,2,1,1,0,5,0', once.join());
    await device(d => { d.ms = 100; d.hears(35); }); await pass(3); await cli('ver');
    const reply = await page.$eval('#cliLog', e => e.innerText.split('\n').slice(-2).join());
    check('…and a command typed meanwhile has its turn after that', /^> ver,\s*v1\.19\.0$/.test(reply), reply);
    await device(d => { d.hears(35); }); await pass(3); await page.click('#disconnectBtn'); await pass(6);
    const late = await device(d => [d.log.length, d.logging, d.closed].join());
    check('…as has Disconnect: the log is off, if not erased', late === '35,false,1' && await status() === 'Disconnected', late);

    // With power saving on, an ESP32 board sleeps between the packets and hears nothing.
    await plug('repeater', { naps: true });
    const naps = [await page.isVisible('#cliLog >> text=/Power saving is on/')];
    await device(d => { d.up = false; }); await pass(200); naps.push(await status());
    await device(d => { d.up = true; }); naps.push(await hears(2));
    await cli('powersaving off'); await device(d => { d.up = false; }); await pass(100); naps.push(await status());
    check('a repeater with power saving on may be silent for long', naps.join() === 'true,Connected (repeater),2,Disconnected', naps.join());
    for (const set of [{}, { ok: true }, { ok: true, dozes: true }]) {
        await plug('repeater', set);
        const notes = () => page.evaluate(() => document.getElementById('cliLog').innerText.split('Power saving is on').length), first = await notes();
        await cli('powersaving on'); await device(d => { d.up = false; }); await pass(200);
        const out = [await status()];
        await device(d => { d.up = true; d.wakes?.(); }); await pass(6); out.push(await notes() - first, await hears(2));
        await cli('powersaving off'); await device(d => { d.up = false; }); await pass(100); out.push(await status());
        check(`…also if that is typed in the console (${Object.keys(set).join(', ') || 'new firmware'})`, out.join() === 'Connected (repeater),1,2,Disconnected', out.join());
    }

    for (const kind of ['repeater', 'USB companion', 'WiFi']) {
        await plug(kind); await pass(60);
        const out = [];
        await ctx.clock.fastForward(600000); await pass(30); out.push(await status());    // (as after a dialog that was open for long)
        const frames = await device(d => { d.up = false; return d.frames; });
        for (const s of [80, 20]) { await pass(s); out.push(await status()); }
        out.push(await device(d => d.closed), await device((d, n) => d.frames > n, frames));
        const name = `Connected (${kind === 'repeater' ? kind : 'companion'})`;
        check(`${kind}: a device that is silent for 90 s counts as disconnected`, out.join() === [name, name, 'Disconnected', 1, kind !== 'repeater'].join(), out.join());
    }
    check('no page errors (USB and WiFi)', errors.length === 0, errors.join(' | '));
    await ctx.close();
}

// ---- 3D map: zooming out grows the base map (a repeater ~6 km away) ------------
{
    const ctx = await browser.newContext({ viewport: { width: 900, height: 1200 } });
    const { page, errors } = await openPage(ctx, base);
    const now = Date.now();
    const rows = []; for (let i = 0; i < 10; i++) rows.push(`${iso(now - 60000 + i * 1000)},Flood Advert,ab${String(i).padStart(4, '0')},5E,3,,-90,,52.5773,7.0125,,`);
    await importCsv(page, tmp('zoomout', [HDR, ...rows].join('\n')));
    await page.evaluate(() => { const m = window.__mcApp.signalMap; m.setMapSource('none'); document.getElementById('signal3dCanvas')?.scrollIntoView?.(); });
    await page.waitForFunction(() => !!window.__mcApp.signalMap._tileBounds, null, { timeout: 15000 }).catch(() => {});
    const r = await page.evaluate(async () => {
        const m = window.__mcApp.signalMap;
        const before = { zoom: m._tileBounds?.zoom, mpu: m._metersPerUnit() };
        // Zoom far out over the data (the user's gesture), then let the gesture end.
        const t = m.controls.target;
        m.camera.position.set(t.x, 290, t.z + 1); m.controls.update();
        const heightM = m.camera.position.distanceTo(t) * before.mpu;
        m._maybeExtendForView();
        await new Promise(r => setTimeout(r, 2500));
        const mid = { zoom: m._tileBounds.zoom, heightM: m.camera.position.distanceTo(m.controls.target) * m._metersPerUnit() };
        // …and the user pinches out once more (now the larger map allows it).
        const t2 = m.controls.target;
        m.camera.position.set(t2.x, 290, t2.z + 1); m.controls.update();
        m._maybeExtendForView();
        await new Promise(r => setTimeout(r, 2500));
        const tb = m._tileBounds;
        const after = { zoom: tb.zoom, mpu: m._metersPerUnit(), heightM: m.camera.position.distanceTo(m.controls.target) * m._metersPerUnit() };
        // Does the base map now cover a point 6 km north-east?
        const geo = await import('./geo.js?v=1');
        const nw = geo.tileToLatLon(tb.x0, tb.y0, tb.zoom), se = geo.tileToLatLon(tb.x0 + tb.nx, tb.y0 + tb.ny, tb.zoom);
        const p = { lat: 52.5773 + 6000 / 111320 * 0.7, lon: 7.0125 + 6000 / (111320 * Math.cos(52.58 * Math.PI / 180)) * 0.7 };
        const covers = p.lat < nw.lat && p.lat > se.lat && p.lon > nw.lon && p.lon < se.lon;
        return { before, mid, after, heightM, covers };
    });
    check('3D map: zooming out grows the base map to cover a repeater ~6 km away', r.after.zoom < r.before.zoom && r.covers, JSON.stringify(r));
    check('3D map: …keeping the camera at the same real height', Math.abs(r.mid.heightM / r.heightM - 1) < 0.15, JSON.stringify(r));
    check('no page errors (map zoom-out)', errors.length === 0, errors.join(' | '));
    await ctx.close();
}

// ---- Connect Bluetooth without the API: advice that works on each platform -----
// (Headless Chromium on Linux has no navigator.bluetooth by default, so only
// the platform the page sees needs faking.)
{
    const MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.5 Safari/605.1.15';
    const LINUX = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
    const cases = [
        ['iPhone, Chrome', { ua: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) CriOS/140.0.0.0 Mobile/15E148 Safari/604.1', touch: 5 }, /On iPhone and iPad/],
        ['iPad, Safari claiming to be a Mac', { ua: MAC, touch: 5 }, /On iPhone and iPad/],
        ['Mac, Safari', { ua: MAC, touch: 0 }, /Chrome or Edge browser/],
        ['Linux, Chrome', { ua: LINUX, touch: 0 }, /chrome:\/\/flags\/#enable-web-bluetooth/],
        ['Linux without HTTPS', { ua: LINUX, touch: 0, insecure: true }, /served over HTTPS/],
        ['Android, Firefox', { ua: 'Mozilla/5.0 (Android 15; Mobile; rv:140.0) Gecko/140.0 Firefox/140.0', touch: 5 }, /Chrome or Edge browser/],
        ['Windows, Firefox', { ua: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64; rv:140.0) Gecko/20100101 Firefox/140.0', touch: 0 }, /Chrome or Edge browser/],
    ];
    for (const [name, env, want] of cases) {
        const ctx = await browser.newContext({ userAgent: env.ua });
        await ctx.addInitScript(({ touch, insecure }) => {
            Object.defineProperty(Navigator.prototype, 'maxTouchPoints', { get: () => touch, configurable: true });
            if (insecure) Object.defineProperty(window, 'isSecureContext', { get: () => false, configurable: true });
        }, env);
        const { page, errors, dialogs } = await openPage(ctx, base);
        await page.click('#connectBtn');
        await page.waitForTimeout(300);
        const all = [/On iPhone and iPad/, /chrome:\/\/flags/, /Chrome or Edge browser/];
        const hits = all.filter(re => re.test(dialogs[0] ?? '')).length;
        check(`no Web Bluetooth — ${name}`, dialogs.length === 1 && want.test(dialogs[0]) && hits === 1 && !errors.length, JSON.stringify({ dialogs, errors }));
        await ctx.close();
    }
}

await browser.close(); srv.close();
console.log(`\n${failures ? 'FAIL' : 'PASS'} — ${failures} failing check(s)`);
process.exit(failures ? 1 : 0);
