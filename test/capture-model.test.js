// Unit tests for CaptureModel (capture-model.js) — the owner of the recent RAM
// window, the disk store, and the write-through buffers. The store is injected
// as a stub, so the buffering/flush semantics are testable in Node without
// IndexedDB. `node --test`.

import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { CaptureModel } from '../capture-model.js';

// A stub store recording every call; open() resolves with `openOk`.
function stubStore({ openOk = true } = {}) {
    const calls = [];
    return {
        calls,
        lastError: openOk ? null : new Error('nope'),
        onQuotaExceeded: null,
        open(name)        { calls.push(['open', name]); return Promise.resolve(openOk); },
        putObs(r)         { calls.push(['putObs', r]);         return Promise.resolve(); },
        putHashesMerge(r) { calls.push(['putHashesMerge', r]); return Promise.resolve(); },
        putSent(r)        { calls.push(['putSent', r]);        return Promise.resolve(); },
        putNow(all)       { calls.push(['putNow', all]);       return Promise.resolve(true); },
        setKV(k, v)       { calls.push(['setKV', k, v]);       return Promise.resolve(); },
        getKV(k)          { calls.push(['getKV', k]);          return Promise.resolve(null); },
        countHashes(f)    { calls.push(['countHashes', f]);    return Promise.resolve(42); },
        clearAll()        { calls.push(['clearAll']);          return Promise.resolve(); },
    };
}

const tick = ms => new Promise(r => setTimeout(r, ms));

// A model that can't write goes on trying. After a failed test, too, and then
// `node --test` would never end.
const models = [];
const model = opts => { const m = new CaptureModel(opts); models.push(m); return m; };
afterEach(() => { for (const m of models.splice(0)) m.clearAll(); });

// ---- recent window ----------------------------------------------------------

test('recent window: set/get/has/delete/size/iteration/clear', () => {
    const m = model({ store: stubStore() });
    m.recentSet('h1', { a: 1 });
    m.recentSet('h2', { a: 2 });
    assert.equal(m.recentSize, 2);
    assert.equal(m.recentGet('h1').a, 1);
    assert.ok(m.recentHas('h2'));
    assert.deepEqual([...m.recentValues()].map(v => v.a).sort(), [1, 2]);
    assert.deepEqual([...m.recentEntries()].map(([k]) => k).sort(), ['h1', 'h2']);
    m.recentDelete('h1');
    assert.ok(!m.recentHas('h1'));
    m.recentClear();
    assert.equal(m.recentSize, 0);
});

test('raw storage is not reachable from outside (private fields)', () => {
    const m = model({ store: stubStore() });
    // No enumerable/own property exposes the Map or the store.
    for (const k of Object.keys(m)) {
        assert.ok(!(m[k] instanceof Map), `own key ${k} leaks a Map`);
    }
    assert.equal(m.store, undefined);
});

// ---- write-through ----------------------------------------------------------

test('flush(): hashes land before obs, then sent; dataVer bumps once', async () => {
    const store = stubStore();
    const m = model({ store, flushMs: 60_000 });   // timer won't fire in-test
    await m.open('db');
    m.bufferObservation({ hash: 'h', time: 1 }, { hash: 'h', firstSeen: 1 });
    m.bufferObservation({ hash: 'h', time: 2 }, null);
    m.bufferSent({ time: 3, snr: 5 });
    assert.equal(m.dataVer, 0);
    await m.flush();
    const order = store.calls.map(c => c[0]);
    assert.deepEqual(order, ['open', 'putHashesMerge', 'putObs', 'putSent']);
    assert.equal(store.calls[1][1].length, 1);   // one hash record
    assert.equal(store.calls[2][1].length, 2);   // two obs records
    assert.equal(m.dataVer, 1);
    await m.flush();                              // nothing buffered
    assert.equal(m.dataVer, 1, 'clean flush must not bump dataVer');
});

test('flush() before open() is a no-op (buffers kept for later)', async () => {
    const store = stubStore();
    const m = model({ store, flushMs: 60_000 });
    m.bufferObservation({ hash: 'h', time: 1 }, null);
    await m.flush();
    assert.deepEqual(store.calls, [], 'nothing may hit the store before open');
    await m.open('db');
    await m.flush();
    assert.deepEqual(store.calls.map(c => c[0]), ['open', 'putObs'], 'buffered record survives to the post-open flush');
});

