// Unit tests for ContactsDirectory (contacts-directory.js): collision-aware
// prefix lookups, pubkey → column resolution, persistence discipline and the
// incremental-sync marker. `node --test`.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ContactsDirectory } from '../contacts-directory.js';

function makeDir({ ready = true } = {}) {
    const persisted = [];
    let countChanges = 0;
    const dir = new ContactsDirectory({
        ready: () => ready,
        persist: p => persisted.push(p),
        onCountChanged: () => countChanges++,
    });
    return { dir, persisted, counts: () => countChanges };
}

const C = (pk, name, lat = 0, lon = 0) =>
    ({ pubKeyFullHex: pk, name, type: null, lat, lon, lastAdvert: 0, lastmod: 0 });

const tick = ms => new Promise(r => setTimeout(r, ms));

test('byPrefix matches either component of a collision column', () => {
    const { dir } = makeDir();
    dir.put(C('12ab0000', 'Alpha'));
    dir.put(C('34cd0000', 'Beta'));
    dir.put(C('ffff0000', 'Gamma'));
    // plain column (upper-case, like real column keys)
    assert.deepEqual(dir.byPrefix('12AB').map(c => c.name), ['Alpha']);
    // collision column matches both components; the literal "a/b" matches no pubkey
    assert.deepEqual(dir.byPrefix('12AB/34CD').map(c => c.name).sort(), ['Alpha', 'Beta']);
    assert.deepEqual(dir.byPrefix('direct'), []);
});

test('the names are in the order of the ids, not of their arrival', () => {
    const { dir } = makeDir();
    dir.put(C('5e220000', 'Valley'));
    dir.put(C('5e110000', 'Hilltop'));
    assert.equal(dir.nameForCol('5E11/5E22'), 'Hilltop / Valley');
    assert.equal(dir.nameForCol('5E'), 'Hilltop / Valley');
});

test('nameForCol: single name, or "a / b" for a collision column', () => {
    const { dir } = makeDir();
    dir.put(C('12ab0000', 'Alpha'));
    dir.put(C('34cd0000', null));
    assert.equal(dir.nameForCol('12AB'), 'Alpha');
    assert.equal(dir.nameForCol('12AB/34CD'), 'Alpha / ?');
    assert.equal(dir.nameForCol('99'), null);
});

test('gpsFor/withGps: a position is required, a name is NOT; withGps dedupes', () => {
    const { dir } = makeDir();
    dir.put(C('12ab0000', 'HasGps', 50.1, 14.4));
    dir.put(C('12cd0000', 'NoGps', 0, 0));          // position not configured → excluded
    dir.put(C('12ef0000', null, 49.0, 15.0));       // nameless but positioned → INCLUDED
    assert.deepEqual(dir.gpsFor('12').map(c => c.name).sort(), [null, 'HasGps'].sort());
    // the same contacts matched via two overlapping columns appear once each
    assert.equal(dir.withGps(['12', '12AB']).length, 2);
});

test('colForPubKey: longest matching component wins; case-insensitive; original key returned', () => {
    const { dir } = makeDir();
    const cols = ['12', '12AB34', 'FF/12AB', 'direct'];
    assert.equal(dir.colForPubKey('12ab34cdef', cols), '12AB34');   // longest prefix
    assert.equal(dir.colForPubKey('ff001122', cols), 'FF/12AB');    // via collision component
    assert.equal(dir.colForPubKey('99999999', cols), null);
    assert.equal(dir.colForPubKey(null, cols), null);
});

test('put persists (debounced) and bumps the count hook', async () => {
    const { dir, persisted, counts } = makeDir();
    dir.put(C('aa00', 'One'));
    dir.put(C('bb00', 'Two'));
    assert.equal(counts(), 2);
    assert.equal(persisted.length, 0, 'debounced — nothing yet');
    await tick(1100);
    assert.equal(persisted.length, 1, 'one batched persist');
    assert.equal(persisted[0].entries.length, 2);
    assert.deepEqual(persisted[0].lastmodByDevice, {});
});

test('persist is skipped while the store is not ready', async () => {
    const { dir, persisted } = makeDir({ ready: false });
    dir.put(C('aa00', 'One'));
    await tick(1100);
    assert.equal(persisted.length, 0);
});

test('restore fills entries + per-device markers without re-persisting', async () => {
    const { dir, persisted, counts } = makeDir();
    dir.restore({ entries: [C('aa00', 'One'), { bogus: true }], lastmodByDevice: { devA: 777 } });
    assert.equal(dir.size, 1, 'entries without a pubkey are skipped');
    assert.equal(dir.lastmodFor('devA'), 777);
    assert.equal(counts(), 1);
    await tick(1100);
    assert.equal(persisted.length, 0, 'restore must not write back what it just read');
});

test('clear wipes entries + marker and cancels a pending persist', async () => {
    const { dir, persisted } = makeDir();
    dir.put(C('aa00', 'One'));
    dir.synced('devA', 123);
    dir.clear();
    assert.equal(dir.size, 0);
    assert.equal(dir.lastmodFor('devA'), 0);
    await tick(1100);
    assert.equal(persisted.length, 0, 'pending persist cancelled — must not re-write after clearAll');
});

test("sync marker is per companion: device A's marker is never sent to device B", () => {
    const { dir } = makeDir();
    dir.synced('devA', 1_700_000_000);
    assert.equal(dir.lastmodFor('devA'), 1_700_000_000);
    assert.equal(dir.lastmodFor('devB'), 0, 'unknown companion → full sync');
    assert.equal(dir.lastmodFor(null), 0, 'companion not identified yet → full sync');
    dir.synced(null, 5);                     // no identity → not recorded anywhere
    assert.equal(dir.lastmodFor('devB'), 0);
});

test('nothing newer came: the marker stays, but once a day the whole list is asked for again', async () => {
    const H = 3600e3, T = 1_800_000_000_000, { dir, persisted } = makeDir();
    dir.synced('devA', 777, T);                       // the whole list (asked with no marker)
    dir.synced('devA', 0, T + 1 * H);
    assert.equal(dir.lastmodFor('devA'), 777);
    dir.synced('devA', 888, T + 20 * H);              // some newer ones: still no whole list
    dir.synced('devA', 0, T + 23 * H);
    assert.equal(dir.lastmodFor('devA'), 888);
    await tick(1100);
    const { dir: later } = makeDir();                 // the same after a restart of the app
    later.restore(JSON.parse(JSON.stringify(persisted.at(-1))));
    later.synced('devA', 0, T + 23.5 * H);
    assert.equal(later.lastmodFor('devA'), 888);
    later.synced('devA', 0, T + 25 * H);
    assert.equal(later.lastmodFor('devA'), 0, 'a contact with an old time may have been missed');
    later.synced('devA', 888, T + 26 * H);            // the whole list again
    later.synced('devA', 0, T + 49 * H);
    assert.equal(later.lastmodFor('devA'), 888);
});

test('a session saved before the times of whole lists were noted', () => {
    const { dir } = makeDir();
    dir.restore({ entries: [], lastmodByDevice: { devA: 777 } });
    dir.synced('devA', 0);
    assert.equal(dir.lastmodFor('devA'), 0);
});

test('a legacy single lastmod (no device) is dropped on restore, not applied to whoever connects', () => {
    const { dir } = makeDir();
    dir.restore({ entries: [], lastmod: 999 });
    assert.equal(dir.lastmodFor('devA'), 0);
});
