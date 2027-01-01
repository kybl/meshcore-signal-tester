// A fake companion radio over Bluetooth: the real page, the real Web Bluetooth
// of Chromium, and an emulated device behind it (the DevTools domain
// BluetoothEmulation). Checks what the app sends to the radio while connecting
// and disconnecting, what its device picker offers, and what it makes of the
// position and the GPS state a radio reports. The Android app, whose page has
// native code instead of Web Bluetooth, gets a check of its own.
// Run: node ble-check.mjs
//
// Two limits of the emulation: it needs the *headless shell* (full Chromium
// crashes once a device is picked), and it can't send notifications — so we
// hand the radio's frames to the page ourselves, to the object Chrome would
// give them to. Pairing, radio range and timing still need a real device.
import { chromium } from 'playwright-core';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(process.env.APP_ROOT || path.join(HERE, '..', '..'));   // APP_ROOT: another version of the app, to compare
const NUS = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
const RX = '6e400002-b5a3-f393-e0a9-e50e24dcca9e', TX = '6e400003-b5a3-f393-e0a9-e50e24dcca9e';
const sleep = ms => new Promise(r => setTimeout(r, ms));

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' };
function serve(dir) {
    return new Promise(resolve => {
        const srv = http.createServer((req, res) => {
            const rel = decodeURIComponent(req.url.split('?')[0]);
            const file = path.join(dir, rel === '/' ? '/index.html' : rel);
            if (!file.startsWith(dir)) { res.writeHead(403).end(); return; }
            fs.readFile(file, (err, buf) => {
                if (err) { res.writeHead(404).end(); return; }
                res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
                res.end(buf);
            });
        });
        srv.listen(0, '127.0.0.1', () => resolve(srv));
    });
}

function findHeadlessShell() {
    for (const root of [process.env.PLAYWRIGHT_BROWSERS_PATH, '/opt/pw-browsers'].filter(Boolean)) {
        let dirs = [];
        try { dirs = fs.readdirSync(root).filter(d => d.startsWith('chromium_headless_shell-')); } catch { continue; }
        for (const d of dirs.sort().reverse()) {
            for (const exe of ['chrome-headless-shell-linux64/chrome-headless-shell', 'chrome-linux/headless_shell']) {
                if (fs.existsSync(path.join(root, d, exe))) return path.join(root, d, exe);
            }
        }
    }
    return null;
}

// ---- the radio ---------------------------------------------------------------
const text = s => [...new TextEncoder().encode(s)];
const le32 = v => { const b = new Uint8Array(4); new DataView(b.buffer).setInt32(0, v, true); return [...b]; };

class Radio {
    constructor(opts = {}) {
        this.name = 'MeshCore-test';
        this.address = '09:09:09:09:09:09';
        this.protocol = 14;
        this.fw = 'v1.19.0';
        this.lat = 50.1; this.lon = 14.4;
        this.gps = '> on, active, 7 sats 3s ago, continuous';   // reply to "gps"
        this.contacts = 0;          // how many contacts it has
        this.ignore = 0;            // how many frames from the app to leave without a reply…
        this.deafTo = null;         // …or which: (frame) => boolean
        this.delay = null;          // how long a reply takes: (frame) => ms, or nothing for the usual 15
        this.writeMs = 30;          // how long a write to it takes
        this.subscribeMs = 0;       // how long the first subscription takes
        this.failSubscribe = 0;     // how many subscriptions to refuse (as an nRF52 not paired yet does)
        this.ackOnly = false;       // offers only writes with response (ESP32, Pico W)
        this.dropsUnacked = false;  // ignores the other kind (Pico W)
        this.pin = 0;               // an ESP32 not paired yet: how long the user takes to enter the PIN (ms)
        this.linkUp = null;         // a promise the connection waits for
        this.pickMs = 0;            // how long the user takes to pick it from the list; null (also meanwhile): closes the list (Android app)
        this.away = false;          // out of range: it can't be connected (Android app)
        Object.assign(this, opts);
        this.log = [];              // { t, op: 'subscribe' | 'unsubscribe' | 'write', data, ack }
        this.subscribed = false;    // survives the connection, as on a paired radio
        this.stored = 0;            // changes of `subscribed`: each is a write to an nRF52's settings
    }
    // Does this frame make it restart? Then it is gone at once: it neither
    // acknowledges the frame nor closes the link.
    restartsOn(data) { return data[0] === 19 || (data[0] === 66 && data.subarray(1).toString() === 'reboot'); }
    // The reply to a frame from the app, sent by way of `send`.
    async answer(data, send) {
        for (const frame of this.replies(data)) {
            await sleep(this.delay?.(data) ?? 15);
            if (this.subscribed) await send(frame);
        }
    }
    count(op, first) { return this.log.filter(e => e.op === op && (first == null || e.data[0] === first)).length; }
    commands() { return this.log.filter(e => e.op === 'write' && e.data[0] === 66).map(e => Buffer.from(e.data.subarray(1)).toString()); }
    subscribe(on) { if (this.subscribed !== on) this.stored++; this.subscribed = on; }

    replies(data) {
        if (this.ignore > 0) { this.ignore--; return []; }
        if (this.deafTo?.(data) || this.restartsOn(data)) return [];
        // As in the firmware, the greeting breaks off a contact list under way.
        if (data[0] === 1) this.listing = null;
        switch (data[0]) {
            case 1: return [[5, 1, 22, 22, ...Array(32).fill(7), ...le32(this.lat * 1e6), ...le32(this.lon * 1e6), 0, 0, 0, 0,
                             ...le32(869618), ...le32(62500), 8, 8, ...text(this.name)]];
            case 4: return this.contactList();
            case 20: return [[12, 0x74, 0x0e, 0, 0, 0, 0, 0, 0, 0, 0]];
            case 22: {
                const f = new Uint8Array(80);
                f[0] = 13; f[1] = this.protocol; f.set(text(this.fw), 60);
                return [[...f]];
            }
            case 66: {
                if (this.protocol < 14) return [[1, 1]];
                let cmd = Buffer.from(data.subarray(1)).toString(), tag = '';
                if (cmd.length > 4 && cmd[2] === '|') { tag = cmd.slice(0, 3); cmd = cmd.slice(3); }
                return [[29, ...text(tag + (cmd === 'gps' ? this.gps : cmd === 'ver' ? this.fw + ' (fake)' : 'Unknown command'))]];
            }
            default: return [[1, 1]];
        }
    }
    *contactList() {
        const me = this.listing = {};
        yield [2, ...le32(this.contacts)];
        for (let i = 0; i < this.contacts; i++) {
            if (this.listing !== me) return;
            yield [3, ...Array(31).fill(9), i, 2, 0, 0, ...Array(64).fill(0), ...text(`node${i}`.padEnd(32, '\0')), ...le32(100), ...le32(50e6), ...le32(14e6), ...le32(1)];
        }
        if (this.listing !== me) return;
        this.listedAt = Date.now();
        yield [4, ...le32(1)];
    }
}

// ---- what is between the page and the radio ------------------------------------
// Each returns { send(frame), choose(address), offered(), drop() }.

// Chromium's Web Bluetooth, with an emulated device behind it.
async function webBluetooth({ browser, ctx, page, radio, nearby }) {
    const bt = await browser.newBrowserCDPSession();
    const ble = (method, params) => bt.send('BluetoothEmulation.' + method, params);
    await ble('enable', { state: 'powered-on', leSupported: true });
    const inRange = (address, name, knownServiceUuids) => ble('simulatePreconnectedPeripheral', { address, name, knownServiceUuids, manufacturerData: [] });

    let serviceId = null, chars = {};
    const send = frame => page.evaluate(bytes => {
        const ch = window.__receiver;
        if (!ch?.service.device.gatt.connected) return;
        Object.defineProperty(ch, 'value', { configurable: true, value: new DataView(new Uint8Array(bytes).buffer) });
        ch.dispatchEvent(new Event('characteristicvaluechanged'));
    }, frame).catch(() => {});
    bt.on('BluetoothEmulation.gattOperationReceived', async e => {
        if (e.type === 'connection') await radio.linkUp;
        if (e.type === 'discovery' && !serviceId) {
            ({ serviceId } = await ble('addService', { address: e.address, serviceUuid: NUS }));
            const add = async (characteristicUuid, properties) => (await ble('addCharacteristic', { serviceId, characteristicUuid, properties })).characteristicId;
            const rx = await add(RX, { write: true, writeWithoutResponse: !radio.ackOnly }), tx = await add(TX, { notify: true });
            await ble('addDescriptor', { characteristicId: tx, descriptorUuid: '00002902-0000-1000-8000-00805f9b34fb' });
            chars = { [rx]: RX, [tx]: TX };
        }
        await ble('simulateGATTOperationResponse', { address: e.address, type: e.type, code: 0 }).catch(() => {});
    });
    bt.on('BluetoothEmulation.characteristicOperationReceived', async e => {
        const op = e.type.split('-')[0], data = Buffer.from(e.data ?? '', 'base64'), ack = e.writeType !== 'write-without-response';
        radio.log.push({ t: Date.now(), op, data, ack });
        if (op === 'subscribe' && radio.subscribeMs) { const ms = radio.subscribeMs; radio.subscribeMs = 0; await sleep(ms); }
        const refused = op === 'subscribe' && radio.failSubscribe > 0;
        if (refused) radio.failSubscribe--;
        else if (op !== 'write') {
            radio.subscribe(op === 'subscribe');
            await page.evaluate(on => { window.__receiver = on ? window.__subscribing[0] : null; }, op === 'subscribe').catch(() => {});
        }
        // An unpaired ESP32 silently drops a write without response. One
        // with response it refuses, so the system asks for the PIN and then
        // writes again; the page sees none of that but the time it takes.
        const dropped = op === 'write' && !ack && (radio.pin > 0 || radio.dropsUnacked);
        if (op === 'write' && ack) { await sleep(radio.pin || radio.writeMs); radio.pin = 0; }
        await ble('simulateCharacteristicOperationResponse', { characteristicId: e.characteristicId, type: e.type, code: refused ? 5 : 0 }).catch(() => {});
        if (op === 'write' && !dropped) await radio.answer(data, send);
    });

    // The picker: it reports the devices it offers (by address), over and
    // over. Choosing twice crashes the browser.
    let wanted = null, offered = [];
    const pc = await ctx.newCDPSession(page);
    await pc.send('DeviceAccess.enable');
    pc.on('DeviceAccess.deviceRequestPrompted', async e => {
        offered = e.devices.map(d => d.id);
        if (!wanted || !offered.includes(wanted)) return;
        const deviceId = wanted;
        wanted = null;
        await pc.send('DeviceAccess.selectPrompt', { id: e.id, deviceId }).catch(() => {});
    });

    await ctx.addInitScript(writeMs => {
        const proto = window.BluetoothRemoteGATTCharacteristic?.prototype;
        if (!proto) return;
        // Chrome gives a radio's frames to the object whose
        // startNotifications() made the subscription, and to no other. When
        // the subscription outlives the connection (Linux, a paired radio),
        // that object keeps getting them.
        const start = proto.startNotifications;
        window.__subscribing = [];
        proto.startNotifications = async function () {
            window.__subscribing.push(this);
            try { return await start.call(this); }
            finally { window.__subscribing.splice(window.__subscribing.indexOf(this), 1); }
        };
        // On Windows and Android it refuses a write while another one is
        // under way. (The emulation is done at once with a write without
        // response, so we make it take its time.)
        window.__writing = null;     // the command of the one under way
        window.__overlaps = [];
        window.__refuse = null;      // (frame) => boolean, to refuse one on purpose
        for (const name of ['writeValueWithoutResponse', 'writeValueWithResponse']) {
            const write = proto[name];
            proto[name] = async function (data) {
                if (window.__writing) window.__overlaps.push(data[0]);
                if (window.__writing || window.__refuse?.(data)) throw new DOMException('GATT operation already in progress.', 'NetworkError');
                window.__writing = data[0];
                try {
                    if (name === 'writeValueWithoutResponse') await new Promise(r => setTimeout(r, writeMs));
                    return await write.call(this, data);
                } finally { window.__writing = null; }
            };
        }
    }, radio.writeMs);

    // Records whether the page closes the connection itself as it goes away.
    await ctx.addInitScript(() => {
        const proto = window.BluetoothRemoteGATTServer?.prototype, was = proto?.disconnect;
        if (!was) return;
        let leaving = false;
        addEventListener('pagehide', () => { leaving = true; }, { capture: true });
        proto.disconnect = function () { if (leaving) sessionStorage.setItem('closedOnLeave', '1'); return was.call(this); };
    });

    await inRange(radio.address, radio.name, [NUS]);
    for (const d of nearby) await inRange(d.address, d.name, d.uuids);
    return {
        send,
        choose(address) { offered = []; wanted = address; },
        offered: () => nearby.filter(d => offered.includes(d.address)).map(d => d.name),
        // The browser forgets the device's services with the link. (The
        // emulation then also stops offering the device.)
        async drop() {
            serviceId = null;
            await page.evaluate(() => { window.__receiver = null; });
            await ble('simulateGATTDisconnection', { address: radio.address });
            await inRange(radio.address, radio.name, [NUS]);
        },
    };
}