test('scheduled flush fires after flushMs and persists totalsProvider()', async () => {
    const store = stubStore();
    const m = model({ store, flushMs: 15 });
    m.totalsProvider = () => ({ totalRxCount: 7 });
    await m.open('db');
    m.bufferObservation({ hash: 'h', time: 1 }, null);
    await tick(40);
    const kinds = store.calls.map(c => c[0]);
    assert.ok(kinds.includes('putObs'), 'debounced flush ran');
    const kv = store.calls.find(c => c[0] === 'setKV');
    assert.deepEqual(kv.slice(1), ['totals', { totalRxCount: 7 }]);
    assert.equal(m.dataVer, 1);
});

test('failed open → dead model: buffers dropped, write-through no-ops', async () => {
    const store = stubStore({ openOk: false });
    const m = model({ store, flushMs: 5 });
    m.bufferObservation({ hash: 'pre', time: 1 }, null);   // buffered pre-open
    const ok = await m.open('db');
    assert.equal(ok, false);
    assert.equal(m.dead, true);
    assert.equal(m.ready, false);
    m.bufferObservation({ hash: 'post', time: 2 }, null);  // must be ignored
    m.bufferSent({ time: 3 });
    await tick(20);
    assert.deepEqual(store.calls.map(c => c[0]), ['open'], 'no writes ever reach a dead store');
    // the recent window still works (RAM-only session)
    m.recentSet('h', { a: 1 });
    assert.equal(m.recentSize, 1);
});

test('clearAll() wipes the recent window, buffers and disk', async () => {
    const store = stubStore();
    const m = model({ store, flushMs: 60_000 });
    await m.open('db');
    m.recentSet('h', {});
    m.bufferObservation({ hash: 'h', time: 1 }, { hash: 'h', firstSeen: 1 });
    await m.clearAll();
    assert.equal(m.recentSize, 0);
    assert.ok(store.calls.some(c => c[0] === 'clearAll'));
    await m.flush();
    assert.ok(!store.calls.some(c => c[0] === 'putObs'), 'cleared buffers must not flush later');
});

test('quota callback is forwarded from the store', async () => {
    const store = stubStore();
    const m = model({ store });
    await m.open('db');
    let hits = 0;
    m.onQuotaExceeded = () => hits++;
    store.onQuotaExceeded();   // the store fires its hook
    assert.equal(hits, 1);
});

test('persistNow writes buffered data (and totals) immediately, without waiting for the flush timer', async () => {
    const store = stubStore();
    const m = model({ store, flushMs: 60_000 });
    m.totalsProvider = () => ({ totalRxCount: 3 });
    await m.open('db');
    const obs = { time: 1, hash: 'h', rawId: '5E' }, hash = { hash: 'h', firstSeen: 1 }, sent = { time: 2 };
    m.bufferObservation(obs, hash);
    m.bufferSent(sent);
    const now = () => store.calls.filter(c => c[0] === 'putNow').map(c => c[1]);
    assert.equal(now().length, 0, 'still buffered');
    m.persistNow();
    assert.deepEqual(now(), [{ hashes: [hash], obs: [obs], sent: [sent], totals: { totalRxCount: 3 } }], 'written synchronously, all at once');
    m.persistNow();
    assert.equal(now().length, 1, 'nothing left to write the second time');
});

test('what persistNow fails to write is left to the next flush', async () => {
    const store = stubStore();
    store.putNow = () => Promise.resolve(false);   // e.g. a hash that is already on disk
    const m = model({ store, flushMs: 5 });
    await m.open('db');
    m.bufferObservation({ time: 1, hash: 'h', rawId: '5E' }, { hash: 'h', firstSeen: 1 });
    m.bufferSent({ time: 2 });
    m.persistNow();
    m.bufferObservation({ time: 3, hash: 'h', rawId: '5E' });
    await tick(0);
    assert.equal(m.stuck, false, 'the next flush will tell');
    await tick(30);
    const wrote = kind => store.calls.filter(c => c[0] === kind).map(c => c[1].map(r => r.time ?? r.hash));
    assert.deepEqual([wrote('putHashesMerge'), wrote('putObs'), wrote('putSent')], [[['h']], [[1, 3]], [[2]]]);
});

