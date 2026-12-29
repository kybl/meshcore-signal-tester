// A fake companion radio over Bluetooth: the real page, the real Web Bluetooth
// of Chromium, and an emulated device behind it (the DevTools domain
// BluetoothEmulation). Checks what the app sends to the radio while connecting
// and disconnecting, what its device picker offers, and what it makes of the
// position and the GPS state a radio reports. Run: node ble-check.mjs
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
        this.ignore = 0;            // how many frames from the app to leave without a reply…
        this.deafTo = null;         // …or which: (frame) => boolean
        this.delays = [];           // how long the next replies take (ms); then 15 each
        this.failSubscribe = 0;     // how many subscriptions to refuse (as an nRF52 not paired yet does)
        this.pin = 0;               // an ESP32 not paired yet: how long the user takes to enter the PIN (ms)
        this.ackOnly = false;       // a Pico W: takes only writes with response
        this.linkUp = null;         // a promise the connection waits for
        Object.assign(this, opts);
        this.log = [];              // { t, op: 'subscribe' | 'unsubscribe' | 'write', data }
        this.subscribed = false;    // survives the connection, as on a paired radio
        this.stored = 0;            // changes of `subscribed`: each is a write to an nRF52's settings
    }
    count(op, first) { return this.log.filter(e => e.op === op && (first == null || e.data[0] === first)).length; }
    commands() { return this.log.filter(e => e.op === 'write' && e.data[0] === 66).map(e => Buffer.from(e.data.subarray(1)).toString()); }
    subscribe(on) { if (this.subscribed !== on) this.stored++; this.subscribed = on; }

    replies(data) {
        if (this.ignore > 0) { this.ignore--; return []; }
        if (this.deafTo?.(data)) return [];
        switch (data[0]) {
            case 1: return [[5, 1, 22, 22, ...Array(32).fill(7), ...le32(this.lat * 1e6), ...le32(this.lon * 1e6), 0, 0, 0, 0,
                             ...le32(869618), ...le32(62500), 8, 8, ...text(this.name)]];
            case 4: return [[2, ...le32(0)], [4, ...le32(1)]];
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
}

// One browser with the app in it, and a radio in range.
async function world(radio, fn, { source = null, nearby = [] } = {}) {
    const browser = await chromium.launch({
        executablePath: SHELL,
        args: ['--no-sandbox', '--enable-features=WebBluetooth', '--enable-blink-features=WebBluetooth'],
    });
    try {
        const ctx = await browser.newContext();
        const page = await ctx.newPage();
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
                const rx = await add(RX, { write: true, writeWithoutResponse: true }), tx = await add(TX, { notify: true });
                await ble('addDescriptor', { characteristicId: tx, descriptorUuid: '00002902-0000-1000-8000-00805f9b34fb' });
                chars = { [rx]: RX, [tx]: TX };
            }
            await ble('simulateGATTOperationResponse', { address: e.address, type: e.type, code: 0 }).catch(() => {});
        });
        bt.on('BluetoothEmulation.characteristicOperationReceived', async e => {
            const op = e.type.split('-')[0], data = Buffer.from(e.data ?? '', 'base64');
            radio.log.push({ t: Date.now(), op, data });
            const refused = op === 'subscribe' && radio.failSubscribe > 0;
            if (refused) radio.failSubscribe--;
            else if (op !== 'write') {
                radio.subscribe(op === 'subscribe');
                await page.evaluate(on => { window.__receiver = on ? window.__subscribing[0] : null; }, op === 'subscribe').catch(() => {});
            }
            else await sleep(10);
            // An unpaired ESP32 silently drops a write without response. One
            // with response it refuses, so the system asks for the PIN and then
            // writes again; the page sees none of that but the time it takes.
            const ack = e.writeType !== 'write-without-response';
            const dropped = op === 'write' && !ack && (radio.pin > 0 || radio.ackOnly);
            if (op === 'write' && ack && radio.pin > 0) { await sleep(radio.pin); radio.pin = 0; }
            await ble('simulateCharacteristicOperationResponse', { characteristicId: e.characteristicId, type: e.type, code: refused ? 5 : 0 }).catch(() => {});
            if (op !== 'write' || dropped) return;
            for (const frame of radio.replies(data)) {
                await sleep(radio.delays.shift() ?? 15);
                if (radio.subscribed) await send(frame);
            }
        });

        const dialogs = [], errors = [];
        page.on('dialog', d => { dialogs.push(d.message()); d.accept().catch(() => {}); });
        page.on('pageerror', e => errors.push(e.message));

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

        await ctx.addInitScript(() => {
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
            // under way. (Elsewhere it doesn't, but an nRF52 radio takes two
            // frames arriving together for one.)
            let writing = false;
            window.__refused = [];
            window.__refuse = null;      // (frame) => boolean, to refuse one on purpose
            for (const name of ['writeValueWithoutResponse', 'writeValueWithResponse']) {
                const write = proto[name];
                proto[name] = async function (data) {
                    if (writing || window.__refuse?.(data)) {
                        window.__refused.push(data[0]);
                        throw new DOMException('GATT operation already in progress.', 'NetworkError');
                    }
                    writing = true;
                    try { return await write.call(this, data); }
                    finally { writing = false; }
                };
            }
        });

        // Records whether the page closes the connection itself as it goes away.
        await ctx.addInitScript(() => {
            const proto = window.BluetoothRemoteGATTServer?.prototype, was = proto?.disconnect;
            if (!was) return;
            let leaving = false;
            addEventListener('pagehide', () => { leaving = true; }, { capture: true });
            proto.disconnect = function () { if (leaving) sessionStorage.setItem('closedOnLeave', '1'); return was.call(this); };
        });
        if (source) await ctx.addInitScript(s => localStorage.setItem('locSource', s), source);

        const w = {
            page, radio, send, dialogs, errors, ble,
            offered: () => nearby.filter(d => offered.includes(d.address)).map(d => d.name),
            async open() {
                await page.goto(base, { waitUntil: 'load' });
                await w.ready();
            },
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
            pick(address = radio.address) { offered = []; wanted = address; return page.click('#connectBtn', { timeout: 3000 }); },
            status: () => page.textContent('#statusText'),
            connected: (timeout = 4000) => page.waitForFunction(() => /^Connected \(/.test(document.getElementById('statusText').textContent), null, { timeout }).then(() => true, () => false),
            unanswered: (timeout = 8000) => page.waitForFunction(() => document.getElementById('statusText').textContent === 'Connected, no answer yet', null, { timeout }).then(() => true, () => false),
            disconnected: (timeout = 4000) => page.waitForFunction(() => /^Disconnected/.test(document.getElementById('statusText').textContent), null, { timeout }).then(() => true, () => false),
            async connect() { await w.pick(); return w.connected(); },
            // "Disconnect", or "Cancel" while connecting
            async disconnect() {
                await page.click(await page.isVisible('#disconnectBtn') ? '#disconnectBtn' : '#connectBtn', { timeout: 3000 });
                return w.disconnected();
            },
            // The link drops, and the browser forgets the device's services with
            // it. (The emulation then also stops offering the device.)
            async drop() {
                serviceId = null;
                await page.evaluate(() => { window.__receiver = null; });
                await ble('simulateGATTDisconnection', { address: radio.address });
                await inRange(radio.address, radio.name, [NUS]);
            },
            // The firmware is known, i.e. everything asked after connecting has been answered.
            settled: () => page.waitForFunction(() => window.__mcApp._fwVer != null, null, { timeout: 4000 }).then(() => sleep(900)),
            // The contact list has been read to its end.
            contacts: (timeout = 4000) => page.waitForFunction(() => window.__mcApp._contactsSynced && !window.__mcApp._contactsFetchActive
                && document.getElementById('contactsLoadingMsg')?.style.display === 'none', null, { timeout }).then(() => true, () => false),
            refused: () => page.evaluate(() => window.__refused.join()),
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
            async packet(timeout = 3500) {
                const n = await page.evaluate(() => window.__got.length);
                const seq = (w.seq = (w.seq ?? 0) + 1);
                const sent = Date.now();
                await send([0x88, 20, 170, 0x15, 1, 0xab, 0x11, 0x22, 0x33, seq, ...Array(15).fill(seq)]);
                await page.waitForFunction(k => window.__got.length > k, n, { timeout }).catch(() => {});
                const got = await page.evaluate(k => window.__got[k] ?? null, n);
                return got && { ...got, waited: got.now - sent, off: got.at == null ? null : Math.abs(got.at - sent) };
            },
        };
        await inRange(radio.address, radio.name, [NUS]);
        for (const d of nearby) await inRange(d.address, d.name, d.uuids);
        await w.open();
        return await fn(w);
    } finally {
        await Promise.race([browser.close().catch(() => {}), sleep(3000)]);   // (a crashed browser never closes)
    }
}

