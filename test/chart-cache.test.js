// Unit tests for ChartCache (chart-cache.js) — the 2D charts' time-bucket
// cache. Focus: no observation may be lost or double-counted when live points
// arrive while the base is being rebuilt from disk. `node --test`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ChartCache } from '../chart-cache.js';
import { ColumnModel } from '../column-model.js';
import * as ColumnKey from '../column-key.js';

// A model stub with a write buffer + "disk", mirroring CaptureModel semantics:
// observations are buffered, flush() moves them to disk, bucketObs scans disk.
function stubModel({ scanDelayMs = 0 } = {}) {
    const buf = [], disk = [];
    return {
        ready: true,
        buffer(o) { buf.push(o); },
        async flush() { disk.push(...buf.splice(0)); },
        // A timer flush happening DURING a slow scan (the periodic write-through).
        flushMidScan: false,
        async bucketObs(from, to, n) {
            await new Promise(r => setTimeout(r, scanDelayMs));
            if (this.flushMidScan) disk.push(...buf.splice(0));
            const width = 1000, lo = Math.floor((Date.now() - 60_000) / width) * width;
            const cells = new Map();
            for (const o of disk) {
                if (o.time < from || o.time > to) continue;
                const bIdx = Math.floor((o.time - lo) / width);
                const k = o.rawId + '|' + bIdx;
                const b = cells.get(k) ?? { rawId: o.rawId, bIdx, time: lo + bIdx * width, count: 0,
                    snrMin: null, snrMax: null, snrSum: 0, snrN: 0, rssiMin: null, rssiMax: null,
                    rssiSum: 0, rssiN: 0, lastSnrT: -Infinity, lastSnr: null, lastRssiT: -Infinity, lastRssi: null };
                b.count++;
                cells.set(k, b);
            }
            return { buckets: [...cells.values()], width, lo };
        },
        async eachObs(from, to, cb) { for (const o of disk) if (o.time >= from && o.time <= to) cb(o); },
        async eachSent() {},
    };
}

function makeCache(model, deps = {}) {
    return new ChartCache(model, {
        bucketCount: 1500,
        resolveCol: id => id, idPrecision: () => 1,
        displayCutoff: () => 0, displayLifetime: () => Infinity,
        frozenAt: () => null, zoomWindow: () => null,
        seedColumn: () => {}, onDerived: () => {}, afterBaseBuild: () => {}, ...deps,
    });
}

const total = cache => [...cache.aggregateRepeaterStats().values()].reduce((s, a) => s + a.count, 0);

// Ingest exactly like the app: the observation goes to the model buffer AND to
// the chart cache in the same synchronous step, with the same timestamp.
function ingest(model, cache, time) {
    model.buffer({ time, rawId: '5E' });
    cache.upsert(time, 1, -90, '5E');
}

for (const flushMidScan of [false, true]) {
    test(`points arriving during a rebuild are neither lost nor double-counted (timer flush mid-scan: ${flushMidScan})`, async () => {
        const model = stubModel({ scanDelayMs: 50 });
        model.flushMidScan = flushMidScan;
        const cache = makeCache(model);
        for (let i = 0; i < 5; i++) ingest(model, cache, Date.now() - 10_000 + i);   // before: base missing
        const build = cache.rebuildBase();
        // Live points keep arriving while the scan is "slow".
        for (let i = 0; i < 6; i++) { await new Promise(r => setTimeout(r, 5)); ingest(model, cache, Date.now()); }
        await build;
        assert.equal(total(cache), 11);
        // After the build, live points fold straight in.
        ingest(model, cache, Date.now() + 1);
        assert.equal(total(cache), 12);
    });
}

for (const flushMidScan of [false, true]) {
    test(`packets from the future are in a base built later, once each (timer flush mid-scan: ${flushMidScan})`, async () => {
        const model = stubModel({ scanDelayMs: 20 }), cache = makeCache(model);
        model.flushMidScan = flushMidScan;
        await cache.rebuildBase();
        ingest(model, cache, Date.now() - 2000);
        ingest(model, cache, Date.now() + 3600e3);
        const built = cache.rebuildBase();
        await new Promise(r => setTimeout(r, 5));
        ingest(model, cache, Date.now() + 7200e3);
        ingest(model, cache, Date.now());
        await built;
        assert.equal(total(cache), 4);
    });
}

test('two overlapping rebuilds still end with every point exactly once', async () => {
    const model = stubModel({ scanDelayMs: 30 });
    const cache = makeCache(model);
    ingest(model, cache, Date.now() - 5000);
    const a = cache.rebuildBase();
    await new Promise(r => setTimeout(r, 10));
    ingest(model, cache, Date.now());
    const b = cache.rebuildBase();
    await new Promise(r => setTimeout(r, 10));
    ingest(model, cache, Date.now());
    await Promise.all([a, b]);
    assert.equal(total(cache), 3);
});

test('zooming in: a packet that is still waiting to be saved is in the finer layer, too', async () => {
    const model = stubModel(), now = Date.now();
    const cache = makeCache(model, { zoomWindow: () => ({ tMin: now - 20_000, tMax: now + 20_000 }) });
    await cache.rebuildBase();
    ingest(model, cache, now - 5000);
    await cache.rebuildZoomLayer();
    assert.equal(cache.renderPoints().length, 1);
});