// What a radio answers when the network is asked for radios (multicast DNS): an
// offer of the service, and a few words about itself. The unit test has the
// real layout; here every name is written out.
function announcement({ name, port = 5000, service = 'meshcore_' + name.replace(/[^\w-]/g, '') }) {
    const u16 = n => [n >> 8, n & 255], label = s => [text(s).length, ...text(s)];
    const owner = [service, '_meshcore', '_tcp', 'local'].flatMap(label).concat(0);
    const record = (kind, content) => [...owner, ...u16(kind), 0x80, 1, 0, 0, 0, 120, ...u16(content.length), ...content];
    return Buffer.from([0, 0, 0x84, 0, 0, 0, 0, 2, 0, 0, 0, 0,
        ...record(33, [0, 0, 0, 0, ...u16(port), ...label(service), ...label('local'), 0]),
        ...record(16, ['node-name=' + name, 'firmware-version=v1.19.0-1a2b3c4'].flatMap(label))]).toString('base64');
}

// The Android app: the page's navigator.bluetooth is our native-bridge.js. This
// stands in for what is behind it, BleManager.kt. (The browser's own Web
// Bluetooth, which Android's WebView lacks, must not get in the way.)
async function androidApp({ page, radio }) {
    const js = (name, ...args) => page.evaluate(([name, args]) => window[name](...args), [name, args]).catch(() => {});
    const done = (id, data = null) => js('__mcBleResolve', id, true, data && JSON.stringify(data));
    const fail = (id, name, message) => js('__mcBleResolve', id, false, JSON.stringify({ name, message }));
    let link = null, listening = false, tcp = false, queue = Promise.resolve();
    const send = async frame => { if (listening) await js('__mcBleNotify', radio.address, NUS, TX, Buffer.from(frame).toString('base64')); };
    // One operation at a time. When the link ends, the one under way fails, and
    // so do those still waiting.
    const operation = (id, run) => {
        const on = link;
        queue = queue.then(async () => {
            const ok = on && on === link && await Promise.race([run().then(() => true), on.over]);
            await (ok ? done(id) : fail(id, 'NetworkError', 'disconnected'));
        });
    };
    const end = async () => { link?.end(false); link = null; listening = false; await js('__mcBleDisconnected', radio.address); };
    const drop = async () => { await page.evaluate(() => { window.__linked = false; }); await end(); };
    const native = {
        async requestDevice(id) {
            await sleep(radio.pickMs ?? 0);
            if (radio.pickMs == null) return fail(id, 'NotFoundError', 'cancelled');
            await done(id, { id: radio.address, name: radio.name });
        },
        getDevices: id => done(id, [{ id: radio.address, name: radio.name }]),
        async connect(id) {
            if (radio.away) return fail(id, 'NetworkError', 'GATT connect failed');
            let over;
            link = { over: new Promise(r => { over = r; }), end: over };
            await page.evaluate(() => { window.__linked = window.__capturing = true; });
            // Android's PROPERTY_ constants: READ 2, WRITE_NO_RESPONSE 4, WRITE 8, NOTIFY 16
            await done(id, { services: { [NUS]: radio.ackOnly ? { [RX]: 8, [TX]: 18 } : { [RX]: 12, [TX]: 16 } } });
        },
        disconnect: end,
        startNotifications: id => operation(id, async () => {
            radio.log.push({ t: Date.now(), op: 'subscribe', data: Buffer.alloc(0) });
            radio.subscribe(true);
            listening = true;
        }),
        stopNotifications: id => operation(id, async () => { listening = false; }),   // (the radio isn't told)
        write: (id, device, service, characteristic, b64, ack) => operation(id, async () => {
            const data = Buffer.from(b64, 'base64'), on = link;
            radio.log.push({ t: Date.now(), op: 'write', data, ack });
            await sleep(radio.writeMs);
            if (radio.restartsOn(data)) {
                listening = false;
                setTimeout(() => { if (link === on) drop().catch(() => {}); }, 5000);   // until then the phone thinks it's still there
                if (ack) await on.over;
            } else if (ack || !radio.dropsUnacked) radio.answer(data, send);
        }),
        // The same radio on WiFi, behind TcpManager.kt. radio.lan: who is in the
        // network, where, and heard (the others don't answer; see NetworkQuery.kt).
        // `node`: what it calls itself once it is connected.
        async tcpOpen(id, host, port) {
            const there = radio.lan?.find(r => r.host === host && (r.port ?? 5000) === port);
            if (radio.lan && !there) { await sleep(300); return fail(id, 'NetworkError', `Couldn't reach ${host}:${port}`); }
            if (there?.node) radio.name = there.node;
            tcp = `${host}:${port}`;
            await page.evaluate(() => { window.__capturing = true; });
            await done(id);
        },
        async ask() {
            radio.log.push({ t: Date.now(), op: 'ask', data: Buffer.alloc(0) });
            await sleep(60);
            for (const r of radio.lan ?? []) if (!r.silent) await js('__mcNetworkAnswer', r.host, announcement(r));
        },
        tcpWrite: async (id, b64) => {
            await done(id);
            for (const f of radio.replies(Buffer.from(b64, 'base64').subarray(3))) {
                if (tcp) await js('__mcWifiData', Buffer.from([0x3e, f.length & 255, f.length >> 8, ...f]).toString('base64'));
            }
        },
        tcpClose: () => { tcp = false; },
    };
    await page.exposeFunction('__native', (name, ...args) => native[name]?.(...args));
    await page.addInitScript(names => {
        window.AndroidBle = { isConnected: () => !!window.__linked, bondState: () => 12 };
        for (const name of names) window.AndroidBle[name] = (...args) => {
            if (name === 'disconnect') window.__linked = false;
            window.__native(name, ...args);
        };
        window.AndroidWifi = { open: (...args) => window.__native('tcpOpen', ...args), ask: () => window.__native('ask'), write: (id, b64) => window.__native('tcpWrite', id, b64), close: () => window.__native('tcpClose') };
        // The service that keeps the app alive in the background, with its
        // notification, and whether the app is on the screen.
        window.__onScreen ??= true;
        window.AndroidScreen = { stopCapture() { window.__capturing = false; }, isShown: () => window.__onScreen };
    }, Object.keys(native));
    return {
        send,
        wifi: () => tcp,
        async dropWifi() { tcp = false; await js('__mcWifiClosed'); },
        // While a capture runs, the WebView doesn't learn that the screen is
        // off: only the page is told (PageFrame.kt).
        screen: on => page.evaluate(on => { window.__onScreen = on; window.__mcPageShown?.(on); }, on),
        choose() {},   // the native side has a picker of its own
        offered: () => [],
        drop,
    };
}

