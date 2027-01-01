// Unit tests for MapCache (map-cache.js): when does it read the capture again
// that it has read already? With Display = "All" that takes the longer the more
// has been captured. The disk is a plain array here. `node --test`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MapCache } from '../map-cache.js';

function capture() {
    const obs = [], model = {
        obs, ready: true, dataVer: 0, reads: 0,
        flush: async () => {},
        eachSent: async () => {},
        busy: async () => {},          // what the disk is waiting for
        during(from, to) { return obs.filter(o => o.time >= from && o.time <= to); },
        async eachObs(from, to, cb) { model.during(from, to).forEach(cb); },
        async regionStats(from, to) {
            const found = model.during(from, to), lat = found.map(o => o.lat), lon = found.map(o => o.lon);
            return { count: found.length, minLat: Math.min(...lat), maxLat: Math.max(...lat), minLon: Math.min(...lon), maxLon: Math.max(...lon) };
        },
        async gridObs(from, to, cell) {
            model.reads++;
            const cells = new Map(), key = o => { const { gx, gy } = cell(o.lat, o.lon); return [o.rawId, gx, gy].join(); };
            for (const o of model.during(from, to)) cells.set(key(o), { ...o, count: (cells.get(key(o))?.count ?? 0) + 1 });
            await model.busy();
            return [...cells.values()];
        },
    };
    return model;
}

// `n` packets while walking the streets of a town (1 x 1 km), from 30 repeaters.
async function walk(model, map, n) {
    for (const end = model.obs.length + n; model.obs.length < end;) {
        const i = model.obs.length, along = i * 7, street = Math.floor(along / 1000) * 50, m = 1 / 111320;
        const o = { rawId: 'R' + i * 7 % 30, lat: (street % 1000) * m, lon: (along % 1000) * m, time: i, snr: 5, rssi: -90 };
        model.obs.push(o);
        map.upsert(o);
        await new Promise(r => setImmediate(r));
    }
}

test('many repeaters: the whole capture isn\'t read again with every packet', async () => {
    const model = capture();
    let shown = 0;
    const map = new MapCache(model, { targetDots: 100, resolveCol: id => id, displayCutoff: () => 0, lastView: () => null,
        pushPoints: p => { shown = p.length; }, pushSentPoints() {} });
    await map.refresh();
    await walk(model, map, 2500);
    map.push();
    assert.ok(shown > 300, `more dots than it aims at (${shown})`);
    assert.ok(model.reads >= 1 && model.reads <= 6, `read ${model.reads}×`);
    map.clear();
});

test('another Display window: the outgoing points are read again, although nothing was saved since', async () => {
    const model = capture(), sent = [{ time: 5, rawId: 'R1' }, { time: 50, rawId: 'R2' }];
    model.eachSent = async (from, to, cb) => sent.filter(r => r.time >= from).forEach(r => cb({ lat: 0, lon: 0, snr: 3, ...r }));
    let cutoff = 40, shown = null;
    const map = new MapCache(model, { targetDots: 100, resolveCol: id => id, displayCutoff: () => cutoff, lastView: () => null,
        pushPoints() {}, pushSentPoints: p => { shown = p.map(x => x.rawId).join(); } });
    await map.refresh();
    assert.equal(shown, 'R2');
    cutoff = 0;
    map.dropLayers();
    await map.refresh();
    assert.equal(shown, 'R1,R2');
    map.clear();
});

test('while the capture can\'t be read, the map keeps what it has', async () => {
    const model = capture();
    let shown = 0;
    const map = new MapCache(model, { targetDots: 100, resolveCol: id => id, displayCutoff: () => 0, lastView: () => null,
        pushPoints: p => { shown = p.length; }, pushSentPoints() {} });
    await map.refresh();
    await walk(model, map, 200);
    model.ready = false;                             // closed by the browser
    await walk(model, map, 400);
    map.push();
    assert.equal(shown, 600);
    map.clear();
});

test('what the map couldn\'t read is read again later', async () => {
    const model = capture(), read = model.gridObs, warn = console.warn;
    let shown = 0;
    const map = new MapCache(model, { targetDots: 100, resolveCol: id => id, displayCutoff: () => 0, lastView: () => null,
        pushPoints: p => { shown = p.length; }, pushSentPoints() {} });
    for (let i = 0; i < 50; i++) model.obs.push({ rawId: 'A1', lat: i / 100, lon: 0, time: i, snr: 5, rssi: -90 });
    console.warn = () => {};
    model.gridObs = async () => { throw new Error('closed'); };
    try { await map.refresh(); } finally { console.warn = warn; }
    assert.equal(shown, 0);
    model.gridObs = read;
    await map.retry();
    assert.equal(shown, 50);
    await map.retry();
    assert.equal(model.reads, 1, 'not again when it has worked');
    map.clear();
});