for (const flushMidScan of [false, true]) {
    test(`zoomed in up to now: packets that come in while the finer layer is read count once (timer flush mid-scan: ${flushMidScan})`, async () => {
        const model = stubModel({ scanDelayMs: 20 }), at = Date.now();
        model.flushMidScan = flushMidScan;
        let zoom = { tMin: at - 20_000, tMax: at };
        const cache = makeCache(model, { zoomWindow: () => zoom });
        // (A bucket with several packets has three points, each with its count.)
        const shown = () => { cache.derive(); return [...new Map(cache.renderPoints().map(p => [p.time, p.count])).values()].reduce((n, c) => n + c, 0); };
        await cache.rebuildBase();
        ingest(model, cache, Date.now() - 5000);
        assert.equal(cache.zoomLeft, true);
        const read = cache.rebuildZoomLayer();
        assert.equal(cache.zoomLeft, false, 'not again while it is being read');
        await new Promise(r => setTimeout(r, 5));
        ingest(model, cache, Date.now());
        await read;
        ingest(model, cache, Date.now());
        assert.equal(shown(), 3);
        zoom = { tMin: at - 5000, tMax: at + 15_000 };        // it follows the time
        assert.equal(cache.zoomLeft, false, 'the layer reaches further than the window');
        zoom = { tMin: at + 5000, tMax: at + 25_000 };
        assert.equal(cache.zoomLeft, true);
        cache.clear();
    });
}

test('zoomed in: a packet that comes in while the base is still being read is in the finer layer, too', async () => {
    const model = stubModel(), now = Date.now(), zoom = { tMin: now - 20_000, tMax: now + 20_000 };
    const cache = makeCache(model, { zoomWindow: () => zoom });
    ingest(model, cache, now - 5000);
    await new Promise(r => setTimeout(r, 20));   // (the base that this packet has asked for)
    cache.dropLayers();                          // another Display window
    const read = model.bucketObs.bind(model);
    let go;
    model.bucketObs = async (...a) => { await new Promise(r => { go = r; }); return read(...a); };
    const base = cache.rebuildBase();
    await new Promise(r => setTimeout(r, 5));
    model.bucketObs = read;
    await cache.rebuildZoomLayer();              // is there before the base
    ingest(model, cache, now + 1000);
    go(); await base;
    cache.derive();
    assert.equal(cache.renderPoints().reduce((s, p) => s + p.count, 0), 2);
    assert.equal(total(cache), 2);
});

test('Clear data while the charts read the disk: nothing comes back', async () => {
    const model = stubModel({ scanDelayMs: 20 });
    ingest(model, { upsert() {} }, Date.now() - 5000);
    const cache = makeCache(model), read = cache.rebuildBase();
    await new Promise(r => setTimeout(r, 5));
    cache.clear();
    await read;
    assert.equal(cache.hasBase, false);
    assert.equal(cache.renderPoints().length, 0);
});

test('a short id that fits two longer ones is ambiguous, also if only the disk knows them', async () => {
    const model = stubModel(), columns = new ColumnModel({ displayId: id => id, onRename() {}, onSplit() {} });
    const cache = makeCache(model, { idPrecision: ColumnKey.idPrecision, seedColumn: id => columns.resolve(id) });
    for (const rawId of ['5E34', '5E12', '5E']) model.buffer({ time: Date.now() - 5000, rawId });
    await cache.rebuildBase();
    assert.deepEqual([...columns.list].sort(), ['5E12', '5E12/5E34', '5E34']);
});

test('rawIds: the ids that the packets of the Display window have come with', async () => {
    const model = stubModel(), now = Date.now();
    let cutoff = 0;
    const cache = makeCache(model, { displayCutoff: () => cutoff });
    assert.deepEqual([...cache.rawIds()], [], 'nothing has been read yet');
    for (const [rawId, age] of [['5E12', 30_000], ['5E', 5000], ['5E', 4000]]) model.buffer({ time: now - age, rawId });
    await cache.rebuildBase();
    cache.upsert(now, 1, -90, 'A1');
    assert.deepEqual([...cache.rawIds()].sort(), ['5E', '5E12', 'A1']);
    cutoff = now - 10_000;
    assert.deepEqual([...cache.rawIds()].sort(), ['5E', 'A1']);
});

test('a missing base is built again, once a second at most, also after the clock has been set back', async () => {
    const cache = makeCache(stubModel()), now = Date.now;
    const heals = async () => {
        cache.dropLayers(); cache.ensureBase();
        await new Promise(r => setTimeout(r, 30));
        return cache.aggregateRepeaterStats() !== null;
    };
    try {
        Date.now = () => now() + 24 * 3600e3;
        assert.equal(await heals(), true);
    } finally { Date.now = now; }
    assert.equal(await heals(), true);
    assert.equal(await heals(), false);
});

test('outgoing points: a point is known by what was read, not by its time', async () => {
    const model = stubModel(), early = { label: 'Hill (AB)', time: Date.now() - 5000 }, late = { label: 'Hill (AB)', time: Date.now() - 1000 };
    model.eachSent = async (from, to, cb) => cb({ ...early, rawId: 'AB', snr: 3 });
    const cache = makeCache(model);
    assert.equal(cache.hasSent(early), false);
    await cache.rebuildBase();
    assert.equal(cache.hasSent(early), true);
    assert.equal(cache.hasSent(late), false, 'it was still waiting to be saved');
    cache.clear();
    assert.equal(cache.hasSent(early), false);
});