// One browser with the app in it, and a radio in range.
async function world(radio, fn, { source = null, nearby = [], android = false } = {}) {
    const browser = await chromium.launch({
        executablePath: SHELL,
        args: ['--no-sandbox', '--enable-features=WebBluetooth', '--enable-blink-features=WebBluetooth'],
    });
    try {
        const ctx = await browser.newContext();
        const page = await ctx.newPage();
        // (By itself, Playwright would look again with each animation frame. A
        // hidden page gets none.)
        const wait = page.waitForFunction.bind(page);
        page.waitForFunction = (fn, arg, opts) => wait(fn, arg, { polling: 50, ...opts });
        const dialogs = [], errors = [];
        page.on('dialog', d => { dialogs.push(d.message()); d.accept().catch(() => {}); });
        page.on('pageerror', e => errors.push(e.message));
        const air = await (android ? androidApp : webBluetooth)({ browser, ctx, page, radio, nearby });
        if (source) await ctx.addInitScript(s => localStorage.setItem('locSource', s), source);

        const w = {
            page, radio, dialogs, errors,
            offered: air.offered,
            drop: air.drop,
            wifi: air.wifi,
            dropWifi: air.dropWifi,
            screen: air.screen,
            async open(query = '') {
                await page.goto(base + query, { waitUntil: 'load' });
                await w.ready();
            },
            // The page dies, and the Android app puts a new one in its place
            // (recreateWebView). `times` = how often that happened of late.
            dies: (times = 1) => w.open('?recover=' + times),
            async ready() {
                await page.waitForFunction(() => window.__mcApp?.model?.ready, null, { timeout: 15000 });
                await page.evaluate(() => {
                    const app = window.__mcApp, was = app._ingestPacket;
                    window.__got = [];
                    app._ingestPacket = function (...a) {
                        window.__got.push({ type: a[2], lat: a[8]?.lat ?? null, at: a[8]?.timestamp ?? null, now: Date.now() });
                        return was.apply(this, a);
                    };
                });
            },
            pick(address = radio.address) { air.choose(address); return page.click('#connectBtn', { timeout: 3000 }); },
            status: () => page.textContent('#statusText'),
            connected: (timeout = 4000) => page.waitForFunction(() => /^Connected \(/.test(document.getElementById('statusText').textContent), null, { timeout }).then(() => true, () => false),
            says: (text, timeout = 3000) => page.waitForFunction(t => document.getElementById('statusText').textContent === t, text, { timeout }).then(() => true, () => false),
            unanswered: () => w.says('Connected, no answer yet', 8000),
            disconnected: (timeout = 4000) => page.waitForFunction(() => /^Disconnected/.test(document.getElementById('statusText').textContent), null, { timeout }).then(() => true, () => false),
            async connect() { await w.pick(); return w.connected(); },
            // "Disconnect", or "Cancel" while connecting
            async disconnect() {
                await page.click(await page.isVisible('#disconnectBtn') ? '#disconnectBtn' : '#connectBtn', { timeout: 3000 });
                return w.disconnected();
            },
            // Everything asked after connecting has been answered.
            settled: () => page.waitForFunction(() => window.__mcApp._fwVer != null && window.__mcApp._contactsSynced && !window.__mcApp._contactsFetchActive, null, { timeout: 4000 }).then(() => sleep(900)),
            alarm: () => page.isVisible('#disconnectAlarm'),
            restart: () => page.click('#restartCompanionBtn', { timeout: 3000 }),
            // The contact list has been read to its end.
            contacts: (timeout = 4000) => page.waitForFunction(() => window.__mcApp._contactsSynced && !window.__mcApp._contactsFetchActive
                && document.getElementById('contactsLoadingMsg')?.style.display === 'none', null, { timeout }).then(() => true, () => false),
            // How many packets the app has taken in so far.
            got: () => page.evaluate(() => window.__got.length),
            saved: () => page.evaluate(() => JSON.parse(localStorage.getItem('devices') ?? '[]').map(d => d.name).join()),
            note: () => page.evaluate(() => {
                const el = document.getElementById('locSourceWarn');
                return el.classList.contains('hidden') ? '' : el.querySelector('.loc-source-text').textContent;
            }),
            waitNote: (t, timeout = 3000) => page.waitForFunction(s => {
                const el = document.getElementById('locSourceWarn');
                return !el.classList.contains('hidden') && el.querySelector('.loc-source-text').textContent === s;
            }, t, { timeout }).then(() => true, () => false),
            // The radio hears a packet (a group message via one repeater).
            async hears() {
                const seq = (w.seq = (w.seq ?? 0) + 1), sent = Date.now();
                await air.send([0x88, 20, 170, 0x15, 1, 0xab, 0x11, 0x22, 0x33, seq, ...Array(15).fill(seq)]);
                return sent;
            },
            // The same, and what the app makes of it (null: nothing in time).
            async packet(timeout = 3500) {
                const n = await w.got();
                const sent = await w.hears();
                await page.waitForFunction(k => window.__got.length > k, n, { timeout }).catch(() => {});
                const got = await page.evaluate(k => window.__got[k] ?? null, n);
                return got && { ...got, waited: got.now - sent, off: got.at == null ? null : Math.abs(got.at - sent) };
            },
        };
        await w.open();
        await fn(w);
        const overlaps = await page.evaluate(() => window.__overlaps?.join() ?? '').catch(() => '');
        if (overlaps) throw new Error(`a write while another one was under way: command ${overlaps}`);
    } finally {
        await Promise.race([browser.close().catch(() => {}), sleep(3000)]);   // (a crashed browser never closes)
    }
}

// ---- the scenarios -----------------------------------------------------------

// Connects three times, with one packet each time. Returns what went wrong.
async function threeTimes(w, between = () => {}) {
    const wrong = [];
    for (let i = 1; i <= 3; i++) {
        if (!await w.connect()) wrong.push(`${i}: not connected`);
        await w.packet();
        if (await w.got() !== i) wrong.push(`${i}: ${await w.got()} packets counted`);
        if (!await w.disconnect()) wrong.push(`${i}: not disconnected`);
        await between();
    }
    return wrong.join(', ');
}

// The link drops while commands are waiting for their turn. The next connection
// must not get them.
async function dropAndReconnect(w, check) {
    const first = await w.connect() && await w.contacts();
    await w.settled();
    await w.page.evaluate(() => { for (let i = 0; i < 4; i++) window.__mcApp._companionCli1('get name'); });
    await w.drop();
    const from = w.radio.commands().length, down = await w.disconnected();
    await w.page.click('#disconnectAlarmClose', { timeout: 3000 });
    const again = await w.connect();
    check('the drop is noticed and the next connection works', first && down && again, [first, down, again].join());
    await w.settled();
    check('…knowing the firmware again and asking for the RX gain', await w.page.isVisible('#cliInput') && w.radio.commands().slice(from).includes('get radio.rxgain'), w.radio.commands().slice(from).join());
    check('…and without commands meant for the last one', !w.radio.commands().slice(from).includes('get name'), w.radio.commands().slice(from).join());
}

// The radio restarts, and the app gets back to it by itself (Android app).
async function restarted(w, check) {
    await w.connect(); await w.settled();
    const t = Date.now();
    await w.restart();
    check('Restart: the page says so at once', await w.says('Restarting device…', 400), await w.status());
    const back = await w.connected(9000);
    check('…and is connected again within 9 s', back && await w.contacts(), `${await w.status()} after ${Date.now() - t} ms`);
    const n = await w.got();
    await w.packet();
    check('…a packet counts once', await w.got() === n + 1, `${await w.got() - n}×`);
    check('…no alarm, no errors', !await w.alarm() && !w.errors.length && w.dialogs.length === 1, [...w.errors, ...w.dialogs].join(' | '));
}

// The commands the radio got.
const sent = w => w.radio.log.filter(e => e.op === 'write').map(e => e.data[0]).join();

// The kinds of writes the radio got: 'false' without response, 'true' with.
const acks = w => [...new Set(w.radio.log.filter(e => e.op === 'write').map(e => e.ack))].join();

const scenarios = {
    // Linux: a paired device's objects live on, and so does the subscription.
    async 'connecting again and again, the browser keeps the device (Linux)'(check) {
        await world(new Radio(), async w => {
            const wrong = await threeTimes(w);
            check('three connections work, and each counts a packet once', !wrong, wrong);
            check('…with a single subscription and no unsubscribing', w.radio.count('subscribe') === 1 && w.radio.count('unsubscribe') === 0,
                `subscribe ${w.radio.count('subscribe')}, unsubscribe ${w.radio.count('unsubscribe')}`);
            check('…so the radio has nothing to store after the first one', w.radio.stored === 1, `stored ${w.radio.stored}×`);
            check('no errors', !w.errors.length && !w.dialogs.length, [...w.errors, ...w.dialogs].join(' | '));
        });
    },

    // Windows, macOS, Android: the objects go with the connection.
    async 'connecting again and again, the browser starts anew (Windows, macOS, Android)'(check) {
        await world(new Radio(), async w => {
            const wrong = await threeTimes(w, () => w.drop());
            check('three connections work, and each counts a packet once', !wrong, wrong);
            check('…each subscribes, none unsubscribes', w.radio.count('subscribe') === 3 && w.radio.count('unsubscribe') === 0,
                `subscribe ${w.radio.count('subscribe')}, unsubscribe ${w.radio.count('unsubscribe')}`);
            check('…so the radio has nothing to store after the first one', w.radio.stored === 1, `stored ${w.radio.stored}×`);
            check('no errors', !w.errors.length && !w.dialogs.length, [...w.errors, ...w.dialogs].join(' | '));
        });
    },

    async 'the link drops by itself'(check) {
        await world(new Radio(), async w => {
            await dropAndReconnect(w, check);
            check('nothing unsubscribes', w.radio.count('unsubscribe') === 0);
        });
    },

    async 'the first connection has to pair'(check) {
        await world(new Radio({ failSubscribe: 1 }), async w => {
            const ok = await w.connect();
            check('a refused subscription gets a second try', ok && w.radio.count('subscribe') === 2, `connected ${ok}, subscribe ${w.radio.count('subscribe')}`);
            check('…without bothering the user', !w.dialogs.length, w.dialogs.join(' | '));
        });
        await world(new Radio({ failSubscribe: 9 }), async w => {
            await w.pick();
            const down = await w.disconnected();
            await sleep(500);
            check('refused twice, it is reported', down && w.dialogs.length === 1 && w.radio.count('subscribe') === 2,
                `disconnected ${down}, subscribe ${w.radio.count('subscribe')}, dialogs ${w.dialogs.length}`);
        });
    },

    // The first reply can take a while, e.g. while the radio writes to its flash.
    async 'a radio that answers late'(check) {
        for (const ms of [290, 900]) await world(new Radio({ delay: (late => () => late.shift())([ms]) }), async w => {
            const ok = await w.connect() && await w.contacts();
            check(`first reply after ${ms} ms: connects and reads the contacts`, ok, await w.page.textContent('#contactsLoadingMsg'));
            await w.settled();
            check('…asking for them once', w.radio.count('write', 4) === 1 && !w.radio.count('unsubscribe'), `asked ${w.radio.count('write', 4)}×`);
        }, { source: 'device' });
    },

    async 'slow writes: no command gets in another one\'s way'(check) {
        await world(new Radio({ writeMs: 350 }), async w => {
            const ok = await w.connect() && await w.contacts();
            check('it connects and reads the contacts', ok && w.radio.count('write', 4) === 1, `asked ${w.radio.count('write', 4)}×, ${await w.page.textContent('#contactsLoadingMsg')}`);
            await w.settled();
            // With the position from the radio there is a question every second.
            await w.page.waitForFunction(() => window.__writing === 1, null, { polling: 5, timeout: 4000 });
            await w.page.click('#discoverBtn');
            await sleep(1500);
            check('Discover nodes gets through, too', w.radio.count('write', 0x37) === 1, w.radio.log.slice(-6).map(e => e.data[0]).join());
        }, { source: 'device' });
        await world(new Radio(), async w => {
            await w.page.evaluate(() => { let n = 0; window.__refuse = d => d[0] === 4 && !n++; });
            await w.connect();
            check('a contact request the browser refuses all the same is repeated', await w.contacts(6000) && w.radio.count('write', 4) === 1, `asked ${w.radio.count('write', 4)}×`);
        }, { source: 'device' });
    },

    // Any question about the position would break it off (see Radio.contactList).
    async 'a long contact list, position from the radio'(check) {
        await world(new Radio({ contacts: 120 }), async w => {
            await w.connect();
            const p = await w.packet();
            const ok = await w.contacts(9000), n = await w.page.evaluate(() => window.__mcApp._contactsFetchedKeys.size);
            check('it is read at the first go', ok && n === 120 && w.radio.count('write', 4) === 1, `${n} contacts, asked ${w.radio.count('write', 4)}×`);
            check('…and a packet isn\'t held up by it', p?.lat === 50.1 && p.waited < 500, JSON.stringify(p));
        }, { source: 'device' });
        // Packets count from the start, so the age of the position should be known by then.
        await world(new Radio({ contacts: 120, gps: '> on, active, no fix, continuous' }), async w => {
            await w.connect();
            const p = await w.packet(), early = !await w.page.evaluate(() => window.__mcApp._contactsSynced);
            check('…nor does it get an old position while the list is coming in', early && p?.lat === null, `${early ? '' : 'too late, '}${JSON.stringify(p)}`);
            check('…and the page says why', await w.waitNote('⚠ no GPS fix'), await w.note());
            check('…asking for each thing once', await w.contacts(9000) && [4, 20, 22].every(c => w.radio.count('write', c) === 1), sent(w));
            await sleep(500);
            const from = w.radio.log.find(e => e.data[0] === 4).t, during = w.radio.log.filter(e => e.t > from && e.t < w.radio.listedAt).map(e => e.data[0]);
            check('…and for nothing else while the list is coming in', !during.length, `${during} within ${w.radio.listedAt - from} ms`);
        }, { source: 'device' });
        await world(new Radio({ deafTo: d => d[0] === 22 }), async w => {
            const t = Date.now();
            check('a radio that doesn\'t tell its firmware connects, too', await w.connect() && await w.contacts() && Date.now() - t < 4000, `${await w.status()} after ${Date.now() - t} ms`);
        }, { source: 'device' });
        await world(new Radio(), async w => {
            await w.connect(); await w.settled();
            check('with the position from the phone, the list comes first', /^1,20,4,22/.test(sent(w)), sent(w));
        });
    },

    async 'cancelled, and connected again before the first attempt is over'(check) {
        let up;
        await world(new Radio({ linkUp: new Promise(r => { up = r; }) }), async w => {
            await w.pick();
            await w.page.waitForFunction(() => /^Connecting/.test(document.getElementById('statusText').textContent), null, { timeout: 3000 });
            await sleep(300);
            const down = await w.disconnect();
            await w.pick();
            await sleep(500);
            up();
            const ok = await w.connected(6000) && await w.contacts();
            check('the second attempt connects', down && ok, `cancelled ${down}, connected ${ok}`);
            await sleep(5300);
            check('…and the first one doesn\'t carry on beside it', w.radio.count('subscribe') === 1 && w.radio.count('write', 4) === 1 && !w.radio.count('unsubscribe'),
                w.radio.log.map(e => e.op === 'write' ? e.data[0] : e.op).join());
            await w.packet();
            check('…a packet counts once', await w.got() === 1, `${await w.got()}×`);
            check('no errors', !w.errors.length && !w.dialogs.length, [...w.errors, ...w.dialogs].join(' | '));
        });
        // While subscribing, e.g. with the PIN dialog open. The subscription
        // still comes about, and belongs to the first attempt (Linux).
        await world(new Radio({ subscribeMs: 1500 }), async w => {
            await w.pick();
            await sleep(900);
            await w.disconnect();
            await sleep(1500);
            check('cancelled while subscribing: the next attempt connects', await w.connect() && !w.radio.count('unsubscribe'), await w.status());
        });
        // While the contacts are being asked for.
        await world(new Radio({ ackOnly: true, writeMs: 400 }), async w => {
            await w.pick();
            for (let i = 0; i < 400 && !w.radio.count('write', 4); i++) await sleep(10);
            await w.disconnect();
            await sleep(1000);   // (by then the browser has given up on the write)
            check('cancelled while asking for the contacts: no error is left behind', w.radio.count('write', 4) === 1 && !/failed/.test(await w.page.textContent('#contactsLoadingMsg')),
                await w.page.textContent('#contactsLoadingMsg'));
        });
    },

    // The list of devices offers anything with this Bluetooth service.
    async 'a device that never answers'(check) {
        await world(new Radio({ name: 'Bangle.js', ignore: Infinity }), async w => {
            await w.pick();
            check('the page says so', await w.unanswered() && /doesn't answer/.test(await w.page.textContent('#emptyState')), await w.status());
            await sleep(6000);
            check('…it is neither called a companion nor remembered', await w.status() === 'Connected, no answer yet' && await w.saved() === '', `${await w.status()}, saved ${await w.saved()}`);
            check('…and gets nothing but the greeting, every 5 s', w.radio.count('write', 1) === 3 && w.radio.count('write') === 3 && w.radio.count('unsubscribe') === 1,
                w.radio.log.map(e => e.op === 'write' ? e.data[0] : e.op).join());
            await w.drop();
            check('losing it raises no alarm', await w.disconnected() && !await w.alarm());
            check('no errors', !w.errors.length && !w.dialogs.length, [...w.errors, ...w.dialogs].join(' | '));
        });
    },

    async 'the first connection to an ESP32 has to pair'(check) {
        await world(new Radio({ ackOnly: true, pin: 7000 }), async w => {
            const from = Date.now();
            await w.pick();
            const hint = await w.unanswered() && /PIN/.test(await w.page.textContent('#emptyState'));
            const ok = await w.connected(9000), took = Date.now() - from;
            check('the PIN is asked for right away', took < 9500, `connected after ${took} ms, 7000 of them for entering the PIN`);
            check('…the page mentions it after a while, and then all goes on as usual', hint && ok && await w.contacts(), `hint ${hint}, ${await w.status()}`);
            await w.settled();
            check('…with the name, the position and the firmware of the radio', await w.page.textContent('#connectedDeviceName') === 'MeshCore-test'
                && await w.page.evaluate(() => window.__mcApp._selfPubKey != null && window.__mcApp._fwVer === 14) && await w.saved() === 'MeshCore-test',
                `${await w.page.textContent('#connectedDeviceName')}, saved ${await w.saved()}`);
            check('no errors', !w.errors.length && !w.dialogs.length, [...w.errors, ...w.dialogs].join(' | '));
            await w.disconnect();
            const t = Date.now();
            check('paired, it connects right away', await w.connect() && Date.now() - t < 3000, `${Date.now() - t} ms`);
        });
    },

    async 'a radio that wants every frame acknowledged (Pico W)'(check) {
        await world(new Radio({ ackOnly: true, dropsUnacked: true }), async w => {
            check('it connects and reads the contacts', await w.connect() && await w.contacts(), await w.status());
            await w.settled();
            check('…once each, all acknowledged', w.radio.count('write', 4) === 1 && w.radio.count('write', 22) === 1 && acks(w) === 'true', acks(w));
            check('…and packets get its position', (await w.packet())?.lat === 50.1);
            check('no errors', !w.errors.length && !w.dialogs.length, [...w.errors, ...w.dialogs].join(' | '));
        }, { source: 'device' });
    },

    // …and doesn't say so. It reports packets all the same.
    async 'a radio that drops our frames, in a busy mesh'(check) {
        await world(new Radio({ dropsUnacked: true }), async w => {
            await w.pick();
            await sleep(1500);
            await w.hears();
            await sleep(500);
            check('a packet doesn\'t count as its answer', !/^Connected/.test(await w.status()), await w.status());
            check('…with acknowledgement it answers', await w.connected(9000) && await w.contacts(), await w.status());
            check('…and the subscription, which works, is left alone', !w.radio.count('unsubscribe'));
        });
    },

    async 'the Android app'(check) {
        await world(new Radio(), async w => {
            const wrong = await threeTimes(w);
            check('three connections work, and each counts a packet once', !wrong, wrong);
            check('…and the subscription stays', w.radio.stored === 1, `changed ${w.radio.stored}×`);
            check('…writes go without acknowledgement', acks(w) === 'false', acks(w));
            await dropAndReconnect(w, check);
            check('no errors', !w.errors.length && !w.dialogs.length, [...w.errors, ...w.dialogs].join(' | '));
        }, { android: true, source: 'device' });
        await world(new Radio({ ackOnly: true, dropsUnacked: true }), async w => {
            check('an ESP32 or a Pico W connects, too', await w.connect() && await w.contacts(), await w.status());
            check('…writes go with acknowledgement', acks(w) === 'true', acks(w));
            check('no errors', !w.errors.length && !w.dialogs.length, [...w.errors, ...w.dialogs].join(' | '));
        }, { android: true, source: 'device' });
    },

    async 'the Android app with the screen off'(check) {
        await world(new Radio(), async w => {
            const on = (fn, ...args) => w.page.evaluate(fn, ...args);
            const rows = () => on(() => document.querySelectorAll('#msgTableBody tr[id^="row-"]').length);
            const total = () => w.page.textContent('#totalRx');
            const stored = () => on(async () => {
                const db = await new Promise(r => { const q = indexedDB.open('meshcore-capture-' + window.__mcApp._tabId); q.onsuccess = () => r(q.result); });
                const n = await new Promise(r => { const q = db.transaction('obs').objectStore('obs').count(); q.onsuccess = () => r(q.result); });
                db.close();
                return n;
            });
            await w.connect(); await w.settled();
            await w.packet(); await sleep(400);
            await on(() => {
                window.__mcApp._autoReconnect = true;
                window.__mcApp.windows.displayMs = Infinity;   // (a finite one has the tables drawn from time to time anyway)
                window.__seen = []; window.__frames = [];
                document.addEventListener('visibilitychange', () => window.__seen.push(document.visibilityState));
            });
            await w.screen(false);
            check('screen off: the page knows, and gets one event', await on(() => document.hidden && document.visibilityState === 'hidden' && window.__seen.join() === 'hidden'), await on(() => window.__seen.join()));
            await on(() => {
                requestAnimationFrame(() => window.__frames.push('one'));
                cancelAnimationFrame(requestAnimationFrame(() => window.__frames.push('canceled')));
                window.__late = requestAnimationFrame(() => window.__frames.push('canceled later'));
                document.body.insertAdjacentHTML('beforeend', '<div class="loading-spinner" id="__spinner"></div>');
            });
            const t = Date.now(), asked = w.radio.count('write', 1);
            for (let i = 0; i < 3; i++) await w.packet();
            check('…packets are taken in', await w.got() === 4, `${await w.got()}`);
            await sleep(Math.max(0, t + 5500 - Date.now()));
            check('…and saved', await stored() === 4, `${await stored()} saved`);
            check('…but nothing is drawn', await rows() === 1 && await total() === '1' && await on(() => window.__frames.length === 0
                && getComputedStyle(document.getElementById('__spinner')).animationPlayState === 'paused'), `${await rows()} rows, total ${await total()}, frames ${await on(() => window.__frames.join())}`);
            const polls = w.radio.count('write', 1) - asked;
            check('…and the radio is asked for its position less often', polls >= 1 && polls <= 4, `${polls}× in ${Date.now() - t} ms, with 3 packets`);
            await w.drop();
            check('…a lost connection comes back', await w.connected(9000) && await w.contacts(), await w.status());
            const n = await w.got(), p = await w.packet();
            check('…with packets and their position', await w.got() === n + 1 && p.lat === 50.1, JSON.stringify(p));
            check('…without anything drawn', await rows() === 1 && await on(() => window.__frames.length === 0 && window.__seen.join() === 'hidden'), `${await rows()} rows`);

            await on(() => { window.__mcPageShown?.(true); cancelAnimationFrame(window.__late); });
            await sleep(600);
            check('screen on: everything is there', await rows() === 5 && await total() === '5', `${await rows()} rows, total ${await total()}`);
            check('…the frames asked for have come, without the canceled ones', await on(() => window.__frames.join() === 'one' && window.__seen.join() === 'hidden,visible'), await on(() => `${window.__frames.join()} | ${window.__seen.join()}`));
            check('…and animations go on', await on(() => getComputedStyle(document.getElementById('__spinner')).animationPlayState === 'running'));

            // A page that starts with the screen off, right after a packet: first
            // instead of one that has died, then by itself.
            await w.disconnect();
            await w.page.addInitScript(() => { window.__onScreen = false; });
            await w.dies(); await sleep(1500);
            check('a page started with the screen off knows it, too', await on(() => document.hidden) && await rows() === 0, `${await rows()} rows`);
            await w.screen(true); await sleep(600);
            check('…and shows its data once it is on', await rows() === 5 && !w.dialogs.some(d => d), `${await rows()} rows, ${w.dialogs.join(' | ')}`);
            await w.page.reload({ waitUntil: 'load' }); await sleep(1500);
            const early = w.dialogs.filter(d => d).length;
            await w.screen(true); await w.ready(); await sleep(600);
            check('the question about saved data waits for the screen', !early && w.dialogs.filter(d => d).length === 1 && await rows() === 5, `${early} questions before, ${await rows()} rows`);
            // (an empty message: the browser asks whether to leave the page)
            check('no errors', !w.errors.length && !w.dialogs.some(d => d && !/^Load previously captured data/.test(d)), [...w.errors, ...w.dialogs].join(' | '));
        }, { android: true, source: 'device' });
    },

    async 'the Android app when its page dies'(check) {
        await world(new Radio(), async w => {
            const on = (fn, ...args) => w.page.evaluate(fn, ...args);
            const total = () => w.page.textContent('#totalRx');
            const setAuto = v => on(v => { localStorage.setItem('autoReconnect', v); window.__mcApp._autoReconnect = v; }, v);
            // (the packets are saved after 4 s)
            const capture = async () => { await w.connect(); await w.settled(); await w.packet(); await sleep(4500); };
            await setAuto(true); await capture();
            await w.dies();
            check('it goes on with the capture: connected again', await w.connected() && await w.contacts(), await w.status());
            await w.packet(); await sleep(300);
            check('…the packets from before are there, and new ones are added', await total() === '2' && !w.dialogs.some(d => d), `${await total()} packets, ${w.dialogs.join(' | ')}`);
            check('…and a reload by the user would be a normal start', await on(() => location.search) === '');
            const note = await on(() => localStorage.getItem('capture'));

            await w.page.click('#pauseBtn');
            await w.drop(); await sleep(300);
            check('Stop, then the link drops: connected again', await w.connected(9000), await w.status());
            const n = await total(), stopped = async () => { await w.packet(); await sleep(400); return await total() === n && /Resume/.test(await w.page.textContent('#pauseBtn')); };
            check('…and still stopped', await stopped(), `${n} → ${await total()} packets`);
            await sleep(4500); await w.dies(); await w.connected();
            check('…also in a page that replaces a dead one', await stopped(), `${await w.status()}, ${n} → ${await total()} packets`);
            await w.disconnect(); await w.connect(); await w.contacts();
            check('…but not after a connection made by hand', !await stopped(), await w.status());

            await w.dies(4); await sleep(1500);
            check('a page that keeps dying: no further attempt, but an alarm', /^Disconnected/.test(await w.status()) && await w.alarm() && await on(() => window.__capturing === false), await w.status());
            await w.page.click('#disconnectAlarmClose');
            await setAuto(false); await w.connect(); await w.settled(); await w.dies(); await sleep(1500);
            check('without Auto-reconnect: an alarm', /^Disconnected/.test(await w.status()) && await w.alarm() && await on(() => window.__capturing === false), await w.status());
            await w.page.click('#disconnectAlarmClose');
            await setAuto(true); await w.dies(); await sleep(1500);
            const idle = async () => /^Disconnected/.test(await w.status()) && !await w.alarm() && await on(() => window.__capturing === false);
            check('nothing was connected: no attempt, no alarm', await idle(), await w.status());
            // The whole app was killed during a capture, and is started again.
            await on(note => localStorage.setItem('capture', note), note);
            await w.open(); await w.dies(); await sleep(1500);
            check('…nor for a capture before the last start', await idle(), await w.status());

            // The next new page takes 2 s to load the packets captured so far,
            // and the user doesn't wait for that.
            await w.page.addInitScript(() => {
                let app;
                Object.defineProperty(window, '__mcApp', { get: () => app, set(a) {
                    app = a;
                    const was = a.model.eachObs;
                    a.model.eachObs = async function (...args) { await new Promise(r => setTimeout(r, 2000)); return was.apply(this, args); };
                } });
            });
            await setAuto(false); await w.connect(); await w.settled(); await w.dies();
            const early = await w.connect() && await on(() => !window.__mcApp._startupDone);
            await w.page.waitForFunction(() => window.__mcApp._startupDone); await sleep(700);
            const got = await w.got(); await w.packet();
            check('connected by hand while the new page is still loading: it stays connected',
                early && /^Connected \(/.test(await w.status()) && await w.got() === got + 1 && await on(() => window.__capturing !== false), `${early}, ${await w.status()}`);
            check('no errors', !w.errors.length && !w.dialogs.some(d => d && !/^Load previously captured data/.test(d)), [...w.errors, ...w.dialogs].join(' | '));
        }, { android: true });
    },

    async 'the Android app when the storage is full'(check) {
        await world(new Radio(), async w => {
            const on = (fn, ...args) => w.page.evaluate(fn, ...args);
            await w.connect(); await w.settled();
            await on(async () => {
                const { PacketStore } = await import(performance.getEntriesByType('resource').find(e => /packet-store\.js/.test(e.name)).name);
                const was = PacketStore.prototype._write;
                PacketStore.prototype._write = async () => false;
                window.__space = () => { PacketStore.prototype._write = was; };
            });
            await w.packet(); await on(() => window.__mcApp.model.flush());
            await w.disconnect(); await sleep(300);
            check('packets that can\'t be saved: Android goes on running the app, also disconnected', await on(() => window.__capturing === true), await w.status());
            check('…but nothing would be connected again', await on(() => localStorage.getItem('capture')) === 'null');
            await on(async () => { window.__space(); await window.__mcApp.model.flush(); window.__mcApp._checkSaving(); });
            check('…until they are saved', await on(() => window.__capturing === false && !window.__mcApp.model.stuck));
            // The screen goes off just when there is space again: the packets are
            // saved at once, as Android may end the app now.
            await w.connect(); await w.settled();
            await on(async () => {
                const { PacketStore } = await import(performance.getEntriesByType('resource').find(e => /packet-store\.js/.test(e.name)).name);
                const was = PacketStore.prototype._write;
                PacketStore.prototype._write = async () => false;
                window.__space = () => { PacketStore.prototype._write = was; };
            });
            await w.packet(); await on(() => window.__mcApp.model.flush());
            await w.disconnect(); await sleep(300);
            const kept = await on(() => window.__capturing === true);
            await on(() => window.__space()); await w.screen(false); await sleep(300);
            await on(() => window.__mcApp._checkSaving());
            check('…also if that happens as the screen goes off', kept && await on(() => window.__capturing === false && !window.__mcApp.model.stuck));
            check('no errors', !w.errors.length && !w.dialogs.some(d => d), [...w.errors, ...w.dialogs].join(' | '));
        }, { android: true });
    },

    async 'the Android app: another way to connect after a loss'(check) {
        await world(new Radio(), async w => {
            const on = (fn, ...args) => w.page.evaluate(fn, ...args);
            await on(() => { window.__mcApp._autoReconnect = true; window.__mcMakeWifiPort = () => ({}); });
            await w.connect(); await w.settled();
            w.radio.away = true;
            await w.drop();
            const lost = await w.says('Reconnecting…');
            await w.page.click('#connectWifiBtn', { timeout: 3000 });
            // The user looks up the address in another app. The radio is back by then.
            await w.screen(false);
            w.radio.away = false;
            await w.screen(true); await sleep(1500);
            check('the radio lost isn\'t connected behind the user\'s back', lost && await w.status() === 'Disconnected' && w.radio.count('subscribe') === 1
                && await w.page.isVisible('#wifiModal'), `${lost}, ${await w.status()}, connected ${w.radio.count('subscribe')}×`);
            await w.page.click('#wifiModalCancel', { timeout: 3000 });
            const ok = await w.connect() && await w.contacts();
            await w.drop();
            check('…but the next loss is made good again', ok && await w.connected(9000) && w.radio.count('subscribe') === 3, `${ok}, ${await w.status()}, connected ${w.radio.count('subscribe')}×`);
            check('no errors', !w.errors.length && !w.dialogs.length, [...w.errors, ...w.dialogs].join(' | '));
        }, { android: true });
    },

    async 'the map in fullscreen: alarm and help tips'(check) {
        await world(new Radio(), async w => {
            // Is the middle of it really on the screen, or is something above it?
            const seen = id => w.page.evaluate(id => {
                const e = document.getElementById(id), r = e.getBoundingClientRect();
                e.style.pointerEvents = 'auto';                 // (clicks go through a tip, and so does elementFromPoint)
                const top = document.elementFromPoint(r.left + r.width / 2, r.top + 8);
                e.style.pointerEvents = '';
                return r.width > 0 && r.left >= 0 && r.right <= innerWidth + 1 && e.contains(top);
            }, id);
            const full = on => w.page.waitForFunction(on => !!document.fullscreenElement === on, on, { timeout: 3000 }).then(() => sleep(300));
            for (const scale of ['normal', 'larger']) {
                await w.page.selectOption('#uiScaleSelect', scale);
                await w.connect(); await w.settled();
                await w.page.click('#mapFullscreenBtn', { timeout: 3000 }); await full(true);
                await w.page.click('#mapSettingsBtn', { timeout: 3000 });
                await w.page.click('#mapSettingsPanel .help-icon', { timeout: 3000 });
                check(`text ${scale}: the help tip shows`, await seen('helpTip'));
                await w.page.click('#mapSettingsBtn', { timeout: 3000 });
                await w.drop();
                await sleep(500);
                check('…and the alarm when the connection is lost', await w.alarm() && await seen('disconnectAlarm'), `shown: ${await w.alarm()}`);
                await w.page.click('#disconnectAlarmClose', { timeout: 3000 }).catch(() => {});
                await w.page.evaluate(() => document.exitFullscreen()); await full(false);
                await w.page.click('.help-icon[data-help="ttl"]', { timeout: 3000 });
                check('…the tip also after fullscreen', !await w.alarm() && await seen('helpTip'));
                await w.page.click('#statusText');
            }
            await w.connect(); await w.settled();
            await w.page.click('#mapFullscreenBtn', { timeout: 3000 }); await full(true);
            await w.drop(); await sleep(300);
            await w.page.evaluate(() => document.exitFullscreen()); await full(false);
            check('an alarm not dismissed yet stays after fullscreen', await w.alarm() && await seen('disconnectAlarm'));
            await w.page.evaluate(() => document.getElementById('saveAlarm').classList.remove('hidden'));
            const back = () => w.page.evaluate(() => [window.__mcHandleBack(), ...['saveAlarm', 'disconnectAlarm'].map(id => document.getElementById(id).classList.contains('hidden'))].join());
            const backs = [await back(), await back(), await back()].join(' ');
            check("Android's Back closes the alarms one by one, before it leaves the app", backs === 'true,true,false true,true,true false,true,true', backs);
            check('no errors', !w.errors.length && !w.dialogs.length, [...w.errors, ...w.dialogs].join(' | '));
        });
    },

    async 'the Android app: two ways to connect at once'(check) {
        await world(new Radio({ pickMs: 1000 }), async w => {
            const form = () => w.page.isVisible('#wifiModal');
            // Both buttons can be tapped just before the list of devices opens.
            const both = async () => { await w.pick(); await w.page.click('#connectWifiBtn', { timeout: 3000 }); return form(); };
            const ends = async () => {
                const off = await w.disconnect();
                await sleep(300);
                return off && !w.wifi() && await w.page.evaluate(() => !window.__linked && !window.__capturing);
            };
            let asked = await both(), ok = await w.connected(), open = await form();
            check('the device picked from the list is connected and the WiFi form closes', asked && ok && !open, `${asked}, ${await w.status()}, form ${open}`);
            await w.page.click('#wifiModalCancel', { timeout: 300 }).catch(() => {});
            check('…and Disconnect ends it', await ends(), await w.status());
            for (const then of ['the device picked meanwhile', 'the list closed meanwhile']) {
                w.radio.pickMs = 4000;
                const before = w.radio.count('subscribe');
                asked = await both();
                await w.page.fill('#wifiHostInput', '192.168.1.5');
                await w.page.click('#wifiModalConnect', { timeout: 3000 });
                ok = await w.connected(3000);
                if (then.startsWith('the list')) w.radio.pickMs = null;
                await sleep(4000);
                const still = await w.status(), more = w.radio.count('subscribe') - before;
                check(`over WiFi: ${then} doesn't disturb the connection`, asked && ok && still === 'Connected (companion)' && w.wifi() && !more && !await w.alarm(),
                    `${asked}, ${ok}, ${still}, WiFi ${w.wifi()}, ${more}× Bluetooth`);
                check('…and Disconnect ends it', await ends(), `${await w.status()}, WiFi ${w.wifi()}`);
            }
            check('no errors', !w.errors.length && !w.dialogs.length, [...w.errors, ...w.dialogs].join(' | '));
        }, { android: true });
    },

    async 'the Android app: saved radios in the WiFi network trade their addresses'(check) {
        const at = (name, end, silent) => ({ name, node: name, host: '192.168.4.' + end, silent });
        const radio = new Radio();
        radio.lan = [at('Hill', 2)];
        await world(radio, async w => {
            const on = (fn, ...args) => w.page.evaluate(fn, ...args);
            const open = () => w.page.click('#connectWifiBtn', { timeout: 3000 });
            const top = () => on(() => Math.round(document.querySelector('.wifi-radio').getBoundingClientRect().top));
            const pick = name => w.page.click(`.wifi-radio:has-text("${name}")`, { timeout: 5000 });
            const tap = name => w.page.click(`.saved-btn:has-text("(${name})")`, { timeout: 3000 });
            const saved = () => on(() => [...document.querySelectorAll('.saved-btn')].map(b => b.textContent.replace(/WiFi: 192.168.4.|:5000/g, '')).sort().join());
            const where = async () => await w.connected() ? w.wifi()?.replace(/192.168.4.|:5000/g, '') : await w.status();
            const dialogs = () => w.dialogs.splice(0).join(' | ');

            await open();
            await w.page.waitForSelector('.wifi-radio', { timeout: 4000 });
            const before = await top();
            radio.lan = [at('Hill', 2), at('Home', 3)];
            await sleep(5300);
            const note = await w.page.textContent('#wifiFoundNote');
            check('the list grows downwards, and the note above it stays true', before === await top() && /Tap to connect/.test(note), `${before} → ${await top()}, ${note}`);
            await pick('Hill'); await w.connected(); await w.disconnect();
            await open(); await pick('Home'); await w.connected(); await w.disconnect();
            check('two radios are saved', await saved() === '2 (Hill),3 (Home)', await saved());

            // Connect with the address that is already filled in, before the radio has answered
            radio.lan = [at('Hill', 2), at('Home', 3, true)];
            await open();
            const filled = await w.page.inputValue('#wifiHostInput');
            await w.page.click('#wifiModalConnect', { timeout: 3000 });
            await w.connected(); await w.disconnect();
            radio.lan = [at('Hill', 2), at('Home', 9)];
            await tap('Home');
            let got = await where();
            check('a radio connected by the address filled in is found again at a new one', filled === '192.168.4.3' && got === '9' && await saved() === '2 (Hill),9 (Home)', `${filled}, ${got}, ${await saved()}`);
            await w.disconnect();
            await open();
            check('…which the form fills in from then on', await w.page.inputValue('#wifiHostInput') === '192.168.4.9');
            await w.page.click('#wifiModalCancel', { timeout: 3000 });

            // Today only Home is on, and has the address that Hill had.
            radio.lan = [at('Home', 2)];
            await tap('Home');
            got = await where();
            check('a radio that has got the address of another one: both stay saved', got === '2' && await saved() === '2 (Hill),2 (Home)', `${got}, ${await saved()}`);
            await w.disconnect();
            dialogs();
            await tap('Hill');
            await sleep(2500);
            got = [await w.status(), !!w.wifi(), dialogs()].join();
            check("the other one isn't connected in its place", got === "Disconnected,false,Hill doesn't answer, and Home has its address now.", got);
            await w.page.click('.saved-device:has-text("(Home)") .forget-btn', { timeout: 3000 });
            await open(); await pick('Home');
            got = await where();
            check('…nor does it replace the other one when it is picked from the list', got === '2' && await saved() === '2 (Hill),2 (Home)', `${got}, ${await saved()}`);
            await w.disconnect();

            // The same while the automatic reconnect is at work
            radio.lan = [at('Hill', 2)];
            await tap('Hill');
            await w.connected(); await w.settled();
            await on(() => { window.__mcApp._autoReconnect = true; });
            radio.lan = [at('Home', 2)];
            await w.dropWifi();
            await w.says('Reconnecting…');
            await sleep(6000);
            const meanwhile = `${await w.status()}, ${!!w.wifi()}`;
            radio.lan = [at('Hill', 7), at('Home', 2)];
            check('the automatic reconnect waits for its own radio', meanwhile === 'Reconnecting…, false' && await w.connected(12000) && /\.7:/.test(w.wifi()), `${meanwhile}; ${await w.status()}, ${w.wifi()}`);
            check('…in silence', !dialogs() && await saved() === '2 (Home),7 (Hill)', await saved());
            await on(() => { window.__mcApp._autoReconnect = false; });
            await w.disconnect();

            // An entry with an address only, as the app saved them before
            await on(() => { localStorage.setItem('devices', JSON.stringify([{ id: 'wifi:192.168.4.3:5000', name: 'WiFi: 192.168.4.3:5000', transport: 'wifi', host: '192.168.4.3', port: 5000, nodeName: 'Home' }])); window.__mcApp._renderSavedDevices(); });
            radio.lan = [at('Home', 3)];
            await tap('Home');
            const old = [await where(), await saved()].join();
            await w.disconnect();
            await open(); await pick('Home'); await w.connected(); await w.disconnect();
            radio.lan = [at('Home', 4)];
            await tap('Home');
            got = [old, await where(), await saved()].join();
            check('an entry with an address only works as before, until the radio is found in the network', got === '3,3 (Home),4,4 (Home)', got);
            check('no errors', !w.errors.length && !w.dialogs.length, [...w.errors, ...w.dialogs].join(' | '));
        }, { android: true });
    },

    async 'the Android app: radios in the WiFi network'(check) {
        const HILL = { name: 'Kýbl <b>V4</b>', host: '192.168.1.37' }, HOME = { name: 'Home', host: '192.168.1.40', port: 5001 };
        const radio = new Radio();
        radio.lan = [HILL];
        await world(radio, async w => {
            const on = (fn, ...args) => w.page.evaluate(fn, ...args);
            const open = () => w.page.click('#connectWifiBtn', { timeout: 3000 });
            const list = () => on(() => [...document.querySelectorAll('#wifiFound .wifi-radio')].map(b => [...b.children].map(c => c.textContent).join(' | ')));
            const note = () => w.page.textContent('#wifiFoundNote');
            const saved = () => on(() => [...document.querySelectorAll('.saved-btn')].map(b => b.textContent).join());
            const quick = () => w.page.click('.saved-btn', { timeout: 3000 });
            const asks = () => radio.count('ask');

            await open();
            const first = await note();
            await sleep(400);
            const one = await list();
            radio.lan = [HILL, HOME];
            await sleep(3200);
            check('the form lists the radios that answer, each once, and those that come later',
                first === 'Looking for radios in this network…' && one.length === 1
                && (await list()).join() === 'Kýbl <b>V4</b> | 192.168.1.37:5000 · v1.19.0,Home | 192.168.1.40:5001 · v1.19.0'
                && asks() >= 3, `${first}; ${one}; ${await list()}; asked ${asks()}×`);
            check('…without calling up the keyboard', !await on(() => document.activeElement?.matches('input')));
            await w.page.click('.wifi-radio >> nth=1', { timeout: 3000 });
            const ok = await w.connected(), n = asks();
            check('a tap connects to it, and the form closes', ok && w.wifi() === '192.168.1.40:5001' && !await w.page.isVisible('#wifiModal'), `${await w.status()}, ${w.wifi()}`);
            await sleep(3500);
            check('…and the search ends', asks() === n, `asked ${asks() - n}× more`);
            await w.disconnect();

            // The router gives it another address.
            HOME.host = '192.168.1.55';
            await quick();
            check('a saved radio is found again at its new address', await w.connected() && w.wifi() === '192.168.1.55:5001', `${await w.status()}, ${w.wifi()}`);
            check('…and stays one entry', !/,/.test(await saved()), await saved());
            // …and once more, while it is connected.
            await w.settled();
            await on(() => { window.__mcApp._autoReconnect = true; });
            HOME.host = '192.168.1.56';
            await w.dropWifi();
            const lost = await w.says('Reconnecting…');
            check('…also by the automatic reconnect', lost && await w.connected(9000) && w.wifi() === '192.168.1.56:5001', `${lost}, ${await w.status()}, ${w.wifi()}`);
            await on(() => { window.__mcApp._autoReconnect = false; });
            await w.disconnect();

            // The node is given another name, then the address changes.
            HOME.name = 'Home2';
            await quick();
            const same = await w.connected() && w.wifi() === '192.168.1.56:5001';
            await w.disconnect();
            HOME.host = '192.168.1.57';
            await quick();
            check('a renamed radio stays the same one', same && await w.connected() && w.wifi() === '192.168.1.57:5001' && !/,/.test(await saved()), `${same}, ${await w.status()}, ${w.wifi()}, ${await saved()}`);
            await w.disconnect();

            // It can't be heard, as in networks that keep such questions from getting through.
            HOME.silent = true;
            await quick();
            check('one that doesn\'t answer is looked for where it was', await w.connected() && w.wifi() === '192.168.1.57:5001', `${await w.status()}, ${w.wifi()}`);
            await w.disconnect();
            // The button cancels the search, and then connects again.
            const button = () => w.page.click('#connectWifiBtn', { timeout: 3000 });
            const idle = async () => { await sleep(2500); return !w.wifi() && await w.status() === 'Disconnected' && !await on(() => window.__capturing); };
            let k = asks();
            await quick();
            await sleep(300);
            await button();
            check('the search can be canceled', asks() > k && await idle(), `asked ${asks() - k}×, ${await w.status()}, ${w.wifi()}`);

            // Android's Back
            await open();
            await sleep(1000);
            const handled = await on(() => window.__mcHandleBack());
            const m = asks();
            await sleep(3500);
            check('Back closes the form and ends the search', handled && !await w.page.isVisible('#wifiModal') && asks() === m, `${handled}, asked ${asks() - m}× more`);

            radio.lan = [];
            await open();
            const old = await list();
            await sleep(5500);
            check('nobody answers: the form says which radios would', !old.length && /only the Heltec V4 with an OLED display and firmware v1\.19\.0 or newer/.test(await note()), `${old}; ${await note()}`);
            radio.lan = [{ name: 'Late', host: '192.168.1.60' }];
            await w.page.waitForSelector('.wifi-radio', { timeout: 4000 });
            check('…until one does', /Tap to connect/.test(await note()), await note());
            radio.name = 'Late one';
            await w.page.click('.wifi-radio', { timeout: 3000 });
            await w.connected();
            check('each saved radio has its own name', await saved() === 'WiFi: 192.168.1.57:5001 (MeshCore-test),WiFi: 192.168.1.60:5000 (Late one)', await saved());

            // The link is lost, and the user cancels the reconnect while it looks for the radio.
            await w.settled();
            await on(() => { window.__mcApp._autoReconnect = true; });
            radio.lan[0].silent = true;
            k = asks();
            await w.dropWifi();
            while (asks() === k) await sleep(50);
            await button();
            check('…also when it is the automatic reconnect that searches', await idle(), `${await w.status()}, ${w.wifi()}`);
            await button();
            check('…and the form can be opened again', await w.page.isVisible('#wifiModal'));
            check('no errors', !w.errors.length && !w.dialogs.length, [...w.errors, ...w.dialogs].join(' | '));
        }, { android: true });
    },

    async 'the Android app: another way to connect just as a reconnect begins'(check) {
        await world(new Radio(), async w => {
            await w.page.evaluate(() => { window.__mcApp._autoReconnect = true; });
            await w.connect(); await w.settled();
            await w.page.evaluate(() => {
                const was = navigator.bluetooth.getDevices;
                navigator.bluetooth.getDevices = async () => { await new Promise(r => setTimeout(r, 1500)); return was.call(navigator.bluetooth); };
            });
            await w.drop();
            const lost = await w.says('Reconnecting…');
            await sleep(1000);
            await w.page.click('#connectWifiBtn', { timeout: 3000 }); await sleep(3000);
            check('the radio lost isn\'t connected behind the user\'s back', lost && await w.status() === 'Disconnected' && w.radio.count('subscribe') === 1
                && await w.page.isVisible('#wifiModal'), `${lost}, ${await w.status()}, connected ${w.radio.count('subscribe')}×`);
            check('no errors', !w.errors.length && !w.dialogs.length, [...w.errors, ...w.dialogs].join(' | '));
        }, { android: true });
    },

    async 'restarting an nRF52'(check) {
        await world(new Radio(), async w => {
            await restarted(w, check);
            // The user is impatient and picks it from the list, which takes so
            // long that the app would have been back by itself.
            await w.restart();
            await sleep(1500);
            w.radio.pickMs = 5000;
            const lists = w.radio.count('write', 4);
            await w.pick();
            await sleep(5500);
            const ok = await w.connected() && await w.contacts();
            let n = await w.got();
            await w.packet();
            check('picked from the list meanwhile, a packet still counts once', ok && await w.got() === n + 1, `connected ${ok}, counted ${await w.got() - n}×`);
            check('…and there was no second connection behind the list', w.radio.count('write', 4) === lists + 1, `${w.radio.count('write', 4) - lists} contact lists`);
            // Should two attempts ever meet all the same, the later one takes over.
            await w.page.evaluate(() => window.__mcApp.connectToDevice(window.__mcApp.device));
            n = await w.got();
            await w.packet();
            check('…even then it would count once', await w.connected() && await w.got() === n + 1, `counted ${await w.got() - n}×`);
        }, { android: true });
    },

    // It resets before it can acknowledge the command.
    async 'restarting an ESP32'(check) {
        await world(new Radio({ ackOnly: true }), w => restarted(w, check), { android: true });
        await world(new Radio({ ackOnly: true }), async w => {
            const quiet = async ms => { const n = w.radio.log.length; await sleep(ms); return await w.status() === 'Disconnected' && w.radio.log.length === n; };
            await w.connect(); await w.settled();
            await w.restart();
            await sleep(300);
            check('Disconnect pressed meanwhile: it stays disconnected', await w.disconnect() && await quiet(6500), await w.status());
            await w.connect(); await w.settled();
            await w.restart();
            await w.says('Restarting device…');
            await sleep(2000);
            await w.page.click('#connectWifiBtn', { timeout: 3000 });
            await w.page.click('#wifiModalCancel', { timeout: 3000 });
            check('another way to connect tried in vain: the page doesn\'t go on saying that it restarts', await w.status() === 'Disconnected', await w.status());
            w.radio.pickMs = null;
            await w.pick();
            check('the list opened and closed again: it stays disconnected', await quiet(5000), await w.status());
            check('…and nothing goes on in the background', await w.page.evaluate(() => window.__capturing) === false);
        }, { android: true });
    },

    // Without getDevices(), which is the default, a page can't get back to a
    // Bluetooth device by itself.
    async 'restart and link loss in a desktop browser'(check) {
        await world(new Radio(), async w => {
            const text = 'Device restarting — connect again when it is back';
            await w.connect(); await w.settled();
            await w.restart();
            const told = await w.says(text);
            await sleep(5500);
            check('after a restart it asks to connect again', told && await w.status() === text && !await w.alarm(), `${await w.status()}, alarm ${await w.alarm()}`);
            check('…as the question before it says', /connect again/.test(w.dialogs[0]) && !/automatically/.test(w.dialogs[0]), w.dialogs[0]);
            await w.page.evaluate(() => { window.__mcApp._autoReconnect = true; });
            check('…which works', await w.connect(), await w.status());
            await w.drop();
            check('a lost link raises the alarm at once, not after trying in vain', await w.disconnected(1000) && await w.alarm(), `${await w.status()}, alarm ${await w.alarm()}`);
            // Nor does it try when the user comes back to the tab.
            const back = () => w.page.evaluate(async () => {
                document.dispatchEvent(new Event('visibilitychange'));
                await new Promise(r => setTimeout(r, 700));
                return !window.__mcApp.reconnect.active && document.getElementById('statusText').textContent === 'Disconnected';
            });
            await w.page.click('#disconnectAlarmClose', { timeout: 3000 });
            const listed = await back();
            await w.page.click('.forget-btn', { timeout: 3000 });
            check('…nor when coming back to the page, with the radio still in the list or removed from it', listed && await w.saved() === '' && await back(), await w.status());
        });
    },

    async 'a silent radio'(check) {
        await world(new Radio({ ignore: 1 }), async w => {
            const t = Date.now();
            await w.pick();
            const ok = await w.connected(9000), took = Date.now() - t;
            const ops = w.radio.log.map(e => e.op === 'write' ? e.data[0] : e.op).slice(0, 5).join();
            check('after 5 s the subscription is renewed', ok && took >= 5000 && ops === 'subscribe,1,unsubscribe,subscribe,1', `connected ${ok} after ${took} ms: ${ops}`);
            await w.disconnect();
            check('…and that is the only time', w.radio.count('unsubscribe') === 1, `unsubscribe ${w.radio.count('unsubscribe')}`);
        });
    },

    async 'a silent radio, cancelled'(check) {
        await world(new Radio({ ignore: 1 }), async w => {
            await w.pick();
            for (let i = 0; i < 300 && !w.radio.count('write', 1); i++) await sleep(10);
            const down = await w.disconnect();
            const before = w.radio.log.length;
            await sleep(5300);
            check('Cancel ends the wait, nothing is sent later', down && w.radio.log.length === before, `disconnected ${down}, ${w.radio.log.length - before} more operations`);
            check('the next connection works', await w.connect());
        });
    },

    // The Bluetooth of an nRF52 is a task of its own: it keeps the link when the
    // radio's firmware hangs.
    async 'a radio that falls silent while it is connected'(check) {
        await world(new Radio(), async w => {
            await w.page.clock.install();
            await w.open();
            await w.connect(); await w.settled();
            // (the radio answers in real time)
            const pass = async s => { for (; s > 0; s -= 10) { await w.page.clock.runFor(10000); await sleep(80); } };
            const fine = async () => /^Connected \(/.test(await w.status()) && !await w.alarm();
            await pass(300);
            check('nothing to be heard for 5 minutes: it stays connected', await fine(), await w.status());
            await w.page.clock.fastForward(600000);
            const after = await fine();
            await pass(100);
            check('…also if the page couldn\'t do anything for 10 minutes', after && await fine(), `${after}, ${await w.status()}`);
            const hellos = w.radio.count('write', 1);
            w.radio.deafTo = () => true;
            await pass(80);
            const patient = await fine();
            await pass(20);
            check('no answer to anything for 90 s: disconnected, with an alarm', patient && await w.status() === 'Disconnected' && await w.alarm(), `${patient}, ${await w.status()}`);
            check('…after it was greeted again in vain', w.radio.count('write', 1) - hellos >= 3, `${w.radio.count('write', 1) - hellos}×`);
            await w.page.click('#disconnectAlarmClose');
            await pass(100);
            check('…only once', !await w.alarm() && await w.status() === 'Disconnected', await w.status());
            w.radio.deafTo = null; w.radio.ignore = 1;
            await w.pick(); await pass(20);
            for (let i = 0; i < 50 && !await fine(); i++) { await w.page.clock.runFor(10); await sleep(100); }   // (a busy computer)
            check('…and the next connection may take its time', await fine(), await w.status());
            check('no errors', !w.errors.length && !w.dialogs.length, [...w.errors, ...w.dialogs].join(' | '));
        });
    },

    async 'leaving the page'(check) {
        await world(new Radio(), async w => {
            await w.connect();
            await w.page.reload({ waitUntil: 'load' });
            await w.ready();
            check('the page closes the connection itself when it is reloaded', await w.page.evaluate(() => sessionStorage.getItem('closedOnLeave')) === '1');
            check('no errors', !w.errors.length, w.errors.join(' | '));
        });
        await world(new Radio(), async w => {
            await w.page.reload({ waitUntil: 'load' });
            await w.ready();
            check('…and leaves it alone when nothing is connected', await w.page.evaluate(() => sessionStorage.getItem('closedOnLeave')) === null);
        });
    },

    async 'the device picker'(check) {
        const nearby = [
            { address: '01:01:01:01:01:01', name: 'Dog collar', uuids: [NUS] },
            { address: '02:02:02:02:02:02', name: 'MeshCore-0815', uuids: [] },
            { address: '03:03:03:03:03:03', name: 'Speaker', uuids: ['0000110b-0000-1000-8000-00805f9b34fb'] },
        ];
        await world(new Radio(), async w => {
            await w.pick(null);
            await sleep(700);
            const list = w.offered();
            check('offers a radio with a name of its own', list.includes('Dog collar'), list.join());
            check('…one known by its name only', list.includes('MeshCore-0815'), list.join());
            check('…and no other device', !list.includes('Speaker'), list.join());
        }, { nearby });
        await world(new Radio({ name: 'Dog collar' }), async w => {
            check('a radio with a name of its own connects', await w.connect(), await w.status());
        });
    },

    async 'position from the radio: GPS'(check) {
        await world(new Radio(), async w => {
            await w.connect(); await w.settled();
            check('current fix: said so', await w.waitNote('GPS 7 sats'), await w.note());
            const good = await w.packet();
            check('…and packets get the position', good?.lat === 50.1 && good.waited < 500, JSON.stringify(good));

            const now = async gps => { w.radio.gps = gps; await w.page.evaluate(() => { window.__mcApp.devicePos._gpsAt = 0; }); };
            const state = async (name, reply, note, stamped) => {
                await now(reply);
                const seen = await w.waitNote(note);
                const p = await w.packet();
                check(name, seen && p && (p.lat != null) === stamped, `note "${await w.note()}", packet ${JSON.stringify(p)}`);
            };
            await state('old fix: a warning, packets without a position', '> on, waiting, 4 sats 12m ago, periodic (3600s)', '⚠ GPS fix 12 min old', false);
            await state('no fix: a warning, packets without a position', '> on, active, no fix, continuous', '⚠ no GPS fix', false);
            await state('GPS off: said so, packets get the fixed position', '> off, continuous', 'GPS off, fixed position', true);
            await state('no fix again', '> on, active, no fix, continuous', '⚠ no GPS fix', false);
            await state('off by a switch on the radio: the same as off', '> on, off(hw), 6 sats 3h ago, continuous', 'GPS off, fixed position', true);
            await state('no GPS: said so, packets get the reported position', 'Error, gps provider not found', 'no GPS reported', true);
            await state('fix again: packets get it again', '> on, active, 1 sats 0s ago, continuous', 'GPS 1 sat', true);
            check('no errors', !w.errors.length && !w.dialogs.length, [...w.errors, ...w.dialogs].join(' | '));
        }, { source: 'device' });
    },

    async 'position from the radio: signal lost and found'(check) {
        await world(new Radio({ gps: '> on, active, 7 sats 4m ago, continuous' }), async w => {
            await w.connect(); await w.settled();
            await w.waitNote('⚠ GPS fix 4 min old');
            const from = await w.got();
            // The signal is back, and the app asks about it at that very moment.
            // The radio takes up to a second to put the new fix into the
            // position it reports.
            w.radio.gps = '> on, active, 8 sats 0s ago, continuous';
            setTimeout(() => { w.radio.lat = 50.9; }, 950);
            await w.page.evaluate(() => { const d = window.__mcApp.devicePos; d._gpsAt = 0; d.ask(); });
            for (let i = 0; i < 60; i++) { await w.hears(); await sleep(50); }
            const got = await w.page.evaluate(k => window.__got.slice(k).map(g => g.lat), from);
            const at = lat => got.filter(l => l === lat).length;
            check('no packet gets the position where the signal was lost', got.length === 60 && !at(50.1), `${at(null)} without a position, ${at(50.1)} with the old one, ${at(50.9)} with the new one`);
            check('…and soon they get the new one', at(50.9) > 10 && await w.note() === 'GPS 8 sats', `${at(50.9)}, ${await w.note()}`);
        }, { source: 'device' });
        // With the screen off, the app's timers stand still: only a packet makes it ask.
        await world(new Radio({ gps: '> on, active, 7 sats 4m ago, continuous' }), async w => {
            await w.connect(); await w.settled();
            await w.waitNote('⚠ GPS fix 4 min old');
            await sleep(1200);   // (it has read the position once more by then)
            await w.page.evaluate(() => { const a = window.__mcApp; clearInterval(a._deviceRefreshTimer); a.devicePos._gpsAt -= 60000; a.devicePos._readAt -= 60000; });
            Object.assign(w.radio, { gps: '> on, active, 8 sats 0s ago, continuous', lat: 50.9 });
            const p = await w.packet();
            check('screen off: the first packet after the signal is back gets the new position', p?.lat === 50.9, JSON.stringify(p));
        }, { source: 'device' });
    },

    // Its commands and the question about the GPS get the same kind of reply.
    async 'the companion console'(check) {
        await world(new Radio(), async w => {
            await w.connect(); await w.settled();
            await w.waitNote('GPS 7 sats');
            await sleep(700);
            // The reply about the GPS takes so long that the console is waiting for its own by then.
            const n = w.radio.commands().length;
            w.radio.gps = '> on, active, 9 sats 0s ago, continuous';
            w.radio.delay = d => d[0] === 66 ? (Buffer.from(d.subarray(1)).toString() === 'st|gps' ? 600 : 400) : 0;
            await w.page.evaluate(() => { window.__mcApp.devicePos._gpsAt = 0; });
            for (let i = 0; i < 300 && w.radio.commands().length === n; i++) await sleep(5);
            await w.page.fill('#cliInput', 'ver');
            await w.page.click('#cliSend');
            await sleep(1500);
            const log = await w.page.textContent('#cliLog');
            check('it gets its own reply, never the one about the GPS', log.includes('v1.19.0 (fake)') && !log.includes('sats'), log);
            check('…which arrives, too', await w.waitNote('GPS 9 sats'), await w.note());
        }, { source: 'device' });
    },

    async 'position from the radio: how it is asked'(check) {
        await world(new Radio(), async w => {
            await w.connect(); await w.settled();
            const from = w.radio.log.length, t = Date.now();
            await sleep(11000);
            const log = w.radio.log.slice(from).filter(e => e.op === 'write');
            const gps = log.filter(e => e.data[0] === 66).length, pos = log.filter(e => e.data[0] === 1).length;
            check('the position about once a second, the GPS every 5 s', pos >= 9 && pos <= 13 && gps >= 2 && gps <= 3, `${pos} positions, ${gps} GPS questions in ${Date.now() - t} ms`);
            check('…and the page goes on saying that it is connected', await w.status() === 'Connected (companion)', await w.status());
        }, { source: 'device' });
    },

    async 'position from the radio: older firmware'(check) {
        await world(new Radio({ fw: 'v1.18.0', gps: 'Unknown command' }), async w => {
            await w.connect(); await w.settled();
            check('v1.18.0: said so', await w.waitNote('older firmware, GPS age unknown'), await w.note());
            const p = await w.packet();
            check('…packets get the reported position', p?.lat === 50.1, JSON.stringify(p));
            const fw = await w.page.textContent('#fwNote');
            check('…and Radio tools name the version needed', /v1\.18\.0/.test(fw) && /v1\.19\.0 or newer/.test(fw), fw);
        }, { source: 'device' });
        await world(new Radio({ fw: 'v1.12.0', protocol: 10 }), async w => {
            await w.connect(); await w.settled();
            check('v1.12.0: said so, without asking', await w.waitNote('older firmware, GPS age unknown') && !w.radio.commands().length, `${await w.note()} / ${w.radio.commands().join()}`);
            const at = c => w.radio.log.find(e => e.data[0] === c)?.t, ms = at(4) - at(22);
            check('…and without waiting for an answer that can\'t come', ms < 1000, `${ms} ms until it asked for the contacts`);
        }, { source: 'device' });
    },

    async 'position from the radio: packets wait for a current reading'(check) {
        await world(new Radio(), async w => {
            await w.connect(); await w.settled();
            // As with the screen off: the app's timers stand still, frames keep coming.
            await w.page.evaluate(() => clearInterval(window.__mcApp._deviceRefreshTimer));
            await sleep(3300);
            w.radio.lat = 50.2;
            const asked = w.radio.log.length;
            const p = await w.packet();
            check('it gets the position read after it arrived', p?.lat === 50.2, JSON.stringify(p));
            check('…with its own time of arrival', p?.off < 150, JSON.stringify(p));
            check('…after one question', w.radio.log.length - asked <= 2, `${w.radio.log.length - asked}`);
            await sleep(3300);
            w.radio.ignore = 9;
            const late = await w.packet();
            check('without an answer it goes on after 2 s', late?.lat === 50.2 && late.waited >= 1900 && late.waited < 3000 && late.off < 150, JSON.stringify(late));
            // Ten minutes later the radio tells about its GPS, but not where it is.
            await w.page.evaluate(() => { const d = window.__mcApp.devicePos; d._readAt -= 600000; d._gpsAt -= 600000; d._gpsAskedAt = null; });
            Object.assign(w.radio, { ignore: 0, deafTo: d => d[0] === 1 });
            const n = w.radio.commands().length;
            const lost = await w.packet();
            check('a new GPS state doesn\'t make an old position current', lost?.lat === null && w.radio.commands().length === n + 1,
                `${JSON.stringify(lost)}, ${w.radio.commands().length - n} GPS questions`);
        }, { source: 'device' });
    },

    async 'position from the radio: a waiting packet is not lost'(check) {
        await world(new Radio(), async w => {
            await w.connect(); await w.settled();
            await w.page.evaluate(() => clearInterval(window.__mcApp._deviceRefreshTimer));
            w.radio.ignore = Infinity;
            const wait = async () => {
                await w.page.evaluate(() => { window.__mcApp.devicePos._readAt -= 5000; });
                const n = await w.got();
                await w.hears();
                return n === await w.got();
            };
            let n = 0;
            for (const [when, act] of [
                ['Stop is pressed', () => w.page.click('#pauseBtn')],
                ['the page is hidden', () => w.page.evaluate(() => window.__mcApp._persistOnHide())],
                ['the source is switched', () => w.page.selectOption('#locSourceSelect', 'phone')],
                ['the link drops', () => w.drop().then(() => w.disconnected())],
            ]) {
                const waited = await wait();
                await act();
                const got = await w.page.evaluate(k => window.__got.slice(k).map(g => g.lat), n++);
                check(`${when}: it is stored with the last position`, waited && got.length === 1 && got[0] === 50.1, `waited ${waited}, stored ${JSON.stringify(got)}`);
                if (when.startsWith('Stop')) await w.page.click('#pauseBtn');
                if (when.includes('source')) await w.page.selectOption('#locSourceSelect', 'device');
            }
        }, { source: 'device' });
    },

    async 'position from the radio: the question about the firmware gets lost'(check) {
        let lost = 0;
        await world(new Radio({ deafTo: d => d[0] === 22 && !lost++, gps: '> on, active, 7 sats 12m ago, continuous' }), async w => {
            await w.connect();
            check('it is repeated, and the GPS gets checked', await w.waitNote('⚠ GPS fix 12 min old', 9000), `${await w.note()} / asked ${w.radio.count('write', 22)}×`);
            check('…once', w.radio.count('write', 22) === 2, `asked ${w.radio.count('write', 22)}×`);
        }, { source: 'device' });
    },

    async 'position from the phone'(check) {
        await world(new Radio(), async w => {
            await w.connect(); await w.settled();
            await sleep(3300);
            const p = await w.packet();
            check('the radio is not asked about its GPS', !w.radio.commands().includes('st|gps'), w.radio.commands().join());
            check('…and packets do not wait', p?.waited < 500, JSON.stringify(p));
        });
    },
};

// ---- run -----------------------------------------------------------------------
const SHELL = findHeadlessShell();
if (!SHELL) { console.error('No Chromium headless shell found (PLAYWRIGHT_BROWSERS_PATH or /opt/pw-browsers).'); process.exit(2); }
const srv = await serve(ROOT);
const base = `http://localhost:${srv.address().port}/index.html`;
const only = process.argv[2];   // part of a scenario's name
const todo = Object.entries(scenarios).filter(([name]) => !only || name.includes(only));
const results = new Map();
console.log('\nMeshCore Signal Tester — Bluetooth checks\n');
const queue = [...todo];
await Promise.all(Array.from({ length: 4 }, async () => {
    for (let next; (next = queue.shift());) {
        const [name, run] = next, out = [];
        results.set(name, out);
        try { await run((what, ok, detail = '') => out.push([!!ok, what, detail])); }
        catch (e) { out.push([false, 'the scenario runs to its end', String(e.message).split('\n')[0]]); }
    }
}));
let failures = 0;
for (const [name] of todo) {
    console.log(name);
    for (const [ok, what, detail] of results.get(name)) {
        console.log(`  ${ok ? '✓' : '✗'} ${what}${!ok && detail ? '  — ' + detail : ''}`);
        if (!ok) failures++;
    }
}
srv.close();
console.log(`\n${failures ? 'FAIL' : 'PASS'} — ${failures} failing check(s)\n`);
process.exit(failures ? 1 : 0);