test('packets waiting because the disk is full may also be written by persistNow', async () => {
    const store = stubStore();
    let full = true;
    store.putObs = () => Promise.resolve([]);
    store.putNow = () => Promise.resolve(!full);
    const m = model({ store, flushMs: 60_000 });
    await m.open('db');
    m.bufferObservation({ time: 1, hash: 'h', rawId: '5E' });
    await m.flush();
    assert.equal(m.stuck, true);
    m.persistNow();
    await tick(0);
    assert.equal(m.stuck, true, 'still full');
    full = false;
    m.persistNow();
    await tick(0);
    assert.equal(m.stuck, false, 'nothing is waiting any more');
    m.bufferObservation({ time: 2, hash: 'h', rawId: '5E' });
    await m.flush();
    assert.equal(m.stuck, true);
    m.persistNow();
    m.bufferObservation({ time: 3, hash: 'h', rawId: '5E' });
    await tick(0);
    assert.equal(m.stuck, true, 'the next flush will tell');
});

test('a batch whose write fails (disk full, quota) is retried until it works', async () => {
    const store = stubStore();
    let fail = 0;
    const written = [];
    store.putObs = r => { if (fail-- > 0) return Promise.resolve([]); for (const o of r) written.push(o.time); return Promise.resolve(r); };
    const m = model({ store, flushMs: 5 });
    await m.open('db');
    m.bufferObservation({ time: 1, hash: 'a' });
    m.bufferObservation({ time: 2, hash: 'b' });
    fail = 6;
    await m.flush();
    assert.equal(m.stuck, true, 'packets are waiting because they can\'t be written');
    m.bufferObservation({ time: 3, hash: 'c' });
    await tick(120);
    assert.deepEqual(written, [1, 2, 3], 'all of them, in order, once');
    assert.equal(m.stuck, false);

    // While it fails, only a few are tried at a time. Then all of them get written.
    const sizes = [];
    const put = store.putObs;
    store.putObs = r => { sizes.push(r.length); return put(r); };
    written.length = 0;
    fail = Infinity;
    for (let i = 0; i < 2000; i++) m.bufferObservation({ time: i, hash: 'a' });
    await m.flush();
    assert.equal((await m.unwritten()).obs.length, 2000);
    await m.flush();
    await m.flush();
    assert.deepEqual(sizes, [2000, 500, 500]);
    fail = 0;
    await m.flush();
    assert.deepEqual([written.length, written[0], written[1999], (await m.unwritten()).obs.length], [2000, 0, 1999, 0]);
    store.putObs = put;

    // Only so many wait for a store that never takes them, the newest ones.
    fail = Infinity;
    for (let i = 0; i < 200_005; i++) m.bufferObservation({ time: i, hash: 'a' });
    await m.flush();
    fail = 0; written.length = 0;
    await m.flush();
    assert.deepEqual([written.length, written[0]], [200_000, 5]);
});

test('the browser closes the database: packets wait until it is open again', async () => {
    const store = stubStore();
    const m = model({ store, flushMs: 5 });
    await m.open('db');
    store.onLost();
    assert.deepEqual([m.ready, m.opened, m.dead], [false, true, false]);
    assert.equal(m.stuck, false, 'nothing to be saved yet');
    m.bufferObservation({ time: 1, hash: 'a', rawId: '5E' }, { hash: 'a', firstSeen: 1 });
    m.bufferSent({ time: 2, rawId: '5E' });
    await tick(30);
    await m.flush();
    m.persistNow();
    assert.deepEqual(store.calls.map(c => c[0]), ['open'], 'nothing is written into the void');
    assert.equal(m.stuck, true);

    const back = [];
    m.onBack = deleted => back.push(deleted, m.ready);
    store.onBack(false);
    await tick(30);
    assert.deepEqual(back, [false, true]);
    assert.equal(m.stuck, false);
    const wrote = kind => store.calls.filter(c => c[0] === kind).map(c => c[1].map(r => r.time ?? r.hash));
    assert.deepEqual([wrote('putHashesMerge'), wrote('putObs'), wrote('putSent')], [[['a']], [[1]], [[2]]]);

    // Cleared while it is closed: nothing waits any more, but a new packet does.
    store.onLost();
    m.bufferObservation({ time: 5, hash: 'b' });
    m.clearAll();
    assert.equal(m.stuck, false);
    m.bufferObservation({ time: 6, hash: 'c' });
    assert.equal(m.stuck, true);
    m.clearAll();
});