test('another view while the dots of one are read: that reading ends', async () => {
    const model = capture(), now = Date.now(), grid = model.gridObs, asked = [];
    for (let i = 0; i < 4000; i++) model.obs.push({ rawId: 'R1', lat: i % 200 * 1e-4, lon: Math.floor(i / 200) * 1e-3, time: now - i, snr: 5, rssi: -90 });
    model.gridObs = (from, to, cell, box, givenUp) => { asked.push(givenUp); return grid(from, to, cell); };
    const map = new MapCache(model, { targetDots: 100, resolveCol: id => id, displayCutoff: () => 0, lastView: () => null, pushPoints() {}, pushSentPoints() {} });
    await map.refresh();
    const view = m => [{ minLat: 0.01, maxLat: 0.01 + m * 1e-5, minLon: 0.01, maxLon: 0.01 + m * 1e-5 }, m / 1000];
    const first = map.refresh(...view(600)), second = map.refresh(...view(200));
    await Promise.all([first, second]);
    assert.deepEqual(asked.map(f => f?.()), [undefined, true, false]);   // (the base layer, the two views)
    map.clear();
});

// A map whose disk answers when it is told to. `shown` are the packets on it.
function slow(model, cutoff = () => 0) {
    const waiting = [], wait = ms => new Promise(r => setTimeout(r, ms));
    model.busy = () => new Promise(r => { waiting.push(r); });
    let shown = [];
    const map = new MapCache(model, { targetDots: 1000, resolveCol: id => id, displayCutoff: cutoff, lastView: () => null,
        pushPoints: p => { shown = p; }, pushSentPoints() {} });
    return { map, answer: async () => { await wait(5); waiting.splice(0).forEach(r => r()); await wait(5); },
        get count() { map.push(); return shown.reduce((n, p) => n + p.count, 0); } };
}
const at = (time, n = 0) => ({ rawId: 'R1', lat: n * 1e-3, lon: 0, time, snr: 5, rssi: -90 });

test('Display changed twice in a row: the map shows the last window, not what was still being read', async () => {
    const model = capture(), now = Date.now();
    for (let h = 1; h <= 24; h++) model.obs.push(at(now - h * 3600e3, h));
    let hours = 12;
    const s = slow(model, () => hours && now - (hours + 0.5) * 3600e3);
    s.map.dropLayers();
    const first = s.map.refresh();
    await new Promise(r => setTimeout(r, 5));         // 12 h are being read,
    hours = 0;                                        // and "All" is chosen
    s.map.dropLayers();
    await s.answer();                                 // (the app saves what it has first)
    const second = s.map.refresh();
    await s.answer();
    await Promise.all([first, second]);
    assert.equal(s.count, 24);
    s.map.clear();
});

test('packets that come in while the map reads the disk count once, also those from the future', async () => {
    const model = capture(), s = slow(model), hears = o => { model.obs.push(o); s.map.upsert(o); };
    for (let i = 0; i < 5; i++) hears(at(Date.now() - 1000 * i, i));
    const reading = s.map.refresh(), again = s.map.refresh();   // (two that wait for the same)
    await new Promise(r => setTimeout(r, 5));
    hears(at(Date.now(), 1));
    hears(at(Date.now() + 3600e3, 2));                // the clock of the phone was ahead
    await s.answer();
    hears(at(Date.now(), 3));
    await s.answer();
    await Promise.all([reading, again]);
    assert.equal(s.count, 8);
    assert.equal(model.reads, 1);
    s.map.dropLayers();                               // all from the disk this time
    const rebuilt = s.map.refresh();
    await s.answer(); await rebuilt;
    assert.equal(s.count, 8);
    s.map.clear();
});

test('Clear data while the map reads the disk: nothing comes back', async () => {
    const model = capture(), s = slow(model);
    for (let i = 0; i < 5; i++) model.obs.push(at(Date.now() - 1000 * i, i));
    const reading = s.map.refresh();
    await new Promise(r => setTimeout(r, 5));
    model.obs.length = 0;
    s.map.clear();
    await s.answer(); await reading;
    assert.equal(s.count, 0);
    const rebuilt = s.map.refresh();
    await s.answer(); await rebuilt;
    model.obs.push(at(Date.now()));
    s.map.upsert(at(Date.now()));
    assert.equal(s.count, 1);
    s.map.clear();
});