// ---- the scenarios -----------------------------------------------------------
const scenarios = {
    // Linux: a paired device's objects live on, and so does the subscription.
    async 'connecting again and again, the browser keeps the device (Linux)'(check) {
        await world(new Radio(), async w => {
            const ok = [];
            for (let i = 0; i < 3; i++) ok.push(await w.connect(), await w.disconnect());
            check('three connections work', ok.every(Boolean), ok.join());
            check('…with a single subscription and no unsubscribing', w.radio.count('subscribe') === 1 && w.radio.count('unsubscribe') === 0,
                `subscribe ${w.radio.count('subscribe')}, unsubscribe ${w.radio.count('unsubscribe')}`);
            check('…so the radio has nothing to store after the first one', w.radio.stored === 1, `stored ${w.radio.stored}×`);
            check('no errors', !w.errors.length && !w.dialogs.length, [...w.errors, ...w.dialogs].join(' | '));
        });
    },

    // Windows, macOS, Android: the objects go with the connection.
    async 'connecting again and again, the browser starts anew (Windows, macOS, Android)'(check) {
        await world(new Radio(), async w => {
            const ok = [];
            for (let i = 0; i < 3; i++) { ok.push(await w.connect(), await w.disconnect()); await w.drop(); }
            check('three connections work', ok.every(Boolean), ok.join());
            check('…each subscribes, none unsubscribes', w.radio.count('subscribe') === 3 && w.radio.count('unsubscribe') === 0,
                `subscribe ${w.radio.count('subscribe')}, unsubscribe ${w.radio.count('unsubscribe')}`);
            check('…so the radio has nothing to store after the first one', w.radio.stored === 1, `stored ${w.radio.stored}×`);
            check('no errors', !w.errors.length && !w.dialogs.length, [...w.errors, ...w.dialogs].join(' | '));
        });
    },

    async 'the link drops by itself'(check) {
        await world(new Radio(), async w => {
            const first = await w.connect();
            await w.drop();
            const down = await w.disconnected();
            await w.page.click('#disconnectAlarmClose', { timeout: 3000 });
            const again = await w.connect();
            check('the drop is noticed and the next connection works', first && down && again, [first, down, again].join());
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
        for (const ms of [290, 900]) await world(new Radio({ delays: [ms] }), async w => {
            const ok = await w.connect() && await w.contacts();
            check(`first reply after ${ms} ms: connects and reads the contacts`, ok, await w.page.textContent('#contactsLoadingMsg'));
            await w.settled();
            check('…asking for them once', w.radio.count('write', 4) === 1 && !w.radio.count('unsubscribe'), `asked ${w.radio.count('write', 4)}×`);
            check('…no two commands get in each other\'s way', await w.refused() === '', `refused ${await w.refused()}`);
        }, { source: 'device' });
        await world(new Radio(), async w => {
            await w.page.evaluate(() => { let n = 0; window.__refuse = d => d[0] === 4 && !n++; });
            await w.connect();
            check('a contact request the browser refuses is repeated', await w.contacts(6000) && w.radio.count('write', 4) === 1, `asked ${w.radio.count('write', 4)}×, refused ${await w.refused()}`);
        }, { source: 'device' });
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
            const n = await w.page.evaluate(() => window.__got.length);
            await w.packet();
            check('…a packet counts once', await w.page.evaluate(() => window.__got.length) === n + 1);
            check('no errors', !w.errors.length && !w.dialogs.length, [...w.errors, ...w.dialogs].join(' | '));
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
            check('losing it raises no alarm', await w.disconnected() && !await w.page.isVisible('#disconnectAlarm'));
            check('no errors', !w.errors.length && !w.dialogs.length, [...w.errors, ...w.dialogs].join(' | '));
        });
    },

    async 'the first connection to an ESP32 has to pair'(check) {
        await world(new Radio({ pin: 7000 }), async w => {
            await w.pick();
            const hint = await w.unanswered() && /PIN/.test(await w.page.textContent('#emptyState'));
            const ok = await w.connected(9000) && await w.contacts();
            check('the PIN is asked for, and then all goes on as usual', hint && ok, `hint ${hint}, ${await w.status()}`);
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
        await world(new Radio({ ackOnly: true }), async w => {
            await w.pick();
            check('it connects and reads the contacts', await w.connected(9000) && await w.contacts(), await w.status());
            await w.settled();
            check('…once each', w.radio.count('write', 4) === 1 && w.radio.count('write', 22) === 1);
            check('…and packets get its position', (await w.packet())?.lat === 50.1);
            check('no errors', !w.errors.length && !w.dialogs.length, [...w.errors, ...w.dialogs].join(' | '));
        }, { source: 'device' });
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
            await w.page.waitForFunction(() => window.__mcApp._bleFrameSeen, null, { timeout: 3000 });
            const down = await w.disconnect();
            const before = w.radio.log.length;
            await sleep(5300);
            check('Cancel ends the wait, nothing is sent later', down && w.radio.log.length === before, `disconnected ${down}, ${w.radio.log.length - before} more operations`);
            check('the next connection works', await w.connect());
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

            // the console shares the reply frame with the question about the GPS
            await w.page.fill('#cliInput', 'ver');
            await w.page.click('#cliSend');
            await now('> on, active, 9 sats 0s ago, continuous');
            await w.waitNote('GPS 9 sats');
            const log = await w.page.textContent('#cliLog');
            check('the console gets its own reply, never the one about the GPS', log.includes('v1.19.0 (fake)') && !log.includes('sats'), log);
            check('no errors', !w.errors.length && !w.dialogs.length, [...w.errors, ...w.dialogs].join(' | '));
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
            const gaps = log.slice(1).map((e, i) => e.t - log[i].t);
            check('two questions never go out together', Math.min(...gaps) >= 15, `smallest gap ${Math.min(...gaps)} ms`);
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
