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
        async regionStats() {
            const lat = obs.map(o => o.lat), lon = obs.map(o => o.lon);
            return { count: obs.length, minLat: Math.min(...lat), maxLat: Math.max(...lat), minLon: Math.min(...lon), maxLon: Math.max(...lon) };
        },
        async gridObs(from, to, cell) {
            model.reads++;
            const cells = new Map();
            for (const o of obs) { const { gx, gy } = cell(o.lat, o.lon); cells.set([o.rawId, gx, gy].join(), { ...o, count: 1 }); }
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
