// Unit tests for PacketStore (packet-store.js) without a browser: what it does
// when the database doesn't answer. (With a real one: tools/browser-check.)
// `node --test`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PacketStore } from '../packet-store.js';

test('a read that fails is passed on, or the views and an import would take it for "there is nothing"', async () => {
    const store = new PacketStore();
    store.db = { transaction() { throw new DOMException('The database connection is closing.', 'InvalidStateError'); } };
    for (const read of [s => s.countHashes(), s => s.pageHashes(0, 10), s => s.getHashes(['ab']), s => s.obsForHash('ab'),
                        s => s.bucketObs(-Infinity, Infinity, 10), s => s.eachObs(-Infinity, Infinity, () => {}), s => s.eachHash(-Infinity, () => {})])
        await assert.rejects(read(store), /closing/, String(read));
    assert.equal(await store._obsSpan(-Infinity, Infinity), null);
    assert.equal(await store.getKV('totals'), undefined);
});

test('without a database there is nothing', async () => {
    const store = new PacketStore();
    store.db = null;
    assert.deepEqual([await store.countHashes(), await store.pageHashes(0, 10), await store.getHashes(['ab']), await store.obsForHash('ab')], [0, [], [], []]);
    assert.deepEqual((await store.bucketObs(-Infinity, Infinity, 10)).buckets, []);
});