test('the browser has deleted the data: what memory still holds is written again', async () => {
    const store = stubStore();
    const m = model({ store, flushMs: 60_000 });
    await m.open('db');
    const a1 = { time: 1, hash: 'a', rawId: '5E', rawHex: 'aa', snr: 5, rssi: -80, lat: 50, lon: 14 };
    const a2 = { time: 2, hash: 'a', rawId: '8A', rawHex: 'ab', snr: null, rssi: null, lat: null, lon: null, remoteSnr: 3 };
    const b1 = { time: 9, hash: 'b', rawId: '5E', rawHex: 'bb', snr: 1, rssi: -90, lat: null, lon: null };
    const entry = ({ hash, ...rep }) => rep;
    m.recentSet('a', { type: 'Advert', meta: { name: 'x' }, firstSeen: 1, repeaters: new Map([['5E', entry(a1)], ['8A', entry(a2)]]) });
    m.recentSet('b', { firstSeen: 9, repeaters: new Map([['5E', entry(b1)]]) });
    store.onLost();
    m.bufferObservation(b1, { hash: 'b', firstSeen: 9, type: null, meta: null });    // …of which this one is waiting anyway
    m.bufferSent({ time: 7, snr: 1, rawId: '5E9F12', label: '5E9F12' });
    let saved;                                       // (the host has it under the column's id)
    m.onBack = deleted => { saved = deleted && m.saveAgain([{ time: 4, snr: 2, rawId: '8A', label: '8A' }, { time: 7, snr: 1, rawId: '5E9F12AB', label: '5E9F12' }]); m.flush(); };
    store.onBack(true);
    await tick(10);
    assert.equal(saved, 3);
    const wrote = kind => store.calls.find(c => c[0] === kind)[1];
    assert.deepEqual(wrote('putObs'), [b1, a1, a2]);
    assert.deepEqual(wrote('putSent').map(r => r.time), [7, 4]);
    assert.deepEqual(wrote('putHashesMerge').map(h => [h.hash, h.firstSeen, h.type]), [['b', 9, null], ['a', 1, 'Advert'], ['b', 9, null]]);
});

test('unwritten() misses nothing, also while something is being written', async () => {
    const store = stubStore();
    let settle;
    store.putObs = () => new Promise(res => { settle = res; });
    store.putHashesMerge = () => Promise.resolve(false);
    store.putSent = () => Promise.resolve(false);
    const m = model({ store, flushMs: 5 });
    await m.open('db');
    const obs = { time: 1, hash: 'a' }, hash = { hash: 'a', firstSeen: 1 }, sent = { time: 2 }, all = { hashes: [hash], obs: [obs], sent: [sent] };
    m.bufferObservation(obs, hash);
    m.bufferSent(sent);
    await tick(15);                 // the scheduled write is running
    const flushed = m.flush(), meanwhile = m.unwritten();
    m.flush();                      // (somebody else's)
    store.putObs = () => Promise.resolve([]);
    settle([]);                     // …and fails
    await flushed;
    assert.deepEqual(await m.unwritten(), all);
    assert.deepEqual(await meanwhile, all);
    (await m.unwritten()).obs.pop();
    assert.equal((await m.unwritten()).obs.length, 1, 'only a copy');

    store.putNow = () => new Promise(res => { settle = res; });
    m.persistNow();
    const later = m.unwritten();
    settle(false);
    assert.deepEqual(await later, all);
    m.clearAll();
});

test('flush() also persists the totals', async () => {
    const store = stubStore();
    const m = model({ store });
    m.totalsProvider = () => ({ total: 7 });
    await m.open('db');
    m.bufferObservation({ time: 1, hash: 'a' });
    await m.flush();
    assert.ok(store.calls.some(c => c[0] === 'setKV' && c[1] === 'totals' && c[2].total === 7));
});

test('a failed write that settles after clearAll() is not re-queued', async () => {
    const store = stubStore();
    let release;
    store.putObs = r => { store.calls.push(['putObs', r.length]); return new Promise(res => { release = () => res([]); }); };
    const m = model({ store, flushMs: 5 });
    await m.open('db');
    m.bufferObservation({ time: 1, hash: 'a' });
    await tick(15);                 // write in flight
    m.clearAll();                   // user clears meanwhile
    release();                      // …then the write fails
    await tick(30);
    assert.equal(store.calls.filter(c => c[0] === 'putObs').length, 1, 'nothing written back');

    store.putNow = () => new Promise(res => { release = () => res(false); });
    m.bufferObservation({ time: 2, hash: 'b' });
    m.persistNow();                 // the same with the write of a page being hidden
    m.clearAll();
    release();
    await tick(30);
    assert.equal(store.calls.filter(c => c[0] === 'putObs').length, 1, 'nothing written back');
});
